'use strict';

/*
 * `GET /api/usage/sessions` with several live Claude sessions (#4035). The
 * Chat page asks every minute or two, and each time every session's whole
 * transcript used to be read for every session: a fleet of fourteen held the
 * server for half a minute, again and again. These tests ask through the real
 * route, with real transcripts, and count what a round reads and how long it
 * holds the server.
 */

const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const tmux = require('../lib/tmux');
const reconciler = require('../lib/profile-reconciler');
const usage = require('../lib/usage-windows');
const { matchRoute } = require('../lib/routes/_kernel');

const KB = 1024;
const realReadPane = tmux.readPaneAsync;
const realClaudeDir = process.env.CLAUDE_CONFIG_DIR;
const real = {};

let home;
let disk;
let captured; // the tmux sessions asked for their pane, in order

before(() => {
  require('../lib/routes/sessions').register({});
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-sessions-'));
  store._setBasePath(path.join(home, 'store'));
  store.init();
  process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
  reconciler._resetForTests();
  usage._resetSessionUsageReadingCacheForTests();
  usage._setSessionUsageReadingSwrTtlMsForTests(0); // every answer is out of date by the next question
  captured = [];
  tmux.readPaneAsync = async (name) => {
    captured.push(name);
    return { cap: { lines: [] }, err: null };
  };
  disk = { opened: [], bytes: 0, whole: 0 };
  for (const name of ['openSync', 'readSync', 'readFileSync']) real[name] = fs[name];
  fs.openSync = (file, ...rest) => {
    if (String(file).endsWith('.jsonl')) disk.opened.push(path.basename(String(file), '.jsonl'));
    return real.openSync(file, ...rest);
  };
  fs.readSync = (...args) => {
    const n = real.readSync(...args);
    disk.bytes += n;
    return n;
  };
  fs.readFileSync = (file, ...rest) => {
    if (String(file).endsWith('.jsonl')) disk.whole += 1;
    return real.readFileSync(file, ...rest);
  };
});

