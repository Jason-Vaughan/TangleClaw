'use strict';

/*
 * Nothing that types into a session holds the server's only thread (#4139): not
 * the command bar, the launch's paste and kickoff, the monitors' nudges, the
 * wrap's prompts nor a governed /clear. Each held it for about a second, in
 * which no page was answered. `wakes-off-server-thread.test.js` holds the same
 * for a Medusa wake, and the way of typing itself.
 *
 * What is held here:
 *
 *   - all of them at once: requests are answered while each line waits for its Enter;
 *   - text somebody asked for goes in, in the order it was asked for, and not
 *     into a pane whose server is stopping;
 *   - what each sender decided before it types is asked again right before the
 *     text goes in, because the session goes on in between;
 *   - no other caller of the blocking send is left, except the ones named below.
 *
 * No tmux and no engine is started: tmux and the panes are `helpers/pane-model.js`.
 */

const { PaneModel, takeOverBlockingTmux, askingFromOutside, rest, until: waitFor } = require('./helpers/pane-model');
const taken = takeOverBlockingTmux();
/** Nothing here takes a second, so what has not happened by now does not happen. */
const until = (test, what) => waitFor(test, what, 8000);

const { describe, it: test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setLevel } = require('../lib/logger');
const { useThrowawayStore } = require('./_engine-store');

setLevel('error');
const _store = useThrowawayStore('senders-off-thread');
const store = require('../lib/store');
const advisor = require('../lib/advisor');
const aiContent = require('../lib/wrap-steps/ai-content');
const control = require('../lib/control-state');
const controlApi = require('../lib/control-api');
const critic = require('../lib/actions/invoke-critic');
const engines = require('../lib/engines');
const handback = require('../lib/wrap-handback');
const kickoff = require('../lib/launch-kickoff');
const launchSequence = require('../lib/launch-sequence');
const master = require('../lib/master');
const medusaWake = require('../lib/medusa-wake');
const reconciler = require('../lib/profile-reconciler');
const recoveryWake = require('../lib/launch-recovery-wake');
const rotation = require('../lib/coordinator-rotation');
const sessions = require('../lib/sessions');
const startupDialog = require('../lib/startup-dialog');
const tmux = require('../lib/tmux');
const unready = require('../lib/launch-unready');
const wakeTransports = require('../lib/wake-transports');
const workload = require('../lib/workload-nudge');
const wrapRuns = require('../lib/wrap-run-registry');
const { createServer } = require('../server');
const { operatorHeaders } = require('./_shared-docs-callers');
require('./_tmux-guard').installTmuxGuard();

const HOUR = 3600000;
/** A test with a time limit: a send that never ends fails here, by name. @param {string} name - Its name @param {() => (void|Promise<void>)} fn - The test @returns {void} */
const it = (name, fn) => { test(name, { timeout: 15000 }, fn); };
const HEALTHY = Object.freeze({
  verdict: 'ok', reason: 'nothing was left behind', requiresRecovery: false, requiresReconciliation: false,
  worktreeDirty: false, evaluationFailed: false, evaluationMissing: false
});

const savedExec = tmux._async.execFile;
const seams = [critic, engines, handback, kickoff, recoveryWake, unready, workload].map((m) => [m._internal, { ...m._internal }]);
let server;
let base;
before(async () => {
  server = createServer();
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  tmux._async.execFile = savedExec;
  server.closeAllConnections();
  await new Promise((resolve) => { server.close(resolve); });
  _store.cleanup();
});
beforeEach(() => {
  kickoff.reset();
  // The Master and the Advisor run what is installed, and that must not depend on this machine.
  engines._internal.listWithAvailability = () => store.engines.list().map((e) => ({ ...e, available: e.id === 'claude' }));
});
afterEach(async () => {
  workload.stop();
  for (const [live, saved] of seams) Object.assign(live, saved);
  await tmux.settleSends();
  wrapRuns._resetForTests();
  handback._resetForTests();
  for (const s of store.sessions.listLiveAll()) store.sessions.kill(s.id, 'test cleanup');
}, { timeout: 5000 });

