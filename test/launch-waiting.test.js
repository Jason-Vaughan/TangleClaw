'use strict';

/*
 * A launch that waits for its engine without holding the server's thread
 * (#4150): what goes on meanwhile, what it looks at again before it creates a
 * pane, how it is stopped, and that two of them do not mix.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');

/** The processes that held the thread while `on`: the start of each command. tmux is answered here and never run. */
const holding = { on: false, commands: [] };

// Before the product is loaded, which takes these functions out of the module once.
for (const name of ['execFileSync', 'execSync', 'spawnSync']) {
  const run = childProcess[name];
  childProcess[name] = (command, ...rest) => {
    if (!holding.on) return run(command, ...rest);
    const words = [...String(command).split(' '), ...(Array.isArray(rest[0]) ? rest[0] : [])];
    holding.commands.push(words.slice(0, 5).join(' '));
    if (words[0] !== 'tmux') return run(command, ...rest);
    if (words[1] === 'has-session') throw new Error('no such session');
    return name === 'spawnSync' ? { status: 0, stdout: '', stderr: '' } : '';
  };
}

const { setLevel, setConsoleStream } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const tmux = require('../lib/tmux');
const engines = require('../lib/engines');
const codex = require('../lib/startup-control-codex');
const compatProbe = require('../lib/codex-compat-probe');
const launchBootstrap = require('../lib/launch-bootstrap');
const launchKickoff = require('../lib/launch-kickoff');
const sessionHierarchy = require('../lib/session-hierarchy');
const serverPauses = require('../lib/server-pauses');
const sessions = require('../lib/sessions');
const { createServer } = require('../server');
const engineHealthRoutes = require('../lib/routes/engine-health-routes');
const openInstallToken = require('../lib/open-install-token');
const { standInCodexLogin } = require('./_codex-launchable');
const { operatorHeaders, bindProject } = require('./_shared-docs-callers');
const { uniqueSessionName } = require('./_tmux-session-names');
const { initRepo } = require('./_temp-repo');

const realTmux = { ...tmux };
require('./_tmux-guard').installTmuxGuard();
require('./helpers/background-tmux').throughStandIns();

const BIN = '/opt/fake/bin/codex';
const { RUN_DIRNAME, STARTING_SUFFIX } = codex._internal;

