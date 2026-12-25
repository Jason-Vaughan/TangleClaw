'use strict';

/*
 * The server never waits for tmux on its only thread to report a status or to
 * watch for mail (#4055). It did, for up to a second per answer on a busy
 * machine, and every page and every session waited with it.
 *
 * Three things are held here:
 *
 *   - the status routes, the usage windows and the wake monitor's timer make no
 *     blocking tmux or git call at all, and the server answers others while tmux is
 *     thinking;
 *   - what they say is what the blocking functions say, for every answer tmux can
 *     give, "no answer" included;
 *   - the monitor's Project Master, asked about in the background, keeps the rules
 *     it had: a slow answer costs the projects nothing, and a late one is dropped.
 *
 * Every blocking child process of this file goes through the recorder below, which
 * refuses tmux and git: nothing here can reach this machine's own sessions.
 */

const childProcess = require('node:child_process');

/** Every blocking tmux or git command asked for, as one line each. */
const blocking = [];
for (const name of ['execSync', 'execFileSync', 'spawnSync']) {
  const real = childProcess[name];
  // Before any product module loads, because they take these functions by name.
  childProcess[name] = (...args) => {
    const command = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(' ');
    if (!/(^|[\s/])(tmux|git)(\s|$)/.test(command)) return real(...args);
    blocking.push(command);
    throw new Error(`a blocking call: ${command}`);
  };
}

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const logger = require('../lib/logger');
const { useThrowawayStore } = require('./_engine-store');

const _store = useThrowawayStore('tmux-off-thread');
const advisor = require('../lib/advisor');
const master = require('../lib/master');
const tmux = require('../lib/tmux');
const usageWindows = require('../lib/usage-windows');
const wake = require('../lib/medusa-wake');
const matrix = require('./helpers/medusa-wake-matrix');
require('./_tmux-guard').installTmuxGuard();

/** Long enough for a stand-in to start on a loaded machine; no test waits it out. */
const PATIENT = 60000;
const CREATED = 1798160000;

let dir;
const realHome = process.env.HOME;
const savedAsync = { ...tmux._async };

/**
 * Set how the stand-in for tmux behaves.
 * @param {string} mode - One of the script's modes
 * @returns {void}
 */
const mode = (m) => fs.writeFileSync(path.join(dir, 'mode'), m);

/**
 * The commands the stand-in was given, one line each.
 * @returns {string[]}
 */
const asked = () => (fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter(Boolean) : []);

/**
 * Wait until `test` is true, for as long as a loaded machine may need.
 * @param {() => boolean} test - Condition
 * @param {string} what - What is waited for, for the failure's message
 * @returns {Promise<void>}
 */
async function until(test, what) {
  const end = Date.now() + PATIENT;
  while (!test()) {
    assert.ok(Date.now() < end, `waited ${PATIENT} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

before(() => {
  // Reads that fail log an error by design; these tests make them fail on purpose.
  logger.setConsoleStream({ write: () => {} });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-off-thread-'));
  // No transcripts here, so the usage windows read none of this machine's.
  process.env.HOME = dir;
  // `gated` answers like `live`, once the file `gate` is there.
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
echo "$*" >> "${dir}/log"
mode=$(cat "${dir}/mode")
case "$mode" in
  absent) [ "$1" = "has-session" ] && { echo "can't find session" >&2; exit 1; } ;;
  hang) exec sleep 120 ;;
  gated) while [ ! -e "${dir}/gate" ]; do sleep 0.05; done ;;
  start-garbled) [ "$1" = "display-message" ] && { echo "soon"; exit 0; } ;;
  start-fails) [ "$1" = "display-message" ] && exit 1 ;;
esac
case "$*" in
  *session_created*) echo ${CREATED} ;;
  display-message*) echo "0,3,1" ;;
  capture-pane*) printf 'line one\\nline two\\n' ;;
esac
exit 0
`, { mode: 0o755 });
});

