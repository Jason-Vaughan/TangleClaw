'use strict';

/*
 * A peek and a session's status do not make the server wait for tmux (#4417).
 * They did: every open session page polls both, each was up to ten tmux
 * commands, and every other request stood behind them.
 *
 * What the wait used to give for free is held here too: one reader of a pane at
 * a time, and no answer about a session that has ended, was replaced, or met a
 * startup dialog while tmux was thinking.
 *
 * Every blocking child process of this file goes through the recorder below,
 * which refuses tmux and git: nothing here can reach this machine's sessions.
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

const _store = useThrowawayStore('pane-reads');
const store = require('../lib/store');
const tmux = require('../lib/tmux');
const sessions = require('../lib/sessions');
const systemHealth = require('../lib/system-health');
const usageWindows = require('../lib/usage-windows');
require('./_tmux-guard').installTmuxGuard();

/** Long enough for a stand-in to start on a loaded machine; no test waits it out. */
const PATIENT = 60000;
const LIVE = { live: true, answered: true, cause: null };
const GONE = { live: false, answered: true, cause: null };
const SILENT = { live: false, answered: false, cause: 'read-timed-out' };
const AT_REST = ['──────────', '❯ ', '──────────', '  ? for shortcuts'];
const TRUST_DIALOG = [' Accessing workspace:', ' ❯ No, exit', '   Yes, I trust this folder', ' Enter to confirm · Esc to cancel'];
const TRUST_BLOCKER = { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude' };

/** The tmux functions a test here may replace. */
const REPLACED = ['probeSessionAsync', 'readPaneAsync', 'capturePaneAsync', 'probeSession', 'capturePane', 'cursorInfo'];
const realTmux = Object.fromEntries(REPLACED.map((name) => [name, tmux[name]]));
const realAsync = { ...tmux._async };
const realHealth = systemHealth.getHealth;
const realUsage = usageWindows.readUsageWindows;

let dir;
let server;

/**
 * Set how the stand-in for tmux behaves.
 * @param {string} m - `live`, `gated` (answers once the file `gate` is there) or `survey`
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
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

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

/**
 * A `tmux.readPaneAsync` answer showing these lines, and nothing above them.
 * @param {string[]} lines
 * @returns {object}
 */
const paneOf = (lines) => ({ cap: { lines, alternateScreen: false }, above: 0, cursor: null });

/**
 * A promise the test settles by hand.
 * @returns {{promise: Promise<any>, resolve: function(any): void}}
 */
function byHand() {
  const hand = {};
  hand.promise = new Promise((resolve) => { hand.resolve = resolve; });
  return hand;
}

/**
 * An active session of the project, in the pane every session of it gets.
 * @param {string} [name] - The project
 * @param {string} [engineId] - Its engine
 * @returns {object} The session row
 */
const start = (name = 'pane-a', engineId = 'claude') => store.sessions.start({
  projectId: store.projects.getByName(name).id, engineId, tmuxSession: `tc-${name}`
});

before(async () => {
  // Reads that fail log by design; these tests make them fail on purpose.
  logger.setConsoleStream({ write: () => {} });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pane-reads-'));
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
echo "$*" >> "${dir}/log"
# Nothing runs behind the attach proxy: there is not even a server for it.
[ "$1" = "-L" ] && { echo "no server running on ${dir}/none" >&2; exit 1; }
mode=$(cat "${dir}/mode")
[ "$mode" = "gated" ] && while [ ! -e "${dir}/gate" ]; do sleep 0.05; done
case "$*" in
  send-keys*) : > "${dir}/skipped" ;;
  display-message*window_width*) echo "200 latest" ;;
  display-message*cursor_x*) echo "0,2,1,1,4" ;;
  display-message*) echo "0,node" ;;
  "capture-pane -e"*) printf '❯ \\n' ;;
  capture-pane*)
    if [ "$mode" = "survey" ] && [ ! -e "${dir}/skipped" ]; then
      printf "How's the CLI experience so far?\\n[1] Good [2] Fine [3] Bad [0] Skip\\n"
    else
      printf '──────────\\n❯ \\n──────────\\n  ? for shortcuts\\n'
    fi ;;
