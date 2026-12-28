'use strict';

/*
 * A peek and a session's status do not make the server wait for tmux (#4417).
 * They did: every open session page polls both, each was up to ten tmux
 * commands, and every other request stood behind them.
 *
 * What the wait used to give for free is held here too: one reader of a pane at
 * a time, no answer about a session that ended or was replaced while tmux was
 * thinking, and no startup dialog judged by a look from before it was recorded.
 *
 * Every blocking child process of this file goes through the recorder below,
 * which refuses tmux and git: nothing here can reach this machine's sessions.
 */

const childProcess = require('node:child_process');

/** Every blocking tmux or git command asked for, as one line each. */
const blocking = [];
/** Answers a blocking tmux command in place of the refusal, while a test has set it. */
let answerBlocking = null;
for (const name of ['execSync', 'execFileSync', 'spawnSync']) {
  const real = childProcess[name];
  // Before any product module loads, because they take these functions by name.
  childProcess[name] = (...args) => {
    const command = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(' ');
    if (!/(^|[\s/])(tmux|git)(\s|$)/.test(command)) return real(...args);
    blocking.push(command);
    if (answerBlocking && command.startsWith('tmux ')) return answerBlocking(command.slice(5));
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
const { uniqueSessionName } = require('./_tmux-session-names');
/** The two ways a session's pane is made. Used only behind {@link surveyTmux}, which starts nothing. */
const { createSession, createSessionWithTccBootstrap } = tmux;
require('./_tmux-guard').installTmuxGuard();

/** Long enough for a stand-in to start on a loaded machine; no test waits it out. */
const PATIENT = 60000;
const LIVE = { live: true, answered: true, cause: null };
const GONE = { live: false, answered: true, cause: null };
const SILENT = { live: false, answered: false, cause: 'read-timed-out' };
const AT_REST = ['──────────', '❯ ', '──────────', '  ? for shortcuts'];
const SURVEY = "How's the CLI experience so far?\n[1] Good [2] Fine [3] Bad [0] Skip";
const TRUST_DIALOG = [' Accessing workspace:', ' ❯ No, exit', '   Yes, I trust this folder', ' Enter to confirm · Esc to cancel'];
const TRUST_BLOCKER = { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude' };

/** The tmux functions a test here may replace. */
const REPLACED = ['probeSessionAsync', 'readPaneAsync', 'capturePaneAsync', 'probeSession', 'capturePane', 'cursorInfo'];
const realTmux = Object.fromEntries(REPLACED.map((name) => [name, tmux[name]]));
const realAsync = { ...tmux._async };
const realTccSeams = { ...tmux._tccSeams };
const realHealth = systemHealth.getHealth;
const realUsage = usageWindows.readUsageWindows;

let dir;
let server;

/**
 * Set how the stand-in for tmux behaves.
 * @param {string} m - `live`, `gated` (answers once the file `gate` is there), `survey`, `no-capture` (every capture fails) or `blank`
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
 * A tmux that starts no program at all, for panes that show the survey. It
 * answers the readers that wait and those that hold the thread alike, and each
 * command says what is there when it is asked, however late its answer comes.
 *
 * `pane(name)` is one pane: `live`, `survey` (whether it shows), `goes`
 * (whether a key puts it away) and `keys` (how many were sent). `together`
 * captures are answered at once, when the last of them has come. A background
 * command that begins with `hold` is answered when the test calls `held`.
 * `lost` makes every send run into its time limit. `clock` is the time in
 * milliseconds that the keys go by.
 * @returns {object} What the test sets and reads
 */
function surveyTmux() {
  const panes = new Map();
  const captures = [];
  const rig = {
    together: 1, hold: null, held: null, lost: false, clock: 50000,
    pane: (name) => {
      if (!panes.has(name)) panes.set(name, { live: true, survey: true, goes: true, keys: 0 });
      return panes.get(name);
    }
  };
  const refuse = (message) => { throw Object.assign(new Error(message), { code: 1 }); };
  const answer = (line) => {
    if (line.startsWith('-L')) return '';
    const pane = rig.pane(/ -[st] '?=?([\w-]+)/.exec(line)[1]);
    if (line.startsWith('new-session')) Object.assign(pane, { live: true, survey: true });
    if (line.startsWith('has-session') && !pane.live) refuse("can't find session");
    if (line.startsWith('send-keys')) {
      pane.keys += 1;
      if (pane.goes) pane.survey = false;
      if (rig.lost) throw Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' });
    }
    if (line.startsWith('capture-pane -e')) return '❯ ';
    if (line.startsWith('capture-pane')) return pane.survey ? SURVEY : AT_REST.join('\n');
    if (line.includes('window_width')) return '200 latest';
    if (line.includes('cursor_x')) return '0,2,1,1,4';
    return line.startsWith('display-message') ? '0,node' : '';
  };
  answerBlocking = answer;
  tmux._async.now = () => rig.clock;
  tmux._async.execFile = (_file, args, _options, callback) => {
    const line = args.join(' ');
    let text = '';
    let err = null;
    try {
      if (args[0] === '-L') refuse('no server running on /none');
      text = answer(line);
    } catch (e) { err = e; }
    const say = () => { setImmediate(callback, err, text, err ? err.message : ''); };
    if (rig.hold && line.startsWith(rig.hold)) {
      rig.hold = null;
      rig.held = say;
    } else if (line.startsWith('capture-pane -t')) {
      captures.push(say);
      if (captures.length < rig.together) return;
      rig.together = 1;
      for (const one of captures.splice(0)) one();
    } else say();
  };
  return rig;
}

/**
 * A tmux that takes `ms` for every command, on a clock that only the test moves.
 * @param {object} t - The test, for its mock timers
 * @param {number} ms - How long each command takes
 * @param {function(string[]): (string|Error)} answer - What tmux prints for a command, or how it fails
 * @param {function(string[]): boolean} [late] - Commands that are answered, but the server gets to it only when the time is over
 * @returns {{limits: number[], run: function(function(): Promise<any>): Promise<{result: any, error: any, took: number}>}}
 *   `limits` is the time each started command was given
 */
function slowTmux(t, ms, answer, late = () => false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const limits = [];
  tmux._async.execFile = (_file, args, { timeout }, done) => {
    limits.push(timeout);
    if (ms >= timeout && !late(args)) {
      setTimeout(done, timeout, Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL', code: null }), '', '');
      return;
    }
    const said = answer(args);
    setTimeout(() => (said instanceof Error ? done(said, '', said.message) : done(null, said, '')), late(args) ? timeout : ms);
  };
  /** Start `read` and move the clock until it has ended. */
  const run = async (read) => {
    const began = Date.now();
    let end = null;
    read().then((result) => ({ result }), (error) => ({ error })).then((got) => { end = { ...got, took: Date.now() - began }; });
    for (let i = 0; i < 2000 && !end; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve); });
      if (!end) t.mock.timers.tick(50);
    }
    assert.ok(end, 'the read ended');
    return end;
  };
  return { limits, run };
}

/** What tmux prints for a pane 200 columns wide, pinned there; `current` is its screen and program, `1,tmux` for the attach proxy. */
const says = (current) => (args) => {
  const line = args.join(' ');
  if (args[0] === '-L' && args.includes('has-session')) return Object.assign(new Error('no server running on /none'), { code: 1 });
  if (line.includes('#{window_width}')) return '200 manual';
  if (args[0] === 'list-clients') return '200';
  if (line.includes('cursor_x')) return '0,2,1,1,4';
  if (line.includes('#{alternate_on},')) return current;
  if (line.startsWith('capture-pane -e')) return '❯ ';
  return line.includes('capture-pane') ? 'text' : '0';
};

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
case "$mode $*" in
  "no-capture capture-pane"*) echo "no current target" >&2; exit 1 ;;
  "blank capture-pane"*) printf '\\n\\n\\n\\n'; exit 0 ;;