after(async () => {
  await usageWindows._resetUsageWindowsCacheForTests();
  process.env.HOME = realHome;
  logger.setConsoleStream(null);
  fs.rmSync(dir, { recursive: true, force: true });
  _store.cleanup();
});

beforeEach(() => {
  blocking.length = 0;
  for (const f of ['log', 'gate']) fs.rmSync(path.join(dir, f), { force: true });
  mode('live');
  tmux._async.bin = path.join(dir, 'tmux');
});

afterEach(() => { Object.assign(tmux._async, savedAsync); });

describe('the status routes never wait for tmux on the server thread (#4055)', () => {
  const ROUTES = ['/api/health', '/api/master/status', '/api/advisor/status', '/api/awareness'];
  let server;

  /**
   * GET one route of the test's own server.
   * @param {string} route - Path
   * @returns {Promise<{status: number, body: object}>}
   */
  const get = (route) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: route, agent: false }, (res) => {
      let text = '';
      res.on('data', (part) => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }).on('error', reject);
  });

  before(async () => {
    server = require('../server').createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  it('the recorder sees a blocking call when one is made, so an empty list means something', () => {
    master.getMasterStatus();
    assert.ok(blocking.some((c) => c.startsWith('tmux has-session')), blocking.join('\n'));
  });

  it('each route answers from tmux without one blocking call', async () => {
    const [health, status, advisorStatus, awareness] = await Promise.all(ROUTES.map(get));
    assert.deepEqual(blocking, []);
    assert.equal(health.body.services.tmux, 'ok');
    assert.equal(status.body.exists, true);
    assert.equal(advisorStatus.body.exists, true);
    assert.equal(awareness.body.master.startedAt, new Date(CREATED * 1000).toISOString());
    // The Master's pane was measured, as it is for every page that asks.
    assert.ok(asked().some((c) => c.startsWith('capture-pane')), asked().join('\n'));
    assert.equal(status.body.continuity.source, 'estimated');
  });

  it('a session tmux does not have is reported as not running', async () => {
    mode('absent');
    const [, status, advisorStatus, awareness] = await Promise.all(ROUTES.map(get));
    assert.deepEqual([status.body.exists, status.body.incomplete], [false, []]);
    assert.deepEqual([advisorStatus.body.exists, advisorStatus.body.incomplete], [false, []]);
    assert.equal(awareness.body.master.state, 'not-running');
  });

  it('the server answers another request while tmux has not answered any of them', async () => {
    mode('gated');
    let answered = 0;
    const waiting = ROUTES.map((route) => get(route).then((r) => { answered += 1; return r; }));
    await until(() => asked().length >= ROUTES.length, 'every route to have asked tmux');
    assert.equal((await get('/api/version')).status, 200);
    assert.equal(answered, 0, 'and none of the four had its answer yet');
    fs.writeFileSync(path.join(dir, 'gate'), '');
    for (const r of await Promise.all(waiting)) assert.equal(r.status, 200);
    assert.deepEqual(blocking, []);
  });

  it('the usage windows ask git for the latest tag without one blocking call', async () => {
    assert.equal((await get('/api/usage/windows')).status, 200);
    await usageWindows._usageStateForTests().views.get(undefined).refresh;
    assert.equal((await get('/api/usage/windows')).body.complete, true, 'the pass that needs the tag is over');
    assert.deepEqual(blocking, []);
  });

  it('GET /api/health says tmux is unavailable only when it cannot be run', async () => {
    mode('absent');
    assert.equal((await get('/api/health')).body.services.tmux, 'ok', 'a tmux with no session is there');
    tmux._async.bin = path.join(dir, 'no-such-program');
    assert.equal((await get('/api/health')).body.services.tmux, 'unavailable');
  });
});

