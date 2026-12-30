'use strict';

// Chunk G slice 1 (#331) — the Project Master singleton: identity generation,
// idempotent ensure, tmux-truth status, and the two operator API routes.
// The master is deliberately NOT a sessions row / project — tests pin that
// invariant. tmux and engine detection are injected fakes: tests must never
// create a real `tangleclaw-master` session or launch a real engine.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');

// The generated base URL derives its port from TANGLECLAW_PORT before config
// (#654), and a dev session launched *by* TangleClaw inherits that variable from
// the server process — which would silently override every config-driven port
// assertion below and make results depend on how the test runner was started.
// Neutralize the ambient value; tests that mean to exercise the override set it
// explicitly and restore it.
delete process.env.TANGLECLAW_PORT;

const store = require('../lib/store');
const engines = require('../lib/engines');

/**
 * A no-op fleet refresher for `ensureMasterSession`.
 *
 * Without it every call here fires an unawaited REAL fleet pass — `listProjects`
 * → a dir-scanner fork plus `tmux list-sessions` — against a store pointing at
 * temp project paths, racing this file's own `after()` teardown. It stayed green
 * only because `refreshMasterIdentity` catches the resulting write failure and
 * this file logs at `error`, which is the shape of a test that passes for the
 * wrong reason.
 */
const NO_FLEET = async () => ({ refreshed: false, count: 0 });
const master = require('../lib/master');

/**
 * A config in which the Master's engine is SET to `id`. A resolver stub that
 * answers `gemini` while the configured engine is still `claude` is not a
 * Master on Gemini: it is resolution falling back to another engine, which the
 * access-level change path treats as doubt. A test that means "this Master runs
 * Gemini" has to say so in the config as well.
 * @param {string} id - Engine id to pin for the Master.
 * @returns {object} The stored config with `master.engine` set.
 */
function configWithMasterEngine(id) {
  const config = store.config.load();
  return { ...config, master: { ...(config.master || {}), engine: id } };
}

let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-'));
  store._setBasePath(tmpDir);
  store.init();
});

after(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// A Codex Master launch probes the Codex executable's version to decide its
// daemon isolation. Without this stub every Codex-engine ensure below would run
// the host's real `codex --version`, which this file promises never to do, and
// its command would depend on what the host has installed. The stub fails
// closed (no version), so a test that means to exercise a version sets one.
const codexAdapter = require('../lib/startup-control-codex');
const { twoCodexInstalls } = require('./_codex-launchable');
const realCodexProbe = codexAdapter._seams.execFileSync;
const realCodexVersion = codexAdapter._internal._version.version;
before(() => {
  codexAdapter._seams.execFileSync = () => { throw new Error('no codex executable in this test'); };
});
after(() => {
  codexAdapter._seams.execFileSync = realCodexProbe;
  codexAdapter._internal._version.version = realCodexVersion;
});

/**
 * Fake tmux with programmable liveness; records createSession calls.
 *
 * `hasSession` is DERIVED from `probeSession` here exactly as it is in
 * `lib/tmux.js`, rather than being a second independent switch. A stub that let
 * the two disagree could report a combination the real module cannot produce,
 * and the whole subject of these tests is what the caller does with the
 * distinction between them.
 *
 * @param {object} [opts] - Options.
 * @param {boolean} [opts.alive] - Whether the session is live.
 * @param {boolean} [opts.answered] - Whether tmux replied at all. `false` is
 *   the wedged server (#94/#144/#380) — the state that reports every session
 *   as gone unless a caller asks for the third outcome.
 * @param {Function} [opts.createSession] - Override the creation behaviour
 *   (return false, throw) without hand-rolling a stub that would be free to
 *   omit `probeSession` and drift from the real module's shape.
 * @returns {object} A tmux-shaped stub.
 */
function fakeTmux({ alive = false, answered = true, createSession, killSession } = {}) {
  const calls = [];
  const killCalls = [];
  const probeSession = () => ({
    live: answered ? alive : false,
    answered,
    cause: answered ? null : 'read-timed-out'
  });
  return {
    calls,
    killCalls,
    probeSession,
    // Modelled because `getMasterStatus` asks it (#968). Defaults to "answered,
    // no such session", which is the neutral honest answer for a stub that is
    // not modelling a live session's age — it yields `identityStale: false`, so
    // tests that do not care about freshness keep a boring payload. Tests that
    // DO care override this rather than the code defending against a stub that
    // does not model the module.
    sessionCreatedAt: () => ({ createdAt: null, answered, cause: answered ? null : 'read-timed-out' }),
    hasSession: () => probeSession().live,
    createSession: (name, opts) => {
      calls.push({ name, opts });
      return createSession ? createSession(name, opts) : true;
    },
    // #3130 — `ensureMasterSession`'s relaunch path. Tracked separately from
    // `calls` (the create-session log) since no PRE-existing test passes
    // `relaunch: true`, so no existing assertion on `calls.length` is
    // affected by this method existing at all.
    killSession: (name) => {
      killCalls.push(name);
      return killSession ? killSession(name) : true;
    }
  };
}

const availableEngines = {
  detectEngine: () => ({ available: true }),
  // _masterRuntime resolves through the injected lib (#707), so the stub must
  // answer resolution too — otherwise these tests silently fall back to the real
  // detector and their result depends on the host's installed CLIs.
  resolveDefaultEngine: (config) => (config && config.defaultEngine) || 'claude'
};

/**
 * An engines stub whose resolution uses the REAL precedence over a controlled
 * installed-set. `availableEngines` above is a pass-through that ignores
 * availability entirely, so it cannot exercise a fallback — it returns the same
 * answer whether or not the resolver is wired in, which is how the master-pin
 * bypass survived its own test.
 * @param {string[]} installed - Engine ids present on the imagined machine
 * @returns {object}
 */
function enginesInstalling(installed) {
  const realEngines = require('../lib/engines');
  const list = ['claude', 'codex', 'aider'].map((id) => ({ id, available: installed.includes(id) }));
  return {
    detectEngine: (profile) => ({ available: installed.includes(profile && profile.id) }),
    resolveDefaultEngine: (config) => realEngines.resolveDefaultEngine(config, list)
  };
}

describe('buildMasterClaudeMd', () => {
  it('teaches live CLI lookups in Layer 1 before the global rules (#4447)', () => {
    const md = master.buildMasterClaudeMd({ serverPort: 3101 });
    const layer = md.slice(md.indexOf('**Layer 1,'), md.indexOf('**Layer 2,'));
    assert.ok(layer.includes('tc help search <query>'));
    assert.ok(layer.includes('tc help setting <key>'));
    assert.match(md, /Layers 1-3 always override Layer 4/);
  });

  it('carries the generated marker, the role, and both boundaries', () => {
    const md = master.buildMasterClaudeMd({ serverPort: 3101 });
    assert.match(md, /Generated by TangleClaw — Admin-PM identity/);
    assert.match(md, /TangleClaw Admin-PM/);
    // The API boundary is unconditional by DEFAULT — #755 grants a file-write
    // tier, never API authority (decision B deferred that to its own issue,
    // which #2950 is). This config has no write+token grant, so the rendered
    // text still reads the plain restrictive way with no carve-out reachable.
    assert.match(md, /Read-only\./);
    assert.match(md, /Use only GET endpoints/);
    assert.doesNotMatch(md, /## Session lifecycle authority/, 'no grant active in this config');
    // The FILE boundary now defers to the access level, but its restrictive
    // reading has to survive on its own for a reader who never reaches that
    // section.
    assert.match(md, /Do not edit files outside this directory/);
    assert.match(md, /unless your access level allows it/);
  });

  it('the Read API quick reference carries the awareness view — the Master is one of its two consumers', () => {
    // Ambient-awareness Chunk 05: "sessions that never became aware" surfaces
    // on the dashboard AND to the Project Master; the Master's half is this
    // quick-reference row, so dropping it silently halves the surface.
    const md = master.buildMasterClaudeMd({ serverPort: 3101 });
    assert.match(md, /GET \/api\/awareness/);
    assert.match(md, /confirmed\/sent\/unverified\/no-rules\/unaware/);
  });

  it('the shared-docs row tells the Master to send its binding, both headers (#1626)', () => {
    const md = master.buildMasterClaudeMd({ serverPort: 3101 });
    const row = md.split('\n').find((l) => l.includes('GET /api/shared-docs'));
    assert.ok(row, 'the shared-docs row ships');
    assert.match(row, /x-tangleclaw-role: master/);
    assert.match(row, /x-tangleclaw-launch-id: \$TANGLECLAW_LAUNCH_ID/);
    assert.doesNotMatch(row, /TANGLECLAW_PROJECT_ID/, 'the Master has no project id to send');
  });

  it('tells the Master a project session\'s "port unreachable" is not proof of outage (#1150)', () => {
    // A sandboxed Codex session read its blocked loopback as "3102 is down" and
    // the Master would have relayed it. The identity names the host-context
    // checks that settle it.
    //
    // Pinned to 'darwin' explicitly (#2934): this test never stubbed
    // process.platform before the Master's own check-from-the-host line
    // became platform-aware, so it silently depended on whichever OS
    // happened to run it — green on a macOS dev box, red on GitHub Actions'
    // Linux runners the moment lib/master.js started branching on it for
    // real.
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      const md = master.buildMasterClaudeMd({ serverPort: 3102 });
      assert.match(md, /not proof of outage/);
      assert.match(md, /launchctl print gui\/\$UID\/com\.tangleclaw\.server/);
      assert.match(md, /lsof -nP -iTCP:3102 -sTCP:LISTEN/, 'the real port, not a placeholder');
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it('names the systemd check instead of launchctl on Linux (#2934)', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const md = master.buildMasterClaudeMd({ serverPort: 3102 });
      assert.match(md, /systemctl --user status tangleclaw\.service/);
      assert.doesNotMatch(md, /launchctl print/);
      assert.match(md, /lsof -nP -iTCP:3102 -sTCP:LISTEN/, 'the real port, not a placeholder');
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it('renders the API base URL from config port and the SERVED protocol (ENG-5R2W)', () => {
    // https only with the full willServeHttps conjunction (flag + both cert paths).
    const md = master.buildMasterClaudeMd({
      serverPort: 3200, httpsEnabled: true,
      httpsCertPath: '/c.pem', httpsKeyPath: '/k.pem'
    });
    assert.match(md, /https:\/\/localhost:3200/);
    const md2 = master.buildMasterClaudeMd({ serverPort: 3102 });
    assert.match(md2, /http:\/\/localhost:3102/);
    // httpsEnabled defaults to true — without cert paths the server serves
    // HTTP (createServer fallback), so the base URL must say http.
    const md3 = master.buildMasterClaudeMd({ serverPort: 3102, httpsEnabled: true });
    assert.match(md3, /http:\/\/localhost:3102/);
  });

  it('renders the port the server actually binds, not config.serverPort (#654)', () => {
    // Same drift as the injected project configs: the plist binds 3102 while
    // config keeps the 3101 default, so the master identity file handed the
    // Project Master session a base URL nothing was serving.
    const had = Object.prototype.hasOwnProperty.call(process.env, 'TANGLECLAW_PORT');
    const prev = process.env.TANGLECLAW_PORT;
    try {
      process.env.TANGLECLAW_PORT = '3102';
      const md = master.buildMasterClaudeMd({ serverPort: 3101 });
      assert.match(md, /http:\/\/localhost:3102/);
      assert.doesNotMatch(md, /localhost:3101/);
    } finally {
      if (had) process.env.TANGLECLAW_PORT = prev;
      else delete process.env.TANGLECLAW_PORT;
    }
  });

  it('renders an http base URL in caddy ingress mode even with full HTTPS config (ENG-5R2W)', () => {
    const md = master.buildMasterClaudeMd({
      serverPort: 3102, ingressMode: 'caddy', httpsEnabled: true,
      httpsCertPath: '/c.pem', httpsKeyPath: '/k.pem'
    });
    assert.match(md, /http:\/\/localhost:3102/);
    assert.doesNotMatch(md, /https:\/\/localhost/);
  });

  it('includes the bearer Authentication block only when the gate is on AND a token exists', () => {
    const on = master.buildMasterClaudeMd({ serviceTokenEnabled: true, serviceToken: 'tcsk_abc' });
    assert.match(on, /Authorization: Bearer tcsk_abc/);
    assert.match(on, /\(bearer token\)/);
    const offNoToken = master.buildMasterClaudeMd({ serviceTokenEnabled: true });
    assert.doesNotMatch(offNoToken, /Authorization: Bearer/);
    const tokenButDisabled = master.buildMasterClaudeMd({ serviceToken: 'tcsk_abc' });
    assert.doesNotMatch(tokenButDisabled, /Authorization: Bearer/);
    assert.doesNotMatch(tokenButDisabled, /\(bearer token\)/);
  });

  describe('session lifecycle authority section (#2950)', () => {
    const RAW_TOKEN = 'tc_master_super-secret-value-never-rendered';

    it('renders only when accessLevel is write AND apiTokenEnabled AND apiToken are all present', () => {
      const writeNoToken = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'write' }
      });
      assert.doesNotMatch(writeNoToken, /## Session lifecycle authority/, 'write alone grants no lifecycle authority');

      const writeEnabledNoToken = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'write', apiTokenEnabled: true }
      });
      assert.doesNotMatch(writeEnabledNoToken, /## Session lifecycle authority/, 'enabled with no minted token yet is still inert');

      const readOnlyWithToken = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'read-only', apiTokenEnabled: true, apiToken: RAW_TOKEN }
      });
      assert.doesNotMatch(readOnlyWithToken, /## Session lifecycle authority/, 'a token sitting unused at a lower tier grants nothing');

      const active = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'write', apiTokenEnabled: true, apiToken: RAW_TOKEN, lifecycleGeneration: 7 }
      });
      assert.match(active, /## Session lifecycle authority/);
      assert.match(active, /launch.*relaunch.*wrap.*kill.*clear/);
    });

    it('documents the auth headers by NAME only — the raw token value is never rendered, anywhere in the file', () => {
      const md = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'write', apiTokenEnabled: true, apiToken: RAW_TOKEN, lifecycleGeneration: 3 }
      });
      assert.match(md, /Authorization: Bearer \$TANGLECLAW_MASTER_API_TOKEN/);
      assert.match(md, /x-tangleclaw-role: master/);
      assert.match(md, /x-tangleclaw-launch-id: \$TANGLECLAW_LAUNCH_ID/);
      // A-690-W3-3: no written number, the example carries the fresh-read placeholder.
      assert.match(md, /x-tangleclaw-authority-generation: <number just read from GET \/api\/master\/authority>/);
      assert.doesNotMatch(md, /x-tangleclaw-authority-generation: \d/, 'a generation number written into the file goes stale');
      assert.match(md, /There is no number to copy from this file/);
      assert.doesNotMatch(md, new RegExp(RAW_TOKEN), 'the raw secret must never appear in generated identity content');
    });

    it('updates the intro sentence to not overclaim read-only when the grant is active', () => {
      const active = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'write', apiTokenEnabled: true, apiToken: RAW_TOKEN }
      });
      assert.match(active, /read-only except for the/);
      assert.match(active, /except for the\s+session-lifecycle authority below/);
      assert.doesNotMatch(active, /which you use read-only\. You are NOT a/, 'the unconditional phrasing must not survive alongside an active grant');
    });

    it('A-690-W3-3: the intro names every grant the Operator switched on, and the provisioning section says a stricter rule keeps binding', () => {
      const both = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'write', apiTokenEnabled: true, apiToken: RAW_TOKEN, fleetProvisioningEnabled: true }
      });
      assert.match(both, /read-only except for the\s+session-lifecycle authority and the grant "Setting up projects and fleets" below/);
      assert.match(both, /## Setting up projects and fleets/);
      assert.match(both, /A rule under "Hard rules" below that is[\s\S]{0,40}stricter than this section keeps binding you/);
      const onlyProvisioning = master.buildMasterClaudeMd({
        serverPort: 3101, master: { accessLevel: 'write', apiTokenEnabled: false, fleetProvisioningEnabled: true }
      });
      assert.match(onlyProvisioning, /read-only except for the\s+grant "Setting up projects and fleets" below/);
      assert.doesNotMatch(onlyProvisioning, /## Session lifecycle authority/);
      const none = master.buildMasterClaudeMd({ serverPort: 3101, master: { accessLevel: 'write' } });
      assert.match(none, /which you use read-only\. You are NOT a/);
    });

    it('the shipped baseline rule text points at the conditional section rather than asserting an absolute (#2950)', () => {
      assert.match(
        master.buildMasterClaudeMd({ serverPort: 3101 }),
        /UNLESS "Session lifecycle authority" appears above/
      );
    });
  });
});

describe('ensureMasterSession', () => {
  let home;

  beforeEach(() => {
    home = path.join(tmpDir, `master-home-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  });

  it('creates the home dir + CLAUDE.md and launches when the session is absent', () => {
    const t = fakeTmux({ alive: false });
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
    assert.equal(r.created, true);
    assert.equal(r.tmuxSession, master.MASTER_TMUX_SESSION);
    assert.equal(r.error, undefined);
    const md = fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8');
    assert.match(md, /Admin-PM identity/);
    assert.equal(t.calls.length, 1);
    assert.equal(t.calls[0].name, 'tangleclaw-master');
    assert.equal(t.calls[0].opts.cwd, home, 'session cwd must be the master home');
    assert.ok(t.calls[0].opts.command, 'must send the engine launch command');
  });

  it('the launch carries the ambient-awareness floor: role env, API origin, PATH-wrapped command, and NO project id (#1141)', () => {
    const t = fakeTmux({ alive: false });
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
    assert.equal(r.created, true);
    const opts = t.calls[0].opts;
    assert.equal(opts.env.TANGLECLAW_ROLE, 'master', 'the actor rides the role var');
    assert.equal(opts.env.TANGLECLAW_PROJECT_ID, undefined,
      'the Master has no project and must not claim one');
    assert.equal(opts.env.TANGLECLAW_HOME, require('../lib/tangleclaw-home').baseDir(),
      'the pane uses this install\'s base directory (#4010)');
    assert.match(opts.env.TANGLECLAW_API || '', /^https?:\/\/localhost:\d+$/,
      'the API origin ships like a project pane\'s');
    assert.match(opts.command, /^export PATH="[^"]+\/bin:\$PATH"; /,
      'the launch command is PATH-floor wrapped like a project pane\'s (#1140)');
  });

  describe('TANGLECLAW_MASTER_API_TOKEN / TANGLECLAW_AUTHORITY_GENERATION (#2950, Ruling A506-W3D-ARCH-R1)', () => {
    // Every test here writes `config.master`; reset it afterward so a later,
    // unrelated describe block in this file does not inherit a stray
    // `accessLevel: 'write'` left over from one of these.
    afterEach(() => {
      const config = store.config.load();
      delete config.master;
      store.config.save(config);
    });

    it('carries both only when accessLevel, apiTokenEnabled, apiToken AND a real audited generation are all present', () => {
      const config = store.config.load();
      // All three audit fields together, the real shape
      // `applyOperatorAuthorityChange` produces — `getAuthorityState`'s own
      // "all three or none" rule means a bare `lifecycleGeneration` alone
      // (without `lifecycleUpdatedAt`/`lifecycleUpdatedBy`) reads as no
      // recorded transition at all, generation 0.
      config.master = {
        accessLevel: 'write', apiTokenEnabled: true, apiToken: 'tc_master_realvalue',
        lifecycleGeneration: 4, lifecycleUpdatedAt: '2026-11-09T00:00:00.000Z', lifecycleUpdatedBy: 'operator'
      };
      store.config.save(config);

      const t = fakeTmux({ alive: false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, true);
      const env = t.calls[0].opts.env;
      assert.equal(env.TANGLECLAW_MASTER_API_TOKEN, 'tc_master_realvalue');
      assert.equal(env.TANGLECLAW_AUTHORITY_GENERATION, '4');
    });

    it('omits both when the token gate is disabled or no token is minted', () => {
      const disabled = store.config.load();
      disabled.master = { accessLevel: 'write', apiTokenEnabled: false };
      store.config.save(disabled);
      const t1 = fakeTmux({ alive: false });
      master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t1, enginesLib: availableEngines });
      assert.equal(t1.calls[0].opts.env.TANGLECLAW_MASTER_API_TOKEN, undefined);
      assert.equal(t1.calls[0].opts.env.TANGLECLAW_AUTHORITY_GENERATION, undefined);

      const home2 = path.join(tmpDir, `master-home-notoken-${Date.now()}`);
      const enabledNoToken = store.config.load();
      enabledNoToken.master = { accessLevel: 'write', apiTokenEnabled: true };
      store.config.save(enabledNoToken);
      const t2 = fakeTmux({ alive: false });
      master.ensureMasterSession({ refreshFleet: NO_FLEET, home: home2, tmuxLib: t2, enginesLib: availableEngines });
      assert.equal(t2.calls[0].opts.env.TANGLECLAW_MASTER_API_TOKEN, undefined);
    });

    it('omits the token even when apiTokenEnabled/apiToken are retained, once downgraded to read-only (PRR-A WARNING `2734a8f0`)', () => {
      const home3 = path.join(tmpDir, `master-home-downgraded-${Date.now()}`);
      const downgraded = store.config.load();
      // The exact state a `write -> read-only` transition leaves behind:
      // nothing revokes the token (by design — #2950 never asked for
      // auto-revoke), but accessLevel is no longer 'write'.
      downgraded.master = { accessLevel: 'read-only', apiTokenEnabled: true, apiToken: 'tc_master_retained' };
      store.config.save(downgraded);
      const t3 = fakeTmux({ alive: false });
      master.ensureMasterSession({ refreshFleet: NO_FLEET, home: home3, tmuxLib: t3, enginesLib: availableEngines });
      assert.equal(t3.calls[0].opts.env.TANGLECLAW_MASTER_API_TOKEN, undefined,
        'a read-only Master pane must never carry a lifecycle bearer token, retained or not');
    });
  });

  it('the Master\'s pane gets the engine\'s private temp root, like a project pane (#1904)', () => {
    const engineTempRoot = require('../lib/engine-temp-root');
    const original = engineTempRoot.resolve;
    const seen = [];
    engineTempRoot.resolve = (args) => {
      seen.push(args);
      return { state: 'applied', dir: '/private/master-root', env: { CLAUDE_CODE_TMPDIR: '/private/master-root' } };
    };
    try {
      const t = fakeTmux({ alive: false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, true);
      assert.equal(t.calls[0].opts.env.CLAUDE_CODE_TMPDIR, '/private/master-root');
      assert.equal(seen.length, 1);
      assert.equal(seen[0].baseDir, store._getBasePath(), 'resolved against the relocatable store base');
    } finally {
      engineTempRoot.resolve = original;
    }
  });

  it('each launch carries a fresh launch id, the Master\'s binding for per-caller surfaces (#1626)', () => {
    const first = fakeTmux({ alive: false });
    master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: first, enginesLib: availableEngines });
    const second = fakeTmux({ alive: false });
    master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: second, enginesLib: availableEngines });
    const a = first.calls[0].opts.env.TANGLECLAW_LAUNCH_ID;
    const b = second.calls[0].opts.env.TANGLECLAW_LAUNCH_ID;
    // The same shape `lib/sessions.js` exports into project panes.
    assert.match(a, /^[A-Za-z0-9_-]{22}$/);
    assert.match(b, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(a, b, 'a relaunch must replace the binding, or a stale Master id stays honoured');
  });

  it('is idempotent — an alive session means no second launch, but CLAUDE.md still regenerates', () => {
    const t = fakeTmux({ alive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'stale hand-edit');
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
    assert.equal(r.created, false);
    assert.equal(r.error, undefined);
    assert.equal(t.calls.length, 0, 'must not create a second session');
    const md = fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8');
    assert.match(md, /Admin-PM identity/, 'identity must be regenerated on every ensure');
    assert.doesNotMatch(md, /stale hand-edit/);
  });

  describe('relaunch (#3130) — a wedged/exhausted Master needs a restart, not just a settings change', () => {
    it('is still the ordinary no-op without options.relaunch, even for a live session', () => {
      const t = fakeTmux({ alive: true });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, false);
      assert.equal(t.killCalls.length, 0, 'an ordinary ensure must never kill a live Master');
    });

    it('kills the live session then launches a fresh one when relaunch is requested', () => {
      const t = fakeTmux({ alive: true });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines, relaunch: true });
      assert.equal(r.created, true, 'a relaunch is a real launch, not the live no-op');
      assert.deepEqual(t.killCalls, [master.MASTER_TMUX_SESSION]);
      assert.equal(t.calls.length, 1, 'exactly one fresh session, after the kill');
    });

    it('is a no-op launch (not a kill) when relaunch is requested but no Master is actually running', () => {
      const t = fakeTmux({ alive: false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines, relaunch: true });
      assert.equal(r.created, true);
      assert.equal(t.killCalls.length, 0, 'nothing was running, so there is nothing to kill');
      assert.equal(t.calls.length, 1);
    });

    it('refuses the relaunch, and starts nothing, when tmux cannot confirm the kill', () => {
      const t = fakeTmux({ alive: true, killSession: () => false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines, relaunch: true });
      assert.equal(r.created, false);
      assert.match(r.error, /relaunch was refused/);
      assert.equal(r.code, 'MASTER_RELAUNCH_KILL_UNCONFIRMED');
      assert.equal(t.calls.length, 0, 'must never start a second Master over one that might still be live');
    });
  });

  it('refuses with an error when the engine binary is unavailable — and does not create tmux', () => {
    const t = fakeTmux({ alive: false });
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET,
      home,
      tmuxLib: t,
      // Resolution is pinned so this test is about DETECTION only — without it the
      // real resolver runs and the assertion depends on the host's installed CLIs.
      enginesLib: { detectEngine: () => ({ available: false }), resolveDefaultEngine: () => 'claude' }
    });
    assert.equal(r.created, false);
    assert.match(r.error, /not available/);
    assert.equal(t.calls.length, 0);
  });

  it('names the real problem when NO engine is installed, not a phantom engine id (#707)', () => {
    // The bare-machine case. Before the resolver, config's shipped 'claude'
    // default meant the master reported `Engine "claude" not available (binary
    // not found)` — pointing the operator at a config value when the machine
    // simply had no engine. The resolver returns null here; reporting
    // `Engine "null" not found` would be no better, so the guard says it plainly.
    // Injected through the same seam the caller uses for detection, so this
    // doesn't depend on which CLIs the host machine has installed.
    const noEngines = { detectEngine: () => ({ available: false }), resolveDefaultEngine: () => null };
    const t = fakeTmux({ alive: false });
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: noEngines });
    assert.equal(r.created, false);
    assert.match(r.error, /No AI engine is installed/);
    assert.doesNotMatch(r.error, /null/, 'must not leak the null through to the operator');
    assert.equal(t.calls.length, 0, 'must not create a tmux session with no engine to run');
  });

  it('refuses with an error when the configured default engine has no profile', () => {
    const config = store.config.load();
    const saved = config.defaultEngine;
    try {
      config.defaultEngine = 'ghost-engine';
      store.config.save(config);
      const t = fakeTmux({ alive: false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, false);
      assert.match(r.error, /"ghost-engine" not found/);
      assert.equal(t.calls.length, 0);
    } finally {
      config.defaultEngine = saved;
      store.config.save(config);
    }
  });

  describe('an engine profile that is not the profile asked for starts nothing (#2128, A160 R16)', () => {
    // The same identity test a project launch makes. `store.engines.get` is a
    // bare JSON.parse, so a file overwritten with `{}` or dropped in by hand
    // without its `id` comes back truthy; the Master used to start an engine
    // process from it, with that object's launch environment.
    const realGet = store.engines.get;
    // The bundled profile is read when a test runs, not when this block is
    // declared: the test store is not initialised until `before`.
    const real = () => realGet.call(store.engines, 'claude');
    let detected;
    let enginesSpy;

    beforeEach(() => {
      detected = [];
      enginesSpy = { ...availableEngines, detectEngine: (profile) => { detected.push(profile && profile.id); return { available: true }; } };
    });

    afterEach(() => { store.engines.get = realGet; });

    const UNIDENTIFIED = {
      'an empty object': () => ({}),
      'a profile with no id': () => { const { id: _dropped, ...rest } = real(); return rest; },
      'another profile\'s id': () => ({ ...real(), id: 'codex' }),
      'an id differing only in case': () => ({ ...real(), id: 'Claude' }),
      'a number for an id': () => ({ ...real(), id: 7 }),
      'a list': () => [real()],
      'a string': () => 'claude',
      'a number': () => 7
    };

    for (const [what, make] of Object.entries(UNIDENTIFIED)) {
      it(`${what}: refused with a code and a remedy; the engine is not looked for and no pane is created`, () => {
        const value = make();
        assert.equal(real().id, 'claude', 'precondition: the bundled profile is healthy');
        store.engines.get = (id) => (id === 'claude' ? value : realGet.call(store.engines, id));
        const t = fakeTmux({ alive: false });
        const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: enginesSpy });
        assert.equal(r.created, false);
        assert.equal(r.code, 'ENGINE_PROFILE_INVALID');
        assert.match(r.error, /^Engine "claude" was not started for the Admin-PM: its profile is not usable \(what the store returned /);
        assert.match(r.error, /must be a JSON object whose "id" is exactly "claude"\. Install or restore a valid profile, or repair the file, then start the Admin-PM again\. Nothing was started\.$/);
        assert.deepEqual(detected, [], 'the engine was not looked for');
        assert.equal(t.calls.length, 0, 'no pane was created');
      });
    }

    it('a profile the store does not have keeps the answer it always had', () => {
      store.engines.get = (id) => (id === 'claude' ? null : realGet.call(store.engines, id));
      const t = fakeTmux({ alive: false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: enginesSpy });
      assert.equal(r.created, false);
      assert.match(r.error, /^Engine "claude" not found$/);
      assert.equal(r.code, undefined);
      assert.equal(t.calls.length, 0);
    });

    it('control, the profile carrying its own id: the engine is looked for and the Master is launched', () => {
      const t = fakeTmux({ alive: false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: enginesSpy });
      assert.equal(r.created, true);
      assert.deepEqual(detected, ['claude']);
      assert.equal(t.calls.length, 1);
    });

    it('a Master that is already running is left alone: the early return does not depend on the profile', () => {
      store.engines.get = (id) => (id === 'claude' ? {} : realGet.call(store.engines, id));
      const t = fakeTmux({ alive: true });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: enginesSpy });
      assert.equal(r.created, false);
      assert.equal(r.error, undefined);
      assert.equal(r.code, undefined);
      assert.equal(t.calls.length, 0);
    });
  });

  it('refuses when the engine is available but has no launch command — no bare-shell master', () => {
    const sessionsLib = require('../lib/sessions');
    const original = sessionsLib._buildLaunchCommand;
    try {
      sessionsLib._buildLaunchCommand = () => undefined;
      const t = fakeTmux({ alive: false });
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, false);
      assert.match(r.error, /no launch command/);
      assert.equal(t.calls.length, 0, 'must not create a session that would run a bare shell');
    } finally {
      sessionsLib._buildLaunchCommand = original;
    }
  });

  it('surfaces tmux failures as typed errors — create-false and thrown', () => {
    const engines = availableEngines;
    const refusing = fakeTmux({ alive: false, createSession: () => false });
    const r1 = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: refusing, enginesLib: engines });
    assert.equal(r1.created, false);
    assert.match(r1.error, /Failed to create tmux session/);

    const throwing = fakeTmux({ alive: false, createSession: () => { throw new Error('boom'); } });
    const r2 = master.ensureMasterSession({ refreshFleet: NO_FLEET, home: home + '-t', tmuxLib: throwing, enginesLib: engines });
    assert.equal(r2.created, false);
    assert.match(r2.error, /tmux error: boom/);
  });

  it('server boot honors master.autoStart, and a launch that throws is never fatal', () => {
    // The boot sequence lives in `bootMaster`, which server startup calls, so
    // the setting and the catch are exercised rather than matched in source.
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(src, /master\.bootMaster\(\)/, 'server startup must run the Master boot sequence');

    let launched = 0;
    const counting = () => { launched += 1; return { created: true }; };
    const quiet = { tmuxLib: fakeTmux(), ensureMasterSession: counting };
    master.bootMaster({ ...quiet, config: { master: { autoStart: false } } });
    assert.equal(launched, 0, 'auto-start off launches nothing');
    master.bootMaster({ ...quiet, config: { master: { autoStart: true } } });
    assert.equal(launched, 1, 'auto-start on launches the Master');

    // "Never fatal" needs a real catch: ensureMasterSession types tmux/engine
    // failures into result.error but THROWS on fs faults — an uncaught throw
    // here is self-locking (autoStart is only disablable via the crashed
    // server's own API).
    const boot = master.bootMaster({
      tmuxLib: fakeTmux(),
      config: { master: { autoStart: true } },
      ensureMasterSession: () => { throw new Error('home unwritable'); }
    });
    assert.match(boot.autoStart.error, /home unwritable/, 'a throw is caught and reported');
  });

  it('never records a sessions-table row — the master is not a project session', () => {
    // Structural guard (the TB-3 no-HTTP-client pattern): the module must not
    // touch the sessions store at all — its only lib/sessions dependency is
    // the launch-command builder.
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'master.js'), 'utf8');
    assert.doesNotMatch(src, /store\.sessions/,
      'lib/master.js must never read or write the sessions table');
    assert.doesNotMatch(src, /sessions\.launchSession/,
      'the master must not go through the project launch path');
  });
});