describe('a launch that waits for its engine (#4150)', () => {
  let tempDir;
  let prevBase;
  let server;
  let undoLogin;
  let realSeams;
  let counter = 0;
  /** The stand-in machine: what was started, whose socket is there, what was signalled, which panes were made. */
  let machine;
  const real = {};

  before(async () => {
    prevBase = store._getBasePath();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-waiting-'));
    store.close();
    store._setBasePath(tempDir);
    store.init();
    const config = store.config.load();
    config.projectsDir = path.join(tempDir, 'projects');
    fs.mkdirSync(config.projectsDir, { recursive: true });
    store.config.save(config);
    Object.assign(real, {
      create: tmux.createSession, has: tmux.hasSession, kill: tmux.killSession, probe: tmux.probeSession, detect: engines.detectEngine,
      bootstrap: launchBootstrap.bootstrap, kickoff: launchKickoff.kickoff
    });
    realSeams = { ...codex._seams };
    // What follows a launch looks at a pane that does not exist; it is proven elsewhere.
    launchBootstrap.bootstrap = () => Promise.resolve('fired');
    launchKickoff.kickoff = () => Promise.resolve('not-silent');
    undoLogin = standInCodexLogin(sessions);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    undoLogin();
    Object.assign(codex._seams, realSeams);
    Object.assign(tmux, { createSession: real.create, hasSession: real.has, killSession: real.kill, probeSession: real.probe });
    engines.detectEngine = real.detect;
    launchBootstrap.bootstrap = real.bootstrap;
    launchKickoff.kickoff = real.kickoff;
    await new Promise((resolve) => server.close(resolve));
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    machine = { spawned: [], open: new Set(), signals: [], panes: [], killedPanes: [], orphans: new Set(), versions: { [BIN]: '0.156.1' }, held: [] };
    const socketOf = (args) => args[2].replace('unix://', '');
    const alive = (pid) => machine.spawned.find((s) => s.pid === pid);
    Object.assign(codex._seams, {
      execFileSync: () => { throw new Error('a waiting launch asked for the version on the thread'); },
      sleep: () => { throw new Error('a waiting launch slept on the thread'); },
      execFile: (bin, args, opts, answer) => {
        const reply = () => answer(null, `codex-cli ${machine.versions[bin]}\n`);
        if (machine.holdVersions) machine.held.push({ bin, reply });
        else setImmediate(reply);
      },
      spawn: (bin, args, opts) => {
        const pid = 7000 + machine.spawned.length;
        machine.spawned.push({ bin, args, opts, pid, socketPath: socketOf(args) });
        return { pid, unref() {} };
      },
      psBirth: (pid) => (alive(pid) ? `birth of ${pid}` : ''),
      psBirthLater: async (pid) => (alive(pid) ? `birth of ${pid}` : ''),
      psCommand: (pid) => (alive(pid) ? `codex app-server --listen unix://${alive(pid).socketPath}` : ''),
      resolveSocket: (requested) => (machine.open.has(requested) ? `/private/tmp/fake/${path.basename(requested, '.sock')}` : null),
      sleepLater: () => new Promise((resolve) => { setTimeout(resolve, 1); }),
      kill: (pid, signal) => { machine.signals.push([pid, signal]); }
    });
    codex._internal._version.version = null;
    codex._internal._unanswered.clear();
    tmux.createSession = (name, opts) => { machine.panes.push({ name, ...opts }); return true; };
    tmux.hasSession = (name) => machine.orphans.has(name);
    tmux.probeSession = (name) => ({ live: machine.orphans.has(name), answered: true, cause: null });
    tmux.killSession = (name) => { machine.killedPanes.push(name); machine.orphans.delete(name); return true; };
    engines.detectEngine = (profile) => ({ available: true, path: profile.id === 'codex' ? BIN : `/opt/fake/bin/${profile.id}` });
  });

  afterEach(() => {
    sessions._launchesEnded.reason = null;
    for (const row of store.getDb().prepare("SELECT id FROM sessions WHERE status = 'active'").all()) store.sessions.kill(row.id, 'test cleanup');
    store.getDb().prepare('DELETE FROM startup_control_channels').run();
  });

  /**
   * A project of its own.
   * @param {string} [engine]
   * @param {string} [name]
   * @returns {object}
   */
  function newProject(engine = 'codex', name = `waiting-${counter + 1}`) {
    counter += 1;
    const dir = path.join(tempDir, 'projects', name);
    fs.mkdirSync(dir, { recursive: true });
    return store.projects.create({ name, path: dir, engine });
  }

  /**
   * Wait until something is so.
   * @param {() => *} holds
   * @returns {Promise<*>} What `holds` answered.
   */
  async function until(holds) {
    for (let i = 0; i < 2000; i += 1) {
      const answer = holds();
      if (answer) return answer;
      await new Promise((resolve) => { setTimeout(resolve, 1); });
    }
    throw new Error(`never so: ${holds}`);
  }

  /**
   * Start a launch and come back once its server is started and its socket is not there yet.
   * @param {object} project
   * @param {object} [options]
   * @param {object} [waiting]
   * @returns {Promise<{done: Promise<object>, server: object, finish: () => Promise<object>}>}
   */
  async function underway(project, options = {}, waiting = {}) {
    const at = machine.spawned.length;
    const done = sessions.launchSession(project.name, options, waiting);
    const started = await until(() => machine.spawned[at]);
    return { done, server: started, finish: () => { machine.open.add(started.socketPath); return done; } };
  }

  /**
   * One request to the test server.
   * @param {string} method
   * @param {string} urlPath
   * @param {object} [body]
   * @param {object} [headers] - Who asks; the operator's dashboard by default.
   * @returns {Promise<{status: number, body: object}>}
   */
  function request(method, urlPath, body, headers = operatorHeaders(server)) {
    return new Promise((resolve, reject) => {
      const text = body ? JSON.stringify(body) : '';
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers }
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
      });
      req.setTimeout(15_000, () => req.destroy(new Error(`no answer in 15 seconds: ${method} ${urlPath}`)));
      req.on('error', reject);
      req.end(text);
    });
  }

  /** @returns {string[]} Records of servers that are still starting. */
  const records = () => fs.readdirSync(path.join(tempDir, RUN_DIRNAME)).filter((name) => name.endsWith(STARTING_SUFFIX));

  /**
   * Nothing is left of a launch that was not finished.
   * @param {object} project
   * @param {object} started - Its server.
   * @returns {void}
   */
  function nothingLeft(project, started) {
    assert.equal(store.sessions.getActive(project.id), null, 'no session row');
    assert.deepEqual(machine.panes, [], 'no pane');
    assert.deepEqual(machine.signals, [[-started.pid, 'SIGTERM']], 'its server is ended');
    assert.deepEqual(records(), [], 'and so is the record of it');
    assert.equal(sessions.claimLaunchInFlight(project.name), true, 'the project may be launched again');
    sessions.releaseLaunchInFlight(project.name);
  }

  describe('while it waits', () => {
    it('the server answers other requests, and the launch then ends as ever', async () => {
      const project = newProject();
      const other = newProject('claude');
      let answered = false;
      const launch = request('POST', `/api/sessions/${project.name}`, { primePrompt: false }).then((res) => { answered = true; return res; });
      const started = await until(() => machine.spawned[0]);
      assert.equal((await request('GET', '/api/projects')).status, 200);
      assert.equal((await request('GET', `/api/sessions/${other.name}/status`)).body.project, other.name);
      assert.equal(answered, false);
      machine.open.add(started.socketPath);
      const res = await launch;
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const channel = store.startupControlChannels.getOpenBySession(res.body.sessionId);
      assert.equal(channel.adapterState.pid, started.pid);
      assert.equal(channel.adapterState.birth, `birth of ${started.pid}`);
      assert.deepEqual(records(), []);
    });

    it('no other launch of the project starts, whatever it is called by then', async () => {
      const project = newProject();
      const launch = await underway(project);
      assert.equal(sessions.launchSession(project.name).code, 'LAUNCH_IN_FLIGHT');
      assert.equal((await sessions.launchSession(project.name, {}, {})).code, 'LAUNCH_IN_FLIGHT');
      assert.equal(sessions.launchSessionAsync(project.name).code, 'ALREADY_STARTING');
      const res = await request('POST', `/api/sessions/${project.name}`, {});
      assert.deepEqual([res.status, res.body.code], [409, 'LAUNCH_IN_FLIGHT']);
      store.projects.update(project.id, { name: `${project.name}-renamed` });
      assert.equal(sessions.launchSession(`${project.name}-renamed`).code, 'LAUNCH_IN_FLIGHT');
      assert.equal((await sessions.launchSession(`${project.name}-renamed`, {}, {})).code, 'LAUNCH_IN_FLIGHT');
      assert.equal(machine.spawned.length, 1);
      await launch.finish();
    });
  });

  it('runs through in one stretch when its engine has nothing to wait for', async () => {
    const project = newProject('claude');
    const launch = sessions.launchSession(project.name, {}, { recheck: () => { throw new Error('there was no wait to look back on'); } });
    assert.ok(store.sessions.getActive(project.id), 'the session is there before anything else had a turn');
    assert.equal((await launch).error, null);
  });

  it('gives the project free again after every end', async () => {
    const project = newProject();
    const free = () => { const is = sessions.claimLaunchInFlight(project.name); sessions.releaseLaunchInFlight(project.name); return is; };
    const { session } = await (await underway(project)).finish();
    assert.ok(session);
    assert.equal(free(), true, 'after a start');
    machine.orphans.add(session.tmuxSession);
    assert.match((await sessions.launchSession(project.name, {}, {})).error, /already active/);
    assert.equal(free(), true, 'after a refusal');
    store.sessions.kill(session.id, 'test');
    engines.detectEngine = () => { throw new Error('broken'); };
    await assert.rejects(sessions.launchSession(project.name, {}, {}), /^Error: broken$/);
    assert.equal(free(), true, 'after a step that threw before the wait');
    engines.detectEngine = () => ({ available: true, path: BIN });
    const launch = await underway(project, {}, { recheck: () => { throw new Error('broken later'); } });
    await assert.rejects(launch.finish(), /^Error: broken later$/);
    assert.equal(free(), true, 'after a step that threw after the wait');
    assert.deepEqual([machine.signals, records()], [[[-launch.server.pid, 'SIGTERM']], []], 'and its server is ended');
  });

  it('ends the server of a launch that held the thread and threw', () => {
    codex._seams.execFileSync = () => 'codex-cli 0.156.1\n';
    codex._seams.resolveSocket = (requested) => requested;
    tmux.hasSession = () => { throw new Error('tmux broke'); };
    assert.throws(() => sessions.launchSession(newProject().name), /^Error: tmux broke$/);
    assert.deepEqual([machine.signals, records()], [[[-machine.spawned[0].pid, 'SIGTERM']], []]);
  });

  describe('says what it does', () => {
    it('step by step, and is at none while it waits', async (t) => {
      const seen = [];
      let step = null;
      t.mock.method(serverPauses, 'step', (name) => {
        const ended = step;
        step = name;
        if (name !== null && name !== seen.at(-1)) seen.push(name);
        return ended;
      });
      const launch = await underway(newProject());
      assert.equal(step, null);
      await launch.finish();
      assert.equal(step, null);
      assert.deepEqual(seen.slice(seen.indexOf('snapshot')), ['snapshot', 'engine admission', 'channel version', 'channel start',
        'channel socket', 'isolation check', 'tmux check', 'engine session files and folder trust', 'tmux create', 'session row', 'after create']);
    });

    it('and how long the version, the start and the socket of its server took', async () => {
      const lines = [];
      setConsoleStream({ write: (line) => { lines.push(line); return true; } });
      setLevel('info');
      try {
        const launch = await underway(newProject());
        await new Promise((resolve) => { setTimeout(resolve, 60); });
        await launch.finish();
      } finally {
        setLevel('error');
        setConsoleStream(null);
      }
      const line = lines.find((text) => text.includes('startupControl channel started for a launch'));
      const [, , , socketMs] = /versionMs=(\d+) startMs=(\d+) socketMs=(\d+)/.exec(line);
      assert.ok(Number(socketMs) >= 50, line);
    });
  });

  // Each one stops the server for as long as it runs. A launch that needs one more should ask before it starts
  // (`lib/launch-warmup.js`), join two questions, or wait without holding the thread; the limit is what it needs today.
  it('starts at most 15 processes that hold the thread', async () => {
    const project = newProject('codex', uniqueSessionName('waiting-count'));
    const git = (...args) => childProcess.execFileSync('git', ['-C', project.path, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
    initRepo(project.path);
    git('commit', '-q', '--allow-empty', '-m', 'first');
    Object.assign(tmux, { createSession: realTmux.createSession, hasSession: realTmux.hasSession, killSession: realTmux.killSession, probeSession: realTmux.probeSession });
    // Its own birth is asked once in the life of a server, not once for each launch.
    codex._seams.psBirth = (pid) => { if (pid !== process.pid) holding.commands.push('ps'); return `birth of ${pid}`; };
    holding.commands = [];
    holding.on = true;
    let result;
    try {
      const launch = await underway(project);
      result = await launch.finish();
    } finally {
      holding.on = false;
    }
    assert.ok(result.session, result.error);
    assert.ok(holding.commands.length <= 15, `${holding.commands.length} processes:\n${holding.commands.join('\n')}`);
  });

  describe('on a Codex version that has to be checked first', () => {
    const NEW = '0.998.0';
    let bin;
    let workers;
    let probeSeams;

    beforeEach(() => {
      bin = path.join(tempDir, 'codex');
      fs.writeFileSync(bin, `a new Codex ${counter}`, { mode: 0o700 });
      machine.versions[bin] = NEW;
      engines.detectEngine = () => ({ available: true, path: bin });
      workers = [];
      probeSeams = { ...compatProbe._seams };
      compatProbe._seams.spawnSync = () => { throw new Error('the check held the thread'); };
      compatProbe._seams.spawn = () => {
        const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} });
        workers.push(Object.assign(new EventEmitter(), { pid: null, stdout: stream(), stderr: stream() }));
        return workers.at(-1);
      };
    });

    afterEach(() => { Object.assign(compatProbe._seams, probeSeams); });

    /** The check ends well. */
    const passes = () => {
      workers[0].stdout.emit('data', JSON.stringify({ compatible: true, evidence: { initialize: { serverVersion: NEW } } }));
      workers[0].emit('close', 0);
    };

    it('the server goes on, one check serves two launches, and one that holds the thread is refused at once', async () => {
      const [one, two, onThread] = [newProject(), newProject(), newProject()];
      const launches = [one, two].map((project) => request('POST', `/api/sessions/${project.name}`, {}));
      await until(() => workers.length === 1);
      assert.equal((await request('GET', '/api/projects')).status, 200);

      codex._seams.execFileSync = () => `codex-cli ${NEW}\n`;
      const refused = sessions.launchSession(onThread.name);
      assert.deepEqual([refused.session, refused.code, refused.diagnostic.retryable], [null, 'ENGINE_CHECK_RUNNING', true]);
      assert.match(refused.error, /checking this version for another session.*Launch it again in half a minute/);
      assert.doesNotMatch(refused.error, /npm install/);
      assert.deepEqual(machine.spawned, [], 'no server before the version is known');

      passes();
      await until(() => machine.spawned.length === 2);
      for (const { socketPath } of machine.spawned) machine.open.add(socketPath);
      for (const answer of await Promise.all(launches)) assert.equal(answer.status, 201, JSON.stringify(answer.body));
      assert.equal(workers.length, 1);
      assert.equal(machine.panes.length, 2);
    });

    it('a kill meanwhile stops the launch', async () => {
      const project = newProject();
      const launch = request('POST', `/api/sessions/${project.name}`, {});
      await until(() => workers.length === 1);
      assert.equal((await request('DELETE', `/api/sessions/${project.name}`, undefined, operatorHeaders(server))).status, 200);
      passes();
      const answer = await launch;
      assert.deepEqual([answer.status, answer.body.code], [409, 'LAUNCH_STOPPED']);
      assert.deepEqual([machine.panes, store.sessions.getActive(project.id)], [[], null]);
    });

    it('the shutdown gives the check\'s lock back', async () => {
      const project = newProject();
      const launch = request('POST', `/api/sessions/${project.name}`, {});
      await until(() => workers.length === 1);
      const locks = () => fs.readdirSync(path.join(tempDir, 'codex-compatibility', 'locks'));
      assert.equal(locks().length, 1);
      sessions.stopWaitingLaunches('TangleClaw is shutting down');
      codex.stop();
      assert.deepEqual(locks(), []);
      workers[0].emit('close', null);
      assert.equal((await launch).body.code, 'LAUNCH_STOPPED');
    });
  });

  describe('before it creates a pane it looks again', () => {
    /** Each change, by the name the refusal gives it. */
    const CHANGES = {
      'the project': (project) => store.projects.update(project.id, { name: `${project.name}-new` }),
      'the project settings': (project) => store.projectConfig.save(project.path, { ...store.projectConfig.load(project.path), silentPrime: false, defaultLaunchMode: 'fullAuto' }),
      'the engine profile': () => {
        const realResolve = engines.resolveProfile;
        engines.resolveProfile = (id) => ({ ...realResolve(id), name: 'another' });
        return () => { engines.resolveProfile = realResolve; };
      },
      'the default model or effort': () => {
        const config = store.config.load();
        store.config.save({ ...config, defaultEngine: 'codex', defaultEffort: 'high' });
        return () => store.config.save(config);
      },
      'the address or home of TangleClaw': () => {
        const config = store.config.load();
        store.config.save({ ...config, serverPort: 3999 });
        return () => store.config.save(config);
      },
      'the rules or shared documents': (project) => { store.sessionRules.create({ content: 'A new rule', projectId: project.id }); }
    };

    for (const [what, change] of Object.entries(CHANGES)) {
      it(`and starts nothing when ${what} changed`, async () => {
        const project = newProject();
        const launch = await underway(project);
        const undo = change(project);
        const result = await launch.finish();
        if (typeof undo === 'function') undo();
        assert.equal(result.code, 'LAUNCH_INPUTS_CHANGED', JSON.stringify(result.error));
        assert.deepEqual(result.changed, [what]);
        assert.ok(result.error.includes(what));
        assert.equal(result.diagnostic.retryable, true);
        nothingLeft(project, launch.server);
      });
    }

    it('and starts when only settings changed that it does not use', async (t) => {
      const config = store.config.load();
      const home = process.env.CODEX_HOME;
      process.env.CODEX_HOME = tempDir;
      t.after(() => { if (home === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = home; });
      const models = ['gpt-6-luna', 'gpt-6.2-sol'].map((slug) => ({ slug, display_name: slug, visibility: 'list', supported_reasoning_levels: [] }));
      fs.writeFileSync(path.join(tempDir, 'models_cache.json'), JSON.stringify({ fetched_at: new Date().toISOString(), client_version: '0.156.1', models }));
      const own = newProject();
      store.projectConfig.save(own.path, { engine: 'codex', model: 'gpt-6-luna' });
      const unused = [
        [newProject(), { effort: null }, { defaultEffort: 'high', pollIntervalMs: 1234 }],
        [own, {}, { defaultModel: 'gpt-6.2-sol' }] // it has a model of its own
      ];
      try {
        for (const [project, options, change] of unused) {
          store.config.save({ ...config, defaultEngine: 'codex' });
          const launch = await underway(project, options);
          store.config.save({ ...config, defaultEngine: 'codex', ...change });
          assert.equal((await launch.finish()).error, null);
        }
      } finally {
        store.config.save(config);
      }
    });

    it('and starts nothing when something changed during the first of its waits', async () => {
      const project = newProject();
      machine.holdVersions = true;
      const done = sessions.launchSession(project.name, {}, {});
      await until(() => machine.held.length === 1);
      store.projectConfig.save(project.path, { ...store.projectConfig.load(project.path), effort: 'low' });
      machine.held[0].reply();
      const started = await until(() => machine.spawned[0]);
      machine.open.add(started.socketPath);
      const result = await done;
      assert.deepEqual([result.code, result.changed], ['LAUNCH_INPUTS_CHANGED', ['the project settings']]);
      nothingLeft(project, started);
    });

    it('and names no value of the profile that holds a key', async () => {
      const orchestration = require('../lib/orchestration');
      const realResolve = orchestration.resolveLaunchProfile;
      let key = 'first-secret';
      orchestration.resolveLaunchProfile = () => ({ baseUrl: 'http://localhost:4000/v1', model: 'm', apiKey: key, profileName: 'p' });
      try {
        const project = newProject();
        const launch = await underway(project);
        key = 'second-secret';
        const result = await launch.finish();
        assert.deepEqual(result.changed, ['the orchestration profile']);
        assert.doesNotMatch(JSON.stringify(result), /secret/);
      } finally {
        orchestration.resolveLaunchProfile = realResolve;
      }
    });

    it('and starts nothing for a project that was archived or deleted', async () => {
      for (const [end, word] of [['archive', 'archived'], ['delete', 'removed']]) {
        machine.signals.length = 0;
        const project = newProject();
        const launch = await underway(project);
        store.projects[end](project.id);
        const result = await launch.finish();
        assert.equal(result.code, 'LAUNCH_INPUTS_CHANGED');
        assert.ok(result.error.includes(word), result.error);
        nothingLeft(project, launch.server);
      }
    });

    it('and starts nothing beside a session that appeared', async () => {
      const project = newProject();
      const launch = await underway(project);
      const { sessionId } = bindProject(project);
      const result = await launch.finish();
      assert.match(result.error, /^Session already active for /);
      assert.equal(store.sessions.getActive(project.id).id, sessionId);
      assert.deepEqual(machine.panes, []);
      assert.deepEqual(machine.signals, [[-launch.server.pid, 'SIGTERM']]);
    });

    it('and obeys a stop or a new hold, but not a hold it was started under', async () => {
      for (const [state, code] of [['stopped', 'CONTROL_STOPPED'], ['held', 'CONTROL_HELD']]) {
        machine.signals.length = 0;
        const project = newProject();
        const made = await request('POST', '/api/control/assignments', { projectId: project.id, requestId: crypto.randomUUID(), issueRef: '#4150', authority: {} });
        assert.equal(made.status, 201, JSON.stringify(made.body));
        const { assignmentId } = made.body.assignment;
        const launch = await underway(project);
        store.control.setAssignmentState(assignmentId, { state, state_generation: 2 });
        const result = await launch.finish();
        assert.equal(result.code, code);
        assert.equal(result.controlRefusal.status, 423);
        nothingLeft(project, launch.server);
        if (state === 'held') assert.equal((await (await underway(project)).finish()).error, null);
      }
    });

    it('and asks the caller\'s own conditions, whose refusal comes back as it was given', async () => {
      const project = newProject();
      const refusal = { code: 'NOT_ANY_MORE', error: 'no longer allowed' };
      const launch = await underway(project, {}, { recheck: () => refusal });
      const result = await launch.finish();
      assert.deepEqual([result.code, result.error, result.recheckRefusal], [refusal.code, refusal.error, refusal]);
      nothingLeft(project, launch.server);
    });

    it('through the route: an authority that was taken away refuses the launch, with one receipt', async () => {
      const superior = newProject('claude');
      const project = newProject();
      sessionHierarchy.setConfig(project, { reportsTo: superior.name, delegatedScope: ['launch'] });
      const { headers } = bindProject(superior);
      const launch = request('POST', `/api/sessions/${project.name}`, { continuityMode: 'continue' }, headers);
      const started = await until(() => machine.spawned[0]);
      sessionHierarchy.setConfig(project, { reportsTo: superior.name, delegatedScope: ['wrap'] });
      machine.open.add(started.socketPath);
      const res = await launch;
      assert.deepEqual([res.status, res.body.code], [403, 'DELEGATED_LAUNCH_AUTHORITY_REVOKED'], JSON.stringify(res.body));
      const receipts = store.activity.query({ projectId: project.id, eventType: 'session.delegated_launch', limit: 10 });
      assert.deepEqual(receipts.map((r) => [r.detail.outcome, r.detail.code]), [['refused', 'DELEGATED_LAUNCH_AUTHORITY_REVOKED']]);
      nothingLeft(project, started);
    });

    it('through the route: a changed basis answers 409 with what changed', async () => {
      const project = newProject();
      const launch = request('POST', `/api/sessions/${project.name}`, {});
      const started = await until(() => machine.spawned[0]);
      store.sessionRules.create({ content: 'A new rule', projectId: project.id });
      machine.open.add(started.socketPath);
      const res = await launch;
      assert.deepEqual([res.status, res.body.code, res.body.changed], [409, 'LAUNCH_INPUTS_CHANGED', ['the rules or shared documents']]);
    });
  });

  describe('when it is stopped', () => {
    it('by a kill: that is answered at once, and the launch ends itself', async () => {
      const project = newProject();
      const launch = request('POST', `/api/sessions/${project.name}`, {});
      const started = await until(() => machine.spawned[0]);
      const killed = await request('DELETE', `/api/sessions/${project.name}`, {});
      assert.deepEqual([killed.status, killed.body], [200, { ok: true, project: project.name, stoppedLaunch: true }]);
      const res = await launch;
      assert.deepEqual([res.status, res.body.code], [409, 'LAUNCH_STOPPED'], JSON.stringify(res.body));
      nothingLeft(project, started);
      assert.equal(sessions.killSession(project.name).error, `No active session for "${project.name}"`);
    });

    it('by a kill that also finds an orphaned pane', async () => {
      const project = newProject();
      const launch = await underway(project);
      machine.orphans.add(tmux.toSessionName(project.name));
      assert.deepEqual(sessions.killSession(project.name), { session: null, reconciled: true, stoppedLaunch: true, error: null });
      assert.equal(machine.killedPanes.length, 1);
      assert.equal((await launch.done).code, 'LAUNCH_STOPPED');
    });

    it('by a kill while the version is still being asked: no server is started', async () => {
      const project = newProject();
      machine.holdVersions = true;
      const done = sessions.launchSession(project.name, {}, {});
      await until(() => machine.held.length === 1);
      assert.equal(sessions.killSession(project.name).stoppedLaunch, true);
      machine.held[0].reply();
      assert.equal((await done).code, 'LAUNCH_STOPPED');
      assert.deepEqual(machine.spawned, []);
    });

    it('by the shutdown: its server is ended before the process goes', async () => {
      const project = newProject();
      const launch = await underway(project);
      await until(() => records().length === 1);
      assert.equal(sessions.stopWaitingLaunches('TangleClaw is shutting down'), 1);
      codex.stop();
      assert.deepEqual(machine.signals, [[-launch.server.pid, 'SIGTERM']]);
      assert.deepEqual(records(), []);
      const result = await launch.done;
      assert.equal(result.code, 'LAUNCH_STOPPED');
      assert.match(result.error, /TangleClaw is shutting down/);
      assert.deepEqual(machine.panes, []);
      assert.deepEqual(records(), []);
    });

    it('and none begins after that, whoever starts it', async () => {
      const project = newProject();
      assert.equal(sessions.stopWaitingLaunches('TangleClaw is shutting down'), 0);
      const res = await request('POST', `/api/sessions/${project.name}`, {});
      assert.deepEqual([res.status, res.body.code], [409, 'LAUNCH_STOPPED']);
      assert.match(res.body.error, /TangleClaw is shutting down/);
      assert.equal(sessions.launchSession(project.name).code, 'LAUNCH_STOPPED');
      assert.deepEqual([machine.spawned, machine.panes], [[], []]);
    });

    describe('from the box about a crashed engine', () => {
      const failover = (project, action, extra = {}) => request('POST', `/api/sessions/${project.name}/engine-failover`,
        { action, userConfirmed: true, ...extra }, { ...operatorHeaders(server), 'x-tc-open-token': openInstallToken.mint() });

      /**
       * A project whose last session crashed.
       * @returns {object}
       */
      function crashedProject() {
        const project = newProject();
        store.sessions.markCrashed(bindProject(project).sessionId, 'tmux session died');
        return project;
      }

      for (const [what, make] of [['after a crash', crashedProject], ['when it is the first launch ever', newProject]]) {
        it(`by a kill, ${what}: no session appears`, async () => {
          const project = make();
          const launch = await underway(project);
          const killed = await failover(project, 'kill');
          assert.deepEqual([killed.status, killed.body], [200, { project: project.name, action: 'kill', killed: true, stoppedLaunch: true }]);
          assert.equal((await launch.finish()).code, 'LAUNCH_STOPPED');
          nothingLeft(project, launch.server);
        });
      }

      it('but not by a restart or a swap: they say what is going on and touch nothing', async () => {
        const project = crashedProject();
        const launch = await underway(project);
        engineHealthRoutes._suppressed.set(project.name, 1);
        for (const [action, extra] of [['restart', {}], ['swap', { targetEngine: 'claude' }]]) {
          const refused = await failover(project, action, extra);
          assert.deepEqual([refused.status, refused.body.code], [409, 'LAUNCH_IN_FLIGHT']);
          assert.match(refused.body.error, /already starting for ".*press Kill first/);
        }
        assert.equal(engineHealthRoutes._suppressed.delete(project.name), true, 'what was known about the crash is still known');
        assert.ok((await launch.finish()).session, 'and the launch goes on');
      });

      it('and a kill with nothing to stop answers as before', async () => {
        const killed = await failover(crashedProject(), 'kill');
        assert.deepEqual([killed.status, 'stoppedLaunch' in killed.body], [200, false]);
        assert.equal((await failover(newProject(), 'kill')).status, 404);
      });
    });

    it('but the shutdown leaves the server of a session that has started', async () => {
      const { session } = await (await underway(newProject())).finish();
      codex.stop();
      assert.deepEqual(machine.signals, []);
      assert.ok(store.startupControlChannels.getOpenBySession(session.id));
    });
  });

  it('keeps two launches apart that wait at the same time, on two versions of the engine', async () => {
    const OLD = '/opt/other/bin/codex';
    machine.versions[OLD] = '0.157.1';
    machine.holdVersions = true;
    const [first, second, third] = [newProject(), newProject(), newProject()];
    const paths = [BIN, OLD, BIN];
    engines.detectEngine = () => ({ available: true, path: paths.shift() });
    for (const p of [first, second, third]) store.sessionRules.create({ content: `The rule of ${p.name}.`, projectId: p.id });
    const done = [first, second, third].map((p) => sessions.launchSession(p.name, {}, {}));
    await until(() => machine.held.length === 3);
    // The one whose version has no channel answers between the other two.
    machine.held[0].reply();
    machine.held[1].reply();
    machine.held[2].reply();
    await until(() => machine.spawned.length === 2);
    const of = (p) => machine.spawned.find((s) => s.opts.cwd === p.path);
    machine.open.add(of(third).socketPath);
    const last = await done[2];
    machine.open.add(of(first).socketPath);
    const results = [await done[0], await done[1], last];
    assert.deepEqual(results.map((r) => r.error), [null, null, null]);

    [first, second, third].forEach((p, i) => {
      const { session } = results[i];
      const pane = machine.panes.find((x) => x.cwd === p.path);
      const sequence = store.launchSequences.getBySession(session.id);
      assert.equal(session.projectId, p.id);
      assert.equal(pane.env.TANGLECLAW_PROJECT_ID, String(p.id));
      assert.equal(pane.env.TANGLECLAW_LAUNCH_ID, sequence.launchId);
      const text = JSON.stringify(store.launchSequences.listSteps(sequence.id, 1));
      assert.deepEqual([first, second, third].filter((q) => text.includes(`The rule of ${q.name}.`)), [p]);
      const channel = store.startupControlChannels.getOpenBySession(session.id);
      if (p === second) {
        assert.equal(channel, null);
        assert.ok(pane.command.includes(`${OLD} --no-daemon`), pane.command);
        return;
      }
      assert.equal(channel.adapterState.pid, of(p).pid);
      assert.equal(channel.adapterState.engineVersion, '0.156.1');
      assert.equal(of(p).opts.env.TANGLECLAW_LAUNCH_ID, sequence.launchId);
      assert.ok(pane.command.includes(`${BIN} --remote unix://${channel.adapterState.resolvedSocketPath}`), pane.command);
      assert.equal(path.basename(channel.adapterState.resolvedSocketPath), path.basename(of(p).socketPath, '.sock'));
    });
  });

  describe('the adapter', () => {
    /**
     * Prepare a launch that does not hold the thread.
     * @param {object} deps - Seams that differ.
     * @param {() => boolean} [stopped]
     * @returns {Promise<object>}
     */
    const prepare = async (deps, stopped) => codex.prepareLaunchAwaiting({
      project: { name: 'p', path: tempDir }, engineProfile: { launch: { shellCommand: 'codex' } }, launchCmd: 'codex', enginePath: BIN, stopped
    }, deps);

    it('hands over no server that was ready only after the launch was stopped', async () => {
      let stopped = false;
      const answer = await prepare({ sleepLater: async () => { stopped = true; machine.open.add(machine.spawned[0].socketPath); } }, () => stopped);
      assert.deepEqual([answer.ok, answer.reason], [false, 'the launch was stopped']);
      assert.deepEqual(machine.signals, [[-machine.spawned[0].pid, 'SIGTERM']]);
      assert.deepEqual(records(), []);
    });

    it('writes no record again for a server that the shutdown ended while its birth was asked', async () => {
      let left;
      const answer = await prepare({
        psBirthLater: async (pid) => { codex.stop(); return `birth of ${pid}`; },
        sleepLater: async () => { left = records(); machine.open.add(machine.spawned[0].socketPath); }
      });
      assert.deepEqual(left, []);
      codex.abandonLaunch(answer.handle, 'test');
    });

    it('looks once more when its last wait ended after the limit', async () => {
      let at = 0;
      const answer = await prepare({
        now: () => at,
        sleepLater: async () => { at += 60_000; machine.open.add(machine.spawned[0].socketPath); }
      });
      assert.equal(answer.ok, true);
      codex.abandonLaunch(answer.handle, 'test');
    });

    it('ends a server that never opens its socket', async () => {
      let at = 0;
      const answer = await prepare({ now: () => (at += 2000) });
      assert.match(answer.reason, /did not open its socket/);
      assert.deepEqual(machine.signals, [[-machine.spawned[0].pid, 'SIGTERM']]);
    });

    it('takes a version that cannot be read as one that is not there', async () => {
      codex._seams.execFile = (bin, args, opts, reply) => setImmediate(() => reply(new Error('no such file')));
      assert.equal((await codex.probeForLaunchAwaiting({ enginePath: BIN })).version, null);
    });

    it('reads a real process\'s birth the same way with and without holding the thread', async () => {
      assert.equal(await realSeams.psBirthLater(process.pid), realSeams.psBirth(process.pid));
      assert.equal(await realSeams.psBirthLater(2 ** 22 + 1), '');
    });
  });
});