describe('what tmux says, asked without blocking (#4055)', () => {
  it('sessionCreatedAtAsync gives the start time, matching the name exactly', async () => {
    assert.deepEqual(await tmux.sessionCreatedAtAsync('proj', { timeout: PATIENT }), { createdAt: CREATED, answered: true, cause: null });
    assert.deepEqual(asked(), ['has-session -t =proj:', 'display-message -p -t =proj: #{session_created}']);
  });

  it('sessionCreatedAtAsync never asks for the start of a session that is not there', async () => {
    mode('absent');
    assert.deepEqual(await tmux.sessionCreatedAtAsync('proj', { timeout: PATIENT }), { createdAt: null, answered: true, cause: null });
    assert.deepEqual(asked(), ['has-session -t =proj:']);
  });

  it('sessionCreatedAtAsync takes the caller\'s probe, and does not ask again', async () => {
    const live = { live: true, answered: true, cause: null };
    assert.equal((await tmux.sessionCreatedAtAsync('proj', { timeout: PATIENT, probe: live })).createdAt, CREATED);
    const silent = { live: false, answered: false, cause: 'read-timed-out' };
    assert.deepEqual(await tmux.sessionCreatedAtAsync('proj', { probe: silent }), { createdAt: null, answered: false, cause: 'read-timed-out' });
    assert.equal(asked().length, 1);
  });

  it('sessionCreatedAtAsync tells an unreadable time, a failed read and no answer apart', async () => {
    const probe = { live: true, answered: true, cause: null };
    mode('start-garbled');
    assert.deepEqual(await tmux.sessionCreatedAtAsync('proj', { timeout: PATIENT, probe }), { createdAt: null, answered: true, cause: 'unparseable' });
    mode('start-fails');
    assert.deepEqual(await tmux.sessionCreatedAtAsync('proj', { timeout: PATIENT, probe }), { createdAt: null, answered: true, cause: 'read-failed' });
    mode('hang');
    assert.deepEqual(await tmux.sessionCreatedAtAsync('proj', { timeout: 200, probe }), { createdAt: null, answered: false, cause: 'read-timed-out' });
  });

  it('canRunAsync: a tmux that is too slow to answer is still there', async () => {
    mode('hang');
    assert.equal(await tmux.canRunAsync(200), true);
  });
});

