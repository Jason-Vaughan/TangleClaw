'use strict';

/*
 * A Medusa wake never holds the server's only thread (#4129). It did, for the half
 * second between the pasted line and its Enter and for some twenty tmux commands
 * around it, and four wakes in a row kept every page waiting for 2.8 s.
 *
 * What is held here:
 *
 *   - a wake of five sessions at once: requests are answered while each line
 *     waits for its Enter, and no blocking tmux command is made at all;
 *   - what is typed is what the blocking send types, for every state of the prompt;
 *   - what the held thread used to guarantee: two sends to one pane do not mix, a
 *     HOLD, a wrap or an ended session that comes in between stops the text, and
 *     a stopping server leaves no line without its Enter.
 *
 * No process is started: tmux and the panes are `helpers/pane-model.js`.
 */

const { PaneModel, takeOverBlockingTmux } = require('./helpers/pane-model');
const taken = takeOverBlockingTmux();

const { describe, it, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Worker } = require('node:worker_threads');
const { setLevel } = require('../lib/logger');
const { useThrowawayStore } = require('./_engine-store');

setLevel('error');
const _store = useThrowawayStore('wakes-off-thread');
const store = require('../lib/store');
const control = require('../lib/control-state');
const master = require('../lib/master');
const receipt = require('../lib/wrap-delivery-receipt');
const sessions = require('../lib/sessions');
const tmux = require('../lib/tmux');
const wake = require('../lib/medusa-wake');
const wakeTransports = require('../lib/wake-transports');
const wrapRuns = require('../lib/wrap-run-registry');

const savedExec = tmux._async.execFile;
const savedWake = { ...wake._internal };
after(() => { tmux._async.execFile = savedExec; _store.cleanup(); });
beforeEach(() => { wake.stop(); });
afterEach(() => { wake.stop(); Object.assign(wake._internal, savedWake); wrapRuns._resetForTests(); });

const TRUST_DIALOG = [
  ' Quick safety check: Is this a project you created or one you trust?', '',
  ' ❯ 1. Yes, I trust this folder', '   2. No, exit', '', ' Enter to confirm · Esc to cancel'
];

let n = 0;
/**
 * A live session of a project of its own, in the store and in the model.
 * @param {PaneModel} model - The model its pane goes into
 * @param {object} [state] - The pane's state, as `PaneModel.add` takes it
 * @returns {{project: object, session: object, name: string, pane: object}}
 */
function lane(model, state) {
  n += 1;
  const name = `lane-pane-${n}`;
  const dir = path.join(_store.path, name);
  fs.mkdirSync(dir);
  const project = store.projects.create({ name: `lane-${n}`, path: dir, engine: 'claude' });
  const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: name });
  return { project, session, name, pane: model.add(name, state) };
}

/** A model with nothing in it, installed. @param {object} [options] - `PaneModel`'s @returns {PaneModel} */
function install(options) {
  const model = new PaneModel(options);
  model.install(tmux);
  return model;
}

/** A line as the wake monitor types it. @param {string} [nonce] - Its wake ref @returns {string} */
const nudge = (nonce = 'a1b2c3d4e5f6') => wakeTransports.withNonce(wake._nudgeLineFor('/api/sessions/proj-a/medusa', 1, 'http://localhost:3102'), nonce);

/**
 * Point the monitor at these sessions, each with unread mail and one look from its nudge.
 * @param {object[]} lanes - From `lane`
 * @returns {{recorded: object[]}} What it wrote to the delivery ledger
 */
function mailFor(lanes) {
  const recorded = [];
  const of = (id) => lanes.find((l) => l.session.id === id);
  Object.assign(wake._internal, {
    listLiveAll: () => lanes.map((l) => store.sessions.get(l.session.id)).filter((s) => s.status === 'active'),
    masterWakeRecord: () => null,
    getStatus: (id) => ({ state: 'listening', workspaceId: `ws-${of(id).name}`, unread: 1, lastError: null }),
    getMessages: (id) => [{ id: `m-${id}`, from: 'peer', message: 'hello' }],
    loadProjectConfig: () => ({ medusaWake: true }),
    idleTicksRequired: () => 1,
    pendingWakeCount: () => 1,
    recordWakeFacts: () => 1,
    recordDelivery: (entry) => { recorded.push(entry); }
  });
  wake.start({ intervalMs: 3600000 });
  return { recorded };
}

