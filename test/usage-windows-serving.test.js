'use strict';

/*
 * How the server serves the usage windows (#4044, Ruling A6823-LA-4044): from
 * the last complete read of the transcript logs, which a process of its own
 * makes slice by slice. First with a stand-in for that process, then with the
 * real one on real files. How it reads them is
 * `test/usage-scan-child.test.js`'s business.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { execFileSync, spawn } = childProcess;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { setConsoleStream } = require('../lib/logger');
const store = require('../lib/store');
const usageWindows = require('../lib/usage-windows');
const { defaultSprintStartMs } = require('../lib/usage-scan-child');
const sessionsRoutes = require('../lib/routes/sessions');
const { matchRoute } = require('../lib/routes/_kernel');
const { VERB_ROSTER } = require('../lib/tc-verbs');
const { withScratchServer } = require('../scripts/with-scratch-server');
const { liftDeclaration } = require('./helpers/lift');
require('./_tmux-guard').installTmuxGuard();

const { readUsageWindows: read, USAGE_WINDOWS_WAIT_MS: WAIT_MS, USAGE_WINDOWS_CACHE_TTL_MS: OLD_MS } = usageWindows;
const ROOT = path.join(__dirname, '..');
const UI_SRC = fs.readFileSync(path.join(ROOT, 'public', 'ui.js'), 'utf8');
const DAY = 86400000;

/** A Wednesday afternoon in Los Angeles, when the policy depends on the weekly headroom. */
const NOW = Date.parse('2026-12-23T22:00:00Z');

let home;
let realHome;
const logged = [];

before(() => {
  setConsoleStream({ write: (line) => { logged.push(String(line)); return true; } });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-usage-serving-'));
  store._setBasePath(fs.mkdtempSync(path.join(home, 'store-')));
  store.init();
  sessionsRoutes.register({});
  realHome = process.env.HOME;
  process.env.HOME = home;
});

