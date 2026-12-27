'use strict';

/*
 * What waits for an update, and what never blocks (#4207): the lock file and
 * its holder, the wait itself, and everything that would otherwise write into
 * the checkout an update is moving.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const behindOrigin = require('../lib/behind-origin');
const controlGate = require('../lib/control-gate');
const deployDecisions = require('../lib/deploy-decisions');
const engines = require('../lib/engines');
const logger = require('../lib/logger');
const modelSwitch = require('../lib/model-switch');
const projects = require('../lib/projects');
const sessions = require('../lib/sessions');
const serverInfo = require('../lib/server-info');
const store = require('../lib/store');
const gate = require('../lib/update-gate');
const wrapPipeline = require('../lib/wrap-pipeline');
const wrapRunRegistry = require('../lib/wrap-run-registry');
const updateRunner = require('../lib/update-runner');
const { oneAtATime } = require('../scripts/apply-update');
const { createServer, _routePatterns } = require('../server');
const { DEFAULT_OPERATOR, signInOperator } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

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

/**
 * Let a restart request go through without restarting anything.
 * @returns {{count: () => number, restore: () => void}} How many restarts were run.
 */
function stubRestart() {
  const ran = path.join(home, 'restarted');
  const { detectRestartMechanism, confirmRestartMechanism, buildRestartCommand } = serverInfo;
  serverInfo.detectRestartMechanism = () => 'launchctl';
  serverInfo.confirmRestartMechanism = () => ({ ok: true, reason: null });
  serverInfo.buildRestartCommand = () => `echo x >> '${ran}'`;
  return {
    count: () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n').length : 0),
    restore: () => {
      Object.assign(serverInfo, { detectRestartMechanism, confirmRestartMechanism, buildRestartCommand });
      fs.rmSync(ran, { force: true });
    }
  };
}

/** For `node -e`: the gate of another process, on this test's lock file. @returns {string} */
const otherGate = () => `const gate = require(${JSON.stringify(require.resolve('../lib/update-gate'))}); gate._internal.home = () => ${JSON.stringify(home)};`;

/**
 * Ask from another process whether an update runs, and try to start one.
 * @returns {{there: boolean, held: boolean, took: boolean}} Is there a lock
 *   file, is its holder at work, and could that process take it?
 */
