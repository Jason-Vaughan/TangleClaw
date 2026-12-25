'use strict';

/*
 * What waits for an update, and what never blocks (#4207): the lock file and
 * its holder, the wait itself, and everything that would otherwise write into
 * the checkout an update is moving.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const behindOrigin = require('../lib/behind-origin');
const deployDecisions = require('../lib/deploy-decisions');
const engines = require('../lib/engines');
const sessions = require('../lib/sessions');
const store = require('../lib/store');
const gate = require('../lib/update-gate');
const wrapPipeline = require('../lib/wrap-pipeline');
const wrapRunRegistry = require('../lib/wrap-run-registry');
const updateRunner = require('../lib/update-runner');
const { oneAtATime } = require('../scripts/apply-update');
const { createServer, _routePatterns } = require('../server');
const { signInOperator } = require('./_shared-docs-callers');

let home; let install; let elsewhere; let project; let other; let server; let operator;
const saved = { ...gate._internal };
const lockFile = () => path.join(home, 'update.lock');

/**
 * Send one request to the test server.
 * @param {string} method - HTTP method.
 * @param {string} url - Path.
 * @param {object} body - JSON body.
 * @param {AbortSignal} [signal] - To go away.
 * @returns {Promise<{status: number, body: object}>}
 */
async function send(method, url, body, signal) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method, signal, headers: { ...operator, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

/** @returns {Promise<void>} Long enough for a request to arrive and be waiting. */
const aMoment = () => new Promise((resolve) => { setTimeout(resolve, 120); });

describe('the update gate (#4207)', () => {
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-update-gate-')));
    install = path.join(home, 'install');
    elsewhere = path.join(home, 'elsewhere');
    for (const dir of [install, elsewhere]) fs.mkdirSync(dir);
    store._setBasePath(home);
    store.init();
    store.globalRules._setBundledGlobalRulesPath(path.join(home, 'global-rules.md'));
    fs.writeFileSync(path.join(home, 'global-rules.md'), '# Rules before\n');
    project = store.projects.create({ name: 'the-install', path: install, engine: 'claude' });
    other = store.projects.create({ name: 'another', path: elsewhere, engine: 'claude' });
    server = createServer();
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    store.config.save({ ...store.config.load(), authEnabled: true, basicAuthUser: null, basicAuthHash: null });
    operator = await signInOperator(server);
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => { gate._internal.installRoot = () => install; });

  afterEach(() => {
    Object.assign(gate._internal, saved);
    fs.rmSync(lockFile(), { force: true });
    wrapRunRegistry._resetForTests();
  });

  describe('the lock file', () => {
    it('is held by one at a time, privately, and given back', () => {
      const release = gate.acquire();
      assert.equal(gate.isUpdating(), true);
      assert.equal(gate.acquire(), null);
      assert.equal(fs.statSync(lockFile()).mode & 0o777, 0o600);
      release();
      assert.equal(gate.isUpdating(), false);
      assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith('update.lock')), []);
      gate.acquire()();
    });

    it('is honoured for a living process, and not once it is gone', async () => {
      const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: holder.pid, startedAt: gate._internal.startedAt(holder.pid), group: true }));
      assert.equal(gate.isUpdating(), true);
      assert.equal(gate.acquire(), null);
      const gone = new Promise((resolve) => { holder.on('exit', resolve); });
      holder.kill('SIGKILL');
      await gone;
      assert.equal(gate.isUpdating(), false);
      gate.acquire()();
    });

    it('is not honoured for a process that was given a dead holder\'s id', () => {
      const text = JSON.stringify({ pid: process.pid, startedAt: 'Thu Jan  1 00:00:00 1970', group: true });
      fs.writeFileSync(lockFile(), text);
      assert.equal(gate.isUpdating(), false);
      const release = gate.acquire();
      assert.notEqual(fs.readFileSync(lockFile(), 'utf8'), text);
      release();
    });

    it('blocks nothing when its text means nothing', () => {
      for (const text of ['', 'x', '{}', '{"pid":1}', '{"pid":"7"}', 'null']) {
        fs.writeFileSync(lockFile(), text);
        assert.equal(gate.isUpdating(), false, text);
      }
      gate.acquire()();
    });

    it('counts for the holder when its start time cannot be asked', () => {
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, startedAt: 'some time', group: false }));
      gate._internal.startedAt = () => undefined;
      assert.equal(gate.isUpdating(), true);
    });

    it('is asked by the command line too', () => {
      const release = gate.acquire();
      const refused = oneAtATime({ applyUpdate: () => assert.fail('a second update ran') }).applyUpdate({});
      assert.deepEqual([refused.ok, refused.code], [false, 'update-running']);
      release();
      const applier = { applyUpdate: (opts) => ({ ok: true, opts, held: gate.isUpdating() }) };
      assert.deepEqual(oneAtATime(applier).applyUpdate({ discardDirty: true }), { ok: true, opts: { discardDirty: true }, held: true });
      assert.equal(gate.isUpdating(), false);
      assert.throws(() => oneAtATime({ applyUpdate: () => { throw new Error('broken'); } }).applyUpdate({}), /broken/);
      assert.equal(gate.isUpdating(), false);
    });
  });

  describe('requests', () => {
    let over;
    beforeEach(() => { over = gate.begin(); });
    afterEach(() => over());

    it('wait for the update and then run', async () => {
      let done = null;
      const request = send('PUT', '/api/rules/global', { content: '# Rules\n' }).then((r) => { done = r; });
      await aMoment();
      assert.equal(done, null, 'it waits');
      over();
      await request;
      assert.equal(done.status, 200, JSON.stringify(done.body));
    });

    it('are refused after the limit, having changed nothing', async () => {
      gate._internal.waitLimitMs = 0;
      const before = store.globalRules.load();
      for (const [method, url, body] of [
        ['PUT', '/api/rules/global', { content: 'changed' }],
        ['POST', '/api/server/restart', {}],
        ['POST', '/api/update/pull', {}],
        ['POST', '/api/update/apply', {}],
        ['PATCH', '/api/projects/the-install', { tags: ['x'] }],
        ['POST', '/api/sessions/the-install', {}],
        ['POST', '/api/sessions/the-install/wrap', {}]
      ]) {
        const { status, body: said } = await send(method, url, body);
        assert.equal(status, 409, `${method} ${url}: ${JSON.stringify(said)}`);
        assert.equal(said.code, 'UPDATE_RUNNING');
        assert.match(said.error, /An update of TangleClaw is being applied/);
      }
      assert.equal(store.globalRules.load(), before);
    });

    it('go on when they have nothing to do with that checkout', async () => {
      gate._internal.waitLimitMs = 0;
      assert.equal((await send('PATCH', '/api/projects/another', { tags: ['x'] })).status, 200);
      assert.deepEqual(store.projects.get(other.id).tags, ['x']);
    });

    it('do nothing when the browser has gone meanwhile', async () => {
      const before = store.globalRules.load();
      const leave = new AbortController();
      const request = send('PUT', '/api/rules/global', { content: 'nobody waits for this' }, leave.signal);
      await aMoment();
      leave.abort();
      await assert.rejects(request);
      await aMoment();
      over();
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      assert.equal(store.globalRules.load(), before);
    });

    it('are asked everything again after the wait', async () => {
      const guard = require('../lib/launch-binding-guard');
      const judge = guard.judge;
      let asked = 0;
      guard.judge = (...args) => (++asked === 1 ? judge(...args) : { allowed: false, status: 403, message: 'no longer', code: 'LAUNCH_BINDING_INVALID', reason: 'test' });
      try {
        const before = store.globalRules.load();
        const request = send('PUT', '/api/rules/global', { content: 'too late' });
        await aMoment();
        over();
        assert.equal((await request).status, 403);
        assert.equal(asked, 2);
        assert.equal(store.globalRules.load(), before);
      } finally {
        guard.judge = judge;
      }
    });
  });

  it('an update waits for a wrap of the project TangleClaw runs from, and for no other', async () => {
    gate._internal.waitLimitMs = 0;
    const run = updateRunner._internal.run;
    updateRunner._internal.run = async (_opts, over) => { over(); return { ok: false, code: 'no-update' }; };
    try {
      wrapRunRegistry.begin('another', 1, {});
      assert.equal((await send('POST', '/api/update/apply', {})).body.code, 'no-update');
      wrapRunRegistry.begin('the-install', 2, {});
      const { status, body } = await send('POST', '/api/update/apply', {});
      assert.equal(status, 409);
      assert.match(body.error, /wrap is running for "the-install"/);
    } finally {
      updateRunner._internal.run = run;
    }
  });

  it('an update that was started is finished and settled when the browser has gone', async () => {
    const run = updateRunner._internal.run;
    const afterUpdate = deployDecisions.afterUpdate;
    const applied = { ok: true, code: null, toRef: 'v99.0.0' };
    let finish; let settled = null;
    updateRunner._internal.run = (_opts, over) => new Promise((resolve) => { finish = () => { over(); resolve(applied); }; });
    deployDecisions.afterUpdate = (result) => { settled = result; };
    try {
      const leave = new AbortController();
      const request = send('POST', '/api/update/apply', {}, leave.signal);
      await aMoment();
      assert.equal(gate.isUpdating(), true);
      leave.abort();
      await assert.rejects(request);
      finish();
      await aMoment();
      assert.deepEqual(settled, applied);
      assert.equal(gate.isUpdating(), false);
    } finally {
      updateRunner._internal.run = run;
      deployDecisions.afterUpdate = afterUpdate;
    }
  });

  it('every route it holds back exists', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const listed = /const CHECKOUT_WRITING_ROUTES = new Set\(\[([\s\S]*?)\]\)/.exec(source)[1].match(/'[^']+'/g).map((s) => s.slice(1, -1));
    const known = new Set(_routePatterns().map((r) => (typeof r === 'string' ? r : `${r.method} ${r.pattern}`)));
    assert.ok(listed.length > 10);
    assert.deepEqual(listed.filter((r) => !known.has(r)), []);
  });

  describe('what does not come through such a route', () => {
    it('writes no engine files or hooks into that checkout, and does elsewhere', () => {
      const profile = store.engines.get('claude');
      const config = store.projectConfig.load(install);
      fs.rmSync(path.join(install, 'CLAUDE.md'), { force: true });
      const before = fs.readdirSync(install);
      const over = gate.begin();
      try {
        const refused = engines.writeEngineConfig('claude', install, config, profile);
        assert.deepEqual([refused.written, refused.error], [false, gate.UPDATE_RUNNING_MESSAGE]);
        assert.throws(() => engines.syncEngineHooks(install), /being applied/);
        assert.deepEqual(fs.readdirSync(install), before);
        assert.equal(engines.writeEngineConfig('claude', elsewhere, config, profile).written, true);
      } finally {
        over();
      }
      assert.equal(engines.writeEngineConfig('claude', install, config, profile).written, true);
    });

    it('starts no session there', () => {
      const over = gate.begin();
      try {
        const launch = sessions.launchSession('the-install');
        assert.deepEqual([launch.session, launch.code], [null, 'UPDATE_RUNNING']);
      } finally {
        over();
      }
      assert.equal(store.sessions.getActive(project.id), null);
    });

    it('starts a wrap there only after the update', async () => {
      const run = wrapPipeline.runWrapPipeline;
      let ranDuringUpdate = null;
      wrapPipeline.runWrapPipeline = async () => { ranDuringUpdate = gate.isUpdating(); throw new Error('far enough'); };
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude' });
      const over = gate.begin();
      try {
        const wrapping = sessions.triggerWrap('the-install', {});
        await aMoment();
        assert.equal(ranDuringUpdate, null, 'it waits');
        over();
        await wrapping;
        assert.equal(ranDuringUpdate, false);
      } finally {
        over();
        wrapPipeline.runWrapPipeline = run;
        store.sessions.kill(session.id, 'test');
      }
    });

    it('fetches nothing in the background', async () => {
      const gitFetch = behindOrigin._internal.gitFetch;
      behindOrigin._internal.gitFetch = () => assert.fail('a fetch was started');
      const over = gate.begin();
      try {
        behindOrigin._reset();
        const seen = await behindOrigin.refresh();
        assert.deepEqual([seen.state, seen.reason], ['unknown', 'an update is being applied']);
      } finally {
        over();
        behindOrigin._internal.gitFetch = gitFetch;
      }
    });
  });
});