/** Wait until `test` holds. @param {() => boolean} test - Condition @param {string} what - For the failure @returns {Promise<void>} */
async function until(test, what) {
  const end = Date.now() + 30000;
  while (!test()) {
    assert.ok(Date.now() < end, `waited 30 s for ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

/** Let everything that is under way in the model come to rest. @param {number} [ms] - How long to give it @returns {Promise<void>} */
const rest = (ms = 60) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Ask a server of this thread for a page every 10 ms, from a thread of its own,
 * so a held server shows as requests that wait.
 * @param {object} t - The test, at whose end both are closed, also when it fails
 * @returns {Promise<{stop: () => Promise<Array<{sent: number, answered: number}>>}>} Times on this thread's clock
 */
async function askingFromOutside(t) {
  const server = http.createServer((req, res) => { res.end('ok'); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const http = require('node:http');
    const { performance } = require('node:perf_hooks');
    const now = () => performance.timeOrigin + performance.now();
    const got = []; let stop = false; let open = 0;
    const done = () => { if (stop && !open) parentPort.postMessage(got); };
    const timer = setInterval(() => {
      const sent = now(); open += 1;
      http.get({ host: '127.0.0.1', port: workerData, agent: false }, (res) => {
        res.resume(); res.on('end', () => { got.push({ sent, answered: now() }); open -= 1; done(); });
      });
    }, 10);
    parentPort.once('message', () => { clearInterval(timer); stop = true; done(); });
  `, { eval: true, workerData: server.address().port });
  t.after(async () => { await worker.terminate(); server.closeAllConnections(); server.close(); });
  return {
    stop: async () => {
      const answers = new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
      worker.postMessage('stop');
      const got = await answers;
      return got.map((a) => ({ sent: a.sent - performance.timeOrigin, answered: a.answered - performance.timeOrigin }));
    }
  };
}

describe('a wake of many sessions at once (#4129)', () => {
  it('five sessions: requests are answered between every line and its Enter, and nothing blocks', async (t) => {
    // 20 ms is what one tmux command costs on the machine the pauses were seen on.
    const model = install({ commandMs: 20 });
    const lanes = Array.from({ length: 5 }, () => lane(model));
    const pasted = new Map();
    model.onCommand = (command, args) => {
      if (command === 'paste-buffer') pasted.set(args[args.indexOf('-t') + 1].slice(1, -1), performance.now());
    };
    const { recorded } = mailFor(lanes);
    const outside = await askingFromOutside(t);
    await rest(100);
    taken.blocking.length = 0;
    for (const l of lanes) assert.equal(wake.requestScan(l.session.id, 'mail'), true);
    // A held thread also makes the other panes' readings look slow, and their
    // sessions are then left alone for a while: this does not wait for them for ever.
    const end = performance.now() + 15000;
    while (performance.now() < end && !lanes.every((l) => l.pane.submitted.length)) await rest(20);
    // The check whether each line was taken runs after it, and reads the pane again.
    await rest(1500);
    const answers = await outside.stop();

    const longest = Math.max(...answers.map((a) => a.answered - a.sent));
    assert.ok(longest < 1000, `no request waits a second; the longest waited ${Math.round(longest)} ms`);
    assert.deepEqual(taken.blocking, [], 'not one tmux command or sleep holds the thread');
    for (const l of lanes) {
      assert.equal(l.pane.submitted.length, 1, `${l.name} is woken once`);
      assert.ok(wake.isOwnNudge(l.pane.submitted[0]), `${l.name} receives the whole line and nothing else`);
      const between = answers.filter((a) => a.sent > pasted.get(l.name) && a.answered < l.pane.at[0]);
      assert.ok(between.length > 0, `requests are answered while the line in ${l.name} waits for its Enter`);
    }
    assert.deepEqual(recorded.map((r) => r.outcome), Array(5).fill('nudged'));
  });

  it('each requested look runs in a turn of its own', () => {
    const model = install();
    const lanes = [lane(model), lane(model), lane(model)];
    mailFor(lanes);
    const turns = [];
    const looked = [];
    wake._internal.defer = (fn) => { turns.push(fn); };
    wake._internal.readPaneAsync = (name) => { looked.push(name); return new Promise(() => {}); };
    for (const l of lanes) wake.requestScan(l.session.id, 'mail');
    for (let i = 1; i <= 3; i++) {
      assert.equal(turns.length, 1);
      turns.shift()();
      assert.equal(looked.length, i, 'one look, and then the server may answer someone');
    }
    assert.deepEqual([turns.length, looked], [0, lanes.map((l) => l.name)]);
  });
});

describe('typing without holding the thread types the same (#4129)', () => {
  const OPERATOR_DRAFT = 'a half typed instruction';
  const cases = {
    'an empty prompt': { composer: '' },
    'a draft of the operator': { composer: OPERATOR_DRAFT },
    'a nudge whose Enter was lost': { composer: nudge('0123456789ab') },
    'a dialog the engine draws at its start': { screen: TRUST_DIALOG }
  };

  for (const [what, state] of Object.entries(cases)) {
    it(what, async () => {
      const did = [];
      for (const how of ['sendKeys', 'sendKeysAsync']) {
        const model = install({ sleepScale: 0 });
        const l = lane(model, state);
        let error = null;
        try {
          await tmux[how](l.name, nudge(), { engineId: 'claude', attemptKey: `s-${l.session.id}`, enterDelay: 20 });
        } catch (err) {
          error = { code: err.code, message: err.message };
        }
        await rest(5); // an unused buffer is deleted in the background
        did.push({ typed: model.typed.map((t) => t.replace(l.name, 'pane')), submitted: l.pane.submitted, left: l.pane.composer, error, buffers: model.buffers.size });
      }
      assert.deepEqual(did[1], did[0]);
      const refused = Boolean(state.screen);
      assert.equal(did[1].submitted.length, refused ? 0 : 1);
      assert.equal(did[1].error !== null, refused);
      if (!refused) assert.equal(did[1].submitted[0], nudge(), 'and nothing of what was there goes along');
    });
  }

  it('a nudge that cannot be cleared is not typed after', async () => {
    const texts = [];
    for (const how of ['sendKeys', 'sendKeysAsync']) {
      const model = install({ sleepScale: 0 });
      const l = lane(model, { composer: nudge('0123456789ab') });
      model._keys = (name, pane, keys, fail) => (keys[0] === '-X' ? fail('not in a mode') : { stdout: '' });
      await assert.rejects(async () => tmux[how](l.name, nudge(), { engineId: 'claude' }), (err) => { texts.push(err.message); return true; });
      await rest(5);
      assert.deepEqual([l.pane.submitted, model.buffers.size], [[], 0]);
    }
    assert.match(texts[0], /not fully cleared/);
    assert.equal(texts[1], texts[0]);
  });

  it('text without Enter stays in the prompt, and empty text and a missing session are refused', async () => {
    const model = install();
    const l = lane(model);
    await tmux.sendKeysAsync(l.name, 'no enter', { engineId: 'claude', enter: false });
    assert.deepEqual([l.pane.composer, l.pane.submitted], ['no enter', []]);
    await assert.rejects(tmux.sendKeysAsync(l.name, ''), /empty text/);
    await assert.rejects(tmux.sendKeysAsync('nobody', 'text'), /does not exist/);
    await rest(5);
    assert.equal(model.buffers.size, 0);
  });
});

describe('two sends to one pane never mix (#4129)', () => {
  const text = nudge();
  const options = { engineId: 'claude', enterDelay: 200 };

  /**
   * Step in at the first command of a kind that a send in the background makes.
   * @param {PaneModel} model - The model
   * @param {string} command - A tmux command, or a key it sends: `capture-pane`, `C-u`, …
   * @param {() => void} fn - What happens right before it
   * @returns {void}
   */
  const at = (model, command, fn) => {
    model.onCommand = (c, args) => {
      if (c !== command && !args.includes(command)) return;
      model.onCommand = null;
      fn();
    };
  };

  for (const [when, command] of [['while the pane is being read', 'capture-pane'], ['while the prompt is being cleared', 'C-u']]) {
    it(`a blocking send ${when} goes ahead alone`, async () => {
      const model = install({ sleepScale: 0 });
      const l = lane(model);
      at(model, command, () => tmux.sendKeys(l.name, 'from the operator', { engineId: 'claude', enterDelay: 1 }));
      await assert.rejects(tmux.sendKeysAsync(l.name, text, options), { code: 'PANE_TAKEN' });
      await rest(5);
      assert.deepEqual([l.pane.submitted, l.pane.composer, model.buffers.size], [['from the operator'], '', 0]);
    });
  }

  it('a send that lost its pane while it cleared the prompt does not clear away the next nudge', async () => {
    const model = install();
    const l = lane(model, { composer: nudge('0123456789ab') });
    const next = nudge('ba9876543210');
    let second = null;
    at(model, 'C-u', () => {
      // Its first line-kill is on its way. A key empties the prompt and takes the pane, and the next nudge follows.
      l.pane.composer = '';
      tmux.sendRawKey(l.name, 'Escape');
      second = tmux.sendKeysAsync(l.name, next, { engineId: 'claude', clearPrompt: false, enterDelay: 400 });
    });
    await assert.rejects(tmux.sendKeysAsync(l.name, text, options), { code: 'PANE_TAKEN' });
    await second;
    assert.deepEqual(l.pane.submitted, [next]);
  });

  for (const [what, second] of [
    ['a blocking send', (l) => tmux.sendKeys(l.name, 'from the operator', { engineId: 'claude', enterDelay: 1 })],
    ['a single key', (l) => tmux.sendRawKey(l.name, 'Down')]
  ]) {
    it(`${what} after the paste waits for that line's Enter, which is sent once`, async () => {
      const model = install({ sleepScale: 0 });
      const l = lane(model);
      const first = tmux.sendKeysAsync(l.name, text, options);
      await until(() => l.pane.composer === text, 'the paste');
      const before = performance.now();
      second(l);
      assert.ok(performance.now() - before > 100, 'the terminal still gets its time to take in the paste');
      await first;
      assert.equal(l.pane.submitted[0], text);
      assert.equal(model.typed.filter((t) => t.endsWith(' Enter')).length, l.pane.submitted.length);
      assert.equal(model.typed.findIndex((t) => t.endsWith(' Enter')), 2, 'line-kill, paste, Enter, and only then the other');
    });
  }

  it('a second send in the background is refused, and one to another pane is not', async () => {
    const model = install();
    const a = lane(model);
    const b = lane(model);
    const sends = [tmux.sendKeysAsync(a.name, text, { ...options, enterDelay: 20 }), tmux.sendKeysAsync(b.name, text, { ...options, enterDelay: 20 })];
    await assert.rejects(tmux.sendKeysAsync(a.name, 'second', options), { code: 'PANE_TAKEN' });
    await Promise.all(sends);
    assert.deepEqual([a.pane.submitted, b.pane.submitted], [[text], [text]]);
    await tmux.sendKeysAsync(a.name, 'third', { ...options, enterDelay: 20 });
    assert.deepEqual(a.pane.submitted, [text, 'third'], 'the pane is free again');
  });

  it('a server that stops sends the Enter a line waits for, and types nothing more', async () => {
    const model = install({ commandMs: 5 });
    const pasted = lane(model);
    const early = lane(model);
    const first = tmux.sendKeysAsync(pasted.name, text, options);
    await until(() => pasted.pane.composer === text, 'the paste');
    const second = tmux.sendKeysAsync(early.name, text, options);
    wake.stop();
    assert.deepEqual(pasted.pane.submitted, [text]);
    await first;
    await assert.rejects(second, { code: 'PANE_TAKEN' });
    assert.deepEqual([early.pane.submitted, early.pane.composer], [[], '']);
  });
});

describe('what changes while tmux answers still counts (#4129)', () => {
  /** Put a HOLD on a project. @param {object} project - The project @returns {void} */
  const holdIt = (project) => {
    const { assignment } = control.create({ projectId: project.id, requestId: `c-${project.id}`, authority: { hold: ['project:74'], stop: ['project:74'] } },
      { principal: 'operator', operatorProof: 'verified-session' });
    control.hold({ assignmentId: assignment.assignmentId, requestId: `h-${project.id}`, reasonCode: 'boundary' }, { principal: 'project:74' });
  };
  const changes = {
    'a HOLD': { change: (l) => holdIt(l.project), names: 'controlRefusal' },
    'a wrap': { change: (l) => wrapRuns.begin(l.project.name, l.session.id, {}), names: 'wrapRunning' },
    'the end of the session': { change: (l) => store.sessions.kill(l.session.id, 'test'), names: 'error' }
  };

  for (const [what, { change, names }] of Object.entries(changes)) {
    for (const [when, command, nth] of [['before the first keystroke', 'load-buffer', 1], ['right before the paste', 'send-keys', 2]]) {
      it(`${what} that comes ${when} stops the text`, async () => {
        const model = install();
        const l = lane(model);
        let seen = 0;
        model.onCommand = (c) => { if (c === command && (seen += 1) === nth) change(l); };
        const result = await sessions.injectCommandAsync(l.project.name, nudge(), { sessionId: l.session.id });
        assert.equal(result.ok, false);
        assert.ok(result[names], JSON.stringify(result));
        assert.deepEqual([l.pane.submitted, l.pane.composer, model.typed.filter((t) => t.endsWith('paste'))], [[], '', []]);
        const now = sessions.injectCommand(l.project.name, nudge(), { sessionId: l.session.id });
        assert.equal(result.error, now.error, 'refused in the words of the blocking form');
      });
    }
  }

  it('a dialog of the engine that comes up meanwhile is judged by the new reading, and refused in its own words', async () => {
    const model = install();
    const l = lane(model);
    model.onCommand = (c) => { if (c === 'load-buffer') l.pane.screen = TRUST_DIALOG; };
    const result = await sessions.injectCommandAsync(l.project.name, nudge(), { sessionId: l.session.id });
    assert.equal(result.ok, false);
    assert.equal(result.startupDialog.code, 'trust_required');
    assert.match(JSON.stringify(store.sessions.get(l.session.id).launchBlocker), /trust_required/, 'the session says what holds it');
    assert.deepEqual(model.typed, []);
  });

  it('a pane another send has is refused with its own code, so the caller knows nothing was typed', async () => {
    const model = install();
    const l = lane(model);
    model.onCommand = (c) => {
      if (c !== 'load-buffer') return;
      model.onCommand = null;
      tmux.sendRawKey(l.name, 'Down');
    };
    const result = await sessions.injectCommandAsync(l.project.name, nudge(), { sessionId: l.session.id });
    assert.deepEqual([result.ok, result.code, l.pane.submitted], [false, 'PANE_TAKEN', []]);
  });

  it('with nothing changing the text goes in, and a session that is not there is refused as before', async () => {
    const model = install();
    const l = lane(model);
    assert.deepEqual(await sessions.injectCommandAsync(l.project.name, nudge(), { sessionId: l.session.id }), { ok: true, error: null });
    assert.deepEqual(l.pane.submitted, [nudge()]);
    model.panes.delete(l.name);
    for (const sessionId of [l.session.id, 987654]) {
      assert.deepEqual(await sessions.injectCommandAsync(l.project.name, nudge(), { sessionId }),
        sessions.injectCommand(l.project.name, nudge(), { sessionId }));
    }
  });

  const ENGINES = { resolveDefaultEngine: () => 'claude' };
  /** How far above the screen the first look at the Master reads. */
  const FIRST_LOOK_ROWS = wake.TMUX_TAIL_LINES;

  it('the Project Master is typed to by the same rules', async () => {
    const answers = [];
    for (const how of ['injectMasterCommand', 'injectMasterCommandAsync']) {
      const model = install({ sleepScale: 0 });
      const options = { config: {}, enginesLib: ENGINES };
      const got = [await master[how](nudge(), options)];
      const pane = model.add(master.MASTER_TMUX_SESSION);
      got.push(await master[how](nudge(), options));
      pane.composer = 'a half typed instruction';
      got.push(await master[how](nudge(), options));
      answers.push({ got, submitted: pane.submitted, left: pane.composer });
    }
    assert.deepEqual(answers[1], answers[0]);
    assert.deepEqual(answers[1].got.map((r) => r.code || r.ok), ['MASTER_NOT_RUNNING', true, 'MASTER_COMPOSER_OCCUPIED']);
    assert.deepEqual([answers[1].submitted, answers[1].left], [[nudge()], 'a half typed instruction']);
  });

  it('a draft the operator begins in the Master while tmux answers is left alone', async () => {
    const model = install();
    const pane = model.add(master.MASTER_TMUX_SESSION);
    model.onCommand = (c) => { if (c === 'load-buffer') pane.composer = 'a half typed instruction'; };
    const result = await master.injectMasterCommandAsync(nudge(), { config: {}, enginesLib: ENGINES });
    assert.equal(result.code, 'MASTER_COMPOSER_OCCUPIED');
    assert.deepEqual([pane.composer, pane.submitted], ['a half typed instruction', []]);
  });

  const AGENT = '  ◯ general-purpose  Reviewing the change';
  const SPINNER = '✻ Thinking… (12s · esc to interrupt)';

  for (const [what, row] of [['agent', AGENT], ['spinner', SPINNER]]) {
    it(`an old ${what} row that has scrolled off the Master's screen counts the same at both looks (#4168)`, async () => {
      for (const up of [15, 16, 40, 79, 80]) {
        const answers = [];
        for (const how of ['injectMasterCommand', 'injectMasterCommandAsync']) {
          const history = Array.from({ length: 80 }, (_, i) => `earlier output ${i}`);
          history[history.length - up] = row;
          const pane = install({ sleepScale: 0 }).add(master.MASTER_TMUX_SESSION, { history });
          const { ok, code } = await master[how](nudge(), { config: {}, enginesLib: ENGINES });
          answers.push([ok, code, pane.submitted.length]);
        }
        const wanted = up > FIRST_LOOK_ROWS ? [true, undefined, 1] : [false, 'MASTER_PANE_BUSY', 0];
        assert.deepEqual(answers, [wanted, wanted], `${up} rows above the screen`);
      }
    });
  }

  it('agents the Master starts while tmux answers are seen anywhere on its screen, whatever is above it (#4168)', async () => {
    const filled = Array.from({ length: 80 }, (_, i) => `earlier output ${i}`);
    for (const [above, history] of Object.entries({ nothing: [], output: filled, 'blank rows': filled.map(() => '') })) {
      const model = install();
      const pane = model.add(master.MASTER_TMUX_SESSION, { history });
      model.onCommand = (c) => { if (c === 'load-buffer') pane.output = [AGENT, ...Array.from({ length: 40 }, (_, i) => `newer output ${i}`)]; };
      const result = await master.injectMasterCommandAsync(nudge(), { config: {}, enginesLib: ENGINES });
      assert.equal(result.code, 'MASTER_PANE_BUSY', `with ${above} above the screen`);
      assert.deepEqual(model.typed, []);
    }
  });
});

describe('the monitor while a nudge is being typed (#4129)', () => {
  /**
   * One session whose nudge is typed for as long as the test wants.
   * @returns {{l: object, sent: object[], finish: (result: object) => Promise<void>, recorded: object[], look: () => Promise<void>, verdict: () => string}}
   */
  function typing() {
    const model = install();
    const l = lane(model);
    const { recorded } = mailFor([l]);
    const sent = [];
    wake._internal.injectCommand = (project, command, options) => new Promise((resolve) => { sent.push({ command, options, resolve }); });
    wake._internal.verifySubmission = async () => ({ outcome: 'unknown', reason: 'test', paneRead: true });
    const look = async () => { wake._internal.tick({ async: true }); await model.quiet(); };
    return {
      l, sent, recorded, look,
      finish: async (result) => { sent[sent.length - 1].resolve(result); await rest(5); },
      verdict: () => wake.verdictFor(l.session.id).reason
    };
  }

  it('looks at the session no second time, and notes the outcome when there is one', async () => {
    const w = typing();
    await w.look();
    assert.equal(w.sent.length, 1);
    assert.equal(w.sent[0].options.async, true);
    await w.look();
    wake.requestScan(w.l.session.id, 'mail');
    await rest(20);
    assert.deepEqual([w.sent.length, w.recorded], [1, []], 'one line, and nothing recorded before it is in');
    await w.finish({ ok: true, error: null });
    assert.deepEqual([w.verdict(), w.recorded.map((r) => r.outcome)], ['nudged', ['nudged']]);
    await w.look();
    assert.equal(w.sent.length, 1, 'the mail has been announced');
  });

  it('the Project Master is typed to without holding the thread as well', async () => {
    const model = install();
    model.add(master.MASTER_TMUX_SESSION);
    const { recorded } = mailFor([]);
    const typed = [];
    Object.assign(wake._internal, {
      masterWakeRecord: () => ({
        id: master.MASTER_MEDUSA_KEY, isMaster: true, name: 'Project Master', tmuxSession: master.MASTER_TMUX_SESSION,
        engineId: 'claude', sessionMode: 'tmux', status: 'active', medusaWake: true, apiBase: '/api/master/medusa'
      }),
      getStatus: () => ({ state: 'listening', workspaceId: 'ws-master', unread: 1, lastError: null }),
      getMessages: () => [{ id: 'm-1', from: 'peer', message: 'hello' }],
      injectMaster: () => { throw new Error('this one holds the thread'); },
      injectMasterAsync: async (line) => { typed.push(line); return { ok: true, error: null }; },
      verifySubmission: async () => ({ outcome: 'unknown', reason: 'test', paneRead: true })
    });
    wake._internal.tick({ async: true });
    await until(() => recorded.length > 0, 'the Master to be woken');
    assert.deepEqual([typed.length, recorded.map((r) => r.outcome)], [1, ['nudged']]);
    assert.ok(wake.isOwnNudge(typed[0]));
  });

  it('a request that comes meanwhile is not lost: it books the next look', async () => {
    const w = typing();
    const booked = [];
    wake._internal.setTimer = (fn, ms) => { booked.push(ms); return null; };
    await w.look();
    assert.deepEqual(booked, []);
    wake.requestScan(w.l.session.id, 'mail');
    await rest(5);
    assert.deepEqual([booked.length, w.sent.length], [1, 1]);
    await w.finish({ ok: true, error: null });
  });

  it('a line that could not be typed is noted, and tried again', async () => {
    const w = typing();
    await w.look();
    await w.finish({ ok: false, error: 'no server' });
    assert.deepEqual([w.verdict(), w.recorded.map((r) => r.reason || r.skipReason)], ['inject-failed', ['inject-failed: no server']]);
    await w.look();
    assert.equal(w.sent.length, 2);
  });

  it('a /clear typed meanwhile may have taken the line along, so the mail is announced once more', async () => {
    const w = typing();
    await w.look();
    wake.noteContextCleared(w.l.session.id);
    await w.finish({ ok: true, error: null });
    await w.look();
    assert.equal(w.sent.length, 2);
  });
});

describe('the line that says a decision was answered (#4129)', () => {
  /**
   * One session with an answered decision and no mail. The line is typed for as long as the test wants.
   * @returns {{sent: object[], ledger: string[], settled: object[], look: () => Promise<void>, finish: (result: object) => Promise<void>, verdict: () => string}}
   */
  function deciding() {
    const model = install();
    const l = lane(model);
    mailFor([l]);
    const sent = [];
    const ledger = [];
    const settled = [];
    let open = true;
    Object.assign(wake._internal, {
      getStatus: () => ({ state: 'listening', workspaceId: `ws-${l.name}`, unread: 0, lastError: null }),
      getMessages: () => [],
      pendingWakeCount: () => 0,
      controlBlocking: () => ({ blocked: false }),
      launchSequence: () => ({ applicability: 'applicable', readyAt: '2026-12-24T00:00:00Z', launchId: 'launch-1' }),
      answeredDecision: () => (open ? { decisionId: 'dec-1' } : null),
      claimDecisionResume: () => { ledger.push('claimed'); open = false; return true; },
      settleDecisionResume: (id, receipt) => { ledger.push(receipt.outcome); settled.push(receipt); open = receipt.outcome === 'not-accepted'; },
      injectCommand: (project, command, options) => new Promise((resolve) => { sent.push({ command, options, resolve }); }),
      verifySubmission: async () => ({ outcome: 'accepted', reason: 'test', paneRead: true })
    });
    return {
      sent, ledger, settled,
      look: async () => { wake._internal.tick({ async: true }); await model.quiet(); },
      finish: async (result) => { sent[sent.length - 1].resolve(result); await rest(20); },
      verdict: () => wake.verdictFor(l.session.id).reason
    };
  }

  it('is typed without holding the thread, claimed first and settled when its outcome is known', async () => {
    const w = deciding();
    await w.look();
    assert.equal(w.sent.length, 1);
    assert.equal(w.sent[0].options.async, true);
    assert.match(w.sent[0].command, /dec-1/);
    assert.deepEqual(w.ledger, ['claimed']);
    await w.look();
    assert.equal(w.sent.length, 1);
    await w.finish({ ok: true, error: null });
    assert.equal(w.ledger.length, 2, 'settled once');
    assert.equal(w.sent.length, 1);
  });

  it('a pane another send had proves that nothing was typed, so it is said again; an unnamed failure proves nothing', async () => {
    for (const [result, outcome] of [[{ ok: false, code: 'PANE_TAKEN', error: 'taken' }, 'not-accepted'], [{ ok: false, error: 'no server' }, 'unknown']]) {
      const w = deciding();
      await w.look();
      await w.finish(result);
      assert.deepEqual(w.ledger, ['claimed', outcome]);
      await w.look();
      assert.equal(w.sent.length, outcome === 'not-accepted' ? 2 : 1);
      wake.stop();
    }
  });
});

describe('the check whether a line was taken (#4129)', () => {
  it('reads the pane without holding the thread, and still finds a line whose Enter was lost', async () => {
    const model = install();
    const l = lane(model, { composer: nudge() });
    taken.blocking.length = 0;
    const got = await receipt.verifySubmission(l.name, 'claude', 'a1b2c3d4e5f6', { settleMs: 1, pollMs: 1 });
    assert.deepEqual([got.outcome, got.paneRead], ['not-accepted', true]);
    model.panes.delete(l.name);
    const gone = await receipt.verifySubmission(l.name, 'claude', 'a1b2c3d4e5f6', { settleMs: 1, pollMs: 1, windowMs: 20 });
    assert.deepEqual([gone.outcome, gone.paneRead], ['unknown', false]);
    assert.match(gone.reason, /could not be read/);
    assert.deepEqual(taken.blocking, []);
  });
});