after(() => {
  process.env.HOME = realHome;
  store.close();
  setConsoleStream(null);
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => { logged.length = 0; });
afterEach(async () => {
  await usageWindows._resetUsageWindowsCacheForTests();
  for (const logs of ['.claude', '.codex', '.gemini', '.grok']) fs.rmSync(path.join(home, logs), { recursive: true, force: true });
});

/** Let everything that is ready to go on do so. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The pass under way for the default sprint start, or for the one named. */
const passEnd = (sprintStartMs) => usageWindows._usageStateForTests().views.get(sprintStartMs).refresh;

/** What was logged about `text`. */
const linesWith = (text) => logged.filter((line) => line.includes(text));

/**
 * Put a stand-in for the reader process in place.
 * @param {function(object): (object|Promise<object>)} answer - What a slice gets.
 * @returns {Array<object>} The slices asked for, as they come.
 */
function standIn(answer) {
  const slices = [];
  const hanging = [];
  const gone = () => Object.assign(new Error('shut down'), { tcAborted: true });
  let down = false;
  usageWindows._usageStateForTests().scanner = {
    async request(op, payload) {
      if (down) throw gone();
      if (op === 'sprintStart') return NOW - DAY;
      slices.push(payload);
      return Promise.race([answer(payload), new Promise((resolve, reject) => { hanging.push(reject); })]);
    },
    async shutdown() {
      down = true;
      for (const reject of hanging) reject(gone());
    }
  };
  return slices;
}

/** An answer to a slice: one model and one session with `total` tokens in every window. */
function sums(slice, total, filesLeft = 0) {
  const windows = Object.fromEntries(Object.entries(slice.starts).map(([kind, startMs]) => [kind, {
    inputTokens: total, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, totalTokens: total,
    windowStart: new Date(startMs).toISOString(), windowEnd: new Date(slice.nowMs).toISOString()
  }]));
  return { pass: slice.pass, filesLeft, complete: filesLeft === 0, models: { m: windows }, sessions: { s: { m: windows } } };
}

/** The 5-hour total of model `m`, for each engine that has one. */
const totals = (answer) => Object.fromEntries(Object.entries(answer.byProviderModel)
  .filter(([, models]) => models.m).map(([provider, models]) => [provider, models.m.fiveHour.totalTokens]));

describe('usage windows as the server serves them', () => {
  it('waits 0.8 s for the first read, then answers with what there is and says it is not complete', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    standIn(() => new Promise(() => {}));
    let answer;
    read().then((a) => { answer = a; });
    t.mock.timers.tick(WAIT_MS - 1);
    await settle();
    assert.equal(answer, undefined);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(WAIT_MS, 800);
    assert.equal(answer.complete, false);
    assert.deepEqual(answer.byProviderModel, { claude: {}, codex: {}, antigravity: {}, grok: {} });
    assert.ok(answer.resetSchedule.hoursUntilWeeklyReset > 0 && answer.recommendedPolicy.reason);
  });

  it('answers from the last complete read until that is old, and every call with its own policy', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let total = 1;
    const slices = standIn((slice) => sums(slice, total));
    usageWindows.calibrateUsage({ provider: 'codex', weeklyPct: 3 });
    const answers = [await read(), await read({ policyProvider: 'codex' })];
    assert.equal(slices.length, 4, 'one read for both');
    assert.deepEqual(answers.map(totals), Array(2).fill({ claude: 1, codex: 1, antigravity: 1, grok: 1 }));
    assert.deepEqual(answers.map((a) => a.recommendedPolicy.window), ['use-it-or-lose-it', 'conservation']);
    total = 2;
    t.mock.timers.tick(OLD_MS);
    assert.equal(totals(await read()).claude, 2);
    assert.equal(slices.length, 8);
  });

  it('gives the last complete answer, old as it is, while a newer read takes its time', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    let slow = false;
    standIn((slice) => (slow ? new Promise(() => {}) : sums(slice, 1)));
    await read();
    slow = true;
    t.mock.timers.tick(OLD_MS);
    const waiting = read();
    t.mock.timers.tick(WAIT_MS);
    const answer = await waiting;
    assert.deepEqual([answer.complete, totals(answer).claude, answer.generatedAt], [true, 1, new Date(NOW).toISOString()]);
  });

  it('shows the first read as it grows, and never puts a part in the place of the whole', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    const give = [];
    const slices = standIn((slice) => (slice.provider === 'claude' ? new Promise((resolve) => { give.push((...a) => resolve(sums(slice, ...a))); }) : sums(slice, 1)));
    /** What a call gets once the time it waits is up. */
    const now = async () => {
      const waiting = read();
      await settle();
      t.mock.timers.tick(WAIT_MS);
      const answer = await waiting;
      return [answer.complete, totals(answer).claude];
    };
    assert.deepEqual(await now(), [false, undefined]);
    give.shift()(5, 3);
    assert.deepEqual(await now(), [false, 5]);
    give.shift()(7);
    await passEnd();
    assert.deepEqual(await now(), [true, 7]);

    t.mock.timers.tick(OLD_MS);
    await now();
    give.shift()(2, 3);
    assert.deepEqual(await now(), [true, 7], 'a part of the next read');
    give.shift()(9);
    await passEnd();
    assert.deepEqual(await now(), [true, 9]);
    assert.deepEqual(slices.filter((s) => s.provider === 'claude').map((s) => s.partial), [true, true, false, false], 'sums are asked for before the end only while there is no complete answer');
  });

  it('takes no answer for complete that belongs to another pass', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let pass = 0;
    standIn((slice) => ({ ...sums(slice, 1), pass: slice.pass + pass }));
    assert.equal((await read()).complete, true);
    pass = -1;
    t.mock.timers.tick(OLD_MS);
    assert.equal((await read()).generatedAt, new Date(NOW).toISOString(), 'the earlier answer stands');
  });

  it('gives a read up after two minutes, says so once, and goes on with it in the next', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let ends = false;
    const slices = standIn((slice) => {
      if (slice.provider !== 'claude' || ends) return sums(slice, 1);
      t.mock.timers.tick(10000);
      return sums(slice, 1, 12);
    });
    const stored = t.mock.method(store.usageWindowAggregates, 'upsertMany', () => {}).mock;
    const answer = await read();
    assert.equal(answer.complete, false);
    assert.equal(slices.filter((s) => s.provider === 'claude').length, usageWindows.USAGE_PASS_LIMIT_MS / 10000 + 1);
    assert.equal(linesWith('could not be read to the end in time').length, 1);
    assert.match(linesWith('could not be read to the end in time')[0], /claude 12/);
    assert.equal(stored.callCount(), 0, 'nothing of it is stored');
    ends = true;
    assert.equal((await read()).complete, true);
    assert.deepEqual([...new Set(slices.map((s) => s.pass))], [1, 2]);
  });

  it('leaves out only the engine whose logs cannot be read, and does not call that complete', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const fails = { codex: Object.assign(new Error('no answer'), { tcTimedOut: true }), grok: new Error('out of order') };
    standIn((slice) => { if (fails[slice.provider]) throw fails[slice.provider]; return sums(slice, 1); });
    const answer = await read();
    assert.deepEqual([answer.complete, totals(answer)], [false, { claude: 1, antigravity: 1 }]);
    const lines = linesWith('Reading the transcript logs failed');
    assert.equal(lines.length, 1, 'the supervisor has already logged the folder that does not answer');
    assert.match(lines[0], /grok.*out of order/);

    delete fails.codex;
    delete fails.grok;
    assert.deepEqual(totals(await read()), { claude: 1, codex: 1, antigravity: 1, grok: 1 }, 'the next call reads again');
    fails.claude = new Error('out of order');
    t.mock.timers.tick(OLD_MS);
    const later = await read();
    assert.deepEqual([later.complete, totals(later).claude], [true, 1], 'the last complete answer stands');
  });

  it('gives every engine its share of a slice, and what one leaves over to the ones after it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let slicesOfClaude = 0;
    const slices = standIn((slice) => {
      if (slice.provider !== 'claude') return sums(slice, 1);
      t.mock.timers.tick(slice.budgetMs);
      return sums(slice, 1, slicesOfClaude++ ? 0 : 5);
    });
    await read();
    assert.deepEqual(slices.map((s) => [s.provider, s.budgetMs]),
      [['claude', 375], ['codex', 375], ['antigravity', 562.5], ['grok', 1125], ['claude', usageWindows.USAGE_WINDOWS_SCAN_BUDGET_MS]]);
  });

  it('stores a complete read, and of the ones after it only what has changed', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const upsert = store.usageWindowAggregates.upsertMany;
    let broken = false;
    const writes = [];
    t.mock.method(store.usageWindowAggregates, 'upsertMany', (rows) => {
      writes.push(rows);
      if (broken) throw new Error('disk full');
      upsert.call(store.usageWindowAggregates, rows);
    });
    let codex = 1;
    standIn((slice) => sums(slice, slice.provider === 'codex' ? codex : 1));
    const pass = async () => { t.mock.timers.tick(OLD_MS); await read(); return writes.splice(0); };

    assert.deepEqual((await pass()).map((rows) => rows.length), [28], 'four engines, each with four windows for its model and three for its session');
    assert.deepEqual(await pass(), []);
    codex = 2;
    broken = true;
    const [lost] = await pass();
    assert.deepEqual([lost.length, new Set(lost.map((row) => row.provider))], [7, new Set(['codex'])]);
    assert.equal(linesWith('disk full').length, 1);
    assert.match(linesWith('disk full')[0], /totals could not be stored/);
    broken = false;
    assert.deepEqual((await pass()).map((rows) => rows.length), [7], 'what could not be written is written with the next answer');
    const { byModel, bySession } = usageWindows.getStoredAggregates();
    assert.deepEqual([byModel.codex.m.weekly.totalTokens, bySession.s.codex.m.sprint.totalTokens, byModel.claude.m.weekly.totalTokens], [2, 2, 1]);
    t.mock.timers.tick(DAY);
    const [newWeek] = await pass();
    assert.deepEqual([newWeek.length, new Set(newWeek.map((row) => row.windowKind))], [8, new Set(['weekly'])], 'the same totals, but for the week that has begun since');
  });

  it('keeps the answers for the last few sprint starts that callers name', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const slices = standIn((slice) => sums(slice, 1));
    const stored = t.mock.method(store.usageWindowAggregates, 'upsertMany', () => {}).mock;
    const starts = Array.from({ length: usageWindows.MAX_NAMED_SPRINT_STARTS + 1 }, (_, i) => NOW - (10 + i) * DAY);
    for (const sprintStartMs of starts) assert.equal((await read({ sprintStartMs })).complete, true);
    assert.deepEqual([...new Set(slices.map((s) => s.starts.sprint))], starts);
    await read({ sprintStartMs: starts.at(-1) });
    assert.equal(slices.length, starts.length * 4, 'kept');
    await read({ sprintStartMs: starts[0] });
    assert.equal(slices.length, starts.length * 4 + 4, 'the first had to make room');
    assert.equal(stored.callCount(), 0, 'the stored totals are those of the default sprint');
  });

  it('reads for no more of them at a time than it keeps', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
    const slices = standIn(() => new Promise(() => {}));
    const busy = Array.from({ length: usageWindows.MAX_NAMED_SPRINT_STARTS }, (_, i) => read({ sprintStartMs: NOW - (10 + i) * DAY }));
    const oneMore = await read({ sprintStartMs: NOW - 50 * DAY });
    assert.deepEqual([oneMore.complete, slices.length], [false, busy.length]);
    t.mock.timers.tick(WAIT_MS);
    await Promise.all(busy);
  });

  it('reads at once and then regularly when the server starts, not when somebody asks', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: NOW });
    const slices = standIn((slice) => sums(slice, 1));
    usageWindows.startUsageWarmer();
    usageWindows.startUsageWarmer();
    await passEnd();
    assert.equal(slices.length, 4);
    t.mock.timers.tick(20000);
    await passEnd();
    assert.equal(slices.length, 8);
    usageWindows.stopUsageWarmer();
    t.mock.timers.tick(60000);
    await settle();
    assert.equal(slices.length, 8);
  });
});