describe('the status functions say the same whether they may wait or not (#4055)', () => {
  const LIVE = { live: true, answered: true, cause: null };
  const STARTED = { createdAt: CREATED, answered: true, cause: null };
  const PANE = { lines: ['some output', '> '], alternateScreen: false };
  const CASES = {
    live: { probe: LIVE, started: STARTED, pane: PANE },
    absent: { probe: { live: false, answered: true, cause: null }, started: { createdAt: null, answered: true, cause: null } },
    'not answered': { probe: { live: false, answered: false, cause: 'read-timed-out' }, started: { createdAt: null, answered: false, cause: 'read-timed-out' } },
    'live, start time unreadable': { probe: LIVE, started: { createdAt: null, answered: true, cause: 'unparseable' }, pane: PANE },
    'live, pane unreadable': { probe: LIVE, started: STARTED },
    'live, pane empty': { probe: LIVE, started: STARTED, pane: { lines: [], alternateScreen: false } }
  };

  /**
   * One set of tmux answers, as the blocking module and as the non-blocking one.
   * Each has only its own functions, so using the other kind fails.
   * @param {object} c - One of `CASES`
   * @returns {{waits: object, asks: object, calls: string[]}}
   */
  function twins(c) {
    const calls = [];
    const pane = () => { if (!c.pane) throw new Error('synthetic: the pane cannot be read'); return c.pane; };
    return {
      calls,
      waits: { probeSession: () => c.probe, sessionCreatedAt: () => c.started, capturePane: pane },
      asks: {
        probeSessionAsync: async (name) => { calls.push(`probe ${name}`); return c.probe; },
        sessionCreatedAtAsync: async (name) => { calls.push(`start ${name}`); return c.started; },
        capturePaneAsync: async (name, o) => { calls.push(`pane ${name} ${JSON.stringify(o)}`); return pane(); }
      }
    };
  }

  for (const [name, c] of Object.entries(CASES)) {
    it(`Master status, Master awareness and Advisor status: ${name}`, async () => {
      const { waits, asks } = twins(c);
      assert.deepEqual(await master.getMasterStatusAsync({ tmuxLib: asks }), master.getMasterStatus({ tmuxLib: waits }));
      assert.deepEqual(await master.getMasterAwarenessAsync({ tmuxLib: asks }), master.getMasterAwareness({ tmuxLib: waits }));
      assert.deepEqual(await advisor.getAdvisorStatusAsync({ tmuxLib: asks }), advisor.getAdvisorStatus({ tmuxLib: waits }));
    });
  }

  it('the pane is read in full, only for a live Master, and only for a caller without a reading of its own', async () => {
    const paneReads = async (c, options, fn = master.getMasterStatusAsync) => {
      const { asks, calls } = twins(c);
      await fn({ ...options, tmuxLib: asks });
      return calls.filter((x) => x.startsWith('pane'));
    };
    assert.deepEqual(await paneReads(CASES.live, {}), ['pane tangleclaw-master {"full":true}']);
    assert.deepEqual(await paneReads(CASES.live, { continuityReading: { remainingPercent: 40 } }), []);
    assert.deepEqual(await paneReads(CASES.absent, {}), []);
    assert.deepEqual(await paneReads(CASES['not answered'], {}), []);
    assert.deepEqual(await paneReads(CASES.live, {}, master.getMasterAwarenessAsync), []);
  });
});