function askElsewhere() {
  const out = execFileSync(process.execPath, ['-e', `${otherGate()}
    const there = require('node:fs').existsSync(${JSON.stringify(lockFile())});
    const held = gate.isUpdating();
    const release = gate.acquire();
    if (release) release();
    console.log('answer ' + JSON.stringify({ there, held, took: release !== null }));`], { encoding: 'utf8' });
  return JSON.parse(/^answer (.*)$/m.exec(out)[1]);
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
    for (const file of fs.readdirSync(home)) if (file.startsWith('update.lock')) fs.rmSync(path.join(home, file));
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

    it('is not honoured for a holder that is gone when there is no `ps` to ask', async () => {
      const holder = spawn('true', { stdio: 'ignore' });
      await new Promise((resolve) => { holder.on('exit', resolve); });
      const ps = gate._internal.ps;
      gate._internal.ps = () => ({ ran: false, out: '' });
      try {
        for (const group of [true, false]) {
          fs.writeFileSync(lockFile(), JSON.stringify({ pid: holder.pid, startedAt: 'some time', group }));
          assert.equal(gate.isUpdating(), false);
        }
        gate.acquire()();
      } finally {
        gate._internal.ps = ps;
      }
    });

    it('counts while the git command of a holder that is gone goes on, but not for git\'s own daemons', async () => {
      const group = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: group.pid, startedAt: 'some time', group: true }));
      gate._internal.startedAt = () => null;
      let runs;
      gate._internal.ps = () => ({ ran: true, out: `  ${group.pid} 4711 ${runs}\n` });
      try {
        for (const [args, held] of [['git checkout v9.9.9', true], ['/usr/bin/git fsmonitor--daemon run --detach', false], ['sleep 30', false]]) {
          runs = args;
          await new Promise(setImmediate);
          assert.equal(gate.isUpdating(), held, args);
        }
      } finally {
        const gone = new Promise((resolve) => { group.on('exit', resolve); });
        group.kill('SIGKILL');
        await gone;
      }
    });

    it('is left where it is when another process took it since its dead holder was judged', () => {
      const startedAt = gate._internal.startedAt;
      const { renameSync } = fs;
      const taken = JSON.stringify({ pid: process.pid, startedAt: startedAt(process.pid), group: false });
      let moved = 0;
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: 4711, startedAt: 'some time', group: false }));
      gate._internal.startedAt = (pid) => {
        if (pid !== 4711) return startedAt(pid);
        fs.writeFileSync(lockFile(), taken);
        return null;
      };
      fs.renameSync = (from, to) => {
        if (from === lockFile() || to === lockFile()) moved++;
        renameSync(from, to);
      };
      try {
        assert.equal(gate.acquire(), null);
      } finally {
        fs.renameSync = renameSync;
      }
      assert.equal(moved, 0, 'the living holder never lost its place');
      assert.equal(fs.readFileSync(lockFile(), 'utf8'), taken);
      assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith('update.lock')), ['update.lock']);
    });

    it('is there all the time while a dead holder is replaced, and nobody else can take it', () => {
      const startedAt = gate._internal.startedAt;
      const { renameSync } = fs;
      const seen = [];
      let judged = 0;
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: 4711, startedAt: 'some time', group: false }));
      gate._internal.startedAt = (pid) => {
        if (pid !== 4711) return startedAt(pid);
        judged++;
        return null;
      };
      fs.renameSync = (from, to) => {
        const own = from === lockFile() || to === lockFile();
        if (own) seen.push(askElsewhere());
        renameSync(from, to);
        if (own) seen.push(askElsewhere());
      };
      let release;
      try {
        release = gate.acquire();
      } finally {
        fs.renameSync = renameSync;
      }
      assert.equal(judged, 2, 'judged again once this process alone may replace it');
      assert.deepEqual(seen, [{ there: true, held: false, took: false }, { there: true, held: true, took: false }]);
      assert.equal(gate.isUpdating(), true);
      release();
      assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith('update.lock')), []);
    });

    it('goes to one of many processes that find a dead holder at the same time', async () => {
      const dead = JSON.stringify({ pid: 4711, startedAt: 'some time', group: false });
      fs.writeFileSync(lockFile(), dead);
      const rivals = Array.from({ length: 6 }, () => {
        const child = spawn(process.execPath, ['-e', `${otherGate()}
          console.log('ready');
          process.stdin.once('data', () => {
            const release = gate.acquire();
            console.log(release ? 'took it' : 'refused');
            process.stdin.once('data', () => { if (release) release(); process.exit(0); });
          });`], { stdio: ['pipe', 'pipe', 'inherit'] });
        const rival = { child, said: '', gone: new Promise((resolve) => { child.on('exit', resolve); }) };
        child.stdout.on('data', (chunk) => { rival.said += chunk; });
        return rival;
      });
      const texts = new Set();
      /** Read the lock again and again until all have said it. @param {RegExp} what @returns {Promise<void>} */
      const untilAllSaid = async (what) => {
        const limit = Date.now() + 30000;
        while (!rivals.every((r) => what.test(r.said))) {
          assert.ok(Date.now() < limit, `still waiting for ${what}`);
          // Throws when the file is not there.
          texts.add(fs.readFileSync(lockFile(), 'utf8'));
          await new Promise(setImmediate);
        }
      };
      try {
        await untilAllSaid(/^ready$/m);
        for (const { child } of rivals) child.stdin.write('go\n');
        await untilAllSaid(/^(took it|refused)$/m);
        const winners = rivals.filter((r) => /^took it$/m.test(r.said));
        assert.equal(winners.length, 1);
        const now = fs.readFileSync(lockFile(), 'utf8');
        assert.equal(JSON.parse(now).pid, winners[0].child.pid);
        assert.deepEqual([...texts].filter((text) => text !== dead && text !== now), [], 'nobody else had it in between');
      } finally {
        for (const { child } of rivals) child.stdin.end('end\n');
        await Promise.all(rivals.map((r) => r.gone));
      }
      assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith('update.lock')), []);
    });

    it('is not replaced by two at once, but a process that died while it replaced one stops nobody', () => {
      const dead = JSON.stringify({ pid: process.pid, startedAt: 'Thu Jan  1 00:00:00 1970', group: false });
      const replacing = `${lockFile()}.replace`;
      fs.writeFileSync(lockFile(), dead);
      fs.writeFileSync(replacing, JSON.stringify({ pid: process.pid, startedAt: gate._internal.startedAt(process.pid), group: false }));
      assert.equal(gate.acquire(), null);
      assert.equal(fs.readFileSync(lockFile(), 'utf8'), dead);
      fs.writeFileSync(replacing, dead);
      const release = gate.acquire();
      assert.equal(gate.isUpdating(), true);
      release();
      assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith('update.lock')), []);
    });

    it('can still be taken after a process was killed anywhere in the middle of replacing it', () => {
      const dead = JSON.stringify({ pid: process.pid, startedAt: 'Thu Jan  1 00:00:00 1970', group: false });
      const beside = (n) => lockFile() + '.replace'.repeat(n);
      const locks = () => fs.readdirSync(home).filter((f) => /^update\.lock(\.replace)*$/.test(f)).sort();
      const underItsLock = (n) => `const { linkSync } = fs;
        fs.linkSync = (from, to) => { linkSync(from, to); if (to === ${JSON.stringify(beside(n))}) die(); };`;
      const afterTheRename = (n) => `const { renameSync } = fs;
        fs.renameSync = (from, to) => { renameSync(from, to); if (to === ${JSON.stringify(beside(n))}) die(); };`;
      for (const [name, deadBefore, killedAt, left] of [
        ['with the lock beside it just taken', 1, underItsLock(1), 2],
        ['right after it was replaced', 1, afterTheRename(0), 2],
        ['while a dead lock beside it was being replaced', 2, underItsLock(2), 3],
        ['right after a dead lock beside it was replaced', 2, afterTheRename(1), 3],
        ['with several dead ones beside it', 4, underItsLock(4), 5]
      ]) {
        for (let n = 0; n < deadBefore; n++) fs.writeFileSync(beside(n), dead);
        const killed = spawnSync(process.execPath, ['-e', `${otherGate()}
          const fs = require('node:fs');
          const die = () => { process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
          ${killedAt}
          gate.acquire();`]);
        assert.equal(killed.signal, 'SIGKILL', name);
        assert.equal(locks().length, left, `${name}: what it left`);
        assert.equal(gate.isUpdating(), false, `${name}: it holds nothing back`);
        const release = gate.acquire();
        assert.ok(release, `${name}: it can be taken`);
        assert.deepEqual(locks(), ['update.lock'], `${name}: the others are gone`);
        assert.equal(gate.isUpdating(), true, name);
        release();
        assert.deepEqual(locks(), [], name);
      }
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

    it('are told of a running wrap when forcing them would end it', async () => {
      gate._internal.waitLimitMs = 0;
      wrapRunRegistry.begin('another', 1, {});
      assert.match((await send('POST', '/api/server/restart', {})).body.error, /being applied.* wrap is running too, for "another".*kill it/);
      assert.doesNotMatch((await send('POST', '/api/update/pull', {})).body.error, /wrap/);
    });

    it('do not log that a dead wrap let a restart through when it was refused', async () => {
      gate._internal.waitLimitMs = 0;
      wrapRunRegistry.begin('another', 1, {});
      const { now } = wrapRunRegistry._internal;
      const level = logger.getLevel();
      const { write } = process.stdout;
      let said = '';
      wrapRunRegistry._internal.now = () => now() + wrapRunRegistry.STALE_RUN_MS;
      logger.setLevel('warn');
      process.stdout.write = (chunk, ...rest) => { said += chunk; return write.call(process.stdout, chunk, ...rest); };
      try {
        const { status, body } = await send('POST', '/api/server/restart', {});
        assert.equal(status, 409);
        assert.doesNotMatch(body.error, /wrap/);
        assert.doesNotMatch(said, /Stale wrap run permitted/);
        wrapRunRegistry.anyRunning();
        assert.match(said, /Stale wrap run permitted/, 'the restart that is let through says it');
      } finally {
        process.stdout.write = write;
        logger.setLevel(level);
        wrapRunRegistry._internal.now = now;
      }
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

    it('are refused when the sign-in ended during the wait', async () => {
      const restarts = stubRestart();
      try {
        const before = store.globalRules.load();
        const waiting = [
          send('PUT', '/api/rules/global', { content: 'signed out meanwhile' }),
          send('POST', '/api/server/restart', {})
        ];
        await aMoment();
        assert.ok(store.authSessions.destroyForUser(DEFAULT_OPERATOR.username) > 0);
        over();
        for (const { status, body } of await Promise.all(waiting)) assert.deepEqual([status, body.code], [401, 'UNAUTHENTICATED']);
        await new Promise((resolve) => { setTimeout(resolve, 400); });
        assert.equal(store.globalRules.load(), before);
        assert.equal(restarts.count(), 0);
      } finally {
        restarts.restore();
        operator = await signInOperator(server);
      }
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

  describe('while an update only waits, nothing waits for it', () => {
    let run; let pipeline; let started; let session;

    beforeEach(() => {
      run = updateRunner._internal.run;
      pipeline = wrapPipeline.runWrapPipeline;
      started = 0;
      updateRunner._internal.run = async (_opts, over) => { started++; over(); return { ok: false, code: 'no-update' }; };
      session = store.sessions.start({ projectId: project.id, engineId: 'claude' });
    });

    afterEach(() => {
      updateRunner._internal.run = run;
      wrapPipeline.runWrapPipeline = pipeline;
      if (store.sessions.getActive(project.id)) store.sessions.kill(store.sessions.getActive(project.id).id, 'test');
    });

    it('a wrap whose step calls a held-back route ends normally, and then the update runs', async () => {
      let update; let step; let startedInWrap;
      wrapPipeline.runWrapPipeline = async () => {
        update = send('POST', '/api/update/apply', {});
        await aMoment();
        step = await send('PATCH', '/api/projects/the-install', { tags: ['from-the-wrap'] });
        startedInWrap = started;
        return { ok: true, blockedAt: null, results: [], commitSha: null, error: null };
      };
      const wrapped = await sessions.triggerWrap('the-install', {});
      assert.equal(step.status, 200, JSON.stringify(step.body));
      assert.deepEqual([wrapped.ok, wrapped.lifecycleCompleted], [true, true]);
      assert.equal(store.sessions.get(session.id).status, 'wrapped');
      assert.equal(startedInWrap, 0, 'the update waited');
      assert.equal((await update).body.code, 'no-update');
      assert.equal(started, 1);
    });

    it('a model switch gets its new session before the update runs', async () => {
      const switchModel = modelSwitch.switchSessionModel;
      let update; let startedBefore;
      modelSwitch.switchSessionModel = async (name) => {
        // As the switch does it: the wrap ends the session, and what comes next is awaited.
        wrapPipeline.runWrapPipeline = async () => ({ ok: true, blockedAt: null, results: [], commitSha: null, error: null });
        await sessions.triggerWrap(name, {});
        update = send('POST', '/api/update/apply', {});
        await new Promise((resolve) => { setTimeout(resolve, 400); });
        startedBefore = started;
        assert.equal(gate.holdsBack(install), false, 'a launch would not be refused');
        store.sessions.start({ projectId: project.id, engineId: 'claude' });
        return { ok: true, mode: 'boundary' };
      };
      try {
        const switched = await send('POST', '/api/sessions/the-install/switch-model', { engine: 'claude', model: 'opus' });
        assert.equal(switched.status, 200, JSON.stringify(switched.body));
      } finally {
        modelSwitch.switchSessionModel = switchModel;
      }
      assert.equal(startedBefore, 0, 'the update waited for the whole switch');
      assert.equal((await update).body.code, 'no-update');
      assert.equal(started, 1);
      assert.ok(store.sessions.getActive(project.id));
    });

    it('it says what it waited for when that took too long', async () => {
      gate._internal.waitLimitMs = 0;
      const done = gate.beginWork();
      const { status, body } = await send('POST', '/api/update/apply', {});
      done();
      assert.deepEqual([status, body.code], [409, 'UPDATE_RUNNING']);
      assert.match(body.error, /still being made.*The update was not started/);
      assert.equal((await send('POST', '/api/update/apply', {})).body.code, 'no-update');
    });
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

  it('a restart that had its answer waits for an update that began meanwhile', async () => {
    const restarts = stubRestart();
    const run = updateRunner._internal.run;
    let finish;
    updateRunner._internal.run = (_opts, over) => new Promise((resolve) => {
      finish = () => { over(); resolve({ ok: false, code: 'git-error', error: 'nothing changed' }); };
    });
    const later = () => new Promise((resolve) => { setTimeout(resolve, 700); });
    try {
      assert.equal((await send('POST', '/api/server/restart', {})).status, 202);
      const update = send('POST', '/api/update/apply', {});
      await later();
      assert.equal(restarts.count(), 0, 'not in the middle of the update');
      finish();
      await update;
      await later();
      assert.equal(restarts.count(), 1);
    } finally {
      if (finish) finish();
      updateRunner._internal.run = run;
      restarts.restore();
    }
  });

  it('a restart that had its answer waits also for an update that outlasts the limit for requests', async () => {
    const restarts = stubRestart();
    gate._internal.waitLimitMs = 50;
    let over = () => {};
    try {
      assert.equal((await send('POST', '/api/server/restart', {})).status, 202);
      over = gate.begin();
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
      assert.equal(restarts.count(), 0, 'not in the middle of the update');
      over();
      await new Promise((resolve) => { setTimeout(resolve, 700); });
      assert.equal(restarts.count(), 1);
    } finally {
      over();
      restarts.restore();
    }
  });

  it('a restart that waited for an update asks again for a wrap and for a hold', async () => {
    const restarts = stubRestart();
    const { checkMutation } = controlGate;
    let over = () => {};
    const later = () => new Promise((resolve) => { setTimeout(resolve, 700); });
    try {
      for (const stop of ['wrap', 'hold']) {
        assert.equal((await send('POST', '/api/server/restart', {})).status, 202);
        over = gate.begin();
        await later();
        if (stop === 'wrap') wrapRunRegistry.begin('another', 1);
        else controlGate.checkMutation = () => ({ status: 423, code: 'HELD', message: 'held meanwhile' });
        over();
        await later();
        assert.equal(restarts.count(), 0, stop);
        wrapRunRegistry._resetForTests();
        controlGate.checkMutation = checkMutation;
      }
    } finally {
      over();
      controlGate.checkMutation = checkMutation;
      restarts.restore();
    }
  });

  it('an update waits for a pull that is running', async () => {
    const { pullFastForward, isCheckEnabled } = behindOrigin;
    const run = updateRunner._internal.run;
    let finish;
    let started = false;
    behindOrigin.isCheckEnabled = () => true;
    behindOrigin.pullFastForward = () => new Promise((resolve) => { finish = () => resolve({ ok: true, fromSha: 'a', toSha: 'b' }); });
    updateRunner._internal.run = async (_opts, over) => { started = true; over(); return { ok: false, code: 'git-error', error: 'enough' }; };
    try {
      const pull = send('POST', '/api/update/pull', {});
      await aMoment();
      const update = send('POST', '/api/update/apply', {});
      await aMoment();
      assert.equal(started, false);
      finish();
      assert.equal((await pull).status, 200);
      await update;
      assert.equal(started, true);
    } finally {
      if (finish) finish();
      Object.assign(behindOrigin, { pullFastForward, isCheckEnabled });
      updateRunner._internal.run = run;
    }
  });

  describe('the background check for new commits', () => {
    const git = { ...behindOrigin._internal };
    let paused; let fetches; let over;

    beforeEach(() => {
      paused = {};
      fetches = 0;
      over = () => {};
      behindOrigin._reset();
      Object.assign(behindOrigin._internal, {
        gitSymbolicRef: (cb) => { paused.branch = () => cb(null, 'refs/heads/main\n'); },
        gitFetch: (cb) => { fetches++; paused.fetch = () => cb(null, ''); },
        gitRevList: (cb) => cb(null, '3\n')
      });
    });

    afterEach(() => {
      over();
      Object.assign(behindOrigin._internal, git);
      behindOrigin._reset();
    });

    it('keeps an update waiting from its first step until its fetch has ended', async () => {
      const run = updateRunner._internal.run;
      let started = 0;
      updateRunner._internal.run = async (_opts, over) => { started++; over(); return { ok: false, code: 'no-update' }; };
      try {
        const check = behindOrigin.refresh();
        const update = send('POST', '/api/update/apply', {});
        await aMoment();
        assert.deepEqual([started, fetches], [0, 0], 'before its fetch');
        paused.branch();
        await new Promise((resolve) => { setTimeout(resolve, 400); });
        assert.deepEqual([started, fetches], [0, 1], 'during its fetch');
        paused.fetch();
        assert.deepEqual([(await check).state, (await check).commitsAhead], ['measured', 3]);
        assert.equal((await update).body.code, 'no-update');
        assert.equal(started, 1);
      } finally {
        updateRunner._internal.run = run;
      }
    });

    it('starts no fetch when an update began since its first step, and keeps the last answer', async () => {
      // An update of this server, and one that another process runs.
      for (const start of [() => gate.begin(), () => gate.acquire()]) {
        behindOrigin._reset();
        fetches = 0;
        let check = behindOrigin.refresh();
        over = start();
        paused.branch();
        assert.equal(fetches, 0);
        assert.deepEqual(await check, { commitsAhead: 0, skipped: null, state: 'unknown', reason: 'an update is being applied', checkedAt: null });
        assert.equal(behindOrigin.snapshot({}).state, 'pending', 'it counts as not measured');
        over();

        check = behindOrigin.refresh();
        paused.branch();
        paused.fetch();
        const last = await check;
        assert.deepEqual([last.state, last.commitsAhead, fetches], ['measured', 3, 1]);

        check = behindOrigin.refresh();
        over = start();
        paused.branch();
        assert.equal(fetches, 1);
        assert.equal(await check, last);
        over();
      }
    });

    it('holds nothing back once it has ended, however it ended', async () => {
      const fail = (cb) => cb(new Error('no'), '');
      const crash = () => { throw new Error('spawn refused'); };
      const good = { gitSymbolicRef: (cb) => cb(null, ''), gitFetch: (cb) => cb(null, ''), gitRevList: (cb) => cb(null, '0\n') };
      const ends = [{}, { gitRevList: (cb) => cb(null, 'x') }, { gitSymbolicRef: (cb) => cb(Object.assign(new Error('detached'), { code: 1 }), '') }];
      for (const step of Object.keys(good)) ends.push({ [step]: fail }, { [step]: crash });
      for (const end of ends) {
        Object.assign(behindOrigin._internal, good, end);
        const check = behindOrigin.measure();
        assert.equal(gate.isAtWork(), true);
        await check;
        assert.equal(gate.isAtWork(), false, JSON.stringify(Object.keys(end)));
      }
    });
  });

  it('an update waits for a launch that was answered before it began', async () => {
    const { launchSessionAsync } = sessions;
    let launched;
    sessions.launchSessionAsync = (name, _options, done) => {
      launched = () => done({ error: 'far enough' });
      return { accepted: true, status: 'starting', project: name };
    };
    try {
      assert.equal((await send('POST', '/api/sessions/the-install', { async: true })).status, 202);
      await aMoment();
      assert.equal(gate.isAtWork(), true);
      await launched();
      assert.equal(gate.isAtWork(), false);
    } finally {
      sessions.launchSessionAsync = launchSessionAsync;
    }
  });

  it('a launch that fails after its answer does not hold updates back for good', async () => {
    const { launchSessionAsync, launchWebuiSession } = sessions;
    let launched;
    sessions.launchSessionAsync = (name, _options, done) => {
      launched = () => done({ webui: true });
      return { accepted: true, status: 'starting', project: name };
    };
    sessions.launchWebuiSession = () => { throw new Error('no web session'); };
    try {
      assert.equal((await send('POST', '/api/sessions/the-install', { async: true })).status, 202);
      await aMoment();
      assert.equal(gate.isAtWork(), true);
      await assert.rejects(launched(), /no web session/);
      assert.equal(gate.isAtWork(), false);
    } finally {
      Object.assign(sessions, { launchSessionAsync, launchWebuiSession });
    }
  });

  it('all who wait share one look at the holder', async () => {
    const startedAt = gate._internal.startedAt;
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: 4711, startedAt: 'some time', group: false }));
    let looks = 0;
    gate._internal.startedAt = () => { looks++; return looks > 1 ? null : 'some time'; };
    try {
      const all = await Promise.all(Array.from({ length: 20 }, () => gate.waitUntilFree()));
      assert.ok(all.every((one) => one.outcome === 'free' && one.waited));
      assert.equal(looks, 2);
    } finally {
      gate._internal.startedAt = startedAt;
    }
  });

  it('knows the checkout also through a symbolic link', () => {
    const link = path.join(home, 'link-to-install');
    fs.symlinkSync(install, link);
    assert.deepEqual([install, link, elsewhere, path.join(home, 'nowhere')].map((dir) => gate.isInstallCheckout(dir)), [true, true, false, false]);
  });

  it('a restart does not start a checkout that the update left broken', async () => {
    const restarts = stubRestart();
    const run = updateRunner._internal.run;
    let finish;
    updateRunner._internal.run = (_opts, over) => new Promise((resolve) => {
      finish = () => { over(); resolve({ ok: false, code: 'recovery-failed', error: 'in the middle' }); };
    });
    const later = () => new Promise((resolve) => { setTimeout(resolve, 700); });
    try {
      // One that waited, and one that had its 202 just before the update began.
      let update = send('POST', '/api/update/apply', {});
      await aMoment();
      const waiting = send('POST', '/api/server/restart', {});
      await aMoment();
      finish();
      await update;
      const { status, body } = await waiting;
      assert.deepEqual([status, body.code], [409, 'UPDATE_NEEDS_RECOVERY']);

      assert.equal((await send('POST', '/api/server/restart', {})).status, 202, 'a restart asked for afterwards is the operator\'s decision');
      update = send('POST', '/api/update/apply', {});
      await aMoment();
      finish();
      await update;
      await later();
      assert.equal(restarts.count(), 0);

      assert.equal((await send('POST', '/api/server/restart', {})).status, 202);
      await later();
      assert.equal(restarts.count(), 1);
    } finally {
      if (finish) finish();
      updateRunner._internal.run = run;
      restarts.restore();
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

    it('repairs no hooks there', async () => {
      const settings = [install, elsewhere].map((dir) => path.join(dir, '.claude', 'settings.json'));
      const orphan = JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'python3 "$CLAUDE_PROJECT_DIR/tools/gone" stop' }] }] } });
      for (const repair of [projects.repairOrphanHooks, projects.repairOrphanHooksAsync]) {
        for (const file of settings) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, orphan);
        }
        const over = gate.begin();
        try {
          const result = await repair();
          assert.deepEqual(result.errors, [{ name: 'the-install', error: gate.UPDATE_RUNNING_MESSAGE }]);
          assert.deepEqual(result.repaired.map((r) => r.name), ['another']);
          assert.equal(fs.readFileSync(settings[0], 'utf8'), orphan);
        } finally {
          over();
        }
        assert.deepEqual((await repair()).repaired.map((r) => r.name), ['the-install']);
      }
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