esac
exit 0
`, { mode: 0o755 });
  for (const name of ['pane-a', 'pane-b']) {
    const projectPath = path.join(dir, name);
    fs.mkdirSync(projectPath);
    store.projects.create({ name, path: projectPath, engine: 'claude' });
  }
  // What these two answer is not the subject, only that they are not held up.
  systemHealth.getHealth = async () => ({ ok: true });
  usageWindows.readUsageWindows = async () => ({ providers: {} });
  server = require('../server').createServer();
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
});

after(async () => {
  systemHealth.getHealth = realHealth;
  usageWindows.readUsageWindows = realUsage;
  await new Promise((resolve) => { server.close(resolve); });
  logger.setConsoleStream(null);
  fs.rmSync(dir, { recursive: true, force: true });
  _store.cleanup();
});

beforeEach(() => {
  blocking.length = 0;
  for (const f of ['log', 'gate', 'skipped']) fs.rmSync(path.join(dir, f), { force: true });
  mode('live');
  tmux._async.bin = path.join(dir, 'tmux');
  sessions._resetLiveLaunchBlockerCacheForTests();
  for (const name of ['pane-a', 'pane-b']) sessions.clearIdleCache(`tc-${name}`);
});

afterEach(() => {
  Object.assign(tmux, realTmux);
  Object.assign(tmux._async, realAsync);
  for (const name of ['pane-a', 'pane-b']) {
    const active = store.sessions.getActive(store.projects.getByName(name).id);
    if (active) store.sessions.kill(active.id, 'test cleanup');
  }
});

describe('the routes that read a pane leave the server free (#4417)', () => {
  it('the recorder sees a blocking call when one is made, so an empty list means something', () => {
    tmux.hasSession('tc-pane-a');
    assert.ok(blocking.some((c) => c.startsWith('tmux has-session')), blocking.join('\n'));
  });

  it('peek, its composer and the status are answered without one blocking call', async () => {
    const session = start();
    const peek = await get('/api/sessions/pane-a/peek?lines=40&composer=1');
    assert.equal(peek.status, 200, JSON.stringify(peek.body));
    assert.deepEqual(peek.body.lines.map((line) => line.trim()), AT_REST.map((line) => line.trim()));
    assert.equal(peek.body.composer.state, 'empty');
    const status = await get('/api/sessions/pane-a/status');
    assert.equal(status.body.active, true);
    assert.equal(status.body.sessionId, session.id);
    assert.deepEqual(status.body.incomplete, []);
    assert.doesNotMatch(status.body.idleReason, /^staleness:/, 'the pane it read was judged, not found missing');
    assert.deepEqual(blocking, []);
  });

  it('a project with no session is asked about without a blocking call too', async () => {
    const { body } = await get('/api/sessions/pane-b/status');
    assert.deepEqual([body.active, body.untracked], [true, true], 'the stand-in has a pane under that name');
    assert.deepEqual(blocking, []);
  });

  it('health, usage and version answer while a peek and a status wait for tmux', async () => {
    start('pane-a');
    start('pane-b');
    mode('gated');
    let answered = 0;
    const waiting = ['/api/sessions/pane-a/peek?lines=40', '/api/sessions/pane-b/status']
      .map((route) => get(route).then((r) => { answered += 1; return r; }));
    await until(() => asked().length >= 2, 'both to have asked tmux');
    for (const route of ['/api/system/health', '/api/usage/windows', '/api/version']) {
      assert.equal((await get(route)).status, 200, route);
    }
    assert.equal(answered, 0, 'and neither of the two had its answer yet');
    fs.writeFileSync(path.join(dir, 'gate'), '');
    for (const r of await Promise.all(waiting)) assert.equal(r.status, 200);
    assert.deepEqual(blocking, []);
  });
});

describe('several readers of one pane (#4417)', () => {
  it('press the key that puts the survey away once, however many ask', async () => {
    start();
    mode('survey');
    const all = await Promise.all(['peek?lines=15', 'peek?lines=40', 'peek?full=true', 'status'].map((what) => get(`/api/sessions/pane-a/${what}`)));
    for (const r of all) assert.equal(r.status, 200);
    assert.equal(asked().filter((c) => c.startsWith('send-keys')).length, 1, asked().join('\n'));
    for (const r of all.slice(0, 3)) assert.ok(!r.body.lines.join('\n').includes('[0] Skip'));
  });

  it('a peek asked for during another shows the pane as it is after that, and all who wait share it', async () => {
    start();
    const first = byHand();
    let reads = 0;
    tmux.probeSessionAsync = async () => LIVE;
    tmux.capturePaneAsync = async () => {
      reads += 1;
      if (reads > 1) return { lines: ['after the key'], alternateScreen: false };
      await first.promise;
      return { lines: ['before the key'], alternateScreen: false };
    };
    const early = sessions.peek('pane-a', { lines: 5 });
    await until(() => reads === 1, 'the first read to begin');
    const late = [sessions.peek('pane-a', { lines: 5 }), sessions.peek('pane-a', { lines: 5 })];
    first.resolve();
    assert.deepEqual((await early).lines, ['before the key']);
    for (const got of await Promise.all(late)) assert.deepEqual(got.lines, ['after the key']);
    assert.equal(reads, 2);
  });

  it('two sessions under one tmux name do not share a composer judged for the other\'s engine', async () => {
    const old = start('pane-a', 'claude');
    const first = byHand();
    let reads = 0;
    const realDraft = tmux._readDraft;
    tmux.probeSessionAsync = async () => LIVE;
    tmux.capturePaneAsync = async () => {
      reads += 1;
      if (reads === 1) await first.promise;
      return { lines: AT_REST, alternateScreen: false };
    };
    tmux.readPaneAsync = async () => paneOf(AT_REST);
    // The draft names the engine it was judged for.
    tmux._readDraft = (_session, engineId) => ({ state: 'draft', text: engineId });
    try {
      const running = sessions.peek('pane-a', { lines: 5 });
      await until(() => reads === 1, 'the pane to be busy');
      const forTheOld = sessions.peek('pane-a', { lines: 5, composer: true });
      store.sessions.kill(old.id, 'replaced');
      start('pane-a', 'codex');
      const forTheNew = sessions.peek('pane-a', { lines: 5, composer: true });
      first.resolve();
      assert.equal((await forTheNew).composer.text, 'codex');
      assert.equal((await forTheOld).composer.text, 'codex', 'who asked before the change gets the session of now');
      await running;
    } finally {
      tmux._readDraft = realDraft;
    }
  });
});

describe('what changes while tmux is thinking (#4417)', () => {
  it('a session that ends during a peek: its screen is not served', async () => {
    const session = start();
    const held = byHand();
    let reading = false;
    tmux.probeSessionAsync = async () => LIVE;
    tmux.capturePaneAsync = () => { reading = true; return held.promise; };
    const answer = get('/api/sessions/pane-a/peek?lines=5');
    await until(() => reading, 'the pane to be read');
    store.sessions.kill(session.id, 'ended meanwhile');
    held.resolve({ lines: ['the ended session'], alternateScreen: false });
    const { status, body } = await answer;
    assert.equal(status, 404);
    assert.match(body.error, /No active session/);
    assert.ok(!JSON.stringify(body).includes('the ended session'));
  });

  it('a session that is replaced during a peek: the new one\'s screen is served', async () => {
    const session = start();
    const held = byHand();
    let reads = 0;
    tmux.probeSessionAsync = async () => LIVE;
    tmux.capturePaneAsync = async () => {
      reads += 1;
      return reads === 1 ? held.promise : { lines: ['the new session'], alternateScreen: false };
    };
    const answer = sessions.peek('pane-a', { lines: 5 });
    await until(() => reads === 1, 'the pane to be read');
    store.sessions.kill(session.id, 'replaced');
    start();
    held.resolve({ lines: ['the old session'], alternateScreen: false });
    assert.deepEqual((await answer).lines, ['the new session']);
  });

  it('a session that is replaced during both looks: a peek serves neither, a status asks on the spot', async () => {
    let current = start();
    let reads = 0;
    /** Another session takes the project's place while tmux is being asked. */
    const replace = () => { reads += 1; store.sessions.kill(current.id, 'replaced'); current = start(); };
    tmux.probeSessionAsync = async () => LIVE;
    tmux.capturePaneAsync = async () => { replace(); return { lines: ['an old session'], alternateScreen: false }; };
    const peeked = await sessions.peek('pane-a', { lines: 5 });
    assert.equal(peeked.lines, null);
    assert.match(peeked.error, /was replaced while its pane was read/);
    assert.equal(reads, 2, 'and it does not go on for ever');

    reads = 0;
    let onTheSpot = 0;
    tmux.readPaneAsync = async () => { replace(); return paneOf(TRUST_DIALOG); };
    tmux.probeSession = () => { onTheSpot += 1; return LIVE; };
    tmux.capturePane = () => ({ lines: AT_REST, alternateScreen: false });
    tmux.cursorInfo = () => null;
    const status = await sessions.getSessionStatusAsync('pane-a');
    assert.deepEqual([status.sessionId, status.launchBlocker, reads], [current.id, null, 2]);
    assert.ok(onTheSpot > 0);
  });

  it('a session that starts and dies while a project without one is asked about is not kept alive by the old answer', async () => {
    const held = byHand();
    let probing = false;
    tmux.probeSessionAsync = () => { probing = true; return held.promise; };
    tmux.probeSession = () => GONE;
    const answer = sessions.getSessionStatusAsync('pane-a');
    await until(() => probing, 'tmux to be asked');
    const session = start();
    held.resolve(LIVE);
    const { active, lastSession } = await answer;
    assert.deepEqual([active, lastSession.sessionId, lastSession.status], [false, session.id, 'crashed']);
  });

  it('a blocker nobody touched is cleared by a pane that shows the prompt', async () => {
    // Without this one the next proves nothing: its first pane must be able to clear.
    const session = start();
    store.sessions.setLaunchBlocker(session.id, TRUST_BLOCKER);
    tmux.probeSessionAsync = async () => LIVE;
    tmux.readPaneAsync = async () => paneOf(AT_REST);
    assert.equal((await sessions.getSessionStatusAsync('pane-a')).launchBlocker, null);
    assert.equal(store.sessions.get(session.id).launchBlocker, null);
  });

  it('a startup dialog recorded during the read is not cleared by the look from before it', async () => {
    const session = start();
    const held = byHand();
    let reads = 0;
    tmux.probeSessionAsync = async () => LIVE;
    tmux.readPaneAsync = async () => {
      reads += 1;
      return reads === 1 ? held.promise : paneOf(TRUST_DIALOG);
    };
    const answer = sessions.getSessionStatusAsync('pane-a');
    await until(() => reads === 1, 'the pane to be read');
    store.sessions.setLaunchBlocker(session.id, TRUST_BLOCKER);
    held.resolve(paneOf(AT_REST));
    assert.equal((await answer).launchBlocker.code, 'trust_required');
    assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
    assert.equal(reads, 2);
  });
});

describe('a status that waits says what the blocking one says (#4417)', () => {
  it('a crash is recorded only when tmux says so again at that moment', async () => {
    const session = start();
    tmux.probeSessionAsync = async () => GONE;
    tmux.probeSession = () => LIVE;
    tmux.capturePane = () => ({ lines: AT_REST, alternateScreen: false });
    tmux.cursorInfo = () => null;
    assert.equal((await sessions.getSessionStatusAsync('pane-a')).active, true);
    assert.equal(store.sessions.get(session.id).status, 'active');
    tmux.probeSession = () => GONE;
    const ended = await sessions.getSessionStatusAsync('pane-a');
    assert.deepEqual([ended.active, ended.lastSession.status], [false, 'crashed']);
  });

  for (const [when, silence, cause = 'read-timed-out'] of [
    ['whether the session is there', { probeSessionAsync: async () => SILENT }],
    // Not even started: no program, or no process left to run it in. That says nothing about the session.
    ['anything, because it cannot be run', { probeSessionAsync: async () => ({ ...SILENT, cause: 'probe-failed' }) }, 'probe-failed'],
    ['what its pane shows', {
      probeSessionAsync: async () => LIVE,
      readPaneAsync: async () => { throw Object.assign(new Error('no answer'), { tcTimedOut: true }); }
    }]
  ]) {
    it(`tmux silent about ${when}: idle is unknown, and nothing is recorded`, async () => {
      const session = start();
      Object.assign(tmux, silence);
      const { body } = await get('/api/sessions/pane-a/status');
      assert.deepEqual([body.active, body.idle, body.lastOutputAge], [true, null, null]);
      assert.deepEqual(body.incomplete, ['idle', 'lastOutputAge']);
      assert.equal(body.cause, cause);
      assert.equal(store.sessions.get(session.id).status, 'active');
      assert.deepEqual(blocking, []);
    });
  }

  it('a pane that is gone by the time it is read: tmux is asked again before a crash is recorded', async () => {
    const session = start();
    tmux.probeSessionAsync = async () => LIVE;
    tmux.readPaneAsync = async () => { throw new Error("can't find pane"); };
    tmux.probeSession = () => GONE;
    assert.equal((await sessions.getSessionStatusAsync('pane-a')).active, false);
    assert.equal(store.sessions.get(session.id).status, 'crashed');
  });

  it('tmux silent during a peek: 503, which is not "there is no such pane"', async () => {
    start();
    tmux.probeSessionAsync = async () => SILENT;
    const silent = await get('/api/sessions/pane-a/peek');
    assert.deepEqual([silent.status, silent.body.code], [503, 'LIVENESS_UNKNOWN']);
    tmux.probeSessionAsync = async () => GONE;
    const gone = await get('/api/sessions/pane-a/peek');
    assert.deepEqual([gone.status, gone.body.code], [404, 'NOT_FOUND']);
  });

  it('a peek whose pane was there and then cannot be read tells silence from an ended pane too', async () => {
    start();
    tmux.probeSessionAsync = async () => LIVE;
    tmux.capturePaneAsync = async () => { throw Object.assign(new Error('no answer'), { tcTimedOut: true }); };
    const silent = await get('/api/sessions/pane-a/peek');
    assert.deepEqual([silent.status, silent.body.code], [503, 'LIVENESS_UNKNOWN']);
    tmux.capturePaneAsync = async () => { throw new Error("can't find pane"); };
    const gone = await get('/api/sessions/pane-a/peek');
    assert.deepEqual([gone.status, gone.body.code], [404, 'NOT_FOUND']);
  });

  it('no session: a pane under its name, none, no answer, and no tmux at all', async () => {
    tmux.probeSession = () => GONE;
    for (const [probe, active] of [[LIVE, true], [GONE, false], [SILENT, null], [{ ...SILENT, cause: 'probe-failed' }, false]]) {
      tmux.probeSessionAsync = async () => probe;
      assert.equal((await sessions.getSessionStatusAsync('pane-a')).active, active, JSON.stringify(probe));
    }
    assert.equal(await sessions.getSessionStatusAsync('nobody-here'), null);
  });

  for (const engineId of ['claude', 'openclaw']) {
    it(`idle is judged alike, also when both kinds of look follow each other (${engineId})`, async () => {
      start('pane-a', engineId);
      const history = Array.from({ length: 30 }, (_, i) => `an earlier line ${i}`);
      const screen = [...Array.from({ length: 20 }, (_, i) => `a line of the screen ${i}`), ...AT_REST];
      const pane = { cap: { lines: [...history, ...screen], alternateScreen: false }, above: history.length, cursor: null };
      tmux.probeSessionAsync = async () => LIVE;
      tmux.readPaneAsync = async () => pane;
      tmux.probeSession = () => LIVE;
      tmux.cursorInfo = () => null;
      // tmux prints the screen and that many lines above it.
      tmux.capturePane = (_name, { lines }) => ({ lines: [...history.slice(-lines), ...screen], alternateScreen: false });
      /**
       * What two looks in a row say, starting with nothing remembered.
       * @param {Function[]} looks - The status functions, in order
       * @returns {Promise<Array<Array>>}
       */
      const inTurn = async (...looks) => {
        sessions.clearIdleCache('tc-pane-a');
        const said = [];
        for (const look of looks) {
          const status = await look('pane-a');
          said.push([status.active, status.idle, status.idleReason, status.incomplete]);
        }
        return said;
      };
      const { getSessionStatus: blocks, getSessionStatusAsync: waits } = sessions;
      const expected = await inTurn(blocks, blocks);
      assert.deepEqual(await inTurn(waits, waits), expected);
      assert.deepEqual(await inTurn(blocks, waits), expected, 'the second look continues the first one\'s count');
    });
  }
});