describe('the wake monitor asks about the Project Master in the background (#4055)', () => {
  const RUNS = { live: true, answered: true, cause: null };
  const GONE = { live: false, answered: true, cause: null };

  /**
   * A fleet with a Master whose questions the test answers by hand.
   * @param {object[]} fleet - Project sessions
   * @param {(world: object, asks: Array<{resolve: Function, reject: Function}>, theMaster: object) => Promise<void>} fn - The test body
   * @param {boolean} [started=false] - Whether the monitor is started, which a
   *   scan request needs
   * @returns {Promise<void>}
   */
  async function withQuestions(fleet, fn, started = false) {
    const theMaster = matrix.makeMaster();
    const world = matrix.install(fleet, { master: theMaster, started, forbidBlockingOnAnswer: true });
    const asks = [];
    wake._internal.probeMaster = () => new Promise((resolve, reject) => { asks.push({ resolve, reject }); });
    try {
      await fn(world, asks, theMaster);
      assert.deepEqual(world.blockingTmux, [], 'no blocking tmux call');
    } finally {
      world.restore();
    }
  }

  /**
   * One tick of the timer, with every pane read it starts answered.
   * @param {object} world - The installed world
   * @returns {Promise<void>}
   */
  async function tick(world) {
    await matrix.runTicksAsync(world, 1);
    await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
  }

  /**
   * Answer a question, and every pane read that follows from it.
   * @param {object} world - The installed world
   * @param {{resolve: Function}} ask - The question
   * @param {object} probe - What tmux says
   * @returns {Promise<void>}
   */
  async function answer(world, ask, probe) {
    ask.resolve(probe);
    await matrix.flush();
    await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
  }

  const nudged = (world, id) => world.injected.filter((n) => n.sessionId === id).length;
  const masterReason = (m) => wake.peerReachability(m.status.workspaceId).reason;

  it('the timer asks tmux for exactly the Master\'s session, for less than one interval', async () => {
    const real = tmux.probeSessionAsync;
    const calls = [];
    tmux.probeSessionAsync = async (...args) => { calls.push(args); return GONE; };
    try {
      assert.deepEqual(await wake._internal.probeMaster(), GONE);
    } finally {
      tmux.probeSessionAsync = real;
    }
    assert.deepEqual(calls, [[master.MASTER_TMUX_SESSION, matrix.READ_TIMEOUT_MS]]);
    assert.ok(matrix.READ_TIMEOUT_MS < matrix.INTERVAL_MS);
  });

  it('while tmux says nothing about the Master, the projects are scanned and nudged, and it is asked once', async () => {
    const project = matrix.makeSession(1, 'idle-mail');
    await withQuestions([project], async (world, asks, theMaster) => {
      for (let i = 0; i < 4; i++) await tick(world);
      assert.equal(nudged(world, 1), 1, 'the project has its nudge');
      assert.equal(asks.length, 1, 'one question at a time');
      assert.equal(masterReason(theMaster), 'not-observed');
      await answer(world, asks[0], RUNS);
      assert.equal(masterReason(theMaster), 'pane-at-prompt', 'scanned when the answer came');
      await tick(world);
      assert.equal(asks.length, 2, 'and the next tick asks again');
      await answer(world, asks[1], RUNS);
      assert.equal(nudged(world, matrix.MASTER_ID), 1, 'its second observation, so it is nudged');
    });
  });

  it('a Master that tmux does not have reads as not running, and its idle streak is gone', async () => {
    await withQuestions([], async (world, asks, theMaster) => {
      await tick(world);
      await answer(world, asks[0], RUNS);
      assert.equal(masterReason(theMaster), 'pane-at-prompt', 'one observation from its nudge');
      await tick(world);
      await answer(world, asks[1], GONE);
      assert.equal(masterReason(theMaster), 'not-running');
      await tick(world);
      await answer(world, asks[2], RUNS);
      assert.equal(nudged(world, matrix.MASTER_ID), 0, 'a Master that came back starts its streak again');
      assert.equal(masterReason(theMaster), 'pane-at-prompt');
    });
  });

  it('a second look booked for the Master is cancelled when tmux no longer has it', async () => {
    await withQuestions([], async (world, asks) => {
      wake.requestScan(matrix.MASTER_ID, 'mail-arrived');
      await matrix.advance(world, world.clockMs + 1000);
      assert.deepEqual([world.paneReads.length, world.timers.length], [1, 1], 'one look taken, the second booked');
      wake._internal.tick({ async: true });
      assert.equal(world.timers.length, 1, 'kept while tmux has not answered');
      asks[0].resolve(GONE);
      await matrix.flush();
      assert.equal(world.timers.length, 0);
    }, true);
  });

  it('a question that fails says nothing about the Master, types nothing, and the next tick asks again', async () => {
    await withQuestions([], async (world, asks, theMaster) => {
      await tick(world);
      await answer(world, asks[0], RUNS);
      await tick(world);
      asks[1].reject(new Error('synthetic: no question could be asked'));
      await matrix.flush();
      assert.notEqual(masterReason(theMaster), 'not-running');
      assert.equal(world.injected.length, 0);
      await tick(world);
      assert.equal(asks.length, 3);
    });
  });

  it('an answer that arrives after the monitor stopped, or was started again, is dropped', async () => {
    await withQuestions([], async (world, asks, theMaster) => {
      await tick(world);
      wake.stop();
      await answer(world, asks[0], RUNS);
      assert.equal(world.paneReads.length, 0, 'the Master is not read');
      wake.start({ intervalMs: 2 ** 30 });
      await tick(world);
      assert.equal(asks.length, 2, 'the question from before the stop does not hold up a new one');
      wake.stop();
      wake.start({ intervalMs: 2 ** 30 });
      await tick(world);
      await answer(world, asks[1], GONE);
      assert.equal(masterReason(theMaster), 'not-observed', 'an old answer says nothing about now');
      await answer(world, asks[2], RUNS);
      assert.equal(masterReason(theMaster), 'pane-at-prompt');
    }, true);
  });
});