esac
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
  tmux._surveyKeys.clear();
  sessions._resetLiveLaunchBlockerCacheForTests();
  for (const name of ['pane-a', 'pane-b']) sessions.clearIdleCache(`tc-${name}`);
});

afterEach(() => {
  Object.assign(tmux, realTmux);
  Object.assign(tmux._async, realAsync);
  Object.assign(tmux._tccSeams, realTccSeams);
  answerBlocking = null;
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

describe('the key that puts the survey away, whoever reads the pane (#4417)', () => {
  const NAME = 'tc-pane-a';
  const DEEP = { lines: 15 };
  /** Read the pane in each of the three ways there are; every one answers its lines. */
  const wake = async () => (await tmux.readPaneAsync(NAME, DEEP)).cap.lines;
  const peek = async () => (await tmux.capturePaneAsync(NAME, DEEP)).lines;
  const holding = () => tmux.capturePane(NAME, DEEP).lines;

  it('is sent once when two that see it at the same moment take no turns', async () => {
    const rig = surveyTmux();
    rig.together = 2;
    for (const lines of await Promise.all([wake(), peek()])) assert.deepEqual(lines, AT_REST);
    assert.equal(rig.pane(NAME).keys, 1, 'a second 0 would be typed into the composer');
  });

  for (const [who, read] of [['a monitor', wake], ['a peek', peek]]) {
    it(`is not sent by ${who} that saw the pane before another answered it, however late it goes on`, async () => {
      const rig = surveyTmux();
      rig.hold = 'capture-pane -t';
      const late = read();
      await until(() => rig.held, 'the capture that shows the survey');
      assert.deepEqual(holding(), AT_REST, 'one that holds the thread has put it away in the meantime');
      rig.clock += 30000;
      rig.held();
      assert.deepEqual(await late, AT_REST);
      assert.equal(rig.pane(NAME).keys, 1);
    });
  }

  for (const [who, read] of [['a monitor', wake], ['a peek', peek]]) {
    it(`is not sent beside one that ${who} has on its way, and that one counts from when it is over`, async () => {
      const rig = surveyTmux();
      const pane = rig.pane(NAME);
      pane.goes = false;
      rig.hold = 'send-keys';
      const slow = read();
      await until(() => rig.held, 'the key to be on its way');
      rig.clock += 30000;
      assert.deepEqual(holding(), SURVEY.split('\n'), 'the pane as it is');
      for (const again of [wake, peek]) await again();
      assert.equal(pane.keys, 1, 'none beside it');
      rig.held();
      await slow;
      rig.clock += 1999;
      holding();
      assert.equal(pane.keys, 1, 'the survey may only not have been redrawn yet');
      rig.clock += 1;
      holding();
      assert.equal(pane.keys, 2, 'it is still there: that key was lost');
    });
  }

  for (const [who, read] of [['a monitor', wake], ['a peek', peek], ['one that holds the thread', holding]]) {
    it(`may have arrived though sending it failed for ${who}`, async () => {
      const rig = surveyTmux();
      const pane = rig.pane(NAME);
      pane.goes = false;
      rig.lost = true;
      await read();
      assert.equal(pane.keys, 1);
      rig.clock += 1000;
      for (const again of [wake, peek, holding]) await again();
      assert.equal(pane.keys, 1, 'so no other follows it at once');
      rig.clock += 1000;
      await read();
      assert.equal(pane.keys, 2, 'and it does not stand in the way for ever');
    });
  }

  it('is sent again for a survey that comes later', async () => {
    const rig = surveyTmux();
    const pane = rig.pane(NAME);
    for (const [n, read] of [wake, peek, holding].entries()) {
      pane.survey = true;
      assert.deepEqual(await read(), AT_REST);
      assert.equal(pane.keys, n + 1);
      rig.clock += 2000;
    }
  });

  it('is counted for each pane by itself', async () => {
    const rig = surveyTmux();
    rig.together = 2;
    await Promise.all([wake(), tmux.capturePaneAsync('tc-pane-b', DEEP)]);
    assert.deepEqual([rig.pane(NAME).keys, rig.pane('tc-pane-b').keys], [1, 1]);
  });

  for (const [where, create, folder] of [
    ['an ordinary folder', createSession, 'code'],
    ['a protected folder', createSessionWithTccBootstrap, 'Documents']
  ]) {
    it(`starts afresh in the new pane of a name that is used again, in ${where}`, async () => {
      const rig = surveyTmux();
      tmux._tccSeams.homedir = () => dir;
      const name = uniqueSessionName('survey_replaced');
      const pane = rig.pane(name);
      const replace = () => {
        pane.live = false;
        assert.equal(create(name, { cwd: path.join(dir, folder, 'x') }), true);
      };
      rig.hold = 'capture-pane -t';
      const late = tmux.readPaneAsync(name, DEEP);
      await until(() => rig.held, 'the capture of the old pane');
      replace();
      rig.held();
      await late;
      assert.equal(pane.keys, 0, 'what the old pane showed is no reason to type into the new one');
      tmux.capturePane(name, DEEP);
      assert.equal(pane.keys, 1);
      replace();
      tmux.capturePane(name, DEEP);
      assert.equal(pane.keys, 2, 'the key sent to the old pane says nothing about this one');
    });
  }

  it('is forgotten after a while, and by then no reading from before it sends one', async () => {
    const rig = surveyTmux();
    rig.hold = 'capture-pane -t';
    const late = wake();
    await until(() => rig.held, 'the capture that shows the survey');
    holding();
    rig.clock += 61999;
    tmux.capturePane('tc-pane-b', DEEP);
    assert.deepEqual([...tmux._surveyKeys.keys()], [NAME, 'tc-pane-b'], 'kept for longer than that reading may act');
    rig.clock += 1;
    tmux.capturePane('tc-pane-c', DEEP);
    assert.deepEqual([...tmux._surveyKeys.keys()], ['tc-pane-b', 'tc-pane-c']);
    rig.held();
    await late;
    assert.equal(rig.pane(NAME).keys, 1);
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

  it('a startup dialog recorded during a peek changes nothing: the pane is shown, and the dialog stays recorded', async () => {
    const session = start();
    const held = byHand();
    let reads = 0;
    tmux.probeSessionAsync = async () => LIVE;
    tmux.capturePaneAsync = () => { reads += 1; return held.promise; };
    const answer = get('/api/sessions/pane-a/peek?lines=5');
    await until(() => reads === 1, 'the pane to be read');
    store.sessions.setLaunchBlocker(session.id, TRUST_BLOCKER);
    held.resolve({ lines: AT_REST, alternateScreen: false });
    const { status, body } = await answer;
    assert.deepEqual([status, body.lines, reads], [200, AT_REST, 1]);
    assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
  });
});

describe('a tmux that falls silent in the middle of a peek (#4417)', () => {
  // How a command can go without an answer, or with tmux's own "no". Made anew each time: the reader marks what it gets.
  const notStarted = () => Object.assign(new Error('spawn tmux EAGAIN'), { code: 'EAGAIN', syscall: 'spawn tmux' });
  const killed = () => Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL', code: null });
  const saysNo = () => Object.assign(new Error("can't find session"), { code: 1 });
  const UNKNOWN = [503, 'LIVENESS_UNKNOWN'];
  const ABSENT = [404, 'NOT_FOUND'];

  // The time limit is seconds away in all of these: what tmux said decides, not the clock.
  for (const [what, command, nth, error, answer] of [
    ['the capture\'s own question whether the session is there cannot be asked', 'has-session', 2, notStarted, UNKNOWN],
    ['that question is not answered in time', 'has-session', 2, killed, UNKNOWN],
    ['the session ended just before that question', 'has-session', 2, saysNo, ABSENT],
    ['the capture itself cannot be started', 'capture-pane', 1, notStarted, UNKNOWN],
    ['tmux refuses the capture', 'capture-pane', 1, saysNo, UNKNOWN]
  ]) {
    it(`${what}: ${answer.join(' ')}`, async () => {
      start();
      let seen = 0;
      tmux._async.execFile = (_file, args, _options, done) => {
        if (args[0] === command) seen += 1;
        const fails = args[0] === command && seen === nth;
        setImmediate(done, fails ? error() : null, args[0] === 'display-message' ? '0,node' : '', '');
      };
      const { status, body } = await get('/api/sessions/pane-a/peek');
      assert.deepEqual([status, body.code], answer);
      assert.equal(seen, nth, 'the command that failed was reached');
      assert.deepEqual(blocking, []);
    });
  }

  it('a program that really runs and fails to capture: unknown for a peek and a status, no lines for who did not ask strictly', async () => {
    start();
    mode('no-capture');
    for (const query of ['lines=5', 'full=true', 'lines=5&composer=1']) {
      const { status, body } = await get(`/api/sessions/pane-a/peek?${query}`);
      assert.deepEqual([status, body.code], UNKNOWN, query);
    }
    const { body } = await get('/api/sessions/pane-a/status');
    assert.deepEqual([body.active, body.idle, body.lastOutputAge, body.incomplete, body.cause],
      [true, null, null, ['idle', 'lastOutputAge'], 'read-failed']);
    assert.deepEqual((await tmux.capturePaneAsync('tc-pane-a', { lines: 5 })).lines, []);
    assert.deepEqual((await tmux.readPaneAsync('tc-pane-a', { lines: 5 })).cap.lines, []);
    assert.deepEqual(blocking, []);
  });

  it('an empty screen is a reading like any other', async () => {
    start();
    mode('blank');
    const peek = await get('/api/sessions/pane-a/peek?lines=5');
    assert.deepEqual([peek.status, peek.body.lines], [200, ['']]);
    const { body } = await get('/api/sessions/pane-a/status');
    assert.deepEqual([body.active, body.idle, body.incomplete, body.cause], [true, false, [], null]);
  });

  it('a capture too long to hold, and then the shorter one fails: that is no empty screen either', async () => {
    start();
    let captures = 0;
    tmux._async.execFile = (_file, args, _options, done) => {
      if (args[0] === 'capture-pane') captures += 1;
      const error = captures === 1 ? Object.assign(new Error('too long'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) : notStarted();
      setImmediate(done, args[0] === 'capture-pane' ? error : null, args[0] === 'display-message' ? '0,node' : '', '');
    };
    const { status, body } = await get('/api/sessions/pane-a/peek?full=true');
    assert.deepEqual([status, body.code, captures], [...UNKNOWN, 2]);
  });
});

describe('how long a read of a pane may take (#4417)', () => {
  const LIMIT = 5000;

  it('a capture: every command gets what the ones before it left over', async (t) => {
    const { limits, run } = slowTmux(t, 900, says('1,tmux'));
    const { error, took } = await run(() => tmux.capturePaneAsync('tc-pane-a', { lines: 5, timeout: LIMIT }));
    // Session, width, viewers, unpin, which server; the sixth asks the other server and is cut short.
    assert.deepEqual(limits, [5000, 4100, 3200, 2300, 1400, 500]);
    assert.deepEqual([error.tcTimedOut, took], [true, LIMIT]);
  });

  it('a capture that widens a narrow window first is no exception', async (t) => {
    const pane = says('0,node');
    const { limits, run } = slowTmux(t, 1500, (args) => (args.join(' ').includes('#{window_width}') ? '40 latest' : pane(args)));
    const { error, took } = await run(() => tmux.capturePaneAsync('tc-pane-a', { lines: 5, timeout: LIMIT }));
    assert.deepEqual(limits, [5000, 3500, 2000, 500]);
    assert.deepEqual([error.tcTimedOut, took], [true, LIMIT]);
  });

  it('which server has the pane, asked by itself: its three questions share the limit', async (t) => {
    const { limits, run } = slowTmux(t, 2000, says('1,tmux'));
    const { result, took } = await run(() => tmux._resolveCapturePaneTargetAsync('tc-pane-a', LIMIT));
    assert.deepEqual([limits, took], [[5000, 3000, 1000], LIMIT]);
    assert.deepEqual(result.socketArgs, ['-L', tmux.TCC_SOCKET], 'cut short, it still names the server');
  });

  it('the reading a status is judged by: both questions which server has the pane share the limit', async (t) => {
    const { limits, run } = slowTmux(t, 1500, says('0,node'));
    const { error, took } = await run(() => tmux.readPaneAsync('tc-pane-a', { lines: 5, timeout: LIMIT }));
    assert.deepEqual(limits, [5000, 3500, 2000, 500]);
    assert.deepEqual([error.tcTimedOut, took], [true, LIMIT]);
  });

  it('a peek with its composer, and a status, end within the limit as a whole', async (t) => {
    start();
    const { run } = slowTmux(t, 700, says('0,node'));
    const peek = await run(() => sessions.peek('pane-a', { lines: 5, composer: true }));
    // Seven commands for the lines, so little is left for the composer: it is not there, the lines are.
    assert.deepEqual([peek.result.lines, peek.result.composer.state, peek.took], [['text'], 'not-located', LIMIT]);
    const status = await run(() => sessions.getSessionStatusAsync('pane-a'));
    assert.ok(status.took <= LIMIT, `${status.took} ms`);
  });

  it('once the time is over nothing more is asked, though the last answer was a good one', async (t) => {
    start();
    let shown = 'text';
    let last = 'capture-pane';
    const pane = says('0,node');
    const { limits, run } = slowTmux(t, 100, (args) => (args[0] === 'capture-pane' ? shown : pane(args)), (args) => args[0] === last);
    const peek = await run(() => sessions.peek('pane-a', { lines: 5, composer: true }));
    assert.deepEqual([peek.result.lines, peek.result.composer.state, limits.length], [['text'], 'not-located', 7], 'the composer is not looked for');

    // The survey is on the screen, and there is no time to put it away and look again.
    shown = SURVEY;
    for (const [read, commands] of [[tmux.capturePaneAsync, 6], [tmux.readPaneAsync, 4]]) {
      limits.length = 0;
      tmux._surveyKeys.clear();
      const { error } = await run(() => read('tc-pane-a', { lines: 5, timeout: LIMIT }));
      assert.deepEqual([error.tcTimedOut, limits.length], [true, commands]);
    }

    last = 'has-session';
    for (const [read, says503] of [[() => sessions.peek('pane-a', { lines: 5 }), true], [() => sessions.getSessionStatusAsync('pane-a'), false]]) {
      limits.length = 0;
      const { result, took } = await run(read);
      assert.deepEqual([limits.length, took], [1, LIMIT]);
      if (says503) assert.equal(result.unanswered, true);
      else assert.deepEqual([result.idle, result.incomplete, result.cause], [null, ['idle', 'lastOutputAge'], 'read-timed-out']);
    }
  });

  it('waiting for the pane\'s other read is not part of the limit: that one ends, then this one has its own', async (t) => {
    start();
    const { limits, run } = slowTmux(t, 60000, says('0,node'));
    const ended = [];
    const began = Date.now();
    await run(() => Promise.all([5, 6].map((lines) => sessions.peek('pane-a', { lines }).then((got) => { ended.push([got.unanswered, Date.now() - began]); }))));
    assert.deepEqual(ended, [[true, LIMIT], [true, 2 * LIMIT]]);
    assert.deepEqual(limits, [LIMIT, LIMIT]);
  });

  it('nor is the read that a replaced session cost: the new one\'s pane gets the whole limit', async (t) => {
    const old = start();
    const pane = says('0,node');
    let captures = 0;
    const { limits, run } = slowTmux(t, 600, (args) => {
      if (args[0] !== 'capture-pane') return pane(args);
      captures += 1;
      if (captures > 1) return 'the new session';
      store.sessions.kill(old.id, 'replaced');
      start();
      return 'the old session';
    });
    const { result, took } = await run(() => sessions.peek('pane-a', { lines: 5 }));
    assert.deepEqual(result.lines, ['the new session']);
    assert.ok(took > LIMIT && took <= 2 * LIMIT, `${took} ms`);
    assert.equal(limits.filter((ms) => ms === LIMIT).length, 2, 'each read began with the whole limit');
  });
});

describe('a reading of a pane that is no look at it, or is one for several (#4417)', () => {
  /** A pane at its prompt below one line of transcript. */
  const screen = (line) => [line, ...AT_REST].join('\n');

  it('a pane that cannot be captured: idle is unknown each time, and what is remembered of it stays', async (t) => {
    const session = start();
    let shown = screen('the answer');
    const pane = says('0,node');
    const { run } = slowTmux(t, 50, (args) => {
      if (args[0] !== 'capture-pane' || (args[1] === '-e' && shown !== null)) return pane(args);
      return shown === null ? Object.assign(new Error('no space for the capture'), { code: 1 }) : shown;
    });
    /** A status, and then eleven seconds without one: longer than a pane has to hold still. */
    const look = async () => {
      const { result } = await run(() => sessions.getSessionStatusAsync('pane-a'));
      t.mock.timers.tick(11000);
      return result;
    };
    assert.equal((await look()).idle, false, 'seen once');
    store.sessions.setLaunchBlocker(session.id, TRUST_BLOCKER);
    shown = null;
    for (const which of ['first', 'second', 'third']) {
      const { active, idle, lastOutputAge, incomplete, cause, launchBlocker } = await look();
      assert.deepEqual([active, idle, lastOutputAge, incomplete, cause], [true, null, null, ['idle', 'lastOutputAge'], 'read-failed'], `the ${which} failed reading`);
      assert.equal(launchBlocker.code, 'trust_required');
    }
    assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
    shown = screen('the answer');
    const again = await look();
    assert.deepEqual([again.idle, again.incomplete, again.launchBlocker], [true, [], null], 'seen twice, unchanged, and at its prompt');
  });

  it('two that share one reading are told the same, and it counts as one look', async (t) => {
    start();
    let shown = screen('an earlier line');
    let readings = 0;
    const pane = says('0,node');
    const { run } = slowTmux(t, 50, (args) => {
      if (args[0] === '-L') readings += 1;
      return args[0] === 'capture-pane' && args[1] !== '-e' ? shown : pane(args);
    });
    const status = () => sessions.getSessionStatusAsync('pane-a');
    await run(status);
    shown = screen('a later line');
    assert.equal((await run(status)).result.idleReason, 'pane-writing');
    t.mock.timers.tick(11000);
    readings = 0;
    // The peek has its turn first, so both statuses wait, and share the reading that follows.
    const { result: [, one, other] } = await run(() => Promise.all([sessions.peek('pane-a', { lines: 5 }), status(), status()]));
    assert.equal(readings, 1);
    assert.deepEqual([one.idle, other.idle], [false, false], 'held still once');
    assert.equal(one.lastOutputAge, other.lastOutputAge);
    assert.equal((await run(status)).result.idle, true, 'held still twice');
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