describe('the default start of the sprint window', () => {
  it('is the latest tag, and a day ago when git does not say so within 5 s', (t) => {
    const calls = [];
    let slow = false;
    t.mock.method(childProcess, 'execFileSync', (file, args, { timeout }) => {
      calls.push([file, args[0], timeout]);
      if (slow) throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
      return args[0] === 'describe' ? 'v1\n' : `${(NOW - 3 * DAY) / 1000}\n`;
    });
    assert.equal(defaultSprintStartMs(NOW), NOW - 3 * DAY);
    assert.deepEqual(calls, [['git', 'describe', 5000], ['git', 'log', 5000]]);
    slow = true;
    assert.equal(defaultSprintStartMs(NOW), NOW - DAY);
  });
});

describe('GET /api/usage/windows', () => {
  /** Call the route. */
  async function call(query) {
    const { handler, params } = matchRoute('GET', '/api/usage/windows');
    let status;
    let text;
    await handler({ url: `/api/usage/windows${query}`, headers: {} }, { writeHead: (code) => { status = code; }, end: (body) => { text = body; } }, params);
    return { status, body: JSON.parse(text) };
  }

  it('refuses a sprint start that is no time, still to come, or more than 180 days ago, and reads nothing for it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const slices = standIn((slice) => sums(slice, 1));
    for (const value of ['yesterday', '', '-1', 'Infinity', NOW + 1, NOW - 180 * DAY - 1]) {
      const { status, body } = await call(`?sprintStartMs=${value}`);
      assert.deepEqual([status, body.code], [400, 'INVALID_SPRINT_START'], `sprintStartMs=${value}`);
      assert.match(body.error, /within the last 180 days/);
    }
    assert.equal(slices.length, 0);
  });

  it('takes one within them, and none, and the engine whose policy is meant', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const slices = standIn((slice) => sums(slice, 1));
    usageWindows.calibrateUsage({ provider: 'codex', weeklyPct: 3 });
    for (const [query, sprint, policy] of [
      [`?sprintStartMs=${NOW - 180 * DAY}`, NOW - 180 * DAY, 'use-it-or-lose-it'],
      [`?sprintStartMs=${NOW}&provider=codex`, NOW, 'conservation'],
      ['', NOW - DAY, 'use-it-or-lose-it']
    ]) {
      const { status, body } = await call(query);
      assert.deepEqual([status, body.complete, slices.at(-1).starts.sprint, body.recommendedPolicy.window], [200, true, sprint, policy], query);
    }
  });
});