/** What the operator's dashboard sends. @param {string} url - Path @param {object} body - JSON @returns {Promise<{status: number, body: object}>} */
async function post(url, body) {
  const res = await fetch(base + url, {
    method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', ...operatorHeaders(server) }, body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

let n = 0;
/**
 * A live session of a project of its own, in the store and in the model.
 * @param {PaneModel} model - The model its pane goes into
 * @param {object} [options]
 * @param {boolean} [options.steps] - Whether its launch has a context to read
 * @param {object} [options.config] - Project config to save
 * @returns {{project: object, session: object, name: string, pane: object, launchId: string, sequence: () => object, command: (body: object) => Promise<object>}}
 */
function lane(model, { steps = false, config } = {}) {
  n += 1;
  const name = `sender-pane-${n}`;
  const dir = path.join(_store.path, name);
  fs.mkdirSync(dir);
  const project = store.projects.create({ name: `sender-${n}`, path: dir, engine: 'claude' });
  if (config) store.projectConfig.save(dir, { ...store.projectConfig.load(dir), ...config });
  const engine = store.engines.get('claude');
  const launchId = launchSequence.mintLaunchId();
  const session = store.sessions.start({
    projectId: project.id,
    engineId: 'claude',
    tmuxSession: name,
    launchSequence: launchSequence.buildSnapshot({
      launchId, project, engineProfile: engine, rules: [], preflight: HEALTHY,
      applicability: { applicable: steps, reason: steps ? null : 'test' },
      rendered: steps ? sessions.renderLaunchSteps(project, engine, {}) : null
    })
  });
  return {
    project, session, name, launchId, pane: model.add(name),
    sequence: () => store.launchSequences.getBySession(session.id),
    command: (body) => post(`/api/sessions/${project.name}/command`, body)
  };
}

/** A model with nothing in it, installed. @param {object} [options] - `PaneModel`'s @returns {PaneModel} */
function install(options) {
  const model = new PaneModel(options);
  model.install(tmux);
  return model;
}

/**
 * Step in once, right before a command that a send makes.
 * @param {PaneModel} model - The model
 * @param {string} command - The tmux command. `load-buffer` comes after all that a caller decides, and before the first key
 * @param {() => void} fn - What happens then
 * @returns {void}
 */
function at(model, command, fn) {
  model.onCommand = (c) => {
    if (c !== command) return;
    model.onCommand = null;
    fn();
  };
}

/** Put a HOLD on a project. @param {object} project - The project @returns {void} */
function holdIt(project) {
  const { assignment } = control.create({ projectId: project.id, requestId: `c-${project.id}`, authority: { hold: ['project:74'], stop: ['project:74'] } },
    { principal: 'operator', operatorProof: 'verified-session' });
  control.hold({ assignmentId: assignment.assignmentId, requestId: `h-${project.id}`, reasonCode: 'boundary' }, { principal: 'project:74' });
}

/** Whether a command that waits or types held the thread. A single look at a pane is another matter. */
const typedBlocking = () => taken.blocking.filter((c) => /^sleep|(paste|load|delete)-buffer|send-keys/.test(c));

/** Assert that nothing was typed into a lane. @param {PaneModel} model - The model @param {object} l - From `lane` @returns {void} */
function nothingTyped(model, l) {
  assert.deepEqual([l.pane.submitted, l.pane.composer, model.typed.filter((t) => t.endsWith('paste'))], [[], '', []]);
}

describe('every sender at once (#4139)', () => {
  const say = (l) => `hello ${l.name}`;
  const through = (inject) => (l) => inject(l.project.name, say(l), { sessionId: l.session.id });
  /** How each sender types into a lane. A text it makes itself is named by what it contains. */
  const SENDERS = {
    'the command bar': { send: (l) => l.command({ command: say(l) }) },
    'the Project Master\'s command bar': { pane: master.MASTER_TMUX_SESSION, send: (l) => post('/api/master/command', { command: say(l) }) },
    'a message to the Advisor': { pane: advisor.ADVISOR_TMUX_SESSION, send: (l) => post('/api/advisor/send', { text: say(l) }) },
    'the launch\'s paste': {
      send: (l) => sessions._deferEngineInit(l.name, l.project.name, 'claude', { ...store.engines.get('claude'), launch: { startupDelay: 1 } },
        say(l), null, false, null, null, { sessionId: l.session.id, projectId: l.project.id, hasSequence: false })
    },
    'the launch\'s kickoff': { send: through(kickoff._internal.inject) },
    'the unready nudge': { send: through(unready._internal.inject) },
    'the recovery wake': { send: through(recoveryWake._internal.inject) },
    'the workload nudge': { send: through(workload._internal.inject) },
    'the pause nudge': { send: through(controlApi._internal.inject) },
    'the wrap\'s hand-back': { send: through(handback._internal.inject) },
    'the wrap\'s own prompts': { send: (l) => aiContent._internal.sendKeys(l.name, say(l), { enter: true, engineId: 'claude' }) },
    'a rotation\'s /clear': { send: (l) => rotation._seams.inject(l.project.name, '/clear', { sessionId: l.session.id }), text: '/clear' },
    'a reconciliation\'s /clear': { send: (l) => reconciler.CLAUDE_ADAPTER.issueClear(l.name), text: '/clear' },
    'a reconciliation\'s /model': { send: (l) => reconciler.CLAUDE_ADAPTER.issueModel(l.name, 'claude-opus-5-5'), text: '/model claude-opus-5-5' },
    'the wrap\'s /critic': {
      send: (l) => {
        Object.assign(critic._internal, { sleep: async () => {}, detectIdle: () => ({ idle: true }) });
        return critic.run({ path: l.project.path, name: l.project.name }, { branchName: 'main', session: l.session });
      },
      text: '/critic'
    }
  };

  it('requests are answered between every line and its Enter, and no line holds the thread', async (t) => {
    // 20 ms is what one tmux command costs on the machine the pauses were seen on.
    const model = install({ commandMs: 20 });
    const lanes = Object.entries(SENDERS).map(([who, sender]) => {
      const l = lane(model);
      return { who, sender, l, name: sender.pane || l.name, pane: sender.pane ? model.add(sender.pane) : l.pane };
    });
    const pasted = new Map();
    model.onCommand = (command, args) => {
      if (command === 'paste-buffer') pasted.set(args[args.indexOf('-t') + 1].slice(1, -1), performance.now());
    };
    const outside = await askingFromOutside(t);
    await rest(100);
    taken.blocking.length = 0;
    const got = await Promise.all(lanes.map(({ sender, l }) => sender.send(l)));
    const missing = () => lanes.map(({ who, pane }, i) => (pane.submitted.length ? '' : `${who}: ${JSON.stringify(got[i])}`)).filter(Boolean);
    // The launch's paste is asked for and not waited for.
    await until(() => !missing().length, 'every line').catch(() => assert.deepEqual(missing(), []));
    const answers = await outside.stop();

    assert.deepEqual(typedBlocking(), []);
    for (const { who, sender, l, name, pane } of lanes) {
      assert.deepEqual(pane.submitted, [sender.text || say(l)], who);
      const between = answers.filter((a) => a.sent > pasted.get(name) && a.answered < pane.at[0]);
      assert.ok(between.length > 0, `requests are answered while the line of ${who} waits for its Enter`);
    }
    const longest = Math.max(...answers.map((a) => a.answered - a.sent));
    assert.ok(longest < 1000, `no request waits a second; the longest waited ${Math.round(longest)} ms`);
  });

  it('the command bar, the Project Master and the Advisor do not even look at the pane while holding it', async () => {
    const model = install();
    const l = lane(model);
    for (const pane of [master.MASTER_TMUX_SESSION, advisor.ADVISOR_TMUX_SESSION]) model.add(pane);
    taken.blocking.length = 0;
    const got = await Promise.all([
      l.command({ command: 'hello' }), post('/api/master/command', { command: 'hello' }), post('/api/advisor/send', { text: 'hello' })
    ]);
    assert.deepEqual(got.map((r) => r.status), [200, 200, 200], JSON.stringify(got));
    assert.deepEqual(taken.blocking, []);
  });

  it('no caller of the blocking send is left, except the wake monitor\'s recovery of a lost Enter', () => {
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else if (e.name.endsWith('.js')) files.push(path.join(dir, e.name));
      }
    };
    const root = path.join(__dirname, '..');
    walk(path.join(root, 'lib'));
    files.push(path.join(root, 'server.js'));
    const found = {};
    for (const file of files) {
      const code = fs.readFileSync(file, 'utf8').split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
      const uses = code.filter((line) => /\b(tmux\w*|t)\.sendKeys\b|require\('[^']*'\)\.sendKeys\b|\binjectCommand\(|\binjectMasterCommand\(/.test(line));
      if (uses.length) found[path.relative(root, file)] = uses.length;
    }
    assert.deepEqual(found, {
      'lib/sessions.js': 3, // `injectCommand`, its send, and the async form that asks it to decide
      'lib/master.js': 3, // the same three for the Master
      'lib/medusa-wake.js': 3, // the wake, off the thread but for the recovery of a lost Enter (#4129)
      'lib/wake-transports.js': 1 // that recovery
    }, 'type with `sendKeysAsync`, `injectCommandAsync` or `injectMasterCommandAsync`');
  });
});

/** How many lines and keys have got in line for a pane so far. */
let inLine = 0;
for (const name of ['sendKeysAsync', 'paneFree']) {
  const real = tmux[name];
  tmux[name] = (...args) => { const over = real(...args); inLine += 1; return over; };
}

/**
 * Ask for a line or a key and wait until it stands in line: how long a request takes to get there depends on the machine.
 * @template T
 * @param {() => Promise<T>} ask - Asks for it
 * @returns {Promise<{over: Promise<T>}>} Its answer, wrapped so that awaiting this does not await that
 */
async function getInLine(ask) {
  const before = inLine;
  const over = ask();
  await until(() => inLine > before, 'it to get in line');
  return { over };
}

describe('text somebody asked for goes in, in its turn (#4139)', () => {
  it('commands and a key go in the order they were asked for, each command with its own Enter', async () => {
    const model = install();
    const l = lane(model);
    const first = l.command({ command: 'first' });
    await until(() => l.pane.composer === 'first', 'the first paste');
    const second = await getInLine(() => l.command({ command: 'second' }));
    const key = l.command({ rawKey: 'Escape' });
    const got = await Promise.all([first, second.over, key]);
    assert.deepEqual(got.map((r) => r.status), [200, 200, 200], JSON.stringify(got));
    assert.deepEqual(l.pane.submitted, ['first', 'second']);
    assert.ok(model.typed[model.typed.length - 1].endsWith(' Escape'), model.typed.join(', '));
  });

  it('a send whose pane a key took before the paste starts over, and goes in once', async () => {
    const model = install();
    const l = lane(model);
    at(model, 'capture-pane', () => tmux.sendRawKey(l.name, 'Down'));
    await tmux.sendKeysAsync(l.name, 'asked for', { engineId: 'claude', enterDelay: 10, queue: true });
    assert.deepEqual(l.pane.submitted, ['asked for']);
    assert.ok(model.typed[0].endsWith(' Down'));
    assert.equal(model.buffers.size, 0);
  });

  it('a line whose pane a key took keeps its place in front of those that wait (#4176)', async () => {
    const model = install();
    const l = lane(model);
    const options = { engineId: 'claude', enterDelay: 10, queue: true };
    const send = (text) => tmux.sendKeysAsync(l.name, text, options);
    let late;
    let key;
    at(model, 'capture-pane', () => {
      tmux.sendRawKey(l.name, 'Down');
      // Nothing has the pane now: the first line has lost it and not started over yet.
      late = send('four');
      key = tmux.paneFree(l.name).then(() => [...l.pane.submitted]);
    });
    await Promise.all(['one', 'two', 'three'].map(send));
    await late;
    assert.deepEqual(l.pane.submitted, ['one', 'two', 'three', 'four']);
    assert.deepEqual(await key, ['one', 'two', 'three', 'four'], 'and a key asked for after them waits for them all');
    assert.equal(model.buffers.size, 0);
  });

  it('and so does a command from the command bar, with two more waiting (#4176)', async () => {
    const model = install();
    const l = lane(model);
    // The first command gets no further than its own buffer until all three stand in line.
    const answer = tmux._async.execFile;
    let go;
    const all = new Promise((resolve) => { go = resolve; });
    tmux._async.execFile = (...args) => { if (args[1][0] === 'load-buffer') all.then(() => answer(...args)); else answer(...args); };
    at(model, 'load-buffer', () => tmux.sendRawKey(l.name, 'Down'));
    const commands = [];
    for (const command of ['one', 'two', 'three']) commands.push((await getInLine(() => l.command({ command }))).over);
    go();
    const got = await Promise.all(commands);
    assert.deepEqual(got.map((r) => r.status), [200, 200, 200], JSON.stringify(got));
    assert.ok(model.typed[0].endsWith(' Down'), 'the key went first');
    assert.deepEqual(l.pane.submitted, ['one', 'two', 'three']);
  });

  it('a line refused when it starts over gives up its place, and those behind it go in order (#4176)', async () => {
    const model = install();
    const l = lane(model);
    const options = { engineId: 'claude', enterDelay: 10, queue: true };
    let keyed = false;
    at(model, 'capture-pane', () => { keyed = true; tmux.sendRawKey(l.name, 'Down'); });
    const check = () => { if (keyed) throw new Error('not any more'); };
    const sends = await Promise.allSettled([
      tmux.sendKeysAsync(l.name, 'one', { ...options, check }),
      tmux.sendKeysAsync(l.name, 'two', options),
      tmux.sendKeysAsync(l.name, 'three', options)
    ]);
    assert.deepEqual(sends.map((x) => (x.reason ? x.reason.message : x.status)), ['not any more', 'fulfilled', 'fulfilled']);
    assert.deepEqual(l.pane.submitted, ['two', 'three']);
  });

  it('a line asked for when the first has gone in still goes after those that wait (#4176)', async () => {
    const model = install();
    const l = lane(model);
    const send = (text) => tmux.sendKeysAsync(l.name, text, { engineId: 'claude', enterDelay: 10, queue: true });
    const late = send('one').then(() => rest(5)).then(() => send('four'));
    await Promise.all([send('two'), send('three'), late]);
    assert.deepEqual(l.pane.submitted, ['one', 'two', 'three', 'four']);
  });

  it('keys between commands do not change the order of the commands (#4176)', async () => {
    const model = install();
    const l = lane(model);
    const first = l.command({ command: 'one' });
    await until(() => l.pane.composer === 'one', 'the first paste');
    const others = [];
    for (const body of [{ rawKey: 'Escape' }, { command: 'two' }, { command: 'three' }]) {
      others.push((await getInLine(() => l.command(body))).over);
    }
    const got = await Promise.all([first, ...others]);
    assert.deepEqual(got.map((r) => r.status), [200, 200, 200, 200], JSON.stringify(got));
    assert.deepEqual(l.pane.submitted, ['one', 'two', 'three']);
    const typed = model.typed.map((t) => t.slice(l.name.length + 1));
    assert.ok(typed.indexOf('Escape') > typed.indexOf('Enter') && typed.indexOf('Escape') < typed.lastIndexOf('paste'), 'the key went between them: ' + typed.join(', '));
  });

  it('a send that fails lets the next one go', async () => {
    const model = install();
    const l = lane(model);
    const options = { engineId: 'claude', enterDelay: 10, queue: true };
    const sends = await Promise.allSettled([
      tmux.sendKeysAsync(l.name, 'refused', { ...options, check: () => { throw new Error('not any more'); } }),
      tmux.sendKeysAsync(l.name, 'typed', options)
    ]);
    assert.deepEqual(sends.map((s) => s.status), ['rejected', 'fulfilled']);
    assert.deepEqual(l.pane.submitted, ['typed']);
  });

  it('a server that stops submits the line that is in, types none that waits, and gives the sender time to record it', async () => {
    const model = install();
    const l = lane(model, { steps: true });
    unready.tick(Date.now() + HOUR);
    const ticks = unready.tick(Date.now() + HOUR);
    await until(() => l.pane.composer !== '', 'the nudge to be pasted');
    const waiting = await getInLine(() => sessions.injectCommandAsync(l.project.name, 'too late', { sessionId: l.session.id, queue: true }));
    assert.equal(l.sequence().nudgeCount, 0);
    const settled = tmux.settleSends();
    assert.equal(l.pane.submitted.length, 1, 'submitted at once: the process may not live much longer');
    await settled;
    assert.equal(l.sequence().nudgeCount, 1, 'and recorded, or it is typed again after the restart');
    assert.equal((await waiting.over).code, 'PANE_TAKEN');
    await ticks;
    assert.equal(l.pane.submitted.length, 1);
  });

  it('a server that stops waits for a line that the wake monitor, stopping first, has already submitted (#4176)', async () => {
    const model = install();
    const l = lane(model, { steps: true });
    unready.tick(Date.now() + HOUR);
    const ticks = unready.tick(Date.now() + HOUR);
    await until(() => l.pane.composer !== '', 'the nudge to be pasted');
    // As `server.js` shuts down: the monitors one by one, and only then the wait.
    require('../lib/medusa-wake').stop();
    assert.equal(l.pane.submitted.length, 1);
    unready.stop();
    await tmux.settleSends();
    assert.equal(l.sequence().nudgeCount, 1, 'or it is typed again after the restart');
    await ticks;
  });

  it('a server that stops types none of several lines that wait, also when the first has just lost its pane (#4176)', async () => {
    const model = install();
    const l = lane(model);
    const options = { engineId: 'claude', enterDelay: 10, queue: true };
    let settled;
    at(model, 'capture-pane', () => { tmux.sendRawKey(l.name, 'Down'); settled = tmux.settleSends(); });
    const sends = await Promise.allSettled(['one', 'two', 'three'].map((text) => tmux.sendKeysAsync(l.name, text, options)));
    await settled;
    assert.deepEqual(sends.map((x) => x.reason && x.reason.code), ['PANE_TAKEN', 'PANE_TAKEN', 'PANE_TAKEN']);
    nothingTyped(model, l);
    await tmux.sendKeysAsync(l.name, 'later', options);
    assert.deepEqual(l.pane.submitted, ['later'], 'and nothing is left standing in the queue');
  });
});

describe('what was decided before the text is asked again right before it (#4139)', () => {
  const inBetween = {
    'a HOLD': { change: (l) => holdIt(l.project), status: 423 },
    'a wrap': { change: (l) => wrapRuns.begin(l.project.name, l.session.id, {}), status: 409 },
    'the end of the session, with another in the same pane': {
      change: (l) => {
        store.sessions.kill(l.session.id, 'test');
        store.sessions.start({ projectId: l.project.id, engineId: 'claude', tmuxSession: l.name });
      },
      status: 404
    }
  };
  for (const [what, { change, status }] of Object.entries(inBetween)) {
    it(`the command bar: ${what}`, async () => {
      const model = install();
      const l = lane(model);
      at(model, 'load-buffer', () => change(l));
      const got = await l.command({ command: 'hello' });
      assert.equal(got.status, status, JSON.stringify(got));
      nothingTyped(model, l);
    });
  }

  for (const [what, change, status] of [
    ['a HOLD', (l) => holdIt(l.project), 423],
    ['the end of the session', (l) => store.sessions.kill(l.session.id, 'test'), 404]
  ]) {
    it(`a key that waited for the text before it: ${what}`, async () => {
      const model = install();
      const l = lane(model);
      const text = l.command({ command: 'hello' });
      await until(() => l.pane.composer === 'hello', 'the paste');
      const key = l.command({ rawKey: 'Escape' });
      await rest(40);
      change(l);
      assert.equal((await key).status, status);
      assert.equal((await text).status, 200, 'its text was in already');
      assert.deepEqual(model.typed.filter((t) => t.endsWith(' Escape')), []);
    });
  }

  it('a first turn let past a model hold is on record once, and only if it was typed', async () => {
    const model = install();
    const passages = (l) => store.activity.query({ projectId: l.project.id }).filter((e) => /first-turn/.test(e.eventType)).length;
    for (const [ends, rows] of [[false, 1], [true, 0]]) {
      const l = lane(model);
      reconciler.setDesiredProfile(`session:${l.session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });
      store.activity.log({
        projectId: l.project.id, sessionId: l.session.id, eventType: 'session.model-launch-requested',
        detail: { engine: 'claude', model: 'claude-opus-5-5', confirmedSelectableAtLaunch: true }
      });
      if (ends) at(model, 'load-buffer', () => store.sessions.kill(l.session.id, 'test'));
      const got = await sessions.injectCommandAsync(l.project.name, 'read', { sessionId: l.session.id, launchSend: true });
      assert.deepEqual([got.ok, passages(l)], [!ends, rows]);
    }
  });

  it('the launch\'s paste: the session ends', async () => {
    const model = install();
    const l = lane(model);
    const rows = [];
    const { record } = store.sessionRuleDeliveries;
    store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
    try {
      at(model, 'load-buffer', () => store.sessions.kill(l.session.id, 'test'));
      sessions._deferEngineInit(l.name, l.project.name, 'claude', { ...store.engines.get('claude'), launch: { startupDelay: 1 } }, 'the prime', null, false,
        { sessionId: l.session.id, projectId: l.project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
        { sessionId: l.session.id, projectId: l.project.id, hasSequence: false });
      await until(() => rows.length > 0, 'the paste to be on record');
    } finally {
      store.sessionRuleDeliveries.record = record;
    }
    assert.match(rows[0].skipReason, /session \d+ has ended/);
    nothingTyped(model, l);
  });

  describe('the launch\'s kickoff', () => {
    const start = (l) => {
      kickoff._internal.sleep = () => rest(1);
      kickoff._internal.platform = () => 'linux'; // the macOS file permission probe is not what is tried here
      return kickoff.kickoff({
        sessionId: l.session.id, projectId: l.project.id, projectName: l.project.name, projectPath: l.project.path,
        tmuxName: l.name, engineId: 'claude', silentPrime: true, hasSequence: true
      });
    };

    it('is typed into a session that has not begun, also after a key took its pane', async () => {
      const model = install();
      const l = lane(model, { steps: true });
      at(model, 'load-buffer', () => tmux.sendRawKey(l.name, 'Down'));
      assert.equal(await start(l), 'sent');
      assert.equal(l.pane.submitted.length, 1);
      assert.match(l.pane.submitted[0], /tc start next/);
    });

    it('is not typed when the session has begun to read meanwhile', async () => {
      const model = install();
      const l = lane(model, { steps: true });
      at(model, 'load-buffer', () => { store.getDb().prepare('UPDATE launch_sequences SET cursor = 1 WHERE id = ?').run(l.sequence().id); });
      assert.equal(await start(l), 'already-begun');
      nothingTyped(model, l);
    });
  });

  describe('the unready nudge', () => {
    /** Tick until the pane has been seen at rest often enough. */
    const nudged = async (l) => {
      let verdict;
      for (let i = 0; i < 3 && (verdict === undefined || verdict === 'pane-busy'); i++) verdict = (await unready.tick(Date.now() + HOUR))[l.sequence().id];
      return verdict;
    };

    it('is typed once and counted', async () => {
      const model = install();
      const l = lane(model, { steps: true });
      assert.equal(await nudged(l), 'nudged');
      assert.equal(await nudged(l), 'already-nudged');
      assert.deepEqual([l.pane.submitted.length, l.sequence().nudgeCount], [1, 1]);
    });

    it('is not typed when the session has attested meanwhile', async () => {
      const model = install();
      const l = lane(model, { steps: true });
      at(model, 'load-buffer', () => { store.getDb().prepare('UPDATE launch_sequences SET ready_at = ? WHERE id = ?').run(new Date().toISOString(), l.sequence().id); });
      assert.equal(await nudged(l), undefined, 'it is not listed any more');
      assert.deepEqual([model.onCommand, l.sequence().nudgeCount], [null, 0], 'it had been about to be typed');
      nothingTyped(model, l);
    });
  });

  // The one session whose only way in is a launch's own send: such a send was refused at any
  // input line that is not empty, so with this text in it the session was never asked to begin.
  describe('a launch held for its model, with something at its prompt (#4159)', () => {
    const STRAY = {
      'the terminal\'s own reply': '[?1;2c',
      'a switchboard line that lost its Enter': wakeTransports.withNonce(
        medusaWake._nudgeLineFor('/api/sessions/proj-a/medusa', 1, 'http://localhost:3102'), 'a1b2c3d4e5f6')
    };
    /** Such a launch. @param {PaneModel} model - The model @param {string} composer - What its input line holds @returns {object} From `lane` */
    const held = (model, composer) => {
      const l = lane(model, { steps: true });
      reconciler.setDesiredProfile(`session:${l.session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });
      store.activity.log({
        projectId: l.project.id, sessionId: l.session.id, eventType: 'session.model-launch-requested',
        detail: { engine: 'claude', model: 'claude-opus-5-5', confirmedSelectableAtLaunch: true }
      });
      l.pane.composer = composer;
      return l;
    };
    const launchSend = (l) => sessions.injectCommandAsync(l.project.name, 'read', { sessionId: l.session.id, launchSend: true });
    const SENDERS = {
      'the kickoff': async (l) => {
        kickoff._internal.sleep = () => rest(1);
        kickoff._internal.platform = () => 'linux';
        assert.equal(await kickoff.kickoff({
          sessionId: l.session.id, projectId: l.project.id, projectName: l.project.name, projectPath: l.project.path,
          tmuxName: l.name, engineId: 'claude', silentPrime: true, hasSequence: true
        }), 'sent');
      },
      'the reminder': async (l) => {
        assert.equal((await unready.tick(Date.now() + HOUR))[l.sequence().id], 'pane-busy', 'one look is not yet rest');
        assert.equal((await unready.tick(Date.now() + HOUR))[l.sequence().id], 'nudged');
      },
      'the operator\'s recovery wake': async (l) => {
        const { id, recoveryRevision } = l.sequence();
        const { items } = await recoveryWake.wakeBatch({ requestedBy: 'operator', items: [{ projectId: l.project.id, sessionId: l.session.id, sequenceId: id, recoveryRevision }] });
        assert.equal(items[0].send.outcome, recoveryWake.SEND_OUTCOMES.SENT);
      }
    };

    for (const [what, text] of Object.entries(STRAY)) {
      for (const [who, send] of Object.entries(SENDERS)) {
        it(`${what}: ${who} goes in, alone`, async () => {
          const l = held(install(), text);
          assert.equal((await sessions.injectCommandAsync(l.project.name, 'work', { sessionId: l.session.id })).code, 'MODEL_ADMISSION_HELD', 'precondition: no other line may go in');
          await send(l);
          assert.equal(l.pane.submitted.length, 1);
          assert.match(l.pane.submitted[0], /^\[TangleClaw\] /);
          assert.equal(l.pane.submitted[0].includes(text), false, 'the text that was there is gone, not submitted with it');
        });
      }

      it(`${what}, which cannot be cleared away: nothing goes in`, async () => {
        const model = install();
        const l = held(model, text);
        Object.defineProperty(l.pane, 'composer', { get: () => text, set: () => {} });
        const got = await launchSend(l);
        assert.equal(got.ok, false);
        assert.deepEqual([l.pane.submitted, model.typed.filter((t) => /paste|Enter/.test(t))], [[], []]);
      });
    }

    for (const [what, text] of Object.entries({ 'a person\'s draft': 'please wait', 'a draft after the terminal\'s reply': '[?1;2cplease wait' })) {
      it(`${what}: nothing goes in, and it stays`, async () => {
        const model = install();
        const l = held(model, text);
        const got = await launchSend(l);
        assert.deepEqual([got.ok, got.startupDialog && got.startupDialog.code], [false, startupDialog.NOT_AT_PROMPT]);
        assert.deepEqual([l.pane.submitted, l.pane.composer, model.typed], [[], text, []]);
      });
    }

    it('a menu: nothing goes in', async () => {
      const model = install();
      const l = held(model, '');
      l.pane.screen = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'];
      assert.equal((await launchSend(l)).startupDialog.code, startupDialog.NOT_AT_PROMPT);
      assert.deepEqual(model.typed, []);
    });
  });

  describe('the workload nudge', () => {
    const report = (l, atMs) => store.workloadReceipts.append({
      project_id: l.project.id, session_id: l.session.id, launch_id: l.launchId, assignment_id: null, state: 'working', clearance: 'do-not-clear',
      summary: 'at work', wait_kind: null, wait_detail: null, refs_json: '{"issues":[],"prs":[],"tasks":[]}', branch: null, head_sha: null,
      source: 'tc-cli', received_at: new Date(atMs).toISOString()
    }, { minIntervalMs: 0, nowMs: atMs }).row;
    const begin = (model) => {
      const l = lane(model, { config: { workloadNudge: { enabled: true } } });
      const receipt = report(l, Date.now() - HOUR);
      workload.start({ intervalMs: HOUR, observer: { get: () => ({ activity: 'at-rest', reason: 'at-rest', observedAt: null, ageSeconds: 0 }) } });
      return { l, facts: () => store.workloadNudgeFacts.listForReceipt(receipt.receipt_id).map((f) => f.kind) };
    };

    it('is typed and recorded when the report has expired', async () => {
      const model = install();
      const { l, facts } = begin(model);
      assert.equal((await workload.tick())[l.session.id], 'nudged');
      assert.deepEqual([l.pane.submitted.length, facts()], [1, ['nudged']]);
    });

    it('is not typed, and nobody is told, when the session has reported meanwhile', async () => {
      const model = install();
      const { l, facts } = begin(model);
      at(model, 'load-buffer', () => report(l, Date.now()));
      assert.equal((await workload.tick())[l.session.id], 'receipt-current');
      assert.deepEqual(facts(), []);
      nothingTyped(model, l);
    });
  });

  describe('the operator\'s recovery wake', () => {
    const wake = async (l) => {
      const { id, recoveryRevision } = l.sequence();
      const { items } = await recoveryWake.wakeBatch({ requestedBy: 'operator', items: [{ projectId: l.project.id, sessionId: l.session.id, sequenceId: id, recoveryRevision }] });
      return items[0].send;
    };
    const { SEND_OUTCOMES: OUT } = recoveryWake;

    it('two at once type one line', async () => {
      const model = install();
      const l = lane(model, { steps: true });
      const got = await Promise.all([wake(l), wake(l)]);
      assert.deepEqual(got.map((s) => s.outcome), [OUT.SENT, OUT.ALREADY_WOKEN]);
      assert.equal(l.pane.submitted.length, 1);
    });

    it('is not typed when the session has attested meanwhile, and says so', async () => {
      const model = install();
      const l = lane(model, { steps: true });
      at(model, 'load-buffer', () => { store.getDb().prepare('UPDATE launch_sequences SET ready_at = ? WHERE id = ?').run(new Date().toISOString(), l.sequence().id); });
      const got = await wake(l);
      assert.deepEqual([got.outcome, got.attempted], [OUT.ALREADY_READY, false]);
      nothingTyped(model, l);
    });

    it('is not spent when another send took the pane', async () => {
      const model = install();
      const l = lane(model, { steps: true });
      at(model, 'load-buffer', () => tmux.sendRawKey(l.name, 'Down'));
      assert.deepEqual([(await wake(l)).outcome, (await wake(l)).outcome], [OUT.PANE_BUSY, OUT.SENT]);
      assert.equal(l.pane.submitted.length, 1);
    });
  });

  describe('the wrap\'s hand-back', () => {
    /** Settle a wrap of the lane that stopped at a step. */
    const blocked = (l) => {
      const { runId } = wrapRuns.begin(l.project.name, l.session.id, {});
      wrapRuns.finish(l.project.name, runId, {
        ok: false,
        pipelineResult: { ok: false, blockedAt: 'changelog', results: [{ stepId: 'changelog', kind: 'ai-content', status: 'blocked', output: null, blockers: ['no entry'] }] }
      });
    };
    const ask = (l) => post(`/api/sessions/${l.project.name}/wrap/handback`, { stepId: 'changelog', prompt: 'Add the entry.' });

    it('is typed for the wrap that is blocked, and not when another wrap has run meanwhile', async () => {
      handback._internal.watch = async () => {};
      const model = install();
      const l = lane(model);
      blocked(l);
      at(model, 'load-buffer', () => blocked(l));
      const refused = await ask(l);
      assert.deepEqual([refused.status, refused.body.code], [409, 'WRAP_NOT_SETTLED']);
      nothingTyped(model, l);
      const sent = await ask(l);
      assert.ok(sent.status < 300, JSON.stringify(sent));
      assert.match(l.pane.submitted[0], /^Add the entry\./);
    });
  });

  it('text for a project goes to the session it had at the call, not to a later one', async () => {
    const model = install();
    const l = lane(model);
    const send = (text) => sessions.injectCommandAsync(l.project.name, text, { enter: false, queue: true });
    assert.deepEqual(await send('a notice'), { ok: true, error: null });
    assert.equal(l.pane.composer, 'a notice', 'without Enter it stays in the prompt');
    l.pane.composer = '';
    model.typed.length = 0;
    at(model, 'load-buffer', () => inBetween['the end of the session, with another in the same pane'].change(l));
    assert.match((await send('another')).error, /is not active/);
    nothingTyped(model, l);
  });

  it('the wrap\'s prompts and its /critic: the session ends', async () => {
    const model = install();
    const prompt = (l) => aiContent.run({ project: l.project, session: l.session, step: { id: 's', kind: 'ai-content', prompt: 'Write it.' }, options: {}, previousResults: [] });
    const real = (l) => critic.run({ path: l.project.path, name: l.project.name }, { branchName: 'main', session: l.session });
    for (const [send, says] of [[prompt, /session \d+ has ended/], [real, /tmuxSendFailed/]]) {
      const l = lane(model);
      at(model, 'load-buffer', () => store.sessions.kill(l.session.id, 'test'));
      assert.match(JSON.stringify(await send(l)), says);
      nothingTyped(model, l);
    }
  });

  it('a reconciliation\'s /clear and /model: the resource has been replaced', async () => {
    const model = install();
    const l = lane(model);
    for (const issue of [(deps) => reconciler.CLAUDE_ADAPTER.issueClear(l.name, deps), (deps) => reconciler.CLAUDE_ADAPTER.issueModel(l.name, 'm', deps)]) {
      let valid = true;
      at(model, 'load-buffer', () => { valid = false; });
      await assert.rejects(issue({ stillValid: () => valid }), /no longer the one to control/);
    }
    nothingTyped(model, l);
  });
});