afterEach(async () => {
  await Promise.all(usage._pendingSessionUsageRevalidationsForTests());
  Object.assign(fs, real);
  tmux.readPaneAsync = realReadPane;
  if (realClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = realClaudeDir;
  usage._resetSessionUsageReadingCacheForTests();
  reconciler._resetForTests();
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
});

/** One transcript line. The time is a few seconds after any launch in this test. */
function line(cwd, model, kb = 0) {
  return `${JSON.stringify({ type: 'assistant', cwd, timestamp: new Date(Date.now() + 5000).toISOString(), message: { model, content: [{ type: 'text', text: 'x'.repeat(kb * KB) }] } })}\n`;
}

/**
 * Start a live Claude session for each name, in its own project.
 * @param {string[]} names
 * @param {number} mb - Size of each one's transcript; `0` for none.
 * @returns {Map<string, string>} name → transcript file
 */
function startSessions(names, mb) {
  const files = new Map();
  for (const name of names) {
    const cwd = `/invented/${name}`;
    const project = store.projects.create({ name, path: cwd, engine: 'claude' });
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: name });
    if (!mb) continue;
    const file = path.join(home, 'claude', 'projects', `-invented-${name}`, `transcript-of-${name}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, line(cwd, `model-of-${name}`, 32).repeat(mb * 32));
    files.set(name, file);
  }
  return files;
}

/** Ask the route, as the page does. */
async function ask() {
  const { handler, params } = matchRoute('GET', '/api/usage/sessions');
  let status = null;
  let body = '';
  await handler({ url: '/api/usage/sessions', headers: {} }, { writeHead: (code) => { status = code; }, end: (text) => { body = text; } }, params);
  assert.equal(status, 200);
  return new Map(JSON.parse(body).sessions.map((reading) => [reading.projectName, reading.model]));
}

/** Ask the route and wait for the refresh it starts: what was read, and which sessions were asked. */
async function round() {
  Object.assign(disk, { opened: [], bytes: 0, whole: 0 });
  captured.length = 0;
  const models = await ask();
  await Promise.all(usage._pendingSessionUsageRevalidationsForTests());
  return { models, opened: [...disk.opened].sort(), bytes: disk.bytes, whole: disk.whole, captured: [...captured] };
}

const EIGHT = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((letter) => `lane-${letter}`);

describe('GET /api/usage/sessions with eight live Claude sessions of 2 MB each', () => {
  it('reads the newest 64 KB of a transcript that grew, once, and nothing of one that did not', async () => {
    const files = startSessions(EIGHT, 2);
    assert.deepEqual(await ask(), new Map(EIGHT.map((name) => [name, `model-of-${name}`])), 'every session\'s own model');

    const idle = await round();
    assert.deepEqual([idle.whole, idle.opened], [0, []], 'nothing changed, so nothing is read');

    for (const [name, file] of files) fs.appendFileSync(file, line(`/invented/${name}`, `new-model-of-${name}`));
    const busy = await round();
    assert.equal(busy.whole, 0);
    assert.deepEqual(busy.opened, EIGHT.map((name) => `transcript-of-${name}`), 'one read per session');
    assert.equal(busy.bytes, 8 * 64 * KB);
    assert.deepEqual((await round()).models, new Map(EIGHT.map((name) => [name, `new-model-of-${name}`])));
  });

  it('holds the server for less than 50 ms at a time while it refreshes', async () => {
    const files = startSessions(EIGHT, 2);
    await ask();
    let shortest = Infinity;
    // The best of a few rounds: a busy machine can only make one look longer than it is.
    for (let attempt = 0; attempt < 8 && shortest >= 50; attempt += 1) {
      for (const [name, file] of files) fs.appendFileSync(file, line(`/invented/${name}`, 'model'));
      let last = performance.now();
      let longest = 0;
      let done = false;
      const everyTurn = () => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
        if (!done) setImmediate(everyTurn);
      };
      setImmediate(everyTurn);
      await round();
      done = true;
      longest = Math.max(longest, performance.now() - last);
      shortest = Math.min(shortest, longest);
    }
    assert.ok(shortest < 50, `held for ${shortest.toFixed(0)} ms`);
  });
});

describe('a round of refreshes', () => {
  it('takes one session at a time and gives the server a turn after each', async () => {
    startSessions(EIGHT.slice(0, 4), 0);
    await ask();
    let turn = 0;
    let done = false;
    const count = () => {
      turn += 1;
      if (!done) setImmediate(count);
    };
    setImmediate(count);
    const turns = [];
    const inFlight = { now: 0, most: 0 };
    tmux.readPaneAsync = async () => {
      turns.push(turn);
      inFlight.now += 1;
      inFlight.most = Math.max(inFlight.most, inFlight.now);
      await null;
      inFlight.now -= 1;
      return { cap: { lines: [] }, err: null };
    };
    await round();
    done = true;
    assert.equal(turns.length, 4);
    assert.equal(new Set(turns).size, 4, `each session in a turn of its own: ${turns}`);
    assert.equal(inFlight.most, 1);
  });

  it('stops when its time is up, and the next round goes on with the session that has waited longest', async (t) => {
    const names = EIGHT.slice(0, 3);
    startSessions(names, 0);
    await ask();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    usage._setSessionUsageRefreshBudgetMsForTests(0); // time for exactly one session
    const order = [];
    for (let i = 0; i < 6; i += 1) {
      t.mock.timers.tick(1000); // no two rounds at the same time
      const { captured: asked } = await round();
      assert.equal(asked.length, 1);
      order.push(asked[0]);
    }
    assert.deepEqual([...order.slice(0, 3)].sort(), names, 'no session is left out');
    assert.deepEqual(order.slice(3), order.slice(0, 3), 'and each gets its turn again');
  });

  it('answers from what it knows meanwhile, and starts no second round beside the first', async () => {
    startSessions(EIGHT.slice(0, 2), 0);
    await ask();
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    let asked = 0;
    tmux.readPaneAsync = async () => {
      asked += 1;
      await waiting;
      return { cap: { lines: [] }, err: null };
    };
    for (let i = 0; i < 3; i += 1) assert.equal((await ask()).size, 2, 'answered without waiting for tmux');
    assert.equal(asked, 1);
    release();
    await Promise.all(usage._pendingSessionUsageRevalidationsForTests());
    assert.equal(asked, 2, 'the round goes on once tmux answers');
  });

  it('keeps the last good reading of a session it cannot refresh, and goes on to the next', async () => {
    startSessions(EIGHT.slice(0, 3), 1);
    const before = await ask();
    const calibration = store.usageCalibration;
    const realGet = calibration.get;
    let lookups = 0;
    calibration.get = (...args) => {
      lookups += 1;
      if (lookups === 1) throw new Error('the database is locked');
      return realGet.apply(calibration, args);
    };
    try {
      assert.deepEqual((await round()).captured.sort(), EIGHT.slice(0, 3));
    } finally {
      calibration.get = realGet;
    }
    assert.deepEqual(await ask(), before);
  });
});

describe('a live session with no transcript', () => {
  it('costs no reads after the first look, however often the page asks', async () => {
    startSessions(EIGHT.slice(0, 3), 1);
    startSessions(['no-transcript'], 0);
    assert.equal((await ask()).get('no-transcript'), null);
    for (let i = 0; i < 5; i += 1) {
      const { whole, opened, models } = await round();
      assert.deepEqual([whole, opened], [0, []]);
      assert.equal(models.size, 4);
    }
  });
});