describe('what people read while the logs are still being read', () => {
  const nothing = {
    complete: false, byProviderModel: { claude: {}, codex: {} }, calibration: {},
    resetSchedule: { nextWeeklyResetAt: '2026-12-24T14:00:00.000Z', hoursUntilWeeklyReset: 16 },
    recommendedPolicy: { window: 'conservation', recommendedModels: ['a'], reservedModels: [], reason: 'r' }
  };
  const usage = VERB_ROSTER.find((verb) => verb.id === 'usage');

  it('tc says that, and not that there is no usage', async () => {
    const say = async (body) => (await usage.run({ argv: ['windows'], getJson: async () => body })).stdout;
    assert.match(await say(nothing), /still being read; there are no totals yet/);
    assert.doesNotMatch(await say(nothing), /No usage parsed/);
    assert.match(await say({ ...nothing, complete: true }), /No usage parsed/);
  });

  it('tc passes on why a sprint start was refused', async () => {
    const getJson = async () => { throw Object.assign(new Error('400'), { body: { code: 'INVALID_SPRINT_START', error: 'Too far back.' } }); };
    const { code, stderr } = await usage.run({ argv: ['windows', '--sprint-start', '2020-01-01'], getJson });
    assert.deepEqual([code, stderr], [2, 'tc: usage windows refused [INVALID_SPRINT_START] — Too far back.\n']);
  });

  it('so does the usage panel', async () => {
    const panel = {};
    let body = nothing;
    const page = vm.createContext({ api: async () => body, document: { getElementById: () => panel }, esc: String });
    vm.runInContext(liftDeclaration(UI_SRC, 'async function renderUsagePanel('), page);
    await page.renderUsagePanel();
    assert.match(panel.innerHTML, /still being read/);
    assert.doesNotMatch(panel.innerHTML, /No usage parsed/);
    body = { ...nothing, complete: true };
    await page.renderUsagePanel();
    assert.match(panel.innerHTML, /No usage parsed/);

    const window = { totalTokens: 5 };
    for (const complete of [false, true]) {
      body = { ...nothing, complete, byProviderModel: { claude: { m: { fiveHour: window, weekly: window, monthly: window } } } };
      await page.renderUsagePanel();
      assert.match(panel.innerHTML, /weekly 5/);
      assert.equal(/still being read\. These are the totals so far/.test(panel.innerHTML), !complete);
    }
  });
});