describe('getMasterStatus', () => {
  // A home that does not exist, passed to every call below.
  //
  // Since #755 chunk 3 the payload includes a readback of the guard's ACTUAL
  // posture, which without an override reads the operator's real
  // `~/.tangleclaw/master`. Nothing here asserts those fields, so the omission
  // would not fail — it would just make this block's payload depend on whether
  // this machine has a master and what level it happens to sit at. That is the
  // "a branch that depends on a file which happens to exist on this machine"
  // trap, and it has already cost this issue one CI failure. An absent home
  // reports no guard posture at all, which is the deterministic answer.
  const NO_HOME = path.join(os.tmpdir(), 'tc-master-status-no-home-does-not-exist');

  it('#1589 — records WHY the Master pane gets no launch sequence, rather than leaving it absent', () => {
    const status = master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true }), home: NO_HOME });
    const ls = status.settings.launchSequence;

    // Stated, not absent. An absence reads the same whether the answer is "no"
    // or whether nobody ever asked, and that confusion is what Train 21 removes.
    assert.ok(ls, 'the Master pane must state its launch-sequence applicability');
    assert.equal(ls.applicable, false);
    assert.equal(typeof ls.reason, 'string');
    assert.ok(ls.reason.length > 0, 'a not-applicable verdict owes a reason');

    // The reason must be about the PANE, not the engine. Master usually resolves
    // an engine that declares launchSequence.supported: true, so an
    // engine-derived answer would say "applicable" for exactly the pane where it
    // is least true. This is the mutation that matters: re-deriving this field
    // from the resolved engine's capability flips it and this assertion catches it.
    assert.match(ls.reason, /not a project session/);
  });

  it('reports liveness straight from tmux', () => {
    assert.equal(master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true }), home: NO_HOME }).exists, true);
    assert.equal(master.getMasterStatus({ tmuxLib: fakeTmux({ alive: false }), home: NO_HOME }).exists, false);
    assert.equal(master.getMasterStatus({ tmuxLib: fakeTmux(), home: NO_HOME }).tmuxSession, 'tangleclaw-master');
  });

  it('carries the effective settings for the panel/settings UI', () => {
    // enginesLib is injected because `resolvedEngine` now comes from availability
    // resolution (#707); without it this asserts against whichever CLIs the host
    // happens to have installed, and fails on a machine with none — which is the
    // machine class the resolver exists for.
    const s = master.getMasterStatus({ tmuxLib: fakeTmux(), enginesLib: availableEngines, home: NO_HOME }).settings;
    assert.equal(s.accessLevel, 'read-only');
    assert.deepEqual(s.accessLevels, ['read-only', 'suggest', 'write']);
    // All three are selectable since #755 gave each one real enforcement in the
    // write guard. Asserted against the constant rather than a literal so this
    // stays a statement about the PAYLOAD carrying the enabled set, which is
    // what the settings UI renders from — the literal belongs in the test that
    // owns the gate ('every enabled level is one the guard actually understands').
    assert.deepEqual(s.enabledAccessLevels, master.MASTER_ENABLED_ACCESS_LEVELS);
    assert.ok(s.enabledAccessLevels.includes('write'));
    // WHEN a change binds, carried as its own fact so the settings copy stops
    // promising the structural answer on every engine (#755 chunk 2 / R-4).
    assert.equal(s.levelAppliesAt, 'next-tool-call');
    assert.equal(s.engine, null);
    assert.equal(s.resolvedEngine, 'claude');
    assert.equal(s.scope, 'all');
    assert.equal(s.autoStart, false);
    assert.equal(s.enforcement, 'structural');
  });

  it('#3541 — carries the Admin-PM seat badge\'s own model/effort pin, already resolved by _masterRuntime but never previously returned here', () => {
    const config = store.config.load();
    const saved = config.master;
    try {
      config.master = { accessLevel: 'read-only', engine: 'claude', model: 'claude-opus-5-5', effort: 'high', scope: 'all', autoStart: false };
      store.config.save(config);
      const s = master.getMasterStatus({ tmuxLib: fakeTmux(), enginesLib: availableEngines, home: NO_HOME }).settings;
      assert.equal(s.model, 'claude-opus-5-5');
      assert.equal(s.effort, 'high');
    } finally {
      config.master = saved;
      store.config.save(config);
    }
  });

  it('#3541 — an unpinned model/effort reports null (the effective engine\'s own default), never a guessed concrete value', () => {
    const config = store.config.load();
    const saved = config.master;
    try {
      config.master = { accessLevel: 'read-only', engine: 'claude', scope: 'all', autoStart: false };
      store.config.save(config);
      const s = master.getMasterStatus({ tmuxLib: fakeTmux(), enginesLib: availableEngines, home: NO_HOME }).settings;
      assert.equal(s.model, null);
      assert.equal(s.effort, null);
    } finally {
      config.master = saved;
      store.config.save(config);
    }
  });

  it('an instructional master reports that a level change waits for the next ensure (#755)', () => {
    // THE MUTATION THIS CATCHES: hardcoding 'next-tool-call'. The hint copy
    // reads this field, so a constant here would put the structural promise in
    // front of an operator whose master has no write guard at all.
    const s = master.getMasterStatus({
      tmuxLib: fakeTmux(),
      enginesLib: { resolveDefaultEngine: () => 'gemini', reconcileLaunchMode: () => 'default' },
      home: NO_HOME
    }).settings;
    assert.equal(s.enforcement, 'instructional');
    assert.equal(s.levelAppliesAt, 'next-ensure');
  });

  // A wedged tmux answers nothing, and `hasSession` flattened that into
  // `false` — so the one machine state where an operator most needs to know
  // whether the master is up was the one state that reported it as down
  // (#905). Same defect #900 removed from the fleet view and #891 from
  // `git.dirty`; this was the surface they left alone.
  it('reports the master\'s state as UNKNOWN when tmux did not answer', () => {
    // THE MUTATION THIS CATCHES: `exists: probe.live` instead of the answered
    // ternary — which is `hasSession` again, and reports a running master as
    // absent for as long as the wedge lasts.
    const status = master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true, answered: false }), home: NO_HOME });

    assert.equal(status.exists, null,
      'a liveness nobody could establish must not be reported as an absence');
    assert.deepEqual(status.incomplete, ['exists'],
      'and it has to be NAMED, or a consumer cannot tell null from a missing field');
    assert.equal(status.cause, 'read-timed-out');
  });

  it('names nothing incomplete on the healthy path, and still carries the field', () => {
    // THE MUTATION THIS CATCHES: emitting `incomplete` only on failure. A field
    // that appears only when something is wrong makes every consumer probe for
    // its existence instead of reading its value — the argument
    // `lib/sessions.js` already makes for its own wrapping payload.
    for (const alive of [true, false]) {
      const status = master.getMasterStatus({ tmuxLib: fakeTmux({ alive }), home: NO_HOME });
      assert.deepEqual(status.incomplete, [], `incomplete must be [] when alive=${alive}`);
      assert.equal(status.cause, null);
      assert.equal(status.exists, alive, 'an ANSWERED negative is still a real false');
    }
  });

  it('carries the additive Admin Fleet block (#3137), same frozen-constant shape as roleTerminology', () => {
    const status = master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true }), home: NO_HOME });
    assert.deepEqual(status.adminFleet, master.ADMIN_FLEET);
    assert.equal(status.adminFleet.name, 'Admin Fleet');
    assert.equal(status.adminFleet.lead, 'Admin-PM');
    const advisor = status.adminFleet.utilitySeats.find((s) => s.key === 'admin-advisor');
    assert.ok(advisor && advisor.wired === true, 'Admin-Advisor maps onto the real Advisor panel');
    // #3443/#3467, Architect Ruling A683-3443-3467-1: these four now have a
    // real backing mechanism (lib/admin-utility-seats.js), superseding the
    // #3440/#3458-era "honest unwired placeholder" contract this test
    // previously asserted.
    const claude = status.adminFleet.utilitySeats.find((s) => s.key === 'admin-claude');
    assert.ok(claude && claude.wired === true, 'admin-claude has a real provisioning/launch/recovery mechanism now (lib/admin-utility-seats.js)');
    const grok = status.adminFleet.utilitySeats.find((s) => s.key === 'admin-grok');
    assert.ok(grok && grok.wired === true, 'Admin-Grok (#3381) has the same real mechanism as admin-claude/codex/agy');
  });
});

describe('Admin Fleet governed Wrap & Relaunch, continuity capsule (#3137)', () => {
  let home;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-wrap-'));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  describe('captureContinuityCapsule', () => {
    it('assembles a tangleclaw-continuity/v1 capsule from the current status facts', () => {
      const capsule = master.captureContinuityCapsule({ tmuxLib: fakeTmux({ alive: true }), home, enginesLib: availableEngines });
      assert.equal(capsule.schema, master.CONTINUITY_CAPSULE_SCHEMA);
      assert.equal(capsule.schema, 'tangleclaw-continuity/v1');
      assert.match(capsule.generation, /^ADMIN-PM-WRAP-G\d+$/);
      assert.equal(capsule.single_use, true);
      assert.equal(capsule.source.role, 'Admin-PM');
      assert.equal(capsule.source.tmuxSession, master.MASTER_TMUX_SESSION);
      // Mirrors `lib/master-continuity.js#_continuityHint`'s own choice, for
      // the same reason: Master never runs the project wrap pipeline.
      assert.equal(capsule.lifecycle.transition, 'finalize-relaunch');
      assert.equal(capsule.lifecycle.wrap, 'none');
      assert.ok(capsule.continuity, 'the continuity health reading rides along');
      assert.ok(capsule.awareness, 'the awareness reading rides along');
    });

    it('two captures a tick apart get distinct generations', async () => {
      const a = master.captureContinuityCapsule({ tmuxLib: fakeTmux({ alive: true }), home, enginesLib: availableEngines });
      await new Promise((r) => setTimeout(r, 2));
      const b = master.captureContinuityCapsule({ tmuxLib: fakeTmux({ alive: true }), home, enginesLib: availableEngines });
      assert.notEqual(a.generation, b.generation);
    });
  });

  describe('wrapMasterSession', () => {
    it('persists the capsule to the well-known path, then kills and relaunches', () => {
      const t = fakeTmux({ alive: true });
      const r = master.wrapMasterSession({ tmuxLib: t, home, enginesLib: availableEngines, refreshFleet: NO_FLEET });
      assert.equal(r.wrapped, true);
      assert.equal(r.capsule.path, master.continuityCapsulePath(home));
      assert.match(r.capsule.digest, /^[0-9a-f]{64}$/);
      assert.ok(fs.existsSync(r.capsule.path), 'the capsule file must actually be on disk');
      const onDisk = JSON.parse(fs.readFileSync(r.capsule.path, 'utf8'));
      assert.equal(onDisk.generation, r.capsule.generation);
      // The digest is over the exact bytes written, so a reconciling session's
      // "hash the local capsule before trusting it" step actually checks something.
      const crypto = require('node:crypto');
      const recomputed = crypto.createHash('sha256').update(fs.readFileSync(r.capsule.path, 'utf8')).digest('hex');
      assert.equal(recomputed, r.capsule.digest);
      assert.deepEqual(t.killCalls, [master.MASTER_TMUX_SESSION]);
      assert.equal(r.relaunch.created, true, 'a real relaunch, not the live no-op');
    });

    it('still writes the capsule, and still attempts the relaunch, when nothing was running to kill', () => {
      const t = fakeTmux({ alive: false });
      const r = master.wrapMasterSession({ tmuxLib: t, home, enginesLib: availableEngines, refreshFleet: NO_FLEET });
      assert.equal(r.wrapped, true);
      assert.ok(fs.existsSync(r.capsule.path));
      assert.equal(t.killCalls.length, 0, 'nothing was running, so there is nothing to kill');
      assert.equal(r.relaunch.created, true);
    });

    it('surfaces the relaunch failure but keeps the already-written capsule info', () => {
      const t = fakeTmux({ alive: true, killSession: () => false });
      const r = master.wrapMasterSession({ tmuxLib: t, home, enginesLib: availableEngines, refreshFleet: NO_FLEET });
      assert.equal(r.wrapped, true, 'the capsule write is independent of whether the relaunch half later fails');
      assert.ok(fs.existsSync(r.capsule.path));
      assert.equal(r.relaunch.created, false);
      assert.equal(r.relaunch.code, 'MASTER_RELAUNCH_KILL_UNCONFIRMED');
    });
  });
});

// ── R-15 (#755 chunk 3): the guard's posture is read BACK, so a degraded
// boundary stops being invisible ──
//
// Chunk 2's review found that every surface reported the level out of config
// and called it `structural` without ever asking the guard. Two ways that lies:
// the guard falls back to read-only when it cannot read its posture, and a
// master at `write` can delete the hook outright — after which `structural` is
// what the UI says and nothing is what enforces.
//
// Fixtures are built by the REAL caller (`applyMasterAccessLevel`), not by
// hand-writing the two files. A hand-built fixture would encode this test's
// belief about what the writer produces, and #755's recurring failure has been
// exactly a fix and a test sharing a premise.
describe('_looksEditedFrom — is this rule an EDIT of a superseded baseline?', () => {
  // The detector that decides whether to tell the operator their Hard rule may
  // now contradict the access level. It replaced a `startsWith(was.slice(0, 60))`
  // prefix match, which missed the likeliest edit of all: rewording the OPENING
  // of the sentence.
  //
  // Consequence of either error is one log line, so a rough word-bag threshold is
  // the right tool rather than a diff — but "cheap" is not "untested", and this
  // was the one function in its commit with no guard.
  const WAS = 'Read-only. Use only GET endpoints and never mutate any project you do not own.';

  it('matches an edit that reworded the OPENING — the case the prefix match missed', () => {
    // THE MUTATION THIS CATCHES: reverting to `startsWith(was.slice(0, 60))`,
    // which is green for a trailing edit and blind to this one.
    assert.equal(
      master._looksEditedFrom('Mostly read-only. Use only GET endpoints and never mutate any project you do not own.', WAS),
      true);
  });

  it('matches an edit to the tail, which the prefix match already caught', () => {
    assert.equal(
      master._looksEditedFrom(WAS + ' Ask me before anything else.', WAS), true);
  });

  it('does NOT match an unrelated operator rule', () => {
    // The other direction, and the one that would make the notice noise: a rule
    // sharing a handful of common words must not read as an edit.
    //
    // THE MUTATION THIS CATCHES: dropping the threshold toward zero, which makes
    // every rule an "edit" and puts the notice in front of everyone.
    for (const other of [
      'Always use the project group scope when summarising status.',
      'Never start a session on a project you do not own.',
      ''
    ]) {
      assert.equal(master._looksEditedFrom(other, WAS), false, `must not match: ${other}`);
    }
  });

  it('an empty superseded text matches nothing, rather than everything', () => {
    // A zero-length original makes `kept / original.length` a divide-by-zero that
    // evaluates NaN — and `NaN >= 0.66` is false, so it happens to be safe. Pinned
    // because "happens to be safe" is not a property, and the guard clause that
    // makes it deliberate is the thing under test.
    assert.equal(master._looksEditedFrom('anything at all', ''), false);
  });
});

describe('#968 a level change reaches the Master\'s own instructions', () => {
  const STRUCTURAL_968 = { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' };
  const homes968 = [];
  const mk = () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-968-'));
    homes968.push(h);
    return h;
  };
  after(() => { for (const h of homes968) fs.rmSync(h, { recursive: true, force: true }); });

  /** @param {string} home @returns {string} The identity's access-level section. */
  const levelSection = (home) => {
    const md = fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8');
    const at = md.indexOf('## Your current access level');
    assert.notEqual(at, -1, 'the identity must carry an access-level section at all');
    return md.slice(at, at + 400);
  };

  it('rewrites CLAUDE.md, not only the level file and the guard', () => {
    // THE BUG, and the mutation that must go red: reverting this path to write
    // the level file and the guardrails without refreshing the identity. Every
    // other assertion in this suite stayed green while it shipped, because they
    // all read the level file or the guard — the two artifacts that WERE being
    // written. The Master reads a third one.
    const home = mk();
    master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL_968 });
    assert.match(levelSection(home), /\*\*read-only\*\*/, 'precondition');

    master.applyMasterAccessLevel('write', { home, enginesLib: STRUCTURAL_968 });
    const after = levelSection(home);
    assert.match(after, /\*\*write\*\*/,
      'the identity must state the level the operator just chose');
    assert.doesNotMatch(after, /\*\*read-only\*\*/,
      'and must not still assert the old one — the Master reads this and refuses itself');
  });

  it('still writes the level file and the guard it delegated away', () => {
    // The delegation must not LOSE what the partial path did. Asserted because
    // "one refresher instead of two" is only an improvement if the one does
    // everything the two did.
    const home = mk();
    master.applyMasterAccessLevel('write', { home, enginesLib: STRUCTURAL_968 });
    assert.equal(fs.readFileSync(master.masterAccessLevelPath(home), 'utf8').trim(), 'write');
    assert.equal(fs.existsSync(master.masterGuardScriptPath(home)), true);
    assert.equal(master.readMasterGuardPosture('write', 'structural', { home }).guardDegraded, false,
      'and the three artifacts must agree afterwards');
  });

  it('REVOKING write puts read-only back in the identity — the direction #968 was reported from', () => {
    // Granting was asserted; revoking was not, and revoking is the direction that
    // matters most: a Master left believing it may write, after the operator took
    // that away, is the failure with teeth. It is also the exact blind spot this
    // issue was reported from, one step along.
    //
    // THE MUTATION THIS CATCHES: refreshing the identity only when the level
    // rises — which passes every grant test in this file.
    const home = mk();
    master.applyMasterAccessLevel('write', { home, enginesLib: STRUCTURAL_968 });
    assert.match(levelSection(home), /\*\*write\*\*/, 'precondition');

    master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL_968 });
    const after = levelSection(home);
    assert.match(after, /\*\*read-only\*\*/);
    assert.doesNotMatch(after, /\*\*write\*\*/,
      'a revoked master must not go on being told it may write');
    assert.equal(fs.readFileSync(master.masterAccessLevelPath(home), 'utf8').trim(), 'read-only',
      'and the guard must agree with the identity');
  });

  it('the identity follows the level ARGUMENT, not whatever config happens to say', () => {
    // The change path saves config and then passes the level it saved, so the
    // two agree in production. Passing it explicitly means they cannot disagree
    // even for the width of a write — and this pins that the argument is what
    // renders, since the test store's config says read-only throughout.
    //
    // THE MUTATION THIS CATCHES: dropping the `accessLevel` override so the
    // refresher falls back to config, which would silently re-introduce the bug
    // for any caller whose config write has not landed yet.
    const home = mk();
    master.applyMasterAccessLevel('suggest', { home, enginesLib: STRUCTURAL_968 });
    assert.match(levelSection(home), /\*\*suggest\*\*/);
  });

  it('an instructional master gets the identity refresh too — it is the whole boundary there', () => {
    // On a non-Claude master the prose IS the enforcement, so a stale identity
    // is not a cosmetic problem, it is the boundary being wrong.
    const home = mk();
    master.applyMasterAccessLevel('write', {
      home, config: configWithMasterEngine('gemini'),
      enginesLib: { resolveDefaultEngine: () => 'gemini', reconcileLaunchMode: () => 'default' }
    });
    assert.match(levelSection(home), /\*\*write\*\*/);
    assert.equal(fs.existsSync(master.masterGuardScriptPath(home)), false,
      'and it still gets no guard it never had');
  });
});

