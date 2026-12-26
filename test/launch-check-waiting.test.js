'use strict';

/*
 * The check before a launch asks several programs. It does not hold the
 * server's thread while they answer (#4359), and says what the check that does
 * hold it says. `ls` is the real one; tmux, Codex and Claude are stand-ins.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

/** The commands that held the thread. */
const held = [];

// Before the product is loaded, which takes these functions out of the module once.
for (const name of ['execFileSync', 'execSync', 'spawnSync']) {
  const run = childProcess[name];
  childProcess[name] = (command, ...rest) => {
    held.push([command, ...(Array.isArray(rest[0]) ? rest[0] : [])].join(' '));
    return run(command, ...rest);
  };
}

// Reads that time out here do so on purpose, and are logged as errors.
require('../lib/logger').setConsoleStream({ write: () => true });

const store = require('../lib/store');
const tmux = require('../lib/tmux');
const serverPauses = require('../lib/server-pauses');
const sessionHierarchy = require('../lib/session-hierarchy');
const sessions = require('../lib/sessions');
const { createServer } = require('../server');
const { operatorHeaders, bindProject } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

const LOGGED_OUT = 'Not logged in';

describe('the check before a launch, without holding the server (#4359)', () => {
  let dir;
  let server;
  let counter = 0;
  const saved = {};
  const inDir = (...parts) => path.join(dir, ...parts);
  const asked = () => (fs.existsSync(inDir('asked')) ? fs.readFileSync(inDir('asked'), 'utf8').trim().split('\n') : []);

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-check-'));
    Object.assign(saved, { base: store._getBasePath(), path: process.env.PATH, homedir: os.homedir, socket: tmux.TCC_SOCKET, execFile: tmux._async.execFile });
    store.close();
    store._setBasePath(inDir('base'));
    store.init();
    const config = store.config.load();
    config.projectsDir = inDir('home', 'projects');
    for (const folder of [config.projectsDir, inDir('home', 'Documents'), inDir('bin')]) fs.mkdirSync(folder, { recursive: true });
    store.config.save(config);
    const program = (name, script) => fs.writeFileSync(inDir('bin', name), `#!/bin/sh\necho "${name} $*" >> "${dir}/asked"\ncd "${dir}/state" || exit 9\n${script}\n`, { mode: 0o755 });
    program('tmux', `
      absent() { echo "can't find session" >&2; exit 1; }
      [ -e broken ] && { echo "something else" >&2; exit 1; }
      case "$*" in
        *" list-sessions") [ -e tcc-server ] || { echo "no server running" >&2; exit 1; } ;;
        *"has-session -t =tc-tcc-anchor:") [ -e tcc-server ] || absent ;;
        "-L "*" has-session"*) [ -e tcc-session ] || absent ;;
        "has-session"*) [ -e session ] || absent ;;
        "-L "*" run-shell"*) [ -e tcc-reads ] ;;
        "run-shell"*) [ -e default-reads ] ;;
      esac`);
    program('codex', 'while [ -e wait ]; do sleep 0.02; done; cat login >&2');
    program('claude', '');
    process.env.PATH = `${inDir('bin')}:/usr/bin:/bin`;
    os.homedir = () => inDir('home');
    tmux.TCC_SOCKET = 'tc-check-stand-in';
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    process.env.PATH = saved.path;
    os.homedir = saved.homedir;
    tmux.TCC_SOCKET = saved.socket;
    store.close();
    store._setBasePath(saved.base);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => state());

  /**
   * Set what the stand-ins answer, and forget what they were asked.
   * @param {...string} facts - What is there; see the stand-in for tmux.
   * @returns {void}
   */
  function state(...facts) {
    fs.rmSync(inDir('state'), { recursive: true, force: true });
    fs.mkdirSync(inDir('state'));
    fs.writeFileSync(inDir('state', 'login'), 'Logged in using ChatGPT\n');
    for (const fact of facts) fs.writeFileSync(inDir('state', fact), '');
    forget();
  }

  /** Forget what was asked. */
  function forget() {
    held.length = 0;
    fs.rmSync(inDir('asked'), { force: true });
  }

  /**
   * A project of its own.
   * @param {string} [engine]
   * @param {string} [parent] - `Documents` is one of the folders macOS protects.
   * @returns {object}
   */
  function newProject(engine = 'claude', parent = 'projects') {
    counter += 1;
    const folder = inDir('home', parent, `check-${counter}`);
    fs.mkdirSync(folder, { recursive: true });
    return store.projects.create({ name: `check-${counter}`, path: folder, engine });
  }

  /**
   * One request to the test server.
   * @param {string} method
   * @param {string} urlPath
   * @param {object} [body]
   * @param {object} [headers] - Who asks; the operator's dashboard by default.
   * @returns {Promise<{status: number, body: object}>}
   */
  function request(method, urlPath, body = {}, headers = operatorHeaders(server)) {
    return new Promise((resolve, reject) => {
      const text = JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers }
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(text);
    });
  }

  /** Come back once Codex was asked, and has not answered. */
  async function untilCodexIsAsked() {
    while (!asked().includes('codex login status')) await new Promise((resolve) => { setTimeout(resolve, 5); });
  }

  describe('says what the check that holds the thread says, asks the same, and holds nothing', () => {
    const inProtectedFolder = () => newProject('claude', 'Documents');
    const withSession = () => {
      const project = newProject();
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: `${project.name}-pane` });
      return project;
    };
    const unlike = (change) => () => { const project = newProject(); change(project.path); return project; };
    const TMUX = 'workspace_readable_by_tmux_server';
    for (const [what, make, facts, code, last] of [
      ['all is well', newProject, [], null, 'no_wrap_running'],
      ['no such project', () => ({ name: 'nobody' }), [], 'WORKSPACE_MISSING', 'project_exists'],
      ['no such folder', unlike((folder) => fs.rmdirSync(folder)), [], 'WORKSPACE_MISSING', 'workspace_readable'],
      ['a file', unlike((folder) => { fs.rmdirSync(folder); fs.writeFileSync(folder, ''); }), [], 'WORKSPACE_MISSING', 'workspace_is_directory'],
      ['a folder it may not read', unlike((folder) => fs.chmodSync(folder, 0)), [], 'TCC_PERMISSION_DENIED', 'workspace_readable'],
      ['a protected folder its tmux server reads', inProtectedFolder, ['tcc-server', 'tcc-reads'], null, 'no_wrap_running'],
      ['one that only the default server reads', inProtectedFolder, ['tcc-server', 'default-reads'], null, 'no_wrap_running'],
      ['one that no server reads', inProtectedFolder, ['tcc-server'], 'TCC_PERMISSION_DENIED', TMUX],
      ['one whose server is not up', inProtectedFolder, [], null, 'no_wrap_running'],
      ['no such engine on this machine', () => newProject('aider'), [], 'ENGINE_BINARY_MISSING', 'engine_binary_available'],
      ['Codex, logged in', () => newProject('codex'), [], null, 'no_wrap_running'],
      ['Codex, not logged in', () => newProject('codex'), [LOGGED_OUT], 'ENGINE_AUTH_REQUIRED', 'engine_authenticated'],
      ['a session that runs', withSession, ['session'], null, 'existing_session_answers'],
      ['a session that is gone', withSession, [], null, 'existing_session_answers'],
      ['a session tmux cannot tell about', withSession, ['broken'], 'LAUNCH_TIMEOUT', 'existing_session_answers']
    ]) {
      it(what, async (t) => {
        if (code === 'TCC_PERMISSION_DENIED' && last === 'workspace_readable' && process.getuid() === 0) return t.skip('root reads every folder');
        const { name } = make();
        state(...facts);
        if (facts.includes(LOGGED_OUT)) fs.writeFileSync(inDir('state', 'login'), LOGGED_OUT);
        const holding = sessions.preflightSessionLaunch(name);
        const askedByIt = asked();
        assert.ok(held.length > 0 || name === 'nobody', 'the other check does hold the thread, so there is something to compare');
        assert.deepEqual([holding.code, holding.checks.at(-1).id], [code, last]);
        forget();
        assert.deepEqual(await sessions.preflightSessionLaunch(name, {}, true), holding);
        assert.deepEqual(asked(), [...new Set(askedByIt)], 'the check that holds the thread asks once more for a session that is gone');
        assert.deepEqual(held, []);
      });
    }

    it('a session whose window is gone and whose engine is somebody else\'s: only the repair holds the thread', async () => {
      const { name } = withSession();
      state('tcc-session');
      const holding = sessions.preflightSessionLaunch(name);
      assert.deepEqual(holding.checks.at(-1), { id: 'existing_session_answers', ok: false, detail: 'tcc-identity-mismatch' });
      forget();
      assert.deepEqual(await sessions.preflightSessionLaunch(name, {}, true), holding);
      assert.ok(held.length > 0 && held.every((command) => /has-session|show-environment/.test(command)), held.join('\n'));
    });

    it('a tmux that does not answer is not a session that is gone', async (t) => {
      const { name } = withSession();
      t.after(() => { tmux._async.execFile = saved.execFile; });
      const late = Object.assign(new Error('killed'), { killed: true });
      for (const [silent, detail] of [['has-session', 'read-timed-out'], ['-L', 'read-timed-out']]) {
        tmux._async.execFile = (bin, args, options, answer) => (args[0] === silent ? setImmediate(answer, late, '', '') : saved.execFile(bin, args, options, answer));
        const result = await sessions.preflightSessionLaunch(name, {}, true);
        assert.deepEqual([result.code, result.checks.at(-1)], ['LAUNCH_TIMEOUT', { id: 'existing_session_answers', ok: false, detail }]);
      }
      assert.deepEqual(held, []);
    });
  });

  it('is one step for the pause log, and at none while it waits', async (t) => {
    const { name } = newProject('codex');
    state('wait');
    const seen = [];
    let step = null;
    t.mock.method(serverPauses, 'step', (next) => { const ended = step; step = next; if (next) seen.push(next); return ended; });
    const check = sessions.preflightSessionLaunch(name, {}, true);
    await untilCodexIsAsked();
    assert.equal(step, null);
    fs.rmSync(inDir('state', 'wait'));
    assert.equal((await check).ok, true);
    assert.equal(step, null);
    assert.deepEqual([...new Set(seen)], ['check before the launch']);
  });

  describe('through the routes, while Codex takes its time to say it is not logged in', () => {
    /**
     * Ask, and see that the server answers somebody else before Codex answers.
     * @param {object} project
     * @param {() => Promise<object>} ask
     * @param {() => void} [meanwhile]
     * @returns {Promise<{status: number, body: object}>} The answer to `ask`.
     */
    async function whileCodexWaits(project, ask, meanwhile = () => {}) {
      state('wait');
      fs.writeFileSync(inDir('state', 'login'), LOGGED_OUT);
      let answered = false;
      const answer = ask().then((res) => { answered = true; return res; });
      await untilCodexIsAsked();
      assert.equal((await request('GET', '/api/projects')).status, 200);
      assert.equal(answered, false);
      meanwhile();
      fs.rmSync(inDir('state', 'wait'));
      return answer;
    }

    /** @returns {{project: object, headers: object, revoke: () => void}} A project another one's session may launch. */
    function delegated() {
      const superior = newProject();
      const project = newProject('codex');
      sessionHierarchy.setConfig(project, { reportsTo: superior.name, delegatedScope: ['launch'] });
      return { project, headers: bindProject(superior).headers, revoke: () => sessionHierarchy.setConfig(project, { reportsTo: superior.name, delegatedScope: ['wrap'] }) };
    }

    /** @returns {string[][]} What was written down about the delegated launches of a project. */
    const receipts = (project) => store.activity.query({ projectId: project.id, eventType: 'session.delegated_launch', limit: 10 })
      .map((r) => [r.detail.outcome, r.detail.code]);

    it('the readiness page: other requests are answered, then this one', async () => {
      const project = newProject('codex');
      const res = await whileCodexWaits(project, () => request('GET', `/api/sessions/${project.name}/preflight`));
      assert.deepEqual([res.status, res.body.code], [200, 'ENGINE_AUTH_REQUIRED']);
    });

    it('a launch by the operator: refused as before', async () => {
      const project = newProject('codex');
      const res = await whileCodexWaits(project, () => request('POST', `/api/sessions/${project.name}`));
      assert.deepEqual([res.status, res.body.code], [409, 'ENGINE_AUTH_REQUIRED']);
      assert.equal(store.sessions.getActive(project.id), null);
    });

    it('a delegated launch: refused as before, with its receipt', async () => {
      const { project, headers } = delegated();
      const res = await whileCodexWaits(project, () => request('POST', `/api/sessions/${project.name}`, { continuityMode: 'continue' }, headers));
      assert.deepEqual([res.status, res.body.code], [409, 'ENGINE_AUTH_REQUIRED']);
      assert.deepEqual(receipts(project), [['refused', 'ENGINE_AUTH_REQUIRED']]);
    });

    it('a delegated launch whose permission was taken back meanwhile learns that, and nothing about the project', async () => {
      const { project, headers, revoke } = delegated();
      const res = await whileCodexWaits(project, () => request('POST', `/api/sessions/${project.name}`, { continuityMode: 'continue' }, headers), revoke);
      assert.deepEqual([res.status, res.body.code], [403, 'DELEGATED_LAUNCH_AUTHORITY_REVOKED']);
      assert.equal('diagnostic' in res.body, false);
      assert.deepEqual(receipts(project), [['refused', 'DELEGATED_LAUNCH_AUTHORITY_REVOKED']]);
    });
  });

  describe('a program', () => {
    it('is given up on when its time is over, with what it said until then', async () => {
      const result = await sessions._runProgram('/bin/sh', ['-c', 'echo $$; echo half >&2; exec sleep 60'], 400);
      assert.deepEqual([result.killed, result.stderr], [true, 'half\n']);
      const pid = Number(result.stdout);
      for (let i = 0; i < 400; i += 1) {
        try { process.kill(pid, 0); } catch { return; }
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      assert.fail('it still runs');
    });

    it('that is not there, or cannot be started, is an answer', async () => {
      assert.equal((await sessions._runProgram(inDir('bin', 'nothing'), [], 5000)).code, 'ENOENT');
      assert.equal((await sessions._runProgram('/bin/ls', ['a\0b'], 5000)).code, 'ERR_INVALID_ARG_VALUE');
    });
  });
});