describe('usage windows read by the real process', () => {
  /** Write session logs of `turns` Claude turns each, last written `daysAgo`. */
  function writeSessions(name, count, turns, daysAgo = 0) {
    const dir = path.join(home, '.claude', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    const at = Date.now() - daysAgo * DAY - 60000;
    const line = `${JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } })}\n`;
    for (let i = 0; i < count; i++) {
      const file = path.join(dir, `${name}-${i}.jsonl`);
      fs.writeFileSync(file, line.repeat(turns));
      fs.utimesSync(file, new Date(at), new Date(at));
    }
  }

  /** Make a pipe where an Antigravity conversation has its log: whoever opens that hangs until somebody writes. */
  function pipeAsLog(conversation) {
    const file = path.join(home, '.gemini', 'antigravity-cli', 'brain', conversation, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    execFileSync('mkfifo', [file]);
    return file;
  }

  /** Ask until the answer is complete. */
  async function whole(opts) {
    for (const until = Date.now() + 60000; Date.now() < until;) {
      const answer = await read(opts);
      if (answer.complete) return answer;
    }
    return assert.fail('never complete');
  }

  /** Wait until `check` gives something, and return that. */
  async function until(check, what, limitMs = 20000) {
    for (const end = Date.now() + limitMs; Date.now() < end;) {
      const found = check();
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return assert.fail(`waited in vain until ${what}`);
  }

  /** Whether a process is there. */
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  const readerPid = () => usageWindows._usageStateForTests().scanner.childPid();

  it('hold the server\'s thread for less than 50 ms, however much there is to read, and for an older sprint start too', async () => {
    writeSessions('new', 200, 500);
    writeSessions('old', 100, 500, 100);
    /** For how long `work` holds this thread at most, in milliseconds. */
    const heldBy = async (work) => {
      const delay = monitorEventLoopDelay({ resolution: 1 });
      delay.enable();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await work();
      await new Promise((resolve) => setTimeout(resolve, 10));
      delay.disable();
      return delay.max / 1e6;
    };
    const here = await heldBy(async () => usageWindows.getUsageWindows({ aggregatesStore: { upsertMany: () => {} } }));
    assert.ok(here > 50, `the same read on this thread would be noticed (${here.toFixed(1)} ms)`);

    // A busy machine can hold any thread up once. What the code does itself it does every time.
    const held = [];
    for (let attempt = 0; attempt < 3 && !(Math.min(...held) < 50); attempt++) {
      await usageWindows._resetUsageWindowsCacheForTests();
      held.push(await heldBy(async () => {
        assert.equal((await whole()).byProviderModel.claude.m.monthly.totalTokens, 100000);
        assert.equal((await whole({ sprintStartMs: Date.now() - 150 * DAY })).byProviderModel.claude.m.sprint.totalTokens, 150000);
      }));
    }
    assert.ok(Math.min(...held) < 50, `held for ${held.map((ms) => ms.toFixed(1)).join(', ')} ms`);
  });

  it('are the same as read here, and no log is touched on this thread', async (t) => {
    writeSessions('a', 3, 2);
    writeSessions('b', 2, 5, 3);
    const touched = [];
    for (const name of ['openSync', 'readFileSync', 'readdirSync', 'statSync', 'open', 'readFile', 'readdir', 'stat']) {
      const real = fs[name];
      t.mock.method(fs, name, function (...args) {
        if (String(args[0]).startsWith(path.join(home, '.claude'))) touched.push(name);
        return real.apply(this, args);
      });
    }
    const numbers = ({ bySession }) => Object.entries(bySession).sort().map(([id, { claude: { m } }]) => [id, m.fiveHour.totalTokens, m.weekly.totalTokens, m.sprint.totalTokens]);
    const sprintStartMs = Date.now() - 30 * DAY;
    const served = await whole({ sprintStartMs });
    assert.deepEqual(touched, []);
    assert.deepEqual(numbers(served), numbers(usageWindows.getUsageWindows({ sprintStartMs, aggregatesStore: { upsertMany: () => {} } })));
    assert.equal(numbers(served).length, 5);
    assert.ok(touched.length > 0, 'reading here is noticed');
  });

  it('leave out only the engine whose logs do not answer; the reader is killed and started again', async () => {
    writeSessions('a', 1, 3);
    const scanner = usageWindows._usageStateForTests();
    assert.equal((await whole()).byProviderModel.claude.m.weekly.totalTokens, 3);
    const first = readerPid();
    // The others keep the time the server gives them: a new process needs some to start.
    const { request } = scanner.scanner;
    scanner.scanner.request = (op, payload, opts) => request(op, payload, { ...opts, ...(payload.provider === 'antigravity' && { timeoutMs: 700 }) });

    pipeAsLog('stuck');
    writeSessions('b', 1, 4);
    const sprintStartMs = Date.now() - 30 * DAY;
    await read({ sprintStartMs });
    await passEnd(sprintStartMs);
    await until(() => !alive(first), 'the reader that hung is gone');
    const answer = await read({ sprintStartMs });
    assert.deepEqual([answer.complete, answer.byProviderModel.antigravity], [false, {}]);
    await passEnd(sprintStartMs);
    const later = await read({ sprintStartMs });
    assert.equal(later.byProviderModel.claude.m.weekly.totalTokens, 7, 'a new reader has read the rest again');
    assert.notEqual(readerPid(), first);
    assert.equal(linesWith('killing the scanner process').length, 1, 'the folder is not tried again at once');
  });

  it('are read anew after the reader has died', async () => {
    writeSessions('a', 2, 3);
    await whole();
    const first = readerPid();
    process.kill(first, 'SIGKILL');
    await until(() => !alive(first), 'it is gone');
    const again = await whole({ sprintStartMs: Date.now() - DAY });
    assert.equal(again.byProviderModel.claude.m.weekly.totalTokens, 6);
    assert.notEqual(readerPid(), first);
  });

  it('are not read on for a server that is gone: the reader looks for it between two files', async () => {
    const pipes = [1, 2, 3].map((n) => {
      const file = pipeAsLog(`c${n}`);
      fs.utimesSync(file, new Date(NOW - n * DAY), new Date(NOW - n * DAY));
      return file;
    });
    /** Let the reader go on once it is in this log: it hangs until somebody opens the other end. */
    const letGo = (file) => { try { fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); return true; } catch { return false; } };
    const slice = { provider: 'antigravity', dir: path.join(home, '.gemini', 'antigravity-cli', 'brain'), pass: 1, nowMs: NOW, starts: { fiveHour: 0, weekly: 0, monthly: 0, sprint: 0 }, budgetMs: 600000, partial: false };
    const server = spawn(process.execPath, ['-e', `
      const scanner = require(${JSON.stringify(path.join(ROOT, 'lib', 'dir-scanner.js'))}).createScanner({ childPath: ${JSON.stringify(path.join(ROOT, 'lib', 'usage-scan-child.js'))}, timeoutMs: 600000 });
      scanner.request('read', ${JSON.stringify(slice)});
      process.stdout.write(String(scanner.childPid()));
    `], { stdio: ['ignore', 'pipe', 'ignore'] });
    let said = '';
    server.stdout.on('data', (chunk) => { said += chunk; });
    let reader;
    try {
      reader = Number(await until(() => said, 'the server has started the reader'));
      await until(() => letGo(pipes[0]), 'the reader is at work');
      const ended = new Promise((resolve) => { server.once('exit', resolve); });
      server.kill('SIGKILL');
      await ended;
      await until(() => letGo(pipes[1]) || !alive(reader), 'it has got to the second log');
      await until(() => !alive(reader), 'it has ended, and is not in the third', 5000);
    } finally {
      server.kill('SIGKILL');
      if (reader && alive(reader)) process.kill(reader, 'SIGKILL');
    }
  });

  it('do not keep a process from ending', () => {
    writeSessions('a', 1, 1);
    const out = execFileSync(process.execPath, ['-e', `
      const store = require(${JSON.stringify(path.join(ROOT, 'lib', 'store.js'))});
      const usageWindows = require(${JSON.stringify(path.join(ROOT, 'lib', 'usage-windows.js'))});
      store._setBasePath(${JSON.stringify(fs.mkdtempSync(path.join(home, 'store-')))});
      store.init();
      usageWindows.startUsageWarmer();
      const ask = async () => ((await usageWindows.readUsageWindows()).complete ? console.log('complete') : ask());
      ask();
    `], { encoding: 'utf8', timeout: 60000 });
    assert.match(out, /^complete$/m);
  });

  it('are read from the start of a real server on, and the reader goes when the server stops', async () => {
    /** Processes with this parent and this in their command line. */
    const childOf = (parent, what) => execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')
      .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter((m) => m && Number(m[2]) === parent && m[3].includes(what)).map((m) => Number(m[1]))[0];
    let reader;
    await withScratchServer(async ({ baseUrl }) => {
      reader = await until(() => childOf(childOf(process.pid, 'server.js'), 'usage-scan-child.js'), 'the server has started the reader, with nobody asking');
      const answer = await (await fetch(`${baseUrl}/api/usage/windows`)).json();
      assert.deepEqual([answer.complete, Object.keys(answer.byProviderModel)], [true, ['claude', 'codex', 'antigravity', 'grok']]);
    });
    await until(() => !alive(reader), 'the reader is gone');
  });
});

// #4395: a usage answer is serialised once for as long as one pass's windows
// stand and nothing else in it reads differently.
describe('prepareUsageWindows', () => {
  const { prepareUsageWindows: prepare, USAGE_WINDOWS_PREPARED_MAX_AGE_MS: KEEP_MS, USAGE_WINDOWS_PREPARED_PER_PASS: PER_PASS } = usageWindows;

  /** One pass's windows: the two large objects every read of that pass shares. */
  const passWindows = () => ({
    byProviderModel: { claude: { 'claude-opus': { fiveHour: { inputTokens: 1 } } }, codex: {}, antigravity: {}, grok: {} },
    bySession: { 7: { claude: { 'claude-opus': { fiveHour: { inputTokens: 1 } } } } }
  });

  /** An answer as readUsageWindows composes it for one read: new object, shared windows. */
  const composed = (windows, over = {}) => ({
    generatedAt: '2026-12-23T21:59:40.000Z',
    resetSchedule: { nextWeeklyResetAt: '2026-12-25T08:00:00.000Z', hoursUntilWeeklyReset: 34 },
    byProviderModel: windows.byProviderModel,
    bySession: windows.bySession,
    calibration: { claude: null, codex: null, antigravity: null, grok: null },
    recommendedPolicy: { windowKind: 'weekly' },
    complete: true,
    ...over
  });

  it('serialises the answer it was given, and hands the same prepared answer to the next read of the same pass whose hours moved', () => {
    const w = passWindows();
    const first = composed(w);
    const prep = prepare(first, { nowMs: NOW });
    assert.equal(prep.body, JSON.stringify(first));
    const later = composed(w, { resetSchedule: { nextWeeklyResetAt: '2026-12-25T08:00:00.000Z', hoursUntilWeeklyReset: 33.99 } });
    assert.equal(prepare(later, { nowMs: NOW + 5000 }), prep, 'the same bytes, ETag and compression');
    assert.match(prep.body, /"hoursUntilWeeklyReset":34[,}]/, 'the hours are as of the kept answer');
  });

  it('keeps it no longer than one refresh pass, and never for a clock that went back', () => {
    const w = passWindows();
    const prep = prepare(composed(w), { nowMs: NOW });
    assert.notEqual(prepare(composed(w), { nowMs: NOW + KEEP_MS }), prep, 'at the bound it is made again');
    const again = prepare(composed(w), { nowMs: NOW + KEEP_MS });
    assert.notEqual(prepare(composed(w), { nowMs: NOW + KEEP_MS - 1 }), again, 'a clock before the kept answer does not reuse it');
  });

  it('makes a new answer when anything but the hours differs: the next reset, calibration, policy, generatedAt or completeness', () => {
    const w = passWindows();
    const prep = prepare(composed(w), { nowMs: NOW });
    const changes = [
      { resetSchedule: { nextWeeklyResetAt: '2027-01-01T08:00:00.000Z', hoursUntilWeeklyReset: 34 } },
      { calibration: { claude: { weeklyPct: 40 }, codex: null, antigravity: null, grok: null } },
      { recommendedPolicy: { windowKind: 'fiveHour' } },
      { generatedAt: '2026-12-23T22:00:00.000Z' },
      { complete: false }
    ];
    for (const over of changes) {
      const other = prepare(composed(w, over), { nowMs: NOW + 1 });
      assert.notEqual(other, prep, JSON.stringify(over));
      assert.notEqual(other.etag, prep.etag, JSON.stringify(over));
    }
  });

  it('makes a new answer for a new pass, and for other sessions beside the same models', () => {
    const w = passWindows();
    const prep = prepare(composed(w), { nowMs: NOW });
    const next = passWindows();
    assert.notEqual(prepare(composed(next), { nowMs: NOW + 1 }), prep, 'a new pass brings new windows');
    const otherSessions = { byProviderModel: w.byProviderModel, bySession: { 8: {} } };
    const mixed = prepare(composed(otherSessions), { nowMs: NOW + 1 });
    assert.notEqual(mixed, prep);
    assert.equal(mixed.body, JSON.stringify(composed(otherSessions)));
  });

  it('never shares an answer between two scopes: another policy provider or sprint start is another answer', () => {
    const w = passWindows();
    const byDefault = prepare(composed(w), { nowMs: NOW });
    const codex = prepare(composed(w), { policyProvider: 'codex', nowMs: NOW });
    const sprint = prepare(composed(w), { sprintStartMs: NOW - DAY, nowMs: NOW });
    assert.notEqual(codex, byDefault);
    assert.notEqual(sprint, byDefault);
    assert.notEqual(sprint, codex);
    assert.equal(prepare(composed(w), { policyProvider: 'codex', nowMs: NOW + 1 }), codex, 'each scope keeps its own');
  });

  it('keeps a bounded number of answers per pass, the oldest going first', () => {
    const w = passWindows();
    const policy = (i) => composed(w, { recommendedPolicy: { windowKind: `kind-${i}` } });
    const first = prepare(policy(0), { nowMs: NOW });
    for (let i = 1; i <= PER_PASS; i++) prepare(policy(i), { nowMs: NOW });
    assert.notEqual(prepare(policy(0), { nowMs: NOW }), first, 'the first was let go to keep the bound');
  });

  it('serialises an answer of another shape as it is, and reuses it only for that same object', () => {
    const odd = { complete: true, providers: { claude: {} } };
    const prep = prepare(odd, { nowMs: NOW });
    assert.equal(prep.body, JSON.stringify(odd));
    assert.equal(prepare(odd, { nowMs: NOW + 1 }), prep);
    assert.notEqual(prepare({ ...odd }, { nowMs: NOW + 1 }), prep, 'an equal copy is not the same object');
  });

  it('is forgotten with the rest of the usage cache', async () => {
    const w = passWindows();
    const prep = prepare(composed(w), { nowMs: NOW });
    await usageWindows._resetUsageWindowsCacheForTests();
    assert.notEqual(prepare(composed(w), { nowMs: NOW + 1 }), prep);
  });
});