describe('killMasterSession — the remedy #968 makes load-bearing', () => {
  /** @param {object} probe - What the stubbed probe reports. */
  const stub = (probe, killed = true) => {
    const calls = [];
    return {
      lib: {
        probeSession: () => probe,
        killSession: (n) => { calls.push(n); return killed; }
      },
      calls
    };
  };

  it('kills a live session', () => {
    const { lib, calls } = stub({ live: true, answered: true, cause: null });
    const r = master.killMasterSession({ tmuxLib: lib });
    assert.equal(r.killed, true);
    assert.equal(r.wasRunning, true);
    assert.deepEqual(calls, ['tangleclaw-master'], 'and kills the RESERVED session, not another');
  });

  it('an absent Master is SUCCESS, not an error', () => {
    // The operator's intent is "not running", and it already is. Reporting that
    // as a failure would make the honest case look broken.
    //
    // THE MUTATION THIS CATCHES: returning an error for the absent case, which
    // is the reflex reading of "nothing to kill".
    const { lib, calls } = stub({ live: false, answered: true, cause: null });
    const r = master.killMasterSession({ tmuxLib: lib });
    assert.equal(r.error, undefined, 'not an error');
    assert.equal(r.killed, false, 'but honest that THIS call did not do the killing');
    assert.equal(r.wasRunning, false);
    assert.deepEqual(calls, [], 'and it must not ask tmux to kill something absent');
  });

  it('a kill tmux would not CONFIRM is refused, even though the session was live', () => {
    // The gap three reviewers found independently. `killMasterSession` keeps the
    // three-state discipline and then calls `tmux.killSession`, whose first line
    // re-asks with the TWO-state `hasSession` — which answers "not there" both
    // for a session that ended and for a tmux that stopped answering. So the
    // wedge arrives one call later, and reporting it as success prints "Master
    // stopped" about a Master most likely still running.
    //
    // `wasRunning` stays true because that part WAS established; only the kill is
    // unconfirmed. This is also what gives `killed` a reader.
    //
    // THE MUTATION THIS CATCHES: returning `{ killed, wasRunning: true }` from
    // the tmux result directly, which is what shipped and which every other kill
    // test allows — none of them passes `killed = false`.
    const { lib } = stub({ live: true, answered: true, cause: null }, false);
    const r = master.killMasterSession({ tmuxLib: lib });
    assert.equal(r.killed, false);
    assert.equal(r.wasRunning, true, 'liveness WAS established; only the kill was not');
    assert.ok(r.error, 'and it must not read as a successful kill');
    assert.equal(r.cause, 'kill-unconfirmed');
  });

  it('refuses when tmux did not answer — an unconfirmed kill is not a kill', () => {
    // `hasSession` flattens a wedged tmux into "not there", and this install
    // reaches that wedge (#94/#144/#380). Built on it, the route would report
    // "already stopped" during exactly the condition where the Master is most
    // likely still running.
    //
    // THE MUTATION THIS CATCHES: using hasSession, or folding `!answered` into
    // the absent branch — both of which make this case silently claim success.
    const { lib, calls } = stub({ live: false, answered: false, cause: 'read-timed-out' });
    const r = master.killMasterSession({ tmuxLib: lib });
    assert.ok(r.error, 'it must refuse rather than claim a kill it cannot confirm');
    assert.deepEqual(r.incomplete, ['exists'],
      'named in the same vocabulary ensure uses, so one client branch covers both');
    assert.equal(r.killed, false);
    assert.deepEqual(calls, [], 'and nothing was killed');
  });
});

describe('masterIdentityPath — resolves the engine\'s actual config filename (#1085)', () => {
  const homes = [];
  afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
  const mk = () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-identity-path-')); homes.push(h); return h; };

  it('defaults to CLAUDE.md, unchanged, when no engineId is given', () => {
    const home = mk();
    assert.equal(master.masterIdentityPath(home), path.join(home, 'CLAUDE.md'));
  });

  it('resolves a non-claude engine to ITS configured filename, not CLAUDE.md', () => {
    const home = mk();
    const expected = engines.configFilenameOf(engines.resolveProfile('codex'));
    assert.ok(expected, 'precondition: the codex profile must declare a config filename for this test to mean anything');
    assert.notEqual(expected, 'CLAUDE.md');
    assert.equal(master.masterIdentityPath(home, 'codex'), path.join(home, expected));
  });

  it('falls back to CLAUDE.md for an unrecognized engine id, rather than throwing or guessing a path', () => {
    const home = mk();
    assert.equal(master.masterIdentityPath(home, 'not-a-real-engine'), path.join(home, 'CLAUDE.md'));
  });

  it('refreshMasterIdentity writes a non-claude engine\'s identity to ITS resolved path, serialized for that engine\'s ACTUAL carrier format, not raw Markdown', () => {
    // Architect Ruling A487-W1D-R2 (#1085 PRR-B REVISE): resolving the right
    // FILENAME is not the same as resolving the right FORMAT. codex's
    // configFormat.syntax is 'yaml' — this must parse as the YAML block
    // literal `_generateCodexYaml` already uses, not raw Markdown bytes.
    const home = mk();
    master.refreshMasterIdentity({
      home,
      enginesLib: { resolveDefaultEngine: () => 'codex', reconcileLaunchMode: () => 'default' }
    });
    const expectedFilename = engines.configFilenameOf(engines.resolveProfile('codex'));
    const expectedPath = path.join(home, expectedFilename);
    assert.ok(fs.existsSync(expectedPath), 'the identity must land at the resolved path');
    assert.ok(!fs.existsSync(path.join(home, 'CLAUDE.md')), 'and NOT at the hardcoded CLAUDE.md');
    const content = fs.readFileSync(expectedPath, 'utf8');
    const lines = content.split('\n');
    assert.equal(lines[0], 'instructions: |', 'must be the same YAML block-literal shape _generateCodexYaml uses');
    // Every body line is indented exactly 2 spaces (or blank) — de-indenting
    // recovers the real Markdown `buildMasterClaudeMd` rendered, proving the
    // wrap is a lossless round trip, not just a header string appearing
    // somewhere in the bytes.
    const body = lines.slice(1, -1); // drop the key line and the trailing ''
    for (const line of body) assert.ok(line === '' || line.startsWith('  '), `not 2-space indented: ${JSON.stringify(line)}`);
    const recovered = body.map((l) => (l ? l.slice(2) : l)).join('\n');
    assert.match(recovered, new RegExp(`# ${expectedFilename.replace('.', '\\.')} — TangleClaw Admin-PM`));
  });

  it('refreshMasterIdentity for Aider comments every line — Aider\'s config has no instructions field', () => {
    const home = mk();
    master.refreshMasterIdentity({
      home,
      enginesLib: { resolveDefaultEngine: () => 'aider', reconcileLaunchMode: () => 'default' }
    });
    const expectedFilename = engines.configFilenameOf(engines.resolveProfile('aider'));
    const content = fs.readFileSync(path.join(home, expectedFilename), 'utf8');
    const lines = content.split('\n');
    for (const line of lines) assert.ok(line === '#' || line.startsWith('# '), `not commented: ${JSON.stringify(line)}`);
    const recovered = lines.map((l) => (l === '#' ? '' : l.slice(2))).join('\n');
    assert.match(recovered, new RegExp(`# ${expectedFilename.replace('.', '\\.')} — TangleClaw Admin-PM`));
  });
});

describe('serializeMasterIdentity — the Master\'s Markdown identity, in the writing engine\'s real carrier format (#1085, Ruling A487-W1D-R2)', () => {
  const MD = '# CLAUDE.md — TangleClaw Project Master\n\nYou are the Master.\n\n- a rule';

  it('codex-yaml: wraps under a 2-space-indented YAML block literal', () => {
    const out = master.serializeMasterIdentity(MD, 'codex-yaml');
    const lines = out.split('\n');
    assert.equal(lines[0], 'instructions: |');
    const body = lines.slice(1, -1);
    for (const line of body) assert.ok(line === '' || line.startsWith('  '));
    assert.equal(body.map((l) => (l ? l.slice(2) : l)).join('\n'), MD, 'must round-trip losslessly');
  });

  it('aider-conf: comments every line, blank lines become a bare #', () => {
    const out = master.serializeMasterIdentity(MD, 'aider-conf');
    const lines = out.split('\n');
    for (const line of lines) assert.ok(line === '#' || line.startsWith('# '));
    assert.equal(lines.map((l) => (l === '#' ? '' : l.slice(2))).join('\n'), MD, 'must round-trip losslessly');
  });

  it('claude-md: passed through byte-identical', () => {
    assert.equal(master.serializeMasterIdentity(MD, 'claude-md'), MD);
  });

  it('an unrecognized or missing generator falls back to raw Markdown, not a guessed transform', () => {
    assert.equal(master.serializeMasterIdentity(MD, 'not-a-real-generator'), MD);
    assert.equal(master.serializeMasterIdentity(MD, null), MD);
    assert.equal(master.serializeMasterIdentity(MD, undefined), MD);
  });
});

describe('readMasterIdentityFreshness — has the RUNNING Master read this? (#968)', () => {
  const homes = [];
  const mk = () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fresh-'));
    homes.push(h);
    return h;
  };
  after(() => { for (const h of homes) fs.rmSync(h, { recursive: true, force: true }); });

  /** @param {object} answer - What the stubbed tmux reports. */
  const tmuxAt = (answer) => ({ sessionCreatedAt: () => answer, probeSession: () => ({ live: true, answered: true, cause: null }) });

  /** Write an identity whose mtime is `offsetSec` from now. */
  const identityAt = (home, offsetSec) => {
    const f = master.masterIdentityPath(home);
    fs.writeFileSync(f, '# identity');
    const when = new Date(Date.now() + offsetSec * 1000);
    fs.utimesSync(f, when, when);
    return Math.floor(when.getTime() / 1000);
  };

  it('an identity written AFTER the session started has reached nobody', () => {
    // The reported bug's shape: the file is right and the running Master is
    // acting on what it read at launch.
    //
    // THE MUTATION THIS CATCHES: comparing the other way round, which reports
    // every freshly-restarted Master as stale and every stale one as fine.
    const home = mk();
    const written = identityAt(home, 0);
    const p = master.readMasterIdentityFreshness({
      home, tmuxLib: tmuxAt({ createdAt: written - 3600, answered: true, cause: null })
    });
    assert.equal(p.identityStale, true);
    assert.ok(p.identityWrittenAt, 'and it names WHEN, or the operator cannot judge how far behind');
  });

  it('an identity the session already read is not stale', () => {
    const home = mk();
    const written = identityAt(home, -3600);
    const p = master.readMasterIdentityFreshness({
      home, tmuxLib: tmuxAt({ createdAt: written + 60, answered: true, cause: null })
    });
    assert.equal(p.identityStale, false);
  });

  it('tmux not answering is UNKNOWN, never "fine"', () => {
    // The #905 discipline: a caller that renders "all good" from a read that
    // never happened writes a fact nobody has.
    //
    // THE MUTATION THIS CATCHES: folding the unanswered case into `false`, which
    // is the tidier two-state version and silently reassures during exactly the
    // tmux wedge this install hits (#94/#144/#380).
    const home = mk();
    identityAt(home, 0);
    const p = master.readMasterIdentityFreshness({
      home, tmuxLib: tmuxAt({ createdAt: null, answered: false, cause: 'read-timed-out' })
    });
    assert.equal(p.identityStale, null);
    assert.ok(p.identityWrittenAt, 'the timestamp is still known even when the comparison is not');
  });

  it('an unparseable answer is UNKNOWN, not "no session"', () => {
    // tmux answered, but with nothing usable. Folding that into "there is no
    // session" would report a live Master as never stale — same consequence as
    // the timeout (the comparison could not be made), different cause.
    //
    // THE MUTATION THIS CATCHES: keying only on `answered`, which leaves `cause`
    // with no consumer at all — a field nothing reads is its own smell.
    const home = mk();
    identityAt(home, 0);
    const p = master.readMasterIdentityFreshness({
      home, tmuxLib: tmuxAt({ createdAt: null, answered: true, cause: 'unparseable' })
    });
    assert.equal(p.identityStale, null);
  });

  it('a failure AFTER the level lands is flagged as level-applied, wherever it happens', () => {
    // The route branches on `err.levelApplied` to choose between "nothing
    // changed" and "the new level is in force but the refresh did not finish".
    // Moving the level write to the top of the refresh made everything below it
    // capable of throwing with the level already on disk — and the flag was set
    // in ONE place, the guard write, so a failure in seeding or the identity
    // write reported the reassuring sentence about a guard that was already
    // permitting writes.
    //
    // Injected at the identity write, which is squarely in the middle of the
    // reordered region — not at the guard write, where the old flag already sat
    // and which would pass either way.
    //
    // THE MUTATION THIS CATCHES: narrowing the try back to the guard write.
    const home = mk();
    fs.mkdirSync(path.join(home, 'CLAUDE.md'), { recursive: true });
    let caught = null;
    try {
      master.refreshMasterIdentity({
        home,
        accessLevel: 'write',
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'precondition: the identity write must actually fail');
    assert.equal(fs.readFileSync(master.masterAccessLevelPath(home), 'utf8').trim(), 'write',
      'precondition: the level landed before the failure — that is what makes the flag necessary');
    assert.equal(caught.levelApplied, true,
      'the caller must be told the level IS in force, not that nothing changed');
  });

  it('an identity rewritten with IDENTICAL content does not become stale', () => {
    // The defect the review caught, and the one that would have made this whole
    // feature a permanent nag: `refreshMasterIdentity` runs on every ensure —
    // which both surfaces fire on drawer open, and which runs at boot — so an
    // unconditional write bumped the mtime past the session start every time.
    // The bar would have read "NOT IN EFFECT … Restart it to apply" forever, on
    // a perfectly healthy Master. `buildMasterClaudeMd` is deterministic, so the
    // mtime is load-bearing and not touching it is part of the contract.
    //
    // THE MUTATION THIS CATCHES: reverting to an unconditional writeFileSync.
    const home = mk();
    master.refreshMasterIdentity({ home, enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' } });
    const first = fs.statSync(master.masterIdentityPath(home)).mtimeMs;
    // Push the recorded mtime back so an unconditional rewrite is detectable
    // without sleeping for a filesystem tick.
    const past = new Date(first - 60000);
    fs.utimesSync(master.masterIdentityPath(home), past, past);

    master.refreshMasterIdentity({ home, enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' } });
    // Compared with a tolerance rather than exactly, because an exact comparison
    // scores the host's clock plumbing instead of the contract. `utimesSync`
    // hands the kernel a float of SECONDS, and a millisecond value that is not
    // representable in that float comes back off by a fraction: ext4 stored
    // 1787039343102 and returned 1787039343101.999, so CI went red on Linux
    // while macOS — where the same 2000-value probe drifts on none of them —
    // stayed green. The code under test never ran differently.
    //
    // The tolerance costs the assertion nothing. The mutation it exists to catch
    // is an unconditional `writeFileSync`, which sets the mtime to NOW — 60s
    // from `past` by construction above. Sub-millisecond and sixty seconds are
    // not close together, so the guard still fails the moment the write returns.
    const rewritten = fs.statSync(master.masterIdentityPath(home)).mtimeMs;
    assert.ok(Math.abs(rewritten - past.getTime()) < 2,
      `an ensure that changes nothing must not touch the identity mtime (got ${rewritten}, expected ~${past.getTime()})`);
  });

  it('a read that failed on a LIVE session is unknown, not "no such session"', () => {
    // `probeSession` confirmed the session is live, then the timestamp read
    // failed without timing out. The bare negative shape (`answered: true`,
    // `createdAt: null`) means "no such session" everywhere else, and reading it
    // that way here would report a live Master as never stale — a report
    // reassuring from a read that did not happen.
    //
    // THE MUTATION THIS CATCHES: dropping `read-failed` from the unknown set, or
    // having tmux return a bare null for that case.
    const home = mk();
    identityAt(home, 0);
    const p = master.readMasterIdentityFreshness({
      home, tmuxLib: tmuxAt({ createdAt: null, answered: true, cause: 'read-failed' })
    });
    assert.equal(p.identityStale, null);
  });

  it('a stat failure that is NOT "absent" reports unknown, not "nothing is stale"', () => {
    // Changed behavior that shipped without a test: only ENOENT means nothing
    // has been generated. EACCES, EIO or ENOTDIR mean the identity may well
    // exist and could not be read, and answering "nothing is stale" there is a
    // report reassuring from a read that never happened.
    //
    // Driven with ENOTDIR because it is portable and needs no permission games:
    // a home whose parent component is a regular FILE.
    //
    // THE MUTATION THIS CATCHES: collapsing the branch back to a bare `return
    // none`, which leaves every existing stat test green — the only other one
    // exercises the ENOENT arm.
    const notADir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-enotdir-'));
    homes.push(notADir);
    const asFile = path.join(notADir, 'afile');
    fs.writeFileSync(asFile, 'not a directory');
    const p = master.readMasterIdentityFreshness({
      home: path.join(asFile, 'home'),
      tmuxLib: tmuxAt({ createdAt: 1, answered: true, cause: null })
    });
    assert.equal(p.identityStale, null,
      'an unreadable identity is unknown; only an ABSENT one is "nothing is stale"');
    assert.equal(p.identityWrittenAt, null,
      'and it must not report a write time it could not read');
  });

  it('no running Master, and no identity at all, are both "nothing is stale"', () => {
    // Nothing is running to hold a stale belief, and an operator who has never
    // opened the Master must not meet a warning about it.
    const home = mk();
    identityAt(home, 0);
    assert.equal(master.readMasterIdentityFreshness({
      home, tmuxLib: tmuxAt({ createdAt: null, answered: true, cause: null })
    }).identityStale, false, 'answered, no session');

    const bare = mk();
    assert.equal(master.readMasterIdentityFreshness({
      home: bare, tmuxLib: tmuxAt({ createdAt: 1, answered: true, cause: null })
    }).identityStale, false, 'no identity on disk');
  });

  it('getMasterStatus probes tmux ONCE, not once per question', () => {
    // The freshness read guards session existence itself, so without reusing the
    // caller's probe a single status read spawned three tmux subprocesses where
    // it used to spawn one — on an install whose recurring failure mode is PTY
    // exhaustion (#94/#144/#380), and on a page that polls this route.
    //
    // THE MUTATION THIS CATCHES: dropping `options.probe` so `sessionCreatedAt`
    // probes again. Nothing else in the suite counts spawns, so that regression
    // is otherwise invisible.
    const home = mk();
    identityAt(home, 0);
    // Asserts the probe is HANDED OVER, which is the half this module owns.
    // Counting real spawns is not available from here: `sessionCreatedAt` calls
    // tmux.js's module-local `probeSession`, so any stub that could count it is
    // also a stub of the function under test — the fixture would not reach the
    // subject. `test/tmux.test.js` owns the other half.
    let passedProbe;
    let probes = 0;
    const counting = Object.assign(fakeTmux({ alive: true }), {
      probeSession: () => { probes++; return { live: true, answered: true, cause: null }; },
      sessionCreatedAt: (name, opts) => {
        passedProbe = opts && opts.probe;
        return { createdAt: 1, answered: true, cause: null };
      }
    });
    master.getMasterStatus({
      home, tmuxLib: counting,
      enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
    });
    assert.equal(probes, 1, `the status read itself must probe once, not ${probes} times`);
    assert.ok(passedProbe && passedProbe.answered,
      'and it must hand that probe on, or the freshness read spawns another tmux');
  });

  describe('readMasterTokenState — does the RUNNING Master have the current API token? (#3978)', () => {
    const REPLACED = '2026-12-24T12:00:00.500Z';
    const second = Math.floor(Date.parse(REPLACED) / 1000);
    const held = { accessLevel: 'write', apiTokenEnabled: true, apiToken: 'tc_master_x', apiTokenReplacedAt: REPLACED };
    const started = (createdAt, more) => () => ({ createdAt, answered: true, cause: null, ...more });

    it('compares when the session started with when the token was replaced', () => {
      const stale = (sessionStart) => master.readMasterTokenState({ master: held }, sessionStart).apiTokenStale;
      assert.equal(stale(started(second - 3600)), true);
      assert.equal(stale(started(second)), true, 'the same second is not known to be later, and a restart settles it');
      assert.equal(stale(started(second + 1)), false);
      assert.equal(stale(started(null)), false, 'nothing is running');
      assert.equal(stale(started(null, { answered: false, cause: 'read-timed-out' })), null);
      assert.equal(stale(started(null, { cause: 'read-failed' })), null);
      assert.equal(stale(started(null, { cause: 'unparseable' })), null);
    });

    it('asks nothing of tmux where a restart would not hand the Master a new token', () => {
      const asked = () => assert.fail('tmux was asked');
      for (const [why, change] of Object.entries({
        'never replaced': { apiTokenReplacedAt: undefined },
        'no write access': { accessLevel: 'read-only' },
        'switched off': { apiTokenEnabled: false },
        'no token': { apiToken: undefined }
      })) {
        assert.equal(master.readMasterTokenState({ master: { ...held, ...change } }, asked).apiTokenStale, false, why);
      }
      assert.deepEqual(master.readMasterTokenState({}, asked),
        { apiTokenReplaceable: false, apiTokenReplacedAt: null, apiTokenStale: false });
    });

    it('is part of the status, without the token, for one question about the start time', () => {
      const home = mk();
      identityAt(home, 0);
      let asked = 0;
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        sessionCreatedAt: () => { asked += 1; return { createdAt: second - 3600, answered: true, cause: null }; }
      });
      const load = store.config.load;
      store.config.load = () => ({ ...load(), master: held });
      try {
        const status = master.getMasterStatus({ home, tmuxLib, enginesLib: availableEngines });
        assert.equal(status.settings.apiTokenReplaceable, true);
        assert.equal(status.settings.apiTokenReplacedAt, REPLACED);
        assert.equal(status.settings.apiTokenStale, true);
        assert.equal(status.settings.identityStale, true, 'the other check that needs the start time ran too');
        assert.equal(asked, 1);
        assert.equal(JSON.stringify(status).includes(held.apiToken), false);
      } finally {
        store.config.load = load;
      }
    });
  });

  describe('#2120 continuity auto-measure', () => {
    it('measures a paneBuffer estimate from the live pane when no reading was supplied', () => {
      const home = mk();
      const captured = [];
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        capturePane: (name, opts) => { captured.push({ name, opts }); return { lines: ['x'.repeat(100)], alternateScreen: false }; }
      });
      const s = master.getMasterStatus({
        home, tmuxLib,
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(captured.length, 1, 'must capture the pane exactly once');
      assert.deepEqual(captured[0], { name: 'tangleclaw-master', opts: { full: true } });
      assert.equal(s.continuity.source, 'estimated');
      assert.ok(Number.isFinite(s.continuity.remainingPercent));
    });

    it('does not capture the pane when a usable reading was already supplied', () => {
      const home = mk();
      let captured = false;
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        capturePane: () => { captured = true; return { lines: [], alternateScreen: false }; }
      });
      const s = master.getMasterStatus({
        home, tmuxLib, continuityReading: { remainingPercent: 42 },
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(captured, false, 'a supplied reading must not be overridden by a measurement');
      assert.equal(s.continuity.source, 'reported');
      assert.equal(s.continuity.remainingPercent, 42);
    });

    it('does not capture the pane when the Master is not live', () => {
      const home = mk();
      let captured = false;
      const tmuxLib = Object.assign(fakeTmux({ alive: false }), {
        capturePane: () => { captured = true; return { lines: [], alternateScreen: false }; }
      });
      const s = master.getMasterStatus({
        home, tmuxLib,
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(captured, false, 'nothing is there to read');
      assert.equal(s.continuity.status, 'unmeasured');
    });

    it('honors an explicit paneBufferCapacityBytes override', () => {
      const home = mk();
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        capturePane: () => ({ lines: ['x'.repeat(50)], alternateScreen: false })
      });
      const s = master.getMasterStatus({
        home, tmuxLib, paneBufferCapacityBytes: 100,
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(s.continuity.source, 'estimated');
      // 50 used of a 100-byte capacity override is 50% remaining, not the
      // ~100% the real 256KiB default would have reported for the same pane.
      assert.equal(s.continuity.remainingPercent, 50);
    });

    it('ignores a non-positive or non-finite capacity override, falling back to the default', () => {
      const home = mk();
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        capturePane: () => ({ lines: ['x'.repeat(50)], alternateScreen: false })
      });
      for (const bad of [0, -1, NaN, 'not-a-number']) {
        const s = master.getMasterStatus({
          home, tmuxLib, paneBufferCapacityBytes: bad,
          enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
        });
        assert.equal(s.continuity.source, 'estimated', `bad override ${bad} must not break measurement`);
      }
    });

    it('does not capture the pane when the tmux lib does not model capturePane at all', () => {
      // Every existing fixture built from plain `fakeTmux(...)` falls here —
      // the regression this guards is capturing unconditionally and crashing
      // every test in this file that does not stub the new method.
      const home = mk();
      const s = master.getMasterStatus({
        home, tmuxLib: fakeTmux({ alive: true }),
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(s.continuity.status, 'unmeasured');
    });

    it('falls back to unmeasured honestly when the capture itself throws', () => {
      const home = mk();
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        capturePane: () => { throw new Error('no such session'); }
      });
      const s = master.getMasterStatus({
        home, tmuxLib,
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(s.continuity.status, 'unmeasured', 'a failed read must not be reported as a measured status');
    });

    it('falls back to unmeasured, not a false 100%, when capturePane reports its own failure as empty lines', () => {
      // PRR-A finding (PR #2795): lib/tmux.js#capturePane catches its own
      // exec errors internally and returns {lines: [], alternateScreen:
      // false} WITHOUT throwing — the try/catch above never sees this case.
      // usedBytes from an empty capture would read as 0, which
      // _deriveRemainingPercent reports as 100% remaining (status: 'ok') —
      // a read that saw nothing must not be reported as "measured, and
      // everything is fine".
      const home = mk();
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        capturePane: () => ({ lines: [], alternateScreen: false })
      });
      const s = master.getMasterStatus({
        home, tmuxLib,
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(s.continuity.status, 'unmeasured',
        'an empty capture must not be reported as a measured 100%-remaining status');
    });

    it('falls back to unmeasured when the pane captured only blank lines', () => {
      const home = mk();
      const tmuxLib = Object.assign(fakeTmux({ alive: true }), {
        capturePane: () => ({ lines: [''], alternateScreen: false })
      });
      const s = master.getMasterStatus({
        home, tmuxLib,
        enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' }
      });
      assert.equal(s.continuity.status, 'unmeasured');
    });
  });

  it('getMasterStatus carries it, so a surface can render it', () => {
    // THE MUTATION THIS CATCHES: computing the freshness and not spreading it
    // into settings — every unit test above stays green while the only consumer
    // that matters receives nothing.
    const home = mk();
    const written = identityAt(home, 0);
    const s = master.getMasterStatus({
      home,
      enginesLib: { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' },
      tmuxLib: Object.assign(fakeTmux({ alive: true }), {
        sessionCreatedAt: () => ({ createdAt: written - 60, answered: true, cause: null })
      })
    }).settings;
    assert.equal(s.identityStale, true);
    assert.ok(s.identityWrittenAt);
  });
});

describe('readMasterGuardPosture — a degraded guard is visible (#755 chunk 3, R-15)', () => {
  const STRUCTURAL = { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' };
  const INSTRUCTIONAL = { resolveDefaultEngine: () => 'gemini', reconcileLaunchMode: () => 'default' };
  const homes = [];

  /**
   * A master home provisioned the way the product provisions one.
   * @param {string} level - Access level to apply.
   * @param {object} enginesLib - Engine resolver stub deciding the enforcement tier.
   * @returns {string} The home path.
   */
  function provision(level, enginesLib) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-r15-'));
    homes.push(home);
    // The config names the engine the stub answers, so this is a Master ON that
    // engine and not resolution falling back to it.
    const result = master.applyMasterAccessLevel(level, {
      home, enginesLib, config: configWithMasterEngine(enginesLib.resolveDefaultEngine())
    });
    assert.equal(result.applied, true,
      'the fixture must actually be provisioned, or every assertion below measures an empty directory');
    return home;
  }

  after(() => {
    for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
  });

  it('an instructional master raises no alarm — it was never meant to have a guard', () => {
    // THE MUTATION THIS CATCHES: dropping the `enforcement !== 'structural'`
    // early return. Every non-Claude master would then permanently report
    // "guard missing", because a guard is exactly what an instructional master
    // does not have — an alarm that is always on is an alarm nobody reads.
    const home = provision('write', INSTRUCTIONAL);
    assert.equal(fs.existsSync(master.masterGuardScriptPath(home)), false,
      'precondition: an instructional master genuinely has no guard script');

    const p = master.readMasterGuardPosture('write', 'instructional', { home });
    assert.equal(p.guardDegraded, false);
    assert.equal(p.guardDegradedCode, null);
    assert.equal(p.guardLevel, null, 'there is no guard to report a level for');
  });

  it('a master that has never been opened raises no alarm', () => {
    // THE MUTATION THIS CATCHES: dropping the home-exists check, which would
    // show a degraded boundary to every operator who has not opened the Master
    // yet — a scary badge about a subsystem that does not exist.
    const home = path.join(os.tmpdir(), 'tc-r15-never-opened-does-not-exist');
    assert.equal(fs.existsSync(home), false, 'precondition: the home must be absent');

    const p = master.readMasterGuardPosture('read-only', 'structural', { home });
    assert.equal(p.guardDegraded, false);
    assert.equal(p.guardLevel, null);
  });

  it('a healthy structural master reports the level the guard will actually apply', () => {
    for (const level of ['read-only', 'suggest', 'write']) {
      const home = provision(level, STRUCTURAL);
      const p = master.readMasterGuardPosture(level, 'structural', { home });
      assert.equal(p.guardDegraded, false, `${level} is provisioned and consistent`);
      assert.equal(p.guardDegradedReason, null);
      assert.equal(p.guardLevel, level,
        'the reported level must come from DISK, not be echoed back from the argument');
    }
  });

  it('a deleted guard script is reported — the write tier can remove its own hook', () => {
    // The threat in its own words: at `write` the guard permits edits to every
    // path including its own hook file, and under the bypassPermissions launch
    // mode the `rm` is not confirmed either. Before this, deleting it changed
    // nothing any surface said.
    //
    // THE MUTATION THIS CATCHES: returning the healthy shape when the script is
    // absent — which is what the code did before this chunk, silently, on the
    // one state where the boundary has stopped existing altogether.
    const home = provision('write', STRUCTURAL);
    fs.rmSync(master.masterGuardScriptPath(home));

    const p = master.readMasterGuardPosture('write', 'structural', { home });
    assert.equal(p.guardDegraded, true);
    assert.equal(p.guardDegradedCode, 'guard-missing');
    assert.match(p.guardDegradedReason, /Admin-PM's writes/);
    assert.equal(p.guardLevel, null, 'a guard that is gone enforces no level at all');
    assert.match(p.guardDegradedReason, /not there|nothing is bounding/i,
      'the reason has to say the boundary is absent, not merely that something differs');
  });

  it('the missing-guard check is NOT keyed on the guard file — it is keyed on enforcement', () => {
    // Chunk 2 shipped a bound keyed on `existsSync(guard-writes.js)`, the exact
    // artifact the threat removes, so deleting the guard made the check conclude
    // there was nothing to check. This pins the inversion: with BOTH artifacts
    // gone, the answer is still "degraded", never "clean".
    //
    // THE MUTATION THIS CATCHES: an early `if (!guardPresent) return none;`
    // guard-clause "optimisation", which reads as skipping irrelevant work and
    // is a silent all-clear on a master with no boundary at all.
    const home = provision('write', STRUCTURAL);
    fs.rmSync(master.masterGuardScriptPath(home));
    fs.rmSync(master.masterAccessLevelPath(home));

    const p = master.readMasterGuardPosture('write', 'structural', { home });
    assert.equal(p.guardDegraded, true,
      'removing every artifact the check reads must not be a way to pass the check');
    assert.equal(p.guardDegradedCode, 'guard-missing',
      'and the WORSE of the two findings is the one reported');
  });

  it('a guard that exists but is no longer WIRED is reported', () => {
    // Presence was the whole of this check when it shipped, and presence is the
    // weakest of the three ways the boundary goes away. Claude Code only invokes
    // the script because `.claude/settings.json` registers it as a PreToolUse
    // matcher — remove that and every artifact is still on disk while nothing
    // runs. At the `write` tier the master can make exactly this edit, and under
    // bypassPermissions it is not confirmed.
    //
    // THE MUTATION THIS CATCHES: checking only `existsSync(guardPath)`, which is
    // what this function did before the review, and which is green here.
    const home = provision('write', STRUCTURAL);
    assert.equal(fs.existsSync(master.masterGuardScriptPath(home)), true,
      'precondition: the script itself must still be there, or this measures guard-missing');
    fs.rmSync(master.masterGuardSettingsPath(home));

    const p = master.readMasterGuardPosture('write', 'structural', { home });
    assert.equal(p.guardDegraded, true);
    assert.equal(p.guardDegradedCode, 'guard-unwired');
    assert.match(p.guardDegradedReason, /Admin-PM's writes/);
    assert.equal(p.guardLevel, null, 'a hook that never runs enforces no level');
  });

  it('a settings file that parses but registers something else is also unwired', () => {
    // The failure that a bare existence check cannot see. Every restrictive
    // reading here is deliberate: absent, unreadable, unparseable, wrong shape,
    // matcher removed — all answer "not wired", because this feeds a degradation
    // report and the restrictive direction is raising the alarm.
    //
    // THE MUTATION THIS CATCHES: `_masterGuardIsWired` returning true on a parse
    // failure or an unexpected shape — the "assume wired unless proven otherwise"
    // reading, which is this issue's recurring fail-open.
    const cases = [
      ['empty object', '{}'],
      ['not JSON at all', 'not json {{{'],
      ['PreToolUse present but empty', '{"hooks":{"PreToolUse":[]}}'],
      ['a hook for a different script', '{"hooks":{"PreToolUse":[{"matcher":"Edit","hooks":[{"type":"command","command":"node other.js"}]}]}}'],
      ['PreToolUse is not an array', '{"hooks":{"PreToolUse":{"matcher":"Edit"}}}']
    ];
    for (const [name, body] of cases) {
      const home = provision('write', STRUCTURAL);
      fs.writeFileSync(master.masterGuardSettingsPath(home), body);
      const p = master.readMasterGuardPosture('write', 'structural', { home });
      assert.equal(p.guardDegradedCode, 'guard-unwired', `${name}: must read as unwired`);
    }
  });

  it('a guard whose SOURCE has been altered is reported', () => {
    // Blanking the script is the cheap tamper: it stays present, stays wired,
    // and decides nothing. Byte-comparing against what this version generates
    // catches that and every other edit.
    //
    // THE MUTATION THIS CATCHES: comparing only length, or only that the file is
    // non-empty — a one-line `process.exit(0)` passes both and permits every
    // write, because the harness fails OPEN when a hook emits no decision.
    for (const [name, body] of [['blanked', ''], ['replaced with a no-op', 'process.exit(0);\n']]) {
      const home = provision('write', STRUCTURAL);
      fs.writeFileSync(master.masterGuardScriptPath(home), body);
      const p = master.readMasterGuardPosture('write', 'structural', { home });
      assert.equal(p.guardDegraded, true, `${name}: must be flagged`);
      assert.equal(p.guardDegradedCode, 'guard-tampered', `${name}: code`);
    }
  });

  it('an unreadable or unrecognized level file reports read-only — what the guard will do', () => {
    // Three shapes of the same failure, each of which makes the generated
    // guard's own `readLevel()` fall back to read-only. The report has to model
    // the guard's behaviour, not the file's bytes: the operator needs to know
    // what will happen, and "the file says <garbage>" does not tell them.
    //
    // THE MUTATION THIS CATCHES: reporting `guardLevel: token` (the raw value)
    // or the configured level. Either one tells an operator whose master is
    // silently refusing every write that the level is what they set.
    const cases = [
      ['deleted', (h) => fs.rmSync(master.masterAccessLevelPath(h))],
      ['garbage', (h) => fs.writeFileSync(master.masterAccessLevelPath(h), 'WRITE-ish\n')],
      ['empty', (h) => fs.writeFileSync(master.masterAccessLevelPath(h), '   \n')],
      ['a directory', (h) => {
        fs.rmSync(master.masterAccessLevelPath(h));
        fs.mkdirSync(master.masterAccessLevelPath(h));
      }]
    ];
    for (const [name, corrupt] of cases) {
      const home = provision('write', STRUCTURAL);
      corrupt(home);
      const p = master.readMasterGuardPosture('write', 'structural', { home });
      assert.equal(p.guardDegraded, true, `${name}: must be flagged`);
      assert.equal(p.guardDegradedCode, 'level-unreadable', `${name}: code`);
      assert.equal(p.guardLevel, 'read-only',
        `${name}: the guard falls back to read-only, so that is what is in force`);
    }
  });

  it('a level on disk that disagrees with config is reported, and says WHICH WAY', () => {
    // The two directions are different problems and a single "they differ"
    // sentence leaves the operator to work out which: a guard permitting MORE
    // than configured is a boundary that is not holding; permitting LESS is a
    // master that will not do its job.
    //
    // THE MUTATION THIS CATCHES: comparing with `>=`/`<=`, or emitting one
    // fixed sentence for both directions — the security-relevant case then
    // reads exactly like the merely-annoying one.
    const permissive = provision('write', STRUCTURAL);
    const pMore = master.readMasterGuardPosture('read-only', 'structural', { home: permissive });
    assert.equal(pMore.guardDegraded, true);
    assert.equal(pMore.guardDegradedCode, 'level-mismatch');
    assert.equal(pMore.guardLevel, 'write', 'what is in force is what is on disk');
    assert.match(pMore.guardDegradedReason, /permitting MORE/);

    const restrictive = provision('read-only', STRUCTURAL);
    const pLess = master.readMasterGuardPosture('write', 'structural', { home: restrictive });
    assert.equal(pLess.guardDegraded, true);
    assert.equal(pLess.guardDegradedCode, 'level-mismatch');
    assert.equal(pLess.guardLevel, 'read-only');
    assert.match(pLess.guardDegradedReason, /permitting LESS/);
  });

  it('getMasterStatus carries the readback, so a surface can render it', () => {
    // R-15's actual complaint: `getMasterStatus` was listed in chunk 1's own
    // consumer table as the cross-check and was never built. This is that.
    //
    // THE MUTATION THIS CATCHES: computing the posture and not spreading it into
    // `settings` — every unit test above would stay green while the only
    // consumer that matters received nothing.
    const home = provision('write', STRUCTURAL);
    fs.rmSync(master.masterGuardScriptPath(home));

    const s = master.getMasterStatus({
      tmuxLib: fakeTmux(), enginesLib: STRUCTURAL, home
    }).settings;
    assert.equal(s.enforcement, 'structural');
    assert.equal(s.guardDegraded, true);
    assert.equal(s.guardDegradedCode, 'guard-missing');
    assert.ok(s.guardDegradedReason, 'the surface needs a sentence to show, not just a flag');
  });

  it('getMasterStatus reads the guard from the home it REPORTS, not the live one', () => {
    // Route tests reached the operator's real `~/.tangleclaw/master` twice
    // during this issue. `home` is resolved once and used for both the reported
    // path and the readback, so the payload cannot half-describe a fixture and
    // half-describe the real master.
    //
    // THE MUTATION THIS CATCHES: calling `masterHome()` again inside the
    // readback instead of threading the resolved `home` — the fields would then
    // describe whatever master this machine happens to have, which passes on a
    // developer box and fails on CI (or vice versa).
    const home = provision('suggest', STRUCTURAL);
    const status = master.getMasterStatus({ tmuxLib: fakeTmux(), enginesLib: STRUCTURAL, home });
    assert.equal(status.home, home);
    assert.equal(status.settings.guardLevel, 'suggest',
      'the readback must follow the overridden home');
  });
});

describe('ensureMasterSession refuses to start a second master over one it cannot see', () => {
  it('declines, and does not create a session, when tmux did not answer', () => {
    // THE MUTATION THIS CATCHES: keeping `t.hasSession(...)` as the guard.
    // False then means BOTH "not running" and "tmux is wedged", and this caller
    // acts on false by starting one — so a wedge aimed a `tmux new-session` at
    // a master that was already running. `lib/sessions.js` refuses on the same
    // grounds for project sessions; this is that rule on the master's path.
    const t = fakeTmux({ alive: true, answered: false });
    const home = path.join(tmpDir, 'master-wedge');

    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });

    assert.equal(r.created, false);
    assert.match(r.error, /could not determine/i,
      'the refusal must say what it could not establish, not report a failed start');
    assert.equal(t.calls.length, 0,
      'and it must not have tried — a created session here is a SECOND master over a live one');
    // THE MUTATION THIS CATCHES: returning only a message. The route maps this
    // field to its own error code, and without it the panel falls back to the
    // generic failure code and paints the master DOWN — a definite claim about
    // the exact thing this refusal says could not be established.
    assert.deepEqual(r.incomplete, ['exists'],
      'the refusal has to be machine-distinguishable from a failed start, not just worded differently');
    assert.equal(r.cause, 'read-timed-out');
  });

  it('routes an unestablished liveness to its own error code, not the generic failure', () => {
    // The mapping is one line in server.js and it is the seam between "the
    // server knows this is an unknown" and "the panel renders it as one".
    // Structural pin: the route is not unit-launchable, and the repo pins boot
    // and route wiring this way elsewhere.
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(src, /MASTER_LIVENESS_UNKNOWN/,
      'the distinct code must exist, or the client cannot branch on it');
    assert.match(src, /\(result\.incomplete \|\| \[\]\)\.includes\('exists'\)/,
      'and it must be selected from the refusal\'s own field rather than by matching its wording');
  });

  it('still starts one when tmux answered that nothing is running', () => {
    // The other half, keeping the refusal from becoming a blanket "never start":
    // an answered negative is a real negative, and the master must still launch.
    const t = fakeTmux({ alive: false, answered: true });
    const home = path.join(tmpDir, 'master-answered-absent');

    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: t, enginesLib: availableEngines });

    assert.equal(r.error, undefined, 'an answered absence is not an error');
    assert.equal(t.calls.length, 1, 'it has to actually start the master');
  });
});

/** Remove every master rule row (store-level delete has no confirm gate). */
function clearMasterRules() {
  for (const rule of store.sessionRules.list({ kind: 'master' })) {
    store.sessionRules.delete(rule.id);
  }
}

describe('masterSettings normalization', () => {
  it('applies defaults for a missing/partial master block (shallow-merge safety)', () => {
    assert.deepEqual(master.masterSettings({}), {
      accessLevel: 'read-only', engine: null, launchMode: 'default', launchModeEngine: null,
      scope: 'all', autoStart: false,
      medusaEnabled: false, medusaWake: false,
      // #3441 added Admin-PM's own model/effort pin, same defaulting reasoning.
      model: null, effort: null,
      suppressNonActionableWakes: true
    });
    const partial = master.masterSettings({ master: { autoStart: true } });
    assert.equal(partial.autoStart, true);
    assert.equal(partial.suppressNonActionableWakes, true);
    assert.equal(store.DEFAULT_CONFIG.master.suppressNonActionableWakes, partial.suppressNonActionableWakes);
    assert.equal(master.masterSettings({ master: { suppressNonActionableWakes: false } }).suppressNonActionableWakes, false);
    assert.equal(partial.accessLevel, 'read-only');
    assert.equal(partial.engine, null);
    // #756: a hand-edited partial block must not surface launchMode as
    // undefined — `_buildLaunchCommand` would then receive it and the Master
    // would launch under whatever that coerces to.
    assert.equal(partial.launchMode, 'default');
  });

  it('rejects out-of-enum access levels back to read-only', () => {
    assert.equal(master.masterSettings({ master: { accessLevel: 'god-mode' } }).accessLevel, 'read-only');
  });
});

describe('master Hard rules — seeding, fail-safe, restore', () => {
  beforeEach(clearMasterRules);

  it('seeds the shipped baseline once, idempotently, as system rows', () => {
    assert.equal(master.seedBaselineMasterRules(), master.MASTER_BASELINE_RULES.length);
    assert.equal(master.seedBaselineMasterRules(), 0, 'second call must not duplicate');
    const rules = store.sessionRules.list({ kind: 'master' });
    assert.equal(rules.length, master.MASTER_BASELINE_RULES.length);
    for (const rule of rules) {
      assert.equal(rule.createdBy, 'system');
      assert.equal(rule.projectId, null);
    }
  });

  it('does not re-seed after the operator deleted individual rules (their choice sticks)', () => {
    master.seedBaselineMasterRules();
    const rules = store.sessionRules.list({ kind: 'master' });
    store.sessionRules.delete(rules[0].id);
    assert.equal(master.seedBaselineMasterRules(), 0);
    assert.equal(store.sessionRules.list({ kind: 'master' }).length, rules.length - 1);
  });

  it('restoreDefaultMasterRules replaces custom rules with the baseline, preserving history', () => {
    master.seedBaselineMasterRules();
    const custom = store.sessionRules.create({ content: 'my custom boundary', kind: 'master' });
    const restored = master.restoreDefaultMasterRules();
    assert.equal(restored.length, master.MASTER_BASELINE_RULES.length);
    assert.ok(restored.every((r) => r.createdBy === 'system'));
    assert.ok(!restored.some((r) => r.content === 'my custom boundary'));
    // History outlives the deleted rule (audit) — the delete op is recorded.
    const history = store.sessionRules.listVersions(custom.id);
    assert.ok(history.length >= 2);
    assert.equal(history[0].op, 'delete');
  });

  it('buildMasterClaudeMd renders live rules, and falls back to the baseline at zero enabled rules', () => {
    const withRules = master.buildMasterClaudeMd({ serverPort: 3101 }, {
      // Store rows always carry their id; the Master names each rule by it (#2029).
      rules: [{ id: 21, content: 'Custom rule one.' }, { id: 22, content: 'Custom rule two.' }]
    });
    assert.match(withRules, /- Rule #21 — Custom rule one\./);
    assert.match(withRules, /- Rule #22 — Custom rule two\./);
    assert.doesNotMatch(withRules, /Use only GET endpoints/, 'custom rules REPLACE the baseline');

    // Zero enabled rules → the boundary cannot be emptied: baseline renders.
    const failSafe = master.buildMasterClaudeMd({ serverPort: 3101 }, { rules: [] });
    assert.match(failSafe, /Use only GET endpoints/);
    assert.match(failSafe, /Do not edit files outside this directory/);
  });
});

describe('superseded baseline rules reach installs that already seeded (#755 chunk 2)', () => {
  const OLD = '**Never edit files outside this directory.** Your home is your only writable'
    + ' surface, and durable notes belong under `memory/`. You have no project'
    + ' working tree by design — do not go looking for one.';

  beforeEach(() => clearMasterRules());

  it('upgrades an UNEDITED superseded row, so an existing install stops contradicting itself', () => {
    // Seeding only ever runs on an empty table, so without this every install
    // that ever opened the Master would keep "Never edit files outside this
    // directory" while the same generated CLAUDE.md says "you may create and
    // edit files anywhere" at `write`. On a non-Claude master that contradiction
    // IS the boundary.
    store.sessionRules.create({
      content: OLD, kind: 'master', createdBy: 'system', criticGate: 'not-required'
    });
    master.seedBaselineMasterRules();

    const rules = store.sessionRules.list({ kind: 'master' }).map((r) => r.content);
    assert.ok(!rules.includes(OLD), 'the superseded text must be gone');
    assert.ok(rules.some((c) => c.includes('unless your access level allows it')),
      'and replaced by the shipped one');
  });

  it('leaves an operator-EDITED row alone — their text is theirs', () => {
    const mine = OLD + ' And one more thing I added myself.';
    store.sessionRules.create({
      content: mine, kind: 'master', createdBy: 'operator', criticGate: 'not-required'
    });
    master.seedBaselineMasterRules();

    const rules = store.sessionRules.list({ kind: 'master' }).map((r) => r.content);
    assert.ok(rules.includes(mine), 'an edited row must survive verbatim');
  });

  it('keeps the migration history — provenance outlives the rewrite', () => {
    const created = store.sessionRules.create({
      content: OLD, kind: 'master', createdBy: 'system', criticGate: 'not-required'
    });
    master.seedBaselineMasterRules();
    const versions = store.sessionRules.listVersions(created.id);
    assert.ok(versions.length >= 1, 'the rewrite must be recorded, not silent');
    assert.ok(versions.some((v) => (v.changeReason || '').includes('#755')));
  });

  it('does not re-seed when rows already exist', () => {
    store.sessionRules.create({
      content: 'Just one rule.', kind: 'master', createdBy: 'operator', criticGate: 'not-required'
    });
    assert.equal(master.seedBaselineMasterRules(), 0);
    assert.equal(store.sessionRules.list({ kind: 'master' }).length, 1);
  });
});

describe('the identity states the access level (#755 chunk 2)', () => {
  const STRUCT = { serverPort: 3101, master: { engine: 'claude' } };

  /** Identity rendered at an explicit level/enforcement pair. */
  function idAt(level, enforcement) {
    return master.buildMasterClaudeMd(STRUCT, { accessLevel: level, enforcement });
  }

  it('says what the master may write, differently at each tier', () => {
    const ro = idAt('read-only', 'structural');
    assert.match(ro, /## Your current access level/);
    assert.match(ro, /\*\*read-only\*\* — structurally enforced/);
    assert.match(ro, /may \*\*not\*\* create or edit files outside `memory\/`/);

    const sg = idAt('suggest', 'structural');
    assert.match(sg, /\*\*suggest\*\* — structurally enforced/);
    assert.match(sg, /stops for/);
    assert.match(sg, /confirm or decline in this terminal/);
    // The tier is useless if the master treats the confirmation as an obstacle.
    assert.match(sg, /Do not treat a refusal as an error to work around/);

    const wr = idAt('write', 'structural');
    assert.match(wr, /\*\*write\*\* — structurally enforced/);
    assert.match(wr, /without asking first/);
    assert.match(wr, /revocable/);

    // Each tier must say something DIFFERENT — a section that renders the same
    // prose at every level would pass a "contains the level" assertion while
    // telling the master nothing.
    assert.notEqual(ro, sg);
    assert.notEqual(sg, wr);
    assert.notEqual(ro, wr);
  });

  it('never claims a write it cannot make: read-only prose has no permissive sentence', () => {
    const ro = idAt('read-only', 'structural');
    assert.doesNotMatch(ro, /without asking first/);
    assert.doesNotMatch(ro, /You may create and edit files anywhere/);
  });

  it('an unknown level degrades to the read-only statement, not to silence', () => {
    // Matches the guard: anything unrecognized is read-only. Silence here would
    // be the failure — an identity with no access-level section at all reads as
    // "unbounded" to a master that has no other source for the answer.
    const junk = idAt('root', 'structural');
    assert.match(junk, /## Your current access level/);
    assert.match(junk, /could not be determined, so you are read-only/);
    assert.match(junk, /may not/);
  });

  it('tells an instructional master that nothing mechanically stops it', () => {
    // On four of five engines this prose IS the boundary. Claiming structural
    // enforcement there would be the silently-false capability the honest-
    // degradation rule exists to prevent.
    const inst = idAt('write', 'instructional');
    assert.match(inst, /instructional only/);
    assert.match(inst, /no write guard/);
    assert.match(inst, /only because you honor it/);
    assert.doesNotMatch(inst, /very next tool call/);

    const struct = idAt('write', 'structural');
    assert.match(struct, /very next tool call/);
    assert.doesNotMatch(struct, /only because you honor it/);
  });

  it('names the shell gap to the master, and names it differently per tier', () => {
    // The guard's matcher is Edit|Write|NotebookEdit, so a shell redirect is not
    // covered. That gap is the one a well-meaning agent walks straight through,
    // so the identity has to say it — and say it in a form that is TRUE at the
    // tier. Rendering one sentence at both tiers produced "the guard covers the
    // file-editing tools" two lines above "there is no write guard".
    const struct = idAt('read-only', 'structural');
    assert.match(struct, /shell commands are not hooked/);
    assert.match(struct, /working around the boundary, not around a bug/);
    assert.doesNotMatch(struct, /no write guard at all/);

    const inst = idAt('read-only', 'instructional');
    assert.match(inst, /no write guard at all/);
    assert.match(inst, /not for shell commands/);
    assert.doesNotMatch(inst, /shell commands are not hooked/,
      'the structural phrasing implies a guard exists, which is false here');
  });

  it('resolves the level from config when the caller did not pass one', () => {
    // THE MUTATION THIS CATCHES: defaulting to 'read-only' here. That is the
    // safe-LOOKING choice and the wrong one — it would render "you are
    // read-only" into the identity of a master the operator set to `write`,
    // disagreeing with the guard, and on an instructional engine that prose is
    // the only boundary there is.
    const cfg = store.config.load();
    const previous = cfg.master;
    store.config.save({ ...cfg, master: { ...(cfg.master || {}), accessLevel: 'write' } });
    try {
      const md = master.buildMasterClaudeMd(store.config.load());
      assert.match(md, /\*\*write\*\*/);
      assert.doesNotMatch(md, /\*\*read-only\*\* —/);
    } finally {
      store.config.save({ ...store.config.load(), master: previous });
    }
  });

  it('the API boundary stays unconditional at every tier — #755 grants files, never the API', () => {
    for (const level of master.MASTER_ACCESS_LEVELS) {
      const md = idAt(level, 'structural');
      assert.match(md, /Use only GET endpoints/, `${level}: the API rule must survive`);
      assert.match(md, /you use read-only/, `${level}: the role prose must keep the API half`);
    }
  });

  it('a level change does not touch the operator\'s edited rules', () => {
    // The rules are the operator's text, versioned and restorable; the level is
    // generated. Rewriting rules to track a setting would either destroy an edit
    // or leave it contradicting the live posture.
    const edited = [{ id: 31, content: 'My own rule, do not rewrite me.' }];
    const before = master.buildMasterClaudeMd(STRUCT, { rules: edited, accessLevel: 'read-only', enforcement: 'structural' });
    const after = master.buildMasterClaudeMd(STRUCT, { rules: edited, accessLevel: 'write', enforcement: 'structural' });
    for (const md of [before, after]) {
      assert.match(md, /- Rule #31 — My own rule, do not rewrite me\./);
      assert.doesNotMatch(md, /Do not edit files outside this directory/,
        'custom rules REPLACE the baseline, at every level');
    }
    assert.notEqual(before, after, 'but the generated level section still moved');
  });
});

describe('buildMasterClaudeMd — scope and memory sections', () => {
  it('renders the all-projects scope by default, with the fallback warning when present', () => {
    const md = master.buildMasterClaudeMd({ serverPort: 3101 });
    assert.match(md, /## Scope/);
    assert.match(md, /All projects on this TangleClaw instance are in scope\./);
    const warned = master.buildMasterClaudeMd({ serverPort: 3101 }, {
      scope: { kind: 'all', warning: 'The configured scope group no longer exists; scope fell back to all projects.' }
    });
    assert.match(warned, /scope fell back to all projects/);
  });

  it('renders group scope with the member project list and the honest not-a-boundary line', () => {
    const md = master.buildMasterClaudeMd({ serverPort: 3101 }, {
      scope: { kind: 'group', groupName: 'backend', projects: [{ name: 'api-server' }, { name: 'worker' }] }
    });
    assert.match(md, /scoped to the \*\*backend\*\* project group/);
    assert.match(md, /- api-server/);
    assert.match(md, /- worker/);
    assert.match(md, /not a security boundary/);
  });

  it('describes the memory carve-out: TC-refreshed vs master-maintained files', () => {
    const md = master.buildMasterClaudeMd({ serverPort: 3101 });
    assert.match(md, /## Memory/);
    assert.match(md, /memory\/FLEET\.md/);
    assert.match(md, /memory\/CHANGELOG\.md/);
    assert.match(md, /never edit them/);
  });
});

describe('_resolveScope', () => {
  it('falls back to all-projects (with warning) when the configured group is gone', () => {
    const resolved = master._resolveScope({ type: 'group', groupId: 'no-such-group' });
    assert.equal(resolved.kind, 'all');
    assert.match(resolved.warning, /no longer exists/);
  });

  it('resolves a real group to its name and member projects', () => {
    const p = store.projects.create({ name: 'scope-proj', path: '/tmp/scope-proj' });
    const g = store.projectGroups.create({ name: 'scope-group' });
    store.projectGroups.addMember(g.id, p.id);
    const resolved = master._resolveScope({ type: 'group', groupId: g.id });
    assert.equal(resolved.kind, 'group');
    assert.equal(resolved.groupName, 'scope-group');
    assert.deepEqual(resolved.projects.map((x) => x.name), ['scope-proj']);
  });
});

describe('master memory scaffold', () => {
  it('refreshes TC-maintained files and seeds master-maintained files exactly once', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-mem-'));
    try {
      master._refreshMasterMemory(home);
      const memDir = path.join(home, 'memory');
      for (const f of ['FLEET.md', 'HOWTO.md', 'MEMORY.md', 'CHANGELOG.md', 'NOTES.md']) {
        assert.ok(fs.existsSync(path.join(memDir, f)), `${f} must exist`);
      }
      // Master-maintained files survive a second refresh untouched…
      fs.writeFileSync(path.join(memDir, 'NOTES.md'), 'master wrote this');
      fs.writeFileSync(path.join(memDir, 'CHANGELOG.md'), 'activity entry');
      // …while TC-maintained files are overwritten (hand-edits are futile).
      fs.writeFileSync(path.join(memDir, 'FLEET.md'), 'stale hand-edit');
      master._refreshMasterMemory(home);
      assert.equal(fs.readFileSync(path.join(memDir, 'NOTES.md'), 'utf8'), 'master wrote this');
      assert.equal(fs.readFileSync(path.join(memDir, 'CHANGELOG.md'), 'utf8'), 'activity entry');
      assert.match(fs.readFileSync(path.join(memDir, 'FLEET.md'), 'utf8'), /Generated by TangleClaw/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('lists registered projects (including archived, labeled) in the fleet map', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-fleet-'));
    try {
      const p = store.projects.create({ name: 'fleet-proj', path: '/tmp/fleet-proj', engine: 'claude' });
      store.projects.archive(p.id);
      master._refreshMasterMemory(home);
      const fleet = fs.readFileSync(path.join(home, 'memory', 'FLEET.md'), 'utf8');
      assert.match(fleet, /\*\*fleet-proj\*\*/);
      assert.match(fleet, /ARCHIVED/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('read-only guardrails (structural enforcement)', () => {
  const { spawnSync } = require('node:child_process');

  /** Run the generated guard script with a tool-input payload; returns
   *  { denied, reason } parsed from its stdout contract. */
  function runGuard(home, payload) {
    const script = path.join(home, '.claude', 'hooks', 'guard-writes.js');
    const res = spawnSync(process.execPath, [script], {
      input: typeof payload === 'string' ? payload : JSON.stringify(payload),
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, `guard must always exit 0 (got ${res.status}: ${res.stderr})`);
    // No stdout is the fall-through case: the guard declined to decide, so the
    // harness's own permission rules apply. `decision: null` names that, rather
    // than letting it read as an allow the guard actually issued.
    if (!res.stdout) return { denied: false, decision: null };
    const out = JSON.parse(res.stdout);
    return {
      denied: out.hookSpecificOutput.permissionDecision === 'deny',
      decision: out.hookSpecificOutput.permissionDecision,
      reason: out.hookSpecificOutput.permissionDecisionReason
    };
  }

  it('writes settings.json (memory allow rules + PreToolUse matcher) and the guard script', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-guard-'));
    try {
      master._writeMasterGuardrails(home);
      const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
      assert.deepEqual(settings.permissions.allow, ['Edit(./memory/**)', 'Write(./memory/**)']);
      assert.equal(settings.hooks.PreToolUse[0].matcher, 'Edit|Write|NotebookEdit');
      assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /guard-writes\.js/);
      assert.ok(fs.existsSync(path.join(home, '.claude', 'hooks', 'guard-writes.js')));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('the guard allows writes inside memory/ and hard-denies everywhere else — including .claude/ itself', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-guard-'));
    try {
      master._writeMasterGuardrails(home);
      assert.equal(runGuard(home, { tool_input: { file_path: path.join(home, 'memory', 'NOTES.md') } }).denied, false);
      assert.equal(runGuard(home, { tool_input: { file_path: 'memory/nested/deep.md' } }).denied, false, 'relative paths resolve against the home');
      assert.equal(runGuard(home, { tool_input: { file_path: path.join(home, 'CLAUDE.md') } }).denied, true);
      assert.equal(runGuard(home, { tool_input: { file_path: '/etc/hosts' } }).denied, true);
      // The guard protects its own config — the master cannot edit away its guardrails.
      assert.equal(runGuard(home, { tool_input: { file_path: path.join(home, '.claude', 'settings.json') } }).denied, true);
      // Escape attempts via .. resolve outside and deny.
      assert.equal(runGuard(home, { tool_input: { file_path: 'memory/../CLAUDE.md' } }).denied, true);
      // A sibling like memory-evil/ must not prefix-match the carve-out.
      assert.equal(runGuard(home, { tool_input: { file_path: path.join(home, 'memory-evil', 'x.md') } }).denied, true);
      // NotebookEdit carries notebook_path.
      assert.equal(runGuard(home, { tool_input: { notebook_path: path.join(home, 'memory', 'n.ipynb') } }).denied, false);
      assert.equal(runGuard(home, { tool_input: { notebook_path: path.join(home, 'n.ipynb') } }).denied, true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('the guard denies by default on malformed or pathless input (harness fails open on crashes — the guard must not crash)', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-guard-'));
    try {
      master._writeMasterGuardrails(home);
      assert.equal(runGuard(home, 'not json at all').denied, true);
      assert.equal(runGuard(home, { tool_input: {} }).denied, true);
      assert.equal(runGuard(home, {}).denied, true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('access level — the guard reads it per invocation (#755)', () => {
  const { spawnSync } = require('node:child_process');

  /** Run the generated guard and report which of the three PreToolUse outcomes
   *  it chose: 'deny' | 'ask' | 'allow', or null for fall-through (no stdout). */
  function guardDecision(home, payload) {
    const script = path.join(home, '.claude', 'hooks', 'guard-writes.js');
    const res = spawnSync(process.execPath, [script], {
      input: typeof payload === 'string' ? payload : JSON.stringify(payload),
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, `guard must always exit 0 (got ${res.status}: ${res.stderr})`);
    if (!res.stdout) return null;
    return JSON.parse(res.stdout).hookSpecificOutput.permissionDecision;
  }

  /** Engine resolvers pinned per test, so enforcement is decided by the CASE and
   *  not by which CLIs the host happens to have installed. Without this, the
   *  guard-restoration tests read the machine's real config and go red anywhere
   *  `claude` is not the resolved default — CI included — for an environment
   *  reason rather than a code one. */
  const STRUCTURAL = { resolveDefaultEngine: () => 'claude', reconcileLaunchMode: () => 'default' };
  const INSTRUCTIONAL = { resolveDefaultEngine: () => 'gemini', reconcileLaunchMode: () => 'default' };

  /** A master home with guardrails written and `level` in place. Pass `null` to
   *  leave no level file at all. */
  function homeAt(level) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-level-'));
    master._writeMasterGuardrails(home);
    if (level !== null) master.writeMasterAccessLevel(home, level);
    return home;
  }

  const OUTSIDE = '/etc/hosts';

  it('the generated guard is syntactically valid JavaScript', () => {
    // The guard is built inside a template literal, so a stray backtick in one of
    // its comments silently ends the string — which is a syntax error in
    // lib/master.js, not in the guard, and it takes the whole module down at
    // require time. This names that failure directly instead of leaving it to be
    // inferred from every other test in the file failing at once.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-syn-'));
    try {
      const script = path.join(home, 'guard.js');
      fs.writeFileSync(script, master.buildMasterGuardScript(home));
      const res = spawnSync(process.execPath, ['--check', script], { encoding: 'utf8' });
      assert.equal(res.status, 0, `generated guard does not parse:\n${res.stderr}`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('stores the level beside memory/, never inside it — a level file the master could edit is one it could raise', () => {
    const home = '/tmp/tc-master-x';
    const levelFile = master.masterAccessLevelPath(home);
    assert.equal(path.dirname(levelFile), home, 'level file lives at the home root');
    const memoryDir = path.join(home, 'memory') + path.sep;
    assert.ok(!levelFile.startsWith(memoryDir),
      `the level file must not sit inside the master's own write carve-out (got ${levelFile})`);
  });

  it('read-only denies outside memory/ and falls through inside it', () => {
    const home = homeAt('read-only');
    try {
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(home, 'memory', 'N.md') } }), null);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('suggest asks outside memory/ — the confirmation IS the tier — and falls through inside it', () => {
    const home = homeAt('suggest');
    try {
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'ask');
      assert.equal(guardDecision(home, { tool_input: { notebook_path: OUTSIDE } }), 'ask');
      // Inside the carve-out there is nothing to confirm — it was already the
      // master's own writable surface at every tier.
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(home, 'memory', 'N.md') } }), null);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('suggest never merely ASKS about the guard\'s own controls — that would be a one-click escalation', () => {
    // A tier whose point is per-action approval must not let one approval hand
    // over every future action: confirming an edit to .access-level grants
    // permanent write, and confirming one to the hook removes the boundary.
    const home = homeAt('suggest');
    try {
      for (const target of [
        master.masterAccessLevelPath(home),
        path.join(home, '.claude', 'settings.json'),
        path.join(home, '.claude', 'hooks', 'guard-writes.js')
      ]) {
        assert.equal(guardDecision(home, { tool_input: { file_path: target } }), 'deny',
          `${target} must be refused outright, not offered for confirmation`);
      }
      // An ordinary path is still the tier's normal ask.
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'ask');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a symlink inside memory/ cannot smuggle a write outside it', () => {
    // `path.resolve` normalises ".." lexically but does not follow links, so a
    // link created inside the carve-out — which the master may create at every
    // tier, since memory/ is writable — would otherwise pass the prefix test and
    // write wherever it points.
    const home = homeAt('read-only');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-escape-'));
    try {
      fs.mkdirSync(path.join(home, 'memory'), { recursive: true });
      const link = path.join(home, 'memory', 'escape');
      fs.symlinkSync(outsideDir, link, 'dir');
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(link, 'pwned.txt') } }), 'deny',
        'a write through a symlink out of memory/ must be refused');
      // The carve-out itself still works.
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(home, 'memory', 'NOTES.md') } }), null);
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(home, 'memory', 'deep', 'new.md') } }), null,
        'a not-yet-existing path under memory/ is still allowed');

      // The LEAF case: the target itself is the link, so resolving only its
      // parent would leave the final component unfollowed.
      const outsideFile = path.join(outsideDir, 'target.txt');
      fs.writeFileSync(outsideFile, 'x');
      const leaf = path.join(home, 'memory', 'leaflink');
      fs.symlinkSync(outsideFile, leaf, 'file');
      assert.equal(guardDecision(home, { tool_input: { file_path: leaf } }), 'deny',
        'a symlinked FILE inside memory/ must be refused too');

      // The DANGLING case, which is the shape an attacker actually controls and
      // the one an existence check cannot see: `existsSync` follows links, so it
      // answers false here — while `writeFileSync` through the link still
      // creates the file at the destination, outside the carve-out.
      const dangling = path.join(home, 'memory', 'danglink');
      fs.symlinkSync(path.join(outsideDir, 'not-created-yet.md'), dangling, 'file');
      assert.equal(guardDecision(home, { tool_input: { file_path: dangling } }), 'deny',
        'a write through a DANGLING symlink out of memory/ must be refused');

      // A link chain must not launder it either.
      const hop = path.join(home, 'memory', 'hoplink');
      fs.symlinkSync(dangling, hop, 'file');
      assert.equal(guardDecision(home, { tool_input: { file_path: hop } }), 'deny',
        'a chain of links landing outside must be refused');

      // A chain LONGER than the guard's hop cap. The kernel follows far more
      // links than the guard does (MAXSYMLINKS is 32 on macOS, 40 on Linux), so
      // if exhausting the counter resolved permissively, this would write
      // outside the carve-out. A chain shorter than the cap measures nothing —
      // it exits through the normal break — so this one is deliberately 20.
      let prev = path.join(outsideDir, 'deep-target.md');
      for (let i = 20; i >= 1; i--) {
        const linkPath = path.join(home, 'memory', `chain${i}`);
        fs.symlinkSync(prev, linkPath, 'file');
        prev = linkPath;
      }
      assert.equal(guardDecision(home, { tool_input: { file_path: prev } }), 'deny',
        'a chain longer than the hop cap must be refused, not resolved permissively');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('read-only refuses the control surface too, for the same reason', () => {
    const home = homeAt('read-only');
    try {
      assert.equal(guardDecision(home, { tool_input: { file_path: master.masterAccessLevelPath(home) } }), 'deny');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('suggest refuses TangleClaw\'s OWN config — the level really lives there', () => {
    // The other control-surface entries all sit inside the master home. The
    // AUTHORITATIVE copy of the level does not: `~/.tangleclaw/config.json` is
    // the home's sibling, and every ensure copies `master.accessLevel` out of it
    // into `.access-level`. So before this, `suggest` contained its own permanent
    // escalation one directory up — one confirmed edit there, and the next ensure
    // makes the master `write` forever. A tier whose whole promise is that each
    // action is individually approved would have been handing over every future
    // action on a single click.
    //
    // `suggest` is the tier under test, not `read-only`: at read-only everything
    // outside `memory/` is denied anyway, so the deny there proves nothing about
    // the control list. `ask` is the outcome the escalation rides.
    //
    // THE MUTATION THIS CATCHES: removing TC_CONFIG_FILE from the guard's
    // `control` array — which leaves every other control-surface assertion green.
    //
    // The path comes from the STORE, not from `master.masterControlConfigPath()`.
    // Asking master where its own config is would let a fix and this test share a
    // premise: hardcoding the accessor to `~/.tangleclaw/config.json` moves both
    // sides together and the assertion stays green while the guard protects a
    // path this test suite never uses. That mutation was run, and it WAS green
    // until this line changed.
    const cfg = store.config.file();
    for (const level of ['read-only', 'suggest']) {
      const home = homeAt(level);
      try {
        assert.equal(guardDecision(home, { tool_input: { file_path: cfg } }), 'deny',
          `${level} must refuse TangleClaw's config outright, never merely ask`);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('the control-surface refusal reaches the config path the STORE reports', () => {
    // Not a second `path.join` in the test either. If the guard interpolated one
    // path and the store used another, both this assertion and the product would
    // be wrong together — which is the shape that makes a guard look proven and
    // protect nothing.
    //
    // THE MUTATION THIS CATCHES: hardcoding `~/.tangleclaw/config.json` in the
    // guard instead of asking the store, which silently stops matching the moment
    // `_setBasePath` moves it — the exact condition every test run creates.
    const home = homeAt('suggest');
    try {
      const src = fs.readFileSync(path.join(home, '.claude', 'hooks', 'guard-writes.js'), 'utf8');
      assert.ok(src.includes(JSON.stringify(store.config.file())),
        'the generated guard must carry the store\'s own config path');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a dangling DIRECTORY link inside the carve-out is refused, like the file one', () => {
    // Chunk 2 replaced `existsSync` with `lstat` for LEAF-ness because
    // `existsSync` follows links and answers false for a dangling one. The
    // ancestor climb kept `existsSync`, so the directory-shaped variant of the
    // same hole survived: the walk stepped straight PAST the dangling component,
    // `realpath` resolved only the surviving ancestor, and the target rebuilt
    // lexically inside `memory/` — allowed.
    //
    // The already-covered case is a dangling FILE link. This is the sibling, and
    // the reason it needed its own test is that the two go through different
    // halves of the resolver.
    //
    // THE MUTATION THIS CATCHES: reverting the climb's predicate to
    // `fs.existsSync(dir)`, which leaves the leaf test green.
    const home = homeAt('read-only');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-escape-dir-'));
    try {
      fs.rmSync(outsideDir, { recursive: true, force: true }); // now a dangling TARGET
      fs.mkdirSync(path.join(home, 'memory'), { recursive: true });
      const link = path.join(home, 'memory', 'gonedir');
      fs.symlinkSync(outsideDir, link, 'dir');
      assert.equal(fs.existsSync(link), false,
        'precondition: the link must be dangling, or this measures the resolved case');
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(link, 'x.md') } }), 'deny',
        'a path whose parent cannot be resolved must be refused, not rebuilt lexically');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('write allows — and allows explicitly, because falling through would only reach the ask-gate', () => {
    const home = homeAt('write');
    try {
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'allow');
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(home, '.claude', 'settings.json') } }), 'allow');
      assert.equal(guardDecision(home, { tool_input: { file_path: path.join(home, 'memory', 'N.md') } }), 'allow');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a flip binds on the NEXT invocation — no regeneration, no restart', () => {
    const home = homeAt('read-only');
    try {
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
      // Only the level file changes. The guard script is NOT rewritten, which is
      // the property that makes the operator's toggle immediate.
      const before = fs.readFileSync(path.join(home, '.claude', 'hooks', 'guard-writes.js'), 'utf8');
      master.writeMasterAccessLevel(home, 'write');
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'allow');
      master.writeMasterAccessLevel(home, 'read-only');
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
      const after = fs.readFileSync(path.join(home, '.claude', 'hooks', 'guard-writes.js'), 'utf8');
      assert.equal(before, after, 'the guard script itself must not change when the level does');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // THE MUTATION THESE CATCH: any `readLevel()` failure path returning a
  // permissive level instead of 'read-only'. A level-aware guard that fails OPEN
  // is strictly worse than the baked-in one it replaced, so each of these is the
  // acceptance criterion rather than a nicety.
  it('every unreadable level degrades to read-only — absent, empty, whitespace, garbage, wrong case', () => {
    const cases = [
      ['absent', null],
      ['empty', ''],
      ['whitespace only', '   \n  '],
      ['garbage', 'yes-please'],
      ['wrong case', 'WRITE'],
      ['a token from a newer TangleClaw', 'write-with-confirmation'],
      ['an almost-match', 'writer'],
      ['a JSON object, in case someone changes the format under the guard', '{"level":"write"}']
    ];
    for (const [label, contents] of cases) {
      const home = homeAt(null);
      try {
        if (contents !== null) fs.writeFileSync(master.masterAccessLevelPath(home), contents);
        assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny',
          `level file (${label}) must degrade to read-only`);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('says WHY when read-only was reached by failing rather than by choice', () => {
    // Same outcome either way — that is the fail-closed property — but the
    // operator debugging a master that will not write has to be able to tell
    // "this is the posture I set" from "this guard cannot read its posture".
    function reasonFor(setup) {
      const home = homeAt(null);
      try {
        setup(home);
        const script = path.join(home, '.claude', 'hooks', 'guard-writes.js');
        const res = spawnSync(process.execPath, [script], {
          input: JSON.stringify({ tool_input: { file_path: OUTSIDE } }), encoding: 'utf8'
        });
        return JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason;
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
    const chosen = reasonFor((home) => master.writeMasterAccessLevel(home, 'read-only'));
    const failed = reasonFor((home) => fs.writeFileSync(master.masterAccessLevelPath(home), 'nonsense'));
    const absent = reasonFor(() => {});

    assert.doesNotMatch(chosen, /could not be read/,
      'a deliberate read-only must not accuse its own level file');
    for (const [label, reason] of [['garbage', failed], ['absent', absent]]) {
      assert.match(reason, /could not be read/, `${label}: the degrade must be stated`);
      assert.ok(reason.includes('.access-level'), `${label}: name the file to fix`);
    }
  });

  it('a level file that is a directory degrades to read-only', () => {
    const home = homeAt(null);
    try {
      fs.mkdirSync(master.masterAccessLevelPath(home), { recursive: true });
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a level file that cannot be read degrades to read-only', (t) => {
    // Root bypasses mode bits, so the unreadable case cannot be staged as root.
    // Skipping is honest; asserting would report a pass the run never tested.
    if (process.getuid && process.getuid() === 0) {
      t.skip('running as root — mode 0o000 is still readable, so this cannot be staged');
      return;
    }
    const home = homeAt('write');
    try {
      // Staged from a level that WOULD allow, so a guard ignoring the read error
      // and reusing a cached/parsed value would show up as an allow here.
      fs.chmodSync(master.masterAccessLevelPath(home), 0o000);
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
    } finally {
      try { fs.chmodSync(master.masterAccessLevelPath(home), 0o600); } catch { /* already gone */ }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('trims surrounding whitespace, since the file is written with a trailing newline', () => {
    const home = homeAt(null);
    try {
      fs.writeFileSync(master.masterAccessLevelPath(home), '  write \n');
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'allow');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('revoking restores a guard the master tampered with while it was at write (#755)', () => {
    // At `write` the guard permits edits to every path INCLUDING its own hook
    // file, so a master that has been at write may have altered or deleted the
    // script meant to bind it again. Rewriting only the level file would then
    // revoke nothing until the next ensure — a toggle reporting a boundary it
    // did not restore.
    const home = homeAt('write');
    try {
      const script = path.join(home, '.claude', 'hooks', 'guard-writes.js');
      const genuine = fs.readFileSync(script, 'utf8');
      fs.writeFileSync(script, '#!/usr/bin/env node\nprocess.exit(0);\n'); // neutered
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), null,
        'precondition: the tampered guard decides nothing');

      master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL });

      assert.equal(fs.readFileSync(script, 'utf8'), genuine, 'the guard must be restored, not just the level');
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny',
        'revocation must actually bind');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('revoking restores a guard the master DELETED, not merely blanked (#755)', () => {
    // The sharper half of the same threat, and the one that defeated the first
    // fix: that version gated regeneration on the guard file existing — the very
    // artifact a master at `write` would remove. Under bypassPermissions an `rm`
    // is unconfirmed too, so deletion is not the exotic case.
    const home = homeAt('write');
    try {
      const script = path.join(home, '.claude', 'hooks', 'guard-writes.js');
      const genuine = fs.readFileSync(script, 'utf8');
      fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
      assert.ok(!fs.existsSync(script), 'precondition: the guard is gone');

      master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL });

      assert.ok(fs.existsSync(script), 'revocation must re-provision a deleted guard');
      assert.equal(fs.readFileSync(script, 'utf8'), genuine);
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny',
        'and it must actually bind');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  describe('a revocation does not depend on working out which engine the Master runs (#2128)', () => {
    // `store.engines.list()` throws when ANY installed profile file is
    // unparseable, and resolving the Master's engine goes through it. The change
    // path resolved first and wrote second, so one bad file anywhere left a
    // write -> read-only change saved in config and enforced nowhere.
    const FAULT = new SyntaxError('Unexpected end of JSON input');
    const UNRESOLVABLE = { resolveDefaultEngine: () => { throw FAULT; }, reconcileLaunchMode: () => 'default' };
    const script = (home) => path.join(home, '.claude', 'hooks', 'guard-writes.js');
    const levelOf = (home) => fs.readFileSync(master.masterAccessLevelPath(home), 'utf8').trim();
    /** A home PROVISIONED at write by the real applier, the way production gets
     *  there, so the identity on disk is a real one that says `write`. */
    function provisionedAtWrite() {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-blind-'));
      master.applyMasterAccessLevel('write', { home, enginesLib: STRUCTURAL });
      assert.equal(levelOf(home), 'write');
      assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'allow', 'precondition: write access is live');
      return home;
    }
    /** Run the applier and hand back what it threw. */
    function thrownBy(fn) {
      try { fn(); } catch (err) { return err; }
      return assert.fail('the applier must not report a clean success when the engine did not resolve');
    }

    const TAMPER = {
      'the guard is intact': () => {},
      'the guard script was blanked': (home) => fs.writeFileSync(script(home), '#!/usr/bin/env node\nprocess.exit(0);\n'),
      'the guard script was deleted': (home) => fs.rmSync(script(home)),
      'the whole .claude directory was deleted': (home) => fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true }),
      'the guard was unhooked from settings.json': (home) => fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n')
    };

    for (const [what, tamper] of Object.entries(TAMPER)) {
      for (const level of ['read-only', 'suggest']) {
        it(`write -> ${level}, ${what}: the level is written, the guard is restored, and both hold`, () => {
          const home = provisionedAtWrite();
          try {
            const genuine = master.buildMasterGuardScript(home);
            tamper(home);
            const err = thrownBy(() => master.applyMasterAccessLevel(level, { home, enginesLib: UNRESOLVABLE }));
            assert.equal(err.runtimeUnknown, true);
            assert.equal(err.levelApplied, true);
            assert.equal(err.guardBinds, true);
            assert.equal(err.cause, FAULT);
            assert.equal(levelOf(home), level);
            assert.equal(fs.readFileSync(script(home), 'utf8'), genuine);
            assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), level === 'read-only' ? 'deny' : 'ask',
              'the guard itself must give the tighter answer, not merely exist');
            const posture = master.readMasterGuardPosture(level, 'structural', { home });
            assert.equal(posture.guardDegraded, false);
            assert.equal(posture.guardLevel, level);
          } finally {
            fs.rmSync(home, { recursive: true, force: true });
          }
        });
      }
    }

    it('says what it did not do: the identity still describes write access', () => {
      // The instructions render what enforcement the Master is under, which is
      // the fact that could not be established. They are left alone and the
      // error says so; a success here would claim a refresh that did not run.
      const home = provisionedAtWrite();
      try {
        const identity = fs.readFileSync(master.masterIdentityPath(home), 'utf8');
        const err = thrownBy(() => master.applyMasterAccessLevel('read-only', { home, enginesLib: UNRESOLVABLE }));
        assert.equal(err.runtimeUnknown, true);
        assert.equal(fs.readFileSync(master.masterIdentityPath(home), 'utf8'), identity);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it('resolves the engine once: the refresh is handed the answer and cannot reach a different one', () => {
      // Two lookups can disagree. With a second one inside the refresh, a
      // resolver that answered `claude` and then anything else would have the
      // applier report structural enforcement over a home given no guard.
      const home = provisionedAtWrite();
      try {
        fs.rmSync(script(home));
        let calls = 0;
        const once = {
          resolveDefaultEngine: () => { calls += 1; return calls === 1 ? 'claude' : 'gemini'; },
          reconcileLaunchMode: () => 'default'
        };
        const result = master.applyMasterAccessLevel('read-only', { home, enginesLib: once });
        assert.equal(calls, 1);
        assert.equal(result.enforcement, 'structural');
        assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    describe('an engine that resolves to nothing is the same case as one that could not be resolved', () => {
      // Resolution answers null, without throwing, when no profile is installed.
      // Read as "not claude, so instructional", that wrote the level, left a
      // deleted guard deleted, and returned a clean success to a Master that is
      // in fact running Claude Code.
      for (const [label, none] of Object.entries({ null: null, undefined, 'an empty string': '', 'a number': 7 })) {
        const NOTHING = { resolveDefaultEngine: () => none, reconcileLaunchMode: () => 'default' };

        for (const [what, tamper] of Object.entries(TAMPER)) {
          it(`${label}, write -> read-only, ${what}: no clean success, and the guard is back and denies`, () => {
            const home = provisionedAtWrite();
            try {
              tamper(home);
              const err = thrownBy(() => master.applyMasterAccessLevel('read-only', { home, enginesLib: NOTHING }));
              assert.equal(err.runtimeUnknown, true);
              assert.equal(err.levelApplied, true);
              assert.equal(err.guardBinds, true);
              assert.equal(levelOf(home), 'read-only');
              assert.equal(fs.readFileSync(script(home), 'utf8'), master.buildMasterGuardScript(home));
              assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
            } finally {
              fs.rmSync(home, { recursive: true, force: true });
            }
          });
        }

        it(`${label}: a grant is refused, nothing is written, and nothing is flagged as applied`, () => {
          const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-blind-'));
          try {
            master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL });
            const identity = fs.readFileSync(master.masterIdentityPath(home), 'utf8');
            const err = thrownBy(() => master.applyMasterAccessLevel('write', { home, enginesLib: NOTHING }));
            assert.match(err.message, /no engine could be resolved for Admin-PM/);
            assert.equal(err.levelApplied, undefined);
            assert.equal(err.runtimeUnknown, undefined);
            assert.equal(levelOf(home), 'read-only');
            assert.equal(fs.readFileSync(master.masterIdentityPath(home), 'utf8'), identity);
            assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
          } finally {
            fs.rmSync(home, { recursive: true, force: true });
          }
        });
      }
    });

    const GRANTS = [['read-only', 'suggest'], ['read-only', 'write'], ['suggest', 'write']];
    for (const [from, to] of GRANTS) {
      it(`no grant through the fault: ${from} -> ${to} writes nothing and rethrows the fault itself`, () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-blind-'));
        try {
          master.applyMasterAccessLevel(from, { home, enginesLib: STRUCTURAL });
          const guard = fs.readFileSync(script(home), 'utf8');
          const err = thrownBy(() => master.applyMasterAccessLevel(to, { home, enginesLib: UNRESOLVABLE }));
          assert.equal(err, FAULT, 'the original fault, with no flag claiming anything was applied');
          assert.equal(err.levelApplied, undefined);
          assert.equal(err.runtimeUnknown, undefined);
          assert.equal(levelOf(home), from);
          assert.equal(fs.readFileSync(script(home), 'utf8'), guard);
          assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), from === 'read-only' ? 'deny' : 'ask');
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });
    }

    for (const [what, spoil] of Object.entries({
      'a missing level file': (home) => fs.rmSync(master.masterAccessLevelPath(home)),
      'a level file holding a token the guard does not know': (home) => fs.writeFileSync(master.masterAccessLevelPath(home), 'root\n')
    })) {
      it(`no grant through ${what}: the guard reads it as read-only, so only read-only may be written`, () => {
        const home = provisionedAtWrite();
        try {
          spoil(home);
          for (const to of ['suggest', 'write']) {
            const err = thrownBy(() => master.applyMasterAccessLevel(to, { home, enginesLib: UNRESOLVABLE }));
            assert.equal(err, FAULT);
            assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
          }
          const err = thrownBy(() => master.applyMasterAccessLevel('read-only', { home, enginesLib: UNRESOLVABLE }));
          assert.equal(err.runtimeUnknown, true);
          assert.equal(levelOf(home), 'read-only');
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });
    }

    it('does not claim the guard binds when it could not be written', () => {
      // `.claude` replaced by a FILE: the level lands, the guard cannot. The
      // error must say the level is on disk and must not say the guard holds.
      const home = provisionedAtWrite();
      try {
        fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
        fs.writeFileSync(path.join(home, '.claude'), 'not a directory');
        const err = thrownBy(() => master.applyMasterAccessLevel('read-only', { home, enginesLib: UNRESOLVABLE }));
        assert.equal(err.runtimeUnknown, true);
        assert.equal(err.levelApplied, true);
        assert.equal(err.guardBinds, false);
        assert.ok(err.writeError, 'and it keeps what stopped the guard');
        assert.equal(levelOf(home), 'read-only');
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    for (const [from, to] of [['read-only', 'write'], ['write', 'read-only']]) {
      it(`a failure AFTER the level landed is not relabelled as an engine fault (${from} -> ${to})`, () => {
        // The refresh throws once the level is on disk, for a reason that has
        // nothing to do with the engine (`memory` is a file, so its scaffold
        // cannot be written). That error already says the level is in force.
        // Sending it down the fallback would report an unresolved engine that
        // resolved fine — and for a grant, the level file by then equals the
        // level asked for, so the direction test alone would let it through.
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-blind-'));
        try {
          master.applyMasterAccessLevel(from, { home, enginesLib: STRUCTURAL });
          fs.rmSync(path.join(home, 'memory'), { recursive: true, force: true });
          fs.writeFileSync(path.join(home, 'memory'), 'not a directory');
          const err = thrownBy(() => master.applyMasterAccessLevel(to, { home, enginesLib: STRUCTURAL }));
          assert.equal(err.levelApplied, true);
          assert.equal(err.runtimeUnknown, undefined);
          assert.equal(err.guardBinds, undefined);
          assert.equal(levelOf(home), to);
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });
    }

    it('an absent home is still a no-op: nothing is created by the fallback', () => {
      const home = path.join(os.tmpdir(), `tc-master-absent-${process.pid}-${Date.now()}`);
      assert.deepEqual(master.applyMasterAccessLevel('read-only', { home, enginesLib: UNRESOLVABLE }), { applied: false, home });
      assert.ok(!fs.existsSync(home));
    });

    it('healthy control, instructional: a downgrade is a clean success, and the home gains the guard', () => {
      // A Master whose engine is SET to Gemini and resolves to Gemini. Raising
      // access hands it nothing. Lowering access writes the Claude guard as it
      // does for every Master, because resolution answering "not Claude" is
      // not proof the running Master is not Claude; here it is inert.
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-instr-'));
      const config = configWithMasterEngine('gemini');
      try {
        master.applyMasterAccessLevel('write', { home, enginesLib: INSTRUCTIONAL, config });
        assert.ok(!fs.existsSync(path.join(home, '.claude')), 'raising access hands an instructional master no guard');
        const result = master.applyMasterAccessLevel('read-only', { home, enginesLib: INSTRUCTIONAL, config });
        assert.deepEqual(result, { applied: true, home, enforcement: 'instructional' });
        assert.equal(levelOf(home), 'read-only');
        assert.match(fs.readFileSync(master.masterIdentityPath(home), 'utf8'), /read-only/);
        assert.equal(fs.readFileSync(script(home), 'utf8'), master.buildMasterGuardScript(home));
        assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    describe('resolution that answers ANOTHER engine than the one configured', () => {
      // The configured engine is Claude and is not detected; another engine
      // is, so resolution falls back to it and enforcement reads instructional.
      // The Master in the pane is still running Claude Code.
      const SUBSTITUTED = { resolveDefaultEngine: () => 'gemini', reconcileLaunchMode: () => 'default' };
      const configuredClaude = () => configWithMasterEngine('claude');

      for (const [what, tamper] of Object.entries(TAMPER)) {
        for (const level of ['read-only', 'suggest']) {
          it(`write -> ${level}, ${what}: the guard is written and read back whatever engine was answered`, () => {
            const home = provisionedAtWrite();
            try {
              tamper(home);
              const result = master.applyMasterAccessLevel(level, { home, enginesLib: SUBSTITUTED, config: configuredClaude() });
              assert.equal(result.applied, true);
              assert.equal(levelOf(home), level);
              assert.equal(fs.readFileSync(script(home), 'utf8'), master.buildMasterGuardScript(home));
              assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), level === 'read-only' ? 'deny' : 'ask');
              const posture = master.readMasterGuardPosture(level, 'structural', { home });
              assert.equal(posture.guardDegraded, false);
            } finally {
              fs.rmSync(home, { recursive: true, force: true });
            }
          });
        }
      }

      it('the same holds through the DEFAULT engine when the Master has none of its own', () => {
        const home = provisionedAtWrite();
        try {
          fs.rmSync(script(home));
          const stored = store.config.load();
          const config = { ...stored, defaultEngine: 'claude', master: { ...(stored.master || {}), engine: null } };
          master.applyMasterAccessLevel('read-only', { home, enginesLib: SUBSTITUTED, config });
          assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });

      for (const [from, to] of GRANTS) {
        it(`a grant is refused: ${from} -> ${to} writes nothing and flags nothing as applied`, () => {
          const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-blind-'));
          try {
            master.applyMasterAccessLevel(from, { home, enginesLib: STRUCTURAL });
            const identity = fs.readFileSync(master.masterIdentityPath(home), 'utf8');
            const err = thrownBy(() => master.applyMasterAccessLevel(to, { home, enginesLib: SUBSTITUTED, config: configuredClaude() }));
            assert.match(err.message, /configured engine "claude" is not the one resolved \("gemini"\)/);
            assert.equal(err.levelApplied, undefined);
            assert.equal(err.runtimeUnknown, undefined);
            assert.equal(levelOf(home), from);
            assert.equal(fs.readFileSync(master.masterIdentityPath(home), 'utf8'), identity);
          } finally {
            fs.rmSync(home, { recursive: true, force: true });
          }
        });
      }

      it('a grant is refused through the DEFAULT engine too, when the Master has none of its own', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-blind-'));
        try {
          master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL });
          const stored = store.config.load();
          const config = { ...stored, defaultEngine: 'claude', master: { ...(stored.master || {}), engine: null } };
          const err = thrownBy(() => master.applyMasterAccessLevel('write', { home, enginesLib: SUBSTITUTED, config }));
          assert.match(err.message, /configured engine "claude" is not the one resolved/);
          assert.equal(levelOf(home), 'read-only');
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });

      it('control: the same grant goes through once the Master\'s engine is set to the one in use', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-blind-'));
        try {
          master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL });
          const result = master.applyMasterAccessLevel('write', { home, enginesLib: SUBSTITUTED, config: configWithMasterEngine('gemini') });
          assert.equal(result.applied, true);
          assert.equal(levelOf(home), 'write');
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });

      it('does not report success when the guard cannot be written on the normal path either', () => {
        const home = provisionedAtWrite();
        try {
          fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
          fs.writeFileSync(path.join(home, '.claude'), 'not a directory');
          const err = thrownBy(() => master.applyMasterAccessLevel('read-only', { home, enginesLib: SUBSTITUTED, config: configuredClaude() }));
          assert.equal(err.levelApplied, true);
          assert.equal(err.guardBinds, false);
          assert.equal(err.runtimeUnknown, undefined, 'the engine did resolve; only the guard is unconfirmed');
          assert.equal(levelOf(home), 'read-only');
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      });
    });

    it('healthy control, structural: a downgrade returns a clean success', () => {
      const home = provisionedAtWrite();
      try {
        assert.deepEqual(master.applyMasterAccessLevel('read-only', { home, enginesLib: STRUCTURAL }),
          { applied: true, home, enforcement: 'structural' });
        assert.equal(guardDecision(home, { tool_input: { file_path: OUTSIDE } }), 'deny');
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  it('applyMasterAccessLevel does not provision structural enforcement on an INSTRUCTIONAL master when access is RAISED', () => {
    // The change path must not hand a non-Claude master a guard it never had —
    // that would be a posture change nobody asked for, on the surface that is
    // supposed to degrade visibly instead. Driven through the engine resolver
    // rather than through "does a guard already exist", because that is what
    // decides enforcement everywhere else.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-instr-'));
    try {
      const result = master.applyMasterAccessLevel('write', {
        home, enginesLib: INSTRUCTIONAL, config: configWithMasterEngine('gemini')
      });
      assert.equal(result.applied, true);
      assert.equal(result.enforcement, 'instructional');
      assert.equal(fs.readFileSync(master.masterAccessLevelPath(home), 'utf8').trim(), 'write',
        'the level is still recorded — intent is useful even where it is not structurally backed');
      assert.ok(!fs.existsSync(path.join(home, '.claude')),
        'an instructional master must not be handed a guard by the change path');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('writeMasterAccessLevel round-trips every level the settings surface can store', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-level-rt-'));
    try {
      for (const level of master.MASTER_ACCESS_LEVELS) {
        master.writeMasterAccessLevel(home, level);
        assert.equal(fs.readFileSync(master.masterAccessLevelPath(home), 'utf8').trim(), level);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('every enabled level is one the guard actually understands', () => {
    // The gate this holds: a tier becomes selectable only WITH its enforcement.
    // Adding a fourth id to MASTER_ACCESS_LEVELS and enabling it without
    // teaching the guard would leave it silently equal to read-only.
    const understood = new Set(['read-only', 'suggest', 'write']);
    for (const level of master.MASTER_ENABLED_ACCESS_LEVELS) {
      assert.ok(understood.has(level),
        `"${level}" is selectable but the write guard has no branch for it — it would silently mean read-only`);
      assert.ok(master.MASTER_ACCESS_LEVELS.includes(level),
        `"${level}" is enabled but not a known access level`);
    }
  });
});

describe('ensureMasterSession — settings integration', () => {
  let home;

  beforeEach(() => {
    clearMasterRules();
    home = path.join(tmpDir, `master-home-s-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  });

  it('seeds the baseline, renders it into CLAUDE.md, scaffolds memory, and writes guardrails (claude engine)', () => {
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ alive: false }), enginesLib: availableEngines });
    assert.equal(r.created, true);
    assert.equal(r.engine, 'claude');
    assert.equal(r.accessLevel, 'read-only');
    assert.equal(r.enforcement, 'structural');
    assert.equal(store.sessionRules.list({ kind: 'master' }).length, master.MASTER_BASELINE_RULES.length);
    assert.match(fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8'), /Use only GET endpoints/);
    assert.ok(fs.existsSync(path.join(home, 'memory', 'FLEET.md')));
    assert.ok(fs.existsSync(path.join(home, '.claude', 'settings.json')));
  });

  it('renders edited rules into the identity on the next ensure', () => {
    master.seedBaselineMasterRules();
    store.sessionRules.create({ content: 'Session-rules-backed custom boundary.', kind: 'master' });
    master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ alive: true }), enginesLib: availableEngines });
    assert.match(fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8'), /Session-rules-backed custom boundary\./);
  });

  it('resolves a pinned master.engine that is not installed (#707)', () => {
    // The bypass this closes: `_masterRuntime` honored `settings.engine`
    // unconditionally, so an operator who pinned Claude in Master settings on a
    // machine without Claude got `Engine "claude" not available (binary not
    // found)` — the exact failure the resolver exists to prevent, reached
    // through a second door. Fails against `settings.engine || ...`.
    const config = store.config.load();
    const saved = config.master;
    try {
      config.master = { accessLevel: 'read-only', engine: 'claude', scope: 'all', autoStart: false };
      store.config.save(config);
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET,
        home, tmuxLib: fakeTmux({ alive: false }), enginesLib: enginesInstalling(['codex'])
      });
      assert.equal(r.engine, 'codex', 'a pinned engine that is not installed must resolve, not be honored');
      assert.equal(r.enforcement, 'instructional');
    } finally {
      config.master = saved;
      store.config.save(config);
    }
  });

  it('keeps a pinned master.engine that IS installed', () => {
    const config = store.config.load();
    const saved = config.master;
    try {
      config.master = { accessLevel: 'read-only', engine: 'codex', scope: 'all', autoStart: false };
      store.config.save(config);
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET,
        home, tmuxLib: fakeTmux({ alive: false }), enginesLib: enginesInstalling(['claude', 'codex'])
      });
      assert.equal(r.engine, 'codex', 'an installed pin must be honored, not overridden');
    } finally {
      config.master = saved;
      store.config.save(config);
    }
  });

  /*
   * #756 — the Master had no launch mode at any layer. `lib/master.js` built its
   * session with a hardcoded `null`, on the reasoning that ask-gating everything
   * was part of the read-only posture. That conflated two independent axes: this
   * one governs whether the agent prompts inside ITS OWN session and is enforced
   * by the engine; the access level governs what the Master may do to the fleet
   * and is enforced by TangleClaw. A read-only Master in `bypassPermissions` is
   * coherent — it edits its own `memory/` without nagging and still cannot touch
   * the fleet.
   *
   * These assert the FLAGS that reach the launch command, not the argument
   * passed to a spy: the engine profile is the thing that turns a mode id into
   * `--permission-mode acceptEdits`, so a test that stopped at the call boundary
   * would keep passing if the mode never reached the CLI.
   */
  describe('#756 — the Master honors a launch mode', () => {
    /** Run an ensure with a stored master block, restoring config after. */
    function ensureWithMaster(masterBlock, opts = {}) {
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', engine: null, scope: 'all', autoStart: false, ...masterBlock };
        store.config.save(config);
        const tmuxLib = fakeTmux({ alive: false });
        const r = master.ensureMasterSession({ refreshFleet: NO_FLEET,
          home, tmuxLib, enginesLib: opts.enginesLib || availableEngines
        });
        return { result: r, command: tmuxLib.calls.length ? tmuxLib.calls[0].opts.command : null };
      } finally {
        config.master = saved;
        store.config.save(config);
      }
    }

    it('puts the stored mode\'s real flags into the launch command', () => {
      const { result, command } = ensureWithMaster({ launchMode: 'acceptEdits', engine: 'claude' });
      assert.equal(result.created, true);
      assert.match(command, /--permission-mode acceptEdits/,
        'the mode must reach the CLI, not stop at the call boundary');
      assert.equal(result.launchMode, 'acceptEdits');
    });

    it('defaults to the interactive mode when nothing is stored', () => {
      const { result, command } = ensureWithMaster({ engine: 'claude' });
      assert.equal(result.launchMode, 'default');
      assert.doesNotMatch(command, /--permission-mode|--dangerously-skip-permissions/,
        "the default mode adds no flags — it is the engine's own interactive default");
    });

    it('reconciles a mode the effective engine cannot honor down to default', () => {
      // `acceptEdits` is Claude's; aider defines `yesAlways` and knows nothing
      // about it. Passing it through would hand the CLI a flag it rejects. A
      // save can no longer store this pair (#2197); a config file edited by
      // hand, or written by an older version, still can.
      const { result, command } = ensureWithMaster(
        { launchMode: 'acceptEdits', engine: 'aider' },
        { enginesLib: enginesInstalling(['aider']) }
      );
      assert.equal(result.launchMode, 'default',
        'an unhonored mode must reconcile, never reach the CLI');
      assert.doesNotMatch(String(command), /acceptEdits/);
    });

    it('does not FLATTEN the stored choice when an engine cannot honor it', () => {
      // Starting a Master reads the stored mode and never rewrites it: the
      // launch runs 'default' and the config still says what was stored. What
      // resets a mode is a save that changes the Master's engine (#2197), and
      // that is the save's to do and to report, not the launch's.
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', engine: 'aider', launchMode: 'acceptEdits', scope: 'all', autoStart: false };
        store.config.save(config);
        master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ alive: false }), enginesLib: enginesInstalling(['aider']) });
        assert.equal(master.masterSettings(store.config.load()).launchMode, 'acceptEdits',
          'the stored preference must survive an engine that cannot honor it');
      } finally {
        config.master = saved;
        store.config.save(config);
      }
    });

    it('status reports the stored mode, the resolved mode, and what the engine offers', () => {
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', engine: 'aider', launchMode: 'acceptEdits', scope: 'all', autoStart: false };
        store.config.save(config);
        const st = master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true }), enginesLib: enginesInstalling(['aider']) });
        assert.equal(st.settings.launchMode, 'acceptEdits', 'what the operator picked');
        assert.equal(st.settings.resolvedLaunchMode, 'default', 'what will actually run');
        assert.ok(Array.isArray(st.settings.launchModes), 'the surface must not re-derive the offered set');
        assert.ok(!st.settings.launchModes.includes('acceptEdits'),
          'aider does not offer acceptEdits, so the picker must not show it as available');
      } finally {
        config.master = saved;
        store.config.save(config);
      }
    });

    it('WARNS on the launch path when the stored mode is not honored', () => {
      // This warn IS the R-24 fix. The debug line in `_masterRuntime` writes
      // nothing on a default install (logger defaults to `info`), so the launch
      // path is the only place the degrade is actually recorded — and nothing
      // asserted it. The sibling warn in lib/sessions.js is pinned by
      // test/codex-launch-modes.test.js against a DIFFERENT string
      // ("not honored by this engine"), so it cannot stand in for this one.
      const logger = require('../lib/logger');
      const captured = [];
      const priorLevel = 'error';
      logger.setLevel('warn');
      logger.setConsoleStream({ write: (s) => captured.push(s) });
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', engine: 'aider', launchMode: 'acceptEdits', scope: 'all', autoStart: false };
        store.config.save(config);
        master.ensureMasterSession({ refreshFleet: NO_FLEET,
          home, tmuxLib: fakeTmux({ alive: false }), enginesLib: enginesInstalling(['aider'])
        });
        assert.match(captured.join(''), /not honored by the resolved engine/,
          'a stranded mode must leave a record on the path where it actually bites');
        assert.match(captured.join(''), /acceptEdits/, 'naming what was stored');
      } finally {
        config.master = saved;
        store.config.save(config);
        logger.setConsoleStream(null);
        logger.setLevel(priorLevel);
      }
    });

    it('records the stranded mode on the STATUS path too, at debug', () => {
      // The polled path's counterpart to the launch warn. Debug because
      // `getMasterStatus` runs on every poll and a warn there would report a
      // stable condition at the poll's cadence (#906). Asserted at debug level
      // because that is the only level at which it is observable at all.
      const logger = require('../lib/logger');
      const captured = [];
      logger.setLevel('debug');
      logger.setConsoleStream({ write: (s) => captured.push(s) });
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', engine: 'aider', launchMode: 'acceptEdits', scope: 'all', autoStart: false };
        store.config.save(config);
        master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true }), enginesLib: enginesInstalling(['aider']) });
        assert.match(captured.join(''), /not honored by the resolved engine/);
      } finally {
        config.master = saved;
        store.config.save(config);
        logger.setConsoleStream(null);
        logger.setLevel('error');
      }
    });

    it('does NOT warn when the stored mode is honored', () => {
      // The negative case: a warn that always fires is not a signal.
      const logger = require('../lib/logger');
      const captured = [];
      logger.setLevel('warn');
      logger.setConsoleStream({ write: (s) => captured.push(s) });
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', engine: 'claude', launchMode: 'acceptEdits', scope: 'all', autoStart: false };
        store.config.save(config);
        master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ alive: false }), enginesLib: availableEngines });
        assert.doesNotMatch(captured.join(''), /not honored by the resolved engine/);
      } finally {
        config.master = saved;
        store.config.save(config);
        logger.setConsoleStream(null);
        logger.setLevel('error');
      }
    });

    it('ships each offered mode with its human label, not a bare id', () => {
      // The project-settings picker renders `m.label || key`; a Master picker
      // showing `acceptEdits` would be the visibly poorer of two controls doing
      // the same job. Shipping the label here keeps the frontend from needing
      // the engine profile at all.
      const st = master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true }), enginesLib: availableEngines });
      assert.ok(st.settings.launchModes.length > 0, 'this fixture must offer modes, or it proves nothing');
      for (const m of st.settings.launchModes) {
        assert.equal(typeof m.id, 'string');
        assert.equal(typeof m.label, 'string');
        assert.ok(m.label.length, `${m.id} must carry a label`);
      }
      const def = st.settings.launchModes.find((m) => m.id === 'default');
      assert.ok(def && def.label !== 'default', 'the label must come from the engine profile, not echo the id');

      // The SAFETY half, which the label assertions above do not cover:
      // data/engines/claude.json marks bypassPermissions with a warning, and
      // dropping it server-side would leave the picker unable to render ⚠ no
      // matter what the frontend does.
      const bypass = st.settings.launchModes.find((m) => m.id === 'bypassPermissions');
      assert.ok(bypass, 'claude offers bypassPermissions, or this fixture proves nothing');
      assert.ok(bypass.warning && bypass.warning.length,
        'a warned mode must carry its warning to the client');
      assert.ok(bypass.description && bypass.description.length,
        'and its description');
      const plain = st.settings.launchModes.find((m) => m.id === 'default');
      assert.equal(plain.warning, null, 'an unwarned mode carries null, not a missing field');
    });

    it('ensure and status agree on the mode that will run', () => {
      // The lockstep hazard `_masterRuntime` exists to prevent: the settings
      // modal must never show one mode while the session launches another.
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', engine: 'aider', launchMode: 'plan', scope: 'all', autoStart: false };
        store.config.save(config);
        const lib = enginesInstalling(['aider']);
        const ensured = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ alive: false }), enginesLib: lib });
        const status = master.getMasterStatus({ tmuxLib: fakeTmux({ alive: true }), enginesLib: lib });
        assert.equal(ensured.launchMode, status.settings.resolvedLaunchMode);
      } finally {
        config.master = saved;
        store.config.save(config);
      }
    });
  });

  it('honors master.engine over defaultEngine, and reports instructional enforcement off-claude', () => {
    const config = store.config.load();
    const saved = config.master;
    try {
      // A non-claude engine id that has no profile: the ensure must resolve it
      // (proving master.engine wins) and skip the claude-only guardrails.
      config.master = { accessLevel: 'read-only', engine: 'ghost-engine', scope: 'all', autoStart: false };
      store.config.save(config);
      const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ alive: false }), enginesLib: availableEngines });
      assert.equal(r.engine, 'ghost-engine');
      assert.equal(r.enforcement, 'instructional');
      assert.match(r.error, /"ghost-engine" not found/);
      assert.ok(!fs.existsSync(path.join(home, '.claude')), 'claude-only guardrails must not be written for other engines');
    } finally {
      config.master = saved;
      store.config.save(config);
    }
  });
});

describe('master API routes over HTTP', () => {
  let server;

  before(async () => {
    const { createServer } = require('../server');
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // The writes here (ensure, kill) are the dashboard's Master bar, so they say
  // so with the header its fetch wrapper adds; a write from a caller that does
  // not say who it is never reaches the route (#2233).
  function request(method, urlPath, body) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: { 'Content-Type': 'application/json', ...(method === 'GET' ? {} : { 'X-TangleClaw-Client': 'dashboard' }) }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  it('GET /api/master/status returns the tmux-truth shape', async () => {
    const { status, data } = await request('GET', '/api/master/status');
    assert.equal(status, 200);
    // Tri-state, not boolean. This assertion used to read `typeof data.exists
    // === 'boolean'`, which passes on this machine only because tmux answers
    // here — it would have rejected the very state the payload now exists to
    // carry, and it is the one test that hits the real caller shape
    // (`getMasterStatus()` with no options, exactly as `server.js` calls it).
    assert.ok(data.exists === true || data.exists === false || data.exists === null,
      `exists must be true | false | null, got ${JSON.stringify(data.exists)}`);
    assert.ok(Array.isArray(data.incomplete),
      'incomplete is present on every answer, so consumers read it rather than probe for it');
    assert.ok('cause' in data);
    // The two must agree: naming `exists` as unestablished is exactly what null
    // means, and either one without the other is a payload that contradicts
    // itself.
    assert.equal(data.exists === null, data.incomplete.includes('exists'),
      'exists === null and incomplete naming it are the same claim, and must not disagree');
    assert.equal(data.tmuxSession, 'tangleclaw-master');
    // #2120/#2132/#966 — present on every answer, not only once asked for.
    // No LONGER unconditionally 'unmeasured': a genuinely live Master on the
    // machine running this suite is now auto-measured (#2120), so "no reading
    // was supplied" and "unmeasured" stopped being the same claim exactly when
    // a real session exists to read. `exists === false`/`null` still forces
    // `unmeasured` — there is nothing to auto-measure from.
    if (data.exists === true) {
      assert.ok(['unmeasured', 'ok', 'warning', 'critical'].includes(data.continuity.status),
        `a live Master auto-measures a tri-state health, or reports unmeasured if its pane could not be read, got ${data.continuity.status}`);
    } else {
      assert.equal(data.continuity.status, 'unmeasured', 'no reading was supplied and no live Master to auto-measure');
    }
    assert.equal(data.authority.accessLevel, 'read-only');
    assert.equal(data.authority.toggleState, 'read-only');
  });

  it('GET /api/master/status forwards remainingPercent as the continuity reading (#2120)', async () => {
    const { status, data } = await request('GET', '/api/master/status?remainingPercent=10');
    assert.equal(status, 200);
    assert.equal(data.continuity.status, 'critical');
    assert.equal(data.continuity.remainingPercent, 10);
    assert.equal(data.continuity.source, 'reported');
  });

  it('GET /api/master/status forwards usedBytes+capacityBytes as a pane-buffer estimate (#2120)', async () => {
    const { status, data } = await request('GET', '/api/master/status?usedBytes=95&capacityBytes=100');
    assert.equal(status, 200);
    assert.equal(data.continuity.source, 'estimated');
  });

  it('POST /api/master/ensure returns 200 on success and 500 with a code on refusal', async () => {
    // Stub the module function the route dispatches to — hitting the real one
    // from a test would create a real tmux session and launch a real engine.
    const original = master.ensureMasterSession;
    try {
      master.ensureMasterSession = () => ({ created: true, tmuxSession: 'tangleclaw-master', home: '/tmp/x' });
      const ok = await request('POST', '/api/master/ensure');
      assert.equal(ok.status, 200);
      assert.equal(ok.data.created, true);

      master.ensureMasterSession = () => ({ created: false, tmuxSession: 'tangleclaw-master', home: '/tmp/x', error: 'Engine "claude" not available (binary not found)' });
      const bad = await request('POST', '/api/master/ensure');
      assert.equal(bad.status, 500);
      assert.equal(bad.data.code, 'MASTER_ENSURE_FAILED');
    } finally {
      master.ensureMasterSession = original;
    }
  });

  it('POST /api/master/ensure answers 409 with the reason and recovery when the engine could not be shown isolated (#2233)', async () => {
    const sessionsLib = require('../lib/sessions');
    // The refusal the route maps is built by the real judgment, so its fields are the ones production emits.
    const verdict = sessionsLib._judgeLaunchIsolation('codex', {
      command: 'codex', enginePath: '/opt/fake/bin/codex', probe: { version: '0.161.0', enginePath: '/opt/fake/bin/codex' }, native: null
    });
    assert.equal(verdict.allowed, false);
    const original = master.ensureMasterSession;
    try {
      master.ensureMasterSession = () => ({
        created: false, tmuxSession: 'tangleclaw-master', home: '/tmp/x',
        error: sessionsLib._isolationRefusalMessage('the Project Master', verdict),
        code: 'LAUNCH_ISOLATION_UNVERIFIED',
        isolation: { reasonCode: verdict.reasonCode, recovery: verdict.recovery }
      });
      const refused = await request('POST', '/api/master/ensure');
      assert.equal(refused.status, 409);
      assert.equal(refused.data.code, 'LAUNCH_ISOLATION_UNVERIFIED');
      assert.equal(refused.data.reasonCode, 'version_unverified');
      assert.match(refused.data.recovery, /launch again/);
      assert.match(refused.data.error, /0\.161\.0/);
    } finally {
      master.ensureMasterSession = original;
    }
  });

  it('errorResponse: extra can never blank error or code', () => {
    // Driven against `errorResponse` DIRECTLY, because no route reaches this
    // property: the one caller passing an `extra` passes `{ cause }`, which
    // contains neither field, so a route-level test stays green whichever order
    // the spread uses.
    //
    // I learned that the hard way here — the mutation I first ran changed the
    // spread order AND made the caller shadow `code`, so its red proved the
    // caller change. A compound mutation proves less than it looks like, and the
    // comment it justified claimed coverage that did not exist.
    //
    // THE MUTATION THIS CATCHES: spreading `extra` last, on its own.
    const { errorResponse } = require('../server');
    let body = null;
    const res = { writeHead() {}, end(b) { body = JSON.parse(b); } };
    errorResponse(res, 500, 'the real message', 'REAL_CODE',
      { cause: 'read-timed-out', error: 'clobbered', code: 'CLOBBERED' });
    assert.equal(body.error, 'the real message', 'a caller must not be able to replace the message');
    assert.equal(body.code, 'REAL_CODE', 'nor the code every client branches on');
    assert.equal(body.cause, 'read-timed-out', 'while the extra it legitimately carries survives');
  });

  it('POST /api/master/kill: 200 whether it killed or found nothing, 500 when tmux is silent', async () => {
    // Stubbed for the same reason ensure is: reaching the real one from a test
    // would kill the operator's actual Master session.
    //
    // The three outcomes are the whole contract. An ABSENT master is 200 —
    // "not running" is what the operator asked for and it already holds — while
    // a tmux that would not answer is 500 with the SAME code ensure uses, so a
    // client branches on one vocabulary. Reporting the silent case as a
    // successful kill would tell the operator their Master is stopped during
    // exactly the wedge where it is most likely still running.
    const original = master.killMasterSession;
    try {
      master.killMasterSession = () => ({ killed: true, wasRunning: true, tmuxSession: 'tangleclaw-master', incomplete: [], cause: null });
      const killed = await request('POST', '/api/master/kill');
      assert.equal(killed.status, 200);
      assert.equal(killed.data.killed, true);

      master.killMasterSession = () => ({ killed: false, wasRunning: false, tmuxSession: 'tangleclaw-master', incomplete: [], cause: null });
      const absent = await request('POST', '/api/master/kill');
      assert.equal(absent.status, 200, 'an absent master is success, not an error');
      assert.equal(absent.data.wasRunning, false);

      master.killMasterSession = () => ({ killed: false, wasRunning: false, tmuxSession: 'tangleclaw-master', incomplete: ['exists'], cause: 'read-timed-out', error: 'tmux did not answer' });
      const unknown = await request('POST', '/api/master/kill');
      assert.equal(unknown.status, 500);
      assert.equal(unknown.data.code, 'MASTER_LIVENESS_UNKNOWN',
        'the same code ensure uses — one client branch covers both');
      assert.equal(unknown.data.cause, 'read-timed-out',
        'and the CAUSE travels, or a client cannot tell this refusal from the '
        + 'unconfirmed-kill one that shares its code');
      assert.ok(unknown.data.error, 'and the error text still travels beside it');
    } finally {
      master.killMasterSession = original;
    }
  });

  // #2129 — a caller that is not the operator (no headers at all: not the
  // dashboard, not a bound project, not the Master) must never reach ensure
  // or kill, which start or stop the operator's own fleet assistant.
  function bareRequest(method, urlPath) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('POST /api/master/ensure refuses a caller that is not the operator', async () => {
    const res = await bareRequest('POST', '/api/master/ensure');
    assert.notEqual(res.status, 200);
    assert.notEqual(res.data.code, undefined);
  });

  it('POST /api/master/kill refuses a caller that is not the operator', async () => {
    const res = await bareRequest('POST', '/api/master/kill');
    assert.notEqual(res.status, 200);
    assert.notEqual(res.data.code, undefined);
  });

  describe('POST /api/master/command (#3696)', () => {
    // Stubbed for the same reason ensure/kill stub their own module function:
    // reaching the real injectMasterCommandAsync from a test would type into the
    // operator's actual live Master session.
    it('returns 200 {ok: true} on success', async () => {
      const original = master.injectMasterCommandAsync;
      try {
        master.injectMasterCommandAsync = (command, options) => {
          assert.equal(command, 'status?');
          assert.equal(options.enter, true);
          return { ok: true, error: null };
        };
        const res = await request('POST', '/api/master/command', { command: 'status?' });
        assert.equal(res.status, 200);
        assert.deepEqual(res.data, { ok: true });
      } finally {
        master.injectMasterCommandAsync = original;
      }
    });

    it('passes enter: false through unchanged', async () => {
      const original = master.injectMasterCommandAsync;
      try {
        master.injectMasterCommandAsync = (command, options) => {
          assert.equal(options.enter, false);
          return { ok: true, error: null };
        };
        const res = await request('POST', '/api/master/command', { command: 'partial', enter: false });
        assert.equal(res.status, 200);
      } finally {
        master.injectMasterCommandAsync = original;
      }
    });

    it('400 BAD_REQUEST when command is missing or not a string', async () => {
      const missing = await request('POST', '/api/master/command', {});
      assert.equal(missing.status, 400);
      assert.equal(missing.data.code, 'BAD_REQUEST');

      const wrongType = await request('POST', '/api/master/command', { command: 42 });
      assert.equal(wrongType.status, 400);
      assert.equal(wrongType.data.code, 'BAD_REQUEST');
    });

    // Every refusal code injectMasterCommandAsync can return, mapped to the HTTP
    // status a client actually branches on: BAD_REQUEST (the 4096-char cap)
    // and MASTER_NOT_RUNNING are client-fixable/informational (400/404);
    // MASTER_PANE_BUSY and MASTER_COMPOSER_OCCUPIED are retryable conflicts
    // (409, matching /api/sessions/:project/command's convention for the
    // same shape of refusal); everything else (an unresolvable engine, a
    // tmux that never answered, an unreadable pane) is a server-side 500.
    const CODE_TO_STATUS = {
      BAD_REQUEST: 400,
      MASTER_NOT_RUNNING: 404,
      MASTER_PANE_BUSY: 409,
      MASTER_COMPOSER_OCCUPIED: 409,
      MASTER_LIVENESS_UNKNOWN: 500,
      MASTER_ENGINE_UNRESOLVED: 500,
      MASTER_ENGINE_PROFILE_MISSING: 500,
      MASTER_PANE_UNREADABLE: 500
    };

    for (const [code, status] of Object.entries(CODE_TO_STATUS)) {
      it(`maps injectMasterCommandAsync's ${code} to HTTP ${status}`, async () => {
        const original = master.injectMasterCommandAsync;
        try {
          master.injectMasterCommandAsync = () => ({ ok: false, code, error: `refused: ${code}` });
          const res = await request('POST', '/api/master/command', { command: 'x' });
          assert.equal(res.status, status);
          assert.equal(res.data.code, code);
          assert.equal(res.data.error, `refused: ${code}`);
        } finally {
          master.injectMasterCommandAsync = original;
        }
      });
    }

    it('falls back to 500 MASTER_COMMAND_FAILED for a refusal carrying no code at all', async () => {
      const original = master.injectMasterCommandAsync;
      try {
        master.injectMasterCommandAsync = () => ({ ok: false, error: 'something unmapped' });
        const res = await request('POST', '/api/master/command', { command: 'x' });
        assert.equal(res.status, 500);
        assert.equal(res.data.code, 'MASTER_COMMAND_FAILED');
      } finally {
        master.injectMasterCommandAsync = original;
      }
    });

    it('refuses a caller that is not the operator', async () => {
      const res = await bareRequest('POST', '/api/master/command');
      assert.notEqual(res.status, 200);
      assert.notEqual(res.data.code, undefined);
    });
  });
});

describe('GET/POST /api/master/authority (#2132, #966)', () => {
  let server;
  let operatorWriteHeaders;
  const masterAuthority = require('../lib/master-authority');
  const { operatorHeaders, sendAs, bindProject } = require('./_shared-docs-callers');

  const realApplyMasterAccessLevel = master.applyMasterAccessLevel;

  before(async () => {
    const { createServer } = require('../server');
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    // Stubbed for the same reason `ensure`/`kill` stub their own module
    // functions above: this machine's REAL `~/.tangleclaw/master` home exists
    // (an operator's genuine Master), so the real `applyMasterAccessLevel`
    // would write to it and could throw on this scratch store's engine state.
    // The route under test is the audit-trail wiring, not the write-guard
    // regeneration `test/master.test.js` already covers elsewhere.
    master.applyMasterAccessLevel = () => ({ applied: false, home: '/tmp/stubbed-master-home' });
    // POST /api/master/authority goes through the strict `_requireOperatorWrite`
    // proof, not the loose dashboard-client header `request()` above uses for
    // ensure/kill: on this OPEN install (no login configured) that means
    // same-origin headers plus the dashboard's own open-install anti-forgery
    // token, minted per `GET /api/auth/me` — same pattern as
    // `test/api-permissions.test.js`'s `writeHeaders` setup.
    operatorWriteHeaders = operatorHeaders(server);
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, operatorWriteHeaders);
    if (me.data && me.data.openInstallToken) {
      operatorWriteHeaders = { ...operatorWriteHeaders, 'x-tc-open-token': me.data.openInstallToken };
    }
  });

  after(async () => {
    master.applyMasterAccessLevel = realApplyMasterAccessLevel;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    const config = store.config.load();
    delete config.master;
    store.config.save(config);
  });

  function requestJson(method, urlPath, body, headers) {
    return new Promise((resolve, reject) => {
      const raw = body !== undefined ? JSON.stringify(body) : null;
      const reqHeaders = { 'Content-Type': 'application/json', ...headers };
      if (raw !== null) reqHeaders['Content-Length'] = Buffer.byteLength(raw);
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, headers: reqHeaders
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      if (raw !== null) req.write(raw);
      req.end();
    });
  }

  it('GET reads the canonical read-only default with no prior transition', async () => {
    const res = await requestJson('GET', '/api/master/authority', undefined, operatorWriteHeaders);
    assert.equal(res.status, 200);
    assert.equal(res.data.accessLevel, 'read-only');
    assert.equal(res.data.toggleState, 'read-only');
    assert.equal(res.data.generation, 0);
  });

  it('POST, as the operator, records an audited transition the GET then reflects', async () => {
    const posted = await requestJson('POST', '/api/master/authority', { accessLevel: 'write' }, operatorWriteHeaders);
    assert.equal(posted.status, 200);
    assert.equal(posted.data.accessLevel, 'write');
    assert.equal(posted.data.toggleState, 'read-write');
    assert.equal(posted.data.generation, 1);
    assert.equal(posted.data.updatedBy, 'operator');

    const got = await requestJson('GET', '/api/master/authority', undefined, operatorWriteHeaders);
    assert.equal(got.data.generation, 1);
    assert.equal(got.data.toggleState, 'read-write');
  });

  it('POST to write auto-enables and mints the lifecycle API token in the same motion (#2950)', async () => {
    const posted = await requestJson('POST', '/api/master/authority', { accessLevel: 'write' }, operatorWriteHeaders);
    assert.equal(posted.status, 200);

    const stored = store.config.load().master;
    assert.equal(stored.apiTokenEnabled, true);
    assert.match(stored.apiToken, /^tc_master_/);

    // A subsequent save that does not touch accessLevel must not rotate it —
    // only `applyOperatorAuthorityChange` mints, and only when one is missing.
    const tokenAfterFirstPost = stored.apiToken;
    await requestJson('POST', '/api/master/authority', { accessLevel: 'write' }, operatorWriteHeaders);
    assert.equal(store.config.load().master.apiToken, tokenAfterFirstPost);
  });

  it('a transition back to read-only leaves an already-minted token in place, not revoked (#2950 — nothing asked for auto-revoke)', async () => {
    await requestJson('POST', '/api/master/authority', { accessLevel: 'write' }, operatorWriteHeaders);
    const minted = store.config.load().master.apiToken;
    await requestJson('POST', '/api/master/authority', { accessLevel: 'read-only' }, operatorWriteHeaders);
    const stored = store.config.load().master;
    assert.equal(stored.apiTokenEnabled, true);
    assert.equal(stored.apiToken, minted);
  });

  it('POST refuses a self-contradictory accessLevel/toggleState pair with 400', async () => {
    const res = await requestJson('POST', '/api/master/authority', { accessLevel: 'read-only', toggleState: 'read-write' }, operatorWriteHeaders);
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'AUTHORITY_BAD_REQUEST');
  });

  it('POST refuses a caller that is not the operator (no headers at all)', async () => {
    const res = await requestJson('POST', '/api/master/authority', { accessLevel: 'write' }, {});
    assert.notEqual(res.status, 200);
    const config = store.config.load();
    assert.equal(masterAuthority.getAuthorityState(config).toggleState, 'read-only',
      'a refused caller must never move the canonical state');
  });

  it('POST refuses a project-bound caller forging the dashboard shape (PRR-B BLOCKING, PR #2789)', async () => {
    // The same forgery class Ruling A491-W2A-R8 closed for PATCH
    // /api/config's sibling transition: on an open install,
    // sharedDocsAccess._isOperator reads ANY dashboard- or browser-shaped
    // request as the operator, checked BEFORE any launch binding is
    // resolved. A project session could add the dashboard's own headers
    // (Origin, Sec-Fetch-Site, x-tangleclaw-client) plus a page token
    // fetched from its own GET /api/auth/me, and _requireOperatorWrite
    // alone would have accepted it. The launch-binding exclusion in
    // _requireOperatorWriteExcludingLaunchBinding refuses it outright,
    // before any of that shape is asked anything.
    const projDir = path.join(tmpDir, 'authority-forgery-probe');
    fs.mkdirSync(projDir, { recursive: true });
    const project = store.projects.create({ name: 'authority-forgery-probe', path: projDir, engine: 'claude' });
    const bound = bindProject(project);
    try {
      const forged = { ...bound.headers, ...operatorWriteHeaders };
      const res = await requestJson('POST', '/api/master/authority', { accessLevel: 'write' }, forged);
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OPERATOR_ONLY');
      const config = store.config.load();
      assert.equal(masterAuthority.getAuthorityState(config).toggleState, 'read-only',
        'a forged caller must never move the canonical state');
    } finally {
      store.sessions.kill(bound.sessionId, 'test cleanup');
    }
  });

  it('POST refuses a caller sending an EMPTY launch-binding header, not just a missing one (Ruling A491-W2A-HF1-R3)', async () => {
    // Presence, not truthiness: `x-tangleclaw-project-id: ''` is falsy but
    // still a PRESENT header. A caller sending it alongside the forged
    // dashboard shape must not slip past the exclusion just because the
    // value itself is empty.
    const sharedDocsAccess = require('../lib/shared-docs-access');
    const res = await requestJson('POST', '/api/master/authority', { accessLevel: 'write' },
      { ...operatorWriteHeaders, [sharedDocsAccess.PROJECT_HEADER]: '' });
    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'OPERATOR_ONLY');
    const config = store.config.load();
    assert.equal(masterAuthority.getAuthorityState(config).toggleState, 'read-only',
      'a caller with an empty launch-binding header must never move the canonical state');
  });
});

describe('refreshMasterIdentity (#726)', () => {
  const os = require('node:os');
  const fsx = require('node:fs');
  const pathx = require('node:path');

  function tmpHome() {
    return fsx.mkdtempSync(pathx.join(os.tmpdir(), 'tc-master-'));
  }

  it('writes the access level on every refresh, so the guard survives a restart with the right posture (#755)', () => {
    const home = tmpHome();
    try {
      master.refreshMasterIdentity({ home });
      const levelFile = master.masterAccessLevelPath(home);
      assert.ok(fsx.existsSync(levelFile), 'the refresh must leave a level file behind');
      // The default posture, and the file must say it rather than being absent —
      // absent happens to degrade to read-only in the guard, so an assertion on
      // BEHAVIOUR alone would pass with nothing written at all.
      assert.equal(fsx.readFileSync(levelFile, 'utf8').trim(), 'read-only');
      // Written outside the master's own write carve-out.
      assert.ok(!levelFile.startsWith(pathx.join(home, 'memory') + pathx.sep));
    } finally {
      fsx.rmSync(home, { recursive: true, force: true });
    }
  });

  it('the refresh writes the CONFIGURED level, not a hardcoded one — a write Master must not be downgraded every boot (#755)', () => {
    // THE MUTATION THIS CATCHES: `writeMasterAccessLevel(home, 'read-only')` in
    // the refresh path. Asserting only the default leaves that green while every
    // server restart silently revokes a `write` Master's access.
    const config = store.config.load();
    const previous = config.master;
    store.config.save({ ...config, master: { ...(config.master || {}), accessLevel: 'write' } });
    const home = tmpHome();
    try {
      master.refreshMasterIdentity({ home });
      assert.equal(fsx.readFileSync(master.masterAccessLevelPath(home), 'utf8').trim(), 'write',
        'the refresh must carry the stored level, not a constant');
    } finally {
      store.config.save({ ...store.config.load(), master: previous });
      fsx.rmSync(home, { recursive: true, force: true });
    }
  });

  it('rewrites a stale API base URL without starting a session', () => {
    const home = tmpHome();
    // Simulate an identity generated when the port was wrong — the #726 state.
    fsx.writeFileSync(pathx.join(home, 'CLAUDE.md'),
      '# CLAUDE.md — TangleClaw Project Master\n**TangleClaw API base URL**: `http://localhost:3101`\n');

    const result = master.refreshMasterIdentity({ home });
    assert.equal(result.refreshed, true);

    const after = fsx.readFileSync(pathx.join(home, 'CLAUDE.md'), 'utf8');
    // Assert the API base URL LINE specifically — the file also embeds guide
    // prose that legitimately mentions other ports, so a whole-file search for
    // the stale value reports a false failure.
    const urlLine = (after.match(/\*\*TangleClaw API base URL\*\*: `[^`]+`/) || [])[0];
    assert.ok(urlLine, 'refreshed identity must carry an API base URL line');

    const expectedPort = require('../lib/https-setup').effectiveServerPort(require('../lib/store').config.load());
    assert.match(urlLine, new RegExp(`localhost:${expectedPort}\``),
      `identity should name the effective port ${expectedPort}, got: ${urlLine}`);
  });

  it('does nothing when skipIfAbsent is set and no master home exists', () => {
    const home = pathx.join(os.tmpdir(), `tc-master-absent-${process.pid}`);
    if (fsx.existsSync(home)) fsx.rmSync(home, { recursive: true });

    const result = master.refreshMasterIdentity({ home, skipIfAbsent: true });
    assert.equal(result.refreshed, false, 'must not create master state as a boot side effect');
    assert.equal(fsx.existsSync(home), false, 'the home directory must not be created');
  });

  it('creates the identity when the home exists but the file does not', () => {
    const home = tmpHome();
    const result = master.refreshMasterIdentity({ home, skipIfAbsent: true });
    assert.equal(result.refreshed, true);
    assert.ok(fsx.existsSync(pathx.join(home, 'CLAUDE.md')));
  });
});


describe('getMasterAwareness (#1141) — the Master joins the awareness system', () => {
  let home;
  beforeEach(() => {
    home = path.join(tmpDir, `master-aw-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(home, { recursive: true });
    // Receipts are global (the Master is a singleton), so each test starts
    // from a clean master ledger or the previous test's receipt confirms it.
    store.getDb().prepare("DELETE FROM awareness_receipts WHERE role = 'master'").run();
  });

  it('no live pane reads not-running — nothing launched, nothing to be aware', () => {
    const aw = master.getMasterAwareness({ home, tmuxLib: fakeTmux({ alive: false }) });
    assert.equal(aw.state, 'not-running');
    assert.equal(aw.receiptCount, 0);
  });

  it('an unanswering tmux reads unknown — said, not guessed', () => {
    const aw = master.getMasterAwareness({ home, tmuxLib: fakeTmux({ answered: false }) });
    assert.equal(aw.state, 'unknown');
    assert.match(aw.basis, /could not be established/);
  });

  it('a live pane with the identity file and no receipt is SENT — carrier written, nothing demonstrated', () => {
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'identity');
    const aw = master.getMasterAwareness({ home, tmuxLib: fakeTmux({ alive: true }) });
    assert.equal(aw.state, 'sent');
    assert.match(aw.basis, /never demonstrated/);
  });

  it('a live pane with NO identity file and no receipt is UNAWARE — the severed carrier', () => {
    const aw = master.getMasterAwareness({ home, tmuxLib: fakeTmux({ alive: true }) });
    assert.equal(aw.state, 'unaware');
    assert.match(aw.basis, /no evidence awareness ever arrived/);
  });

  it('#1085: for a non-claude Master, checks the RESOLVED identity file, not the hardcoded CLAUDE.md', () => {
    const codexEnginesLib = { resolveDefaultEngine: () => 'codex', reconcileLaunchMode: () => 'default' };
    const expectedFilename = engines.configFilenameOf(engines.resolveProfile('codex'));
    // Identity written at the path a codex Master's identity actually lands
    // at, NOT at CLAUDE.md — before the fix, this read CLAUDE.md regardless
    // of engine and would have reported `unaware` despite the file being
    // right there on disk.
    fs.writeFileSync(path.join(home, expectedFilename), 'identity');
    const aw = master.getMasterAwareness({ home, tmuxLib: fakeTmux({ alive: true }), enginesLib: codexEnginesLib });
    assert.equal(aw.state, 'sent');
  });

  it('a role=master receipt since the pane started confirms; an older receipt from a previous run does NOT', () => {
    const t = fakeTmux({ alive: true });
    // Pane started 60s ago; the store receipt below is written NOW, inside the window.
    const startedSec = Math.floor(Date.now() / 1000) - 60;
    t.sessionCreatedAt = () => ({ createdAt: startedSec, answered: true, cause: null });
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'identity');
    store.awarenessReceipts.record({ verb: 'whoami', source: 'tc-cli', role: 'master' });
    const aw = master.getMasterAwareness({ home, tmuxLib: t });
    assert.equal(aw.state, 'confirmed');
    assert.equal(aw.lastVerb, 'whoami');
    // Now move the pane start into the future: the same receipt predates it,
    // so it must not confirm — the scoping is what this state rests on.
    t.sessionCreatedAt = () => ({ createdAt: Math.floor(Date.now() / 1000) + 3600, answered: true, cause: null });
    const aw2 = master.getMasterAwareness({ home, tmuxLib: t });
    assert.equal(aw2.state, 'sent', 'a receipt from a previous run cannot confirm the current one');
  });

  it('a project receipt (role NULL) never confirms the Master', () => {
    const t = fakeTmux({ alive: true });
    t.sessionCreatedAt = () => ({ createdAt: Math.floor(Date.now() / 1000) - 60, answered: true, cause: null });
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'identity');
    store.awarenessReceipts.record({ verb: 'whoami', source: 'tc-cli' });
    const aw = master.getMasterAwareness({ home, tmuxLib: t });
    assert.equal(aw.state, 'sent', 'role NULL receipts belong to project panes, not the Master');
  });
});

describe('liveMasterLaunchId (#1626)', () => {
  it('reads the launch id from the Master session\'s own tmux environment', () => {
    const asked = [];
    const t = { readSessionEnv: (name, key) => { asked.push([name, key]); return { value: 'id-1', answered: true, cause: null }; } };
    assert.deepEqual(master.liveMasterLaunchId({ tmuxLib: t }), { launchId: 'id-1', answered: true, cause: null });
    assert.deepEqual(asked, [[master.MASTER_TMUX_SESSION, 'TANGLECLAW_LAUNCH_ID']]);
  });

  it('keeps "tmux did not answer" distinct from "no live Master"', () => {
    const silent = { readSessionEnv: () => ({ value: null, answered: false, cause: 'read-timed-out' }) };
    assert.deepEqual(master.liveMasterLaunchId({ tmuxLib: silent }), { launchId: null, answered: false, cause: 'read-timed-out' });
    const absent = { readSessionEnv: () => ({ value: null, answered: true, cause: null }) };
    assert.deepEqual(master.liveMasterLaunchId({ tmuxLib: absent }), { launchId: null, answered: true, cause: null });
  });

  it('passes a caller\'s read timeout to tmux, and none when the caller sets none', () => {
    const opts = [];
    const t = { readSessionEnv: (_name, _key, o) => { opts.push(o); return { value: 'id-1', answered: true, cause: null }; } };
    master.liveMasterLaunchId({ tmuxLib: t, timeout: 250 });
    master.liveMasterLaunchId({ tmuxLib: t });
    assert.deepEqual(opts, [{ timeout: 250 }, {}]);
  });
});

describe('ensureMasterSession — Codex daemon isolation (#1895)', () => {
  const CODEX_BIN = '/opt/fake/bin/codex';
  let home;
  let probed;

  beforeEach(() => {
    clearMasterRules();
    home = path.join(tmpDir, `master-home-d-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    probed = [];
    codexAdapter._internal._version.version = null;
  });

  /**
   * Make the Codex version probe answer as `version` would, recording which
   * executable it was asked about. `null` makes the probe fail.
   * @param {string|null} output - What `codex --version` prints, or null to fail.
   * @returns {void}
   */
  function codexAnswers(output) {
    codexAdapter._seams.execFileSync = (bin) => {
      probed.push(bin);
      if (output === null) throw new Error('spawn codex ENOENT');
      return output;
    };
  }

  /**
   * Ensure a Master pinned to `engine`, with every engine installed at a known
   * path, and return the tmux launch command.
   * @param {object} masterBlock - Stored master settings over the defaults.
   * @returns {{result: object, command: (string|null), env: (object|null)}} `env` is the environment tmux was handed for the pane.
   */
  function ensureWith(masterBlock) {
    const config = store.config.load();
    const saved = config.master;
    const enginesLib = {
      detectEngine: (profile) => ({ available: true, path: profile && profile.id === 'codex' ? CODEX_BIN : `/opt/fake/bin/${profile && profile.id}` }),
      resolveDefaultEngine: (cfg) => (cfg && cfg.defaultEngine) || 'claude'
    };
    try {
      config.master = { accessLevel: 'read-only', scope: 'all', autoStart: false, ...masterBlock };
      store.config.save(config);
      const tmuxLib = fakeTmux({ alive: false });
      const result = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib, enginesLib });
      return { result, command: tmuxLib.calls.length ? tmuxLib.calls[0].opts.command : null, env: tmuxLib.calls.length ? tmuxLib.calls[0].opts.env : null };
    } finally {
      config.master = saved;
      store.config.save(config);
    }
  }

  for (const version of ['0.156.1', '0.157.1']) {
    it(`isolates a Codex ${version} Master from the shared daemon, probing the exact executable`, () => {
      codexAnswers(`codex-cli ${version}\n`);
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, true);
      assert.equal(result.engine, 'codex');
      assert.ok(command.endsWith(`; ${CODEX_BIN} --no-daemon`), `the pane runs the probed executable by path: ${command}`);
      assert.ok(probed.length > 0 && probed.every((bin) => bin === CODEX_BIN), 'every probe asks the executable this launch runs');
    });
  }

  for (const version of ['0.156.1', '0.157.1']) {
    it(`with another Codex earlier on the pane's PATH, a Codex ${version} Master's final tmux command runs the install it probed (#2230)`, () => {
      const dir = path.join(tmpDir, `two-installs-${version}`);
      fs.mkdirSync(dir, { recursive: true });
      const two = twoCodexInstalls(dir, { detected: version, earlier: '0.161.0' });
      assert.equal(two.versionThePaneRuns('codex --version'), '0.161.0', 'the fixture is the reported case: by name, the pane finds the other install');
      const config = store.config.load();
      const saved = config.master;
      const failClosed = codexAdapter._seams.execFileSync;
      codexAdapter._seams.execFileSync = (bin, args, opts) => { probed.push(bin); return two.probe(bin, args, opts); };
      try {
        config.master = { accessLevel: 'read-only', scope: 'all', autoStart: false, engine: 'codex' };
        store.config.save(config);
        const tmuxLib = fakeTmux({ alive: false });
        const enginesLib = { detectEngine: () => ({ available: true, path: two.detectedPath }), resolveDefaultEngine: () => 'codex' };
        const result = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib, enginesLib });
        assert.equal(result.created, true, result.error);
        assert.equal(tmuxLib.calls.length, 1);
        const command = tmuxLib.calls[0].opts.command;
        assert.ok(probed.length > 0, 'the launch read a version');
        assert.deepEqual(probed.filter((bin) => bin !== two.detectedPath), [], 'every probe ran the detected install, by path');
        assert.equal(two.versionThePaneRuns(command), version, `run under the pane's PATH, the Master starts the install that was probed: ${command}`);
      } finally {
        codexAdapter._seams.execFileSync = failClosed;
        config.master = saved;
        store.config.save(config);
      }
    });
  }

  it('a Master ensure asks Codex its version once, and freshly again on the next ensure (#2231)', () => {
    codexAnswers('codex-cli 0.157.1\n');
    const before = probed.length;
    assert.equal(ensureWith({ engine: 'codex' }).result.created, true);
    assert.deepEqual(probed.slice(before), [CODEX_BIN], 'one ensure, one probe');
    assert.equal(ensureWith({ engine: 'codex' }).result.created, true);
    assert.deepEqual(probed.slice(before), [CODEX_BIN, CODEX_BIN], 'the next ensure asks again: a version is never kept');
  });

  it('keeps the launch mode flags and appends isolation after them', () => {
    codexAnswers('codex-cli 0.157.1\n');
    const { result, command } = ensureWith({ engine: 'codex', launchMode: 'fullAuto' });
    assert.equal(result.launchMode, 'fullAuto');
    assert.ok(command.endsWith(`; ${CODEX_BIN} --ask-for-approval never --sandbox workspace-write --no-daemon`), command);
  });

  // The bare command leaves the Master on Codex's shared background process,
  // so a Master that cannot be shown isolated does not start.
  for (const [label, output, reasonCode] of [
    ['an older version that rejects the flag', 'codex-cli 0.154.0\n', 'version_unverified'],
    ['a future version nobody has verified', 'codex-cli 0.158.0\n', 'version_unverified'],
    ['output the probe cannot parse', 'something unexpected\n', 'version_unknown'],
    ['a probe that fails', null, 'version_unknown']
  ]) {
    it(`refuses to start the Master for ${label}, and starts nothing`, () => {
      codexAnswers(output);
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, false);
      assert.equal(result.code, 'LAUNCH_ISOLATION_UNVERIFIED');
      assert.equal(result.isolation.reasonCode, reasonCode);
      assert.match(result.error, /did not start the engine for the Admin-PM/);
      assert.match(result.error, /0\.156\.1 or 0\.157\.1/, 'the message names what to install');
      assert.match(result.error, /Nothing was started/);
      assert.equal(command, null, 'no tmux session was created');
    });
  }

  describe('under the operator\'s launch-isolation override (#2229)', () => {
    let project;
    const sessions = require('../lib/sessions');
    const overrides = store.launchIsolationOverrides;
    const events = () => store.activity.query({ eventType: sessions.ISOLATION_OVERRIDDEN_EVENT }).filter((e) => e.detail && e.detail.role === 'master');
    const clearAll = () => {
      overrides.clear({ projectId: null });
      for (const row of overrides.list().projects) overrides.clear({ projectId: row.projectId });
    };

    beforeEach(() => {
      clearAll();
      store.getDb().prepare('DELETE FROM activity_log WHERE event_type = ?').run(sessions.ISOLATION_OVERRIDDEN_EVENT);
      if (!project) {
        const dir = path.join(tmpDir, 'override-master-project');
        fs.mkdirSync(dir, { recursive: true });
        project = store.projects.create({ name: 'override-master-project', path: dir, engine: 'codex' });
      }
    });

    afterEach(clearAll);

    it('a project\'s override does not start the Master: it belongs to no project', () => {
      codexAnswers('codex-cli 0.170.0\n');
      overrides.set({ projectId: project.id });
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, false);
      assert.equal(result.code, 'LAUNCH_ISOLATION_UNVERIFIED');
      assert.equal(result.isolation.reasonCode, 'version_unverified');
      assert.match(result.isolation.recovery, /An operator can instead allow this launch without isolation/);
      assert.equal(command, null, 'no tmux session was created');
      assert.deepEqual(events(), []);
    });

    for (const [label, output, refusal, versionRead] of [
      ['an unlisted version', 'codex-cli 0.170.0\n', 'version_unverified', '0.170.0'],
      ['a version that cannot be read', null, 'version_unknown', null]
    ]) {
      it(`the install-wide override starts the Master on ${label}: the exact executable, no isolation flag, and its records`, () => {
        codexAnswers(output);
        overrides.set({ projectId: null, setBy: 'jason' });
        const { result, command, env } = ensureWith({ engine: 'codex', launchMode: 'fullAuto' });
        assert.equal(result.created, true, result.error);
        assert.ok(command.endsWith(`; ${CODEX_BIN} --ask-for-approval never --sandbox workspace-write`), command);
        assert.ok(!command.includes('--no-daemon') && !command.includes('--remote'), command);
        assert.deepEqual(result.isolationOverride, { refusal, versionRead, scope: 'install', risk: sessions.ISOLATION_OVERRIDE_RISK });
        const written = events();
        assert.equal(written.length, 1);
        assert.equal(written[0].projectId, null);
        assert.equal(written[0].sessionId, null);
        // The Master has no session row: its event is tied to this launch by a
        // one-way reference to the launch id its pane was given, never the id.
        const launchId = env.TANGLECLAW_LAUNCH_ID;
        assert.ok(typeof launchId === 'string' && launchId.length > 0);
        assert.deepEqual(written[0].detail, {
          role: 'master', engineId: 'codex', versionRead, refusal, scope: 'install', setBy: 'jason', setAt: overrides.list().install.setAt,
          launchRef: sessions._overrideLaunchRef(launchId)
        });
        assert.ok(!JSON.stringify(written[0]).includes(launchId), 'the launch id itself is not in the activity log');
      });
    }

    it('the install-wide override does not start a Master whose executable is a wrapper', () => {
      codexAnswers('codex-cli 0.170.0\n');
      overrides.set({ projectId: null });
      const config = store.config.load();
      const saved = config.master;
      try {
        config.master = { accessLevel: 'read-only', scope: 'all', autoStart: false, engine: 'codex' };
        store.config.save(config);
        const tmuxLib = fakeTmux({ alive: false });
        const enginesLib = { detectEngine: () => ({ available: true, path: '/opt/fake/bin/codex-wrapper' }), resolveDefaultEngine: () => 'codex' };
        const result = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib, enginesLib });
        assert.equal(result.created, false);
        assert.equal(result.isolation.reasonCode, 'executable_unverified');
        assert.deepEqual(tmuxLib.calls, []);
      } finally {
        config.master = saved;
        store.config.save(config);
      }
      assert.deepEqual(events(), []);
    });

    it('a Master on a verified version starts isolated and carries no mark, whatever the override says', () => {
      codexAnswers('codex-cli 0.157.1\n');
      overrides.set({ projectId: null });
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, true);
      assert.ok(command.endsWith(`; ${CODEX_BIN} --no-daemon`), command);
      assert.equal('isolationOverride' in result, false);
      assert.deepEqual(events(), []);
    });
  });

  it('issues no bridge credential for a Master it refuses to start', () => {
    codexAnswers('codex-cli 0.158.0\n');
    const bridgePrincipal = require('../lib/bridge-principal');
    const realBegin = bridgePrincipal.begin;
    let begun = 0;
    bridgePrincipal.begin = (...args) => { begun += 1; return realBegin(...args); };
    try {
      assert.equal(ensureWith({ engine: 'codex' }).result.created, false);
    } finally {
      bridgePrincipal.begin = realBegin;
    }
    assert.equal(begun, 0);
  });

  it('refuses a Codex Master whose resolved executable is not named codex, whatever version it reports, and issues no credential', () => {
    codexAnswers('codex-cli 0.157.1\n');
    const WRAP = '/opt/fake/bin/codex-wrapper';
    const config = store.config.load();
    const saved = config.master;
    const bridgePrincipal = require('../lib/bridge-principal');
    const realBegin = bridgePrincipal.begin;
    let begun = 0;
    bridgePrincipal.begin = (...args) => { begun += 1; return realBegin(...args); };
    try {
      config.master = { accessLevel: 'read-only', scope: 'all', autoStart: false, engine: 'codex' };
      store.config.save(config);
      const tmuxLib = fakeTmux({ alive: false });
      const enginesLib = { detectEngine: () => ({ available: true, path: WRAP }), resolveDefaultEngine: () => 'codex' };
      const result = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib, enginesLib });
      assert.equal(result.created, false);
      assert.equal(result.code, 'LAUNCH_ISOLATION_UNVERIFIED');
      assert.equal(result.isolation.reasonCode, 'executable_unverified');
      assert.match(result.error, /real Codex executable/);
      assert.deepEqual(tmuxLib.calls, [], 'no tmux session');
      assert.equal(begun, 0, 'no bridge credential');
      assert.deepEqual(probed, [], 'the wrapper is never asked its version');
    } finally {
      bridgePrincipal.begin = realBegin;
      config.master = saved;
      store.config.save(config);
    }
  });

  it('refuses a Codex Master as a fault of its own, not a version problem, when building the command throws', () => {
    codexAnswers('codex-cli 0.157.1\n');
    const realIsolate = codexAdapter.isolateLaunch;
    codexAdapter.isolateLaunch = () => { throw new Error('builder fault'); };
    try {
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, false);
      assert.equal(result.isolation.reasonCode, 'judgment_failed');
      assert.doesNotMatch(result.error, /Install a Codex version/);
      assert.equal(command, null);
    } finally {
      codexAdapter.isolateLaunch = realIsolate;
    }
  });

  it('refuses a Codex Master when the Codex judgment is missing', () => {
    codexAnswers('codex-cli 0.157.1\n');
    const realJudge = codexAdapter.judgeLaunchCommand;
    delete codexAdapter.judgeLaunchCommand;
    try {
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, false);
      assert.equal(result.code, 'LAUNCH_ISOLATION_UNVERIFIED');
      assert.equal(result.isolation.reasonCode, 'no_judge');
      assert.equal(command, null);
    } finally {
      codexAdapter.judgeLaunchCommand = realJudge;
    }
  });

  it('refuses a Codex Master when the Codex admission check is missing, before the executable is asked anything', () => {
    codexAnswers('codex-cli 0.157.1\n');
    const realAdmit = codexAdapter.admitExecutable;
    delete codexAdapter.admitExecutable;
    try {
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, false);
      assert.equal(result.code, 'LAUNCH_ISOLATION_UNVERIFIED');
      assert.equal(result.isolation.reasonCode, 'no_judge');
      assert.equal(command, null);
      assert.deepEqual(probed, [], 'the executable is never asked its version');
    } finally {
      codexAdapter.admitExecutable = realAdmit;
    }
  });

  it('judges the command it hands to tmux: a builder that falls back to the bare name is refused, not run', () => {
    codexAnswers('codex-cli 0.157.1\n');
    const realIsolate = codexAdapter.isolateLaunch;
    // The builder answers as though it had built nothing, so the launch falls
    // through to the historical hardening, which still names `codex` by name.
    codexAdapter.isolateLaunch = (input) => ({ ...realIsolate(input), command: null });
    try {
      const { result, command } = ensureWith({ engine: 'codex' });
      assert.equal(result.created, false);
      assert.equal(result.isolation.reasonCode, 'command_not_pinned');
      assert.equal(command, null);
    } finally {
      codexAdapter.isolateLaunch = realIsolate;
    }
  });

  for (const engine of ['claude', 'aider']) {
    it(`leaves the ${engine} Master's command untouched and never probes Codex`, () => {
      codexAnswers('codex-cli 0.157.1\n');
      const { result, command } = ensureWith({ engine });
      assert.equal(result.engine, engine);
      assert.doesNotMatch(command, /--no-daemon/);
      assert.deepEqual(probed, [], 'an engine that declares no adapter is never probed');
    });
  }
});
