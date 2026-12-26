'use strict';

/*
 * #3578 (v6.8.7 hotfix) — the honest startup holds and the carried-mail
 * inbox buckets.
 *
 * Part 1 drives `lib/medusa-wake.js`'s tick with stubbed seams (the
 * `test/medusa-wake.test.js` harness, reduced to what these cases read) and
 * pins which hold the monitor stamps: `startup-control-held` while the lane
 * is held (taking precedence over a model blocker), `startup-model-unverified`
 * for a launch whose model was never observed, the plain `startup-not-ready`
 * for a launch that is genuinely still starting, and the same plain code when
 * a seam throws — never a hard-blocker the monitor did not observe. No nudge
 * is ever typed in any of them.
 *
 * Part 1b (#4240) is the same model hold over a launch that IS READY: nothing
 * is read or tried while it stands, its cause is asked about at growing steps
 * and not on every tick, and clearing it wakes the session once.
 *
 * Part 2 holds the two new codes against the real
 * `lib/medusa-delivery-disposition.js` table: both `configuration`, each with
 * its own next action that names the actor, while `startup-not-ready` keeps
 * its retryable meaning.
 *
 * Part 3 runs a real `lib/medusa.js` listener (the FakeWS pattern of
 * `test/session-hierarchy.test.js`) through a predecessor teardown and a
 * successor start, and pins: carried mail is stamped with its provenance,
 * `control_changed` system broadcasts are classified, `unread` is unchanged,
 * the three buckets are mutually exclusive and sum to it, `markRead` zeroes
 * them, `markHandled` is the only thing that removes mail, and a legacy
 * unstamped body reads as current.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');
const { useThrowawayStore } = require('./_engine-store');

setLevel('error');
// The wake table is derived from the engine profiles the store holds, so a
// throwaway store must be in place before `lib/medusa-wake.js` loads.
const _store = useThrowawayStore('medusa-startup-blockers');
after(() => _store.cleanup());

const wake = require('../lib/medusa-wake');
const disposition = require('../lib/medusa-delivery-disposition');
const medusa = require('../lib/medusa');
const { IDLE_PANE } = require('./_wake-fixtures');

/**
 * A claude tmux session row, as the monitor lists them.
 * @param {number} id
 * @returns {object}
 */
function claudeSession(id = 1) {
  return { id, projectId: id * 10, sessionMode: 'tmux', tmuxSession: `tc-${id}`, engineId: 'claude' };
}

/**
 * Install the seams one startup-hold tick reads, returning the mutable world.
 * @param {object} [overrides]
 * @returns {object}
 */
function installWorld(overrides = {}) {
  const world = {
    sessions: [claudeSession(1)],
    project: { id: 10, name: 'proj-a', path: '/tmp/proj-a' },
    config: { medusaWake: true },
    status: { state: 'listening', workspaceId: 'proj-a-abc123', unread: 1, lastError: null },
    inbox: [{ id: 'm1', from: 'peer', message: 'GOVERNED CONTINUITY RE-ENTRY' }],
    pane: IDLE_PANE,
    cursor: null,
    injected: [],
    injectResult: { ok: true, error: null },
    wrapRunning: false,
    rotating: false,
    masterRecord: null,
    masterInjected: [],
    recorded: [],
    // An applicable launch that has not attested READY: the shape of every
    // production case in #3578.
    launchSequence: { id: 77, sessionId: 1, applicability: 'applicable', readyAt: null, recovery: 'none', preflight: null, recoveryClearedAt: null },
    controlBlocking: { blocked: false, code: null, stopped: false },
    readiness: { state: 'starting', blocker: null },
    ...overrides
  };
  wake._internal.recordDelivery = (entry) => { world.recorded.push(entry); };
  wake._internal.masterWakeRecord = () => world.masterRecord;
  wake._internal.injectMaster = (command) => { world.masterInjected.push(command); return world.injectResult; };
  wake._internal.listLiveAll = () => world.sessions;
  wake._internal.getProject = () => world.project;
  wake._internal.loadProjectConfig = () => world.config;
  wake._internal.wrapRunning = () => world.wrapRunning;
  wake._internal.rotationOpen = () => world.rotating;
  wake._internal.getStatus = () => world.status;
  wake._internal.getMessages = () => world.inbox;
  wake._internal.capturePane = () => ({ lines: world.pane });
  wake._internal.cursorInfo = () => world.cursor;
  wake._internal.launchSequence = () => world.launchSequence;
  wake._internal.isNotApplicableDamagedHandoff = (sequence) =>
    sequence.applicability === 'not-applicable' && sequence.recovery === 'none'
    && !!(sequence.preflight && sequence.preflight.requiresRecovery) && !sequence.recoveryClearedAt;
  wake._internal.injectCommand = (projectName, command, options) => { world.injected.push({ projectName, command, options }); return world.injectResult; };
  wake._internal.controlBlocking = () => (typeof world.controlBlocking === 'function' ? world.controlBlocking() : world.controlBlocking);
  wake._internal.startupReadiness = () => (typeof world.readiness === 'function' ? world.readiness() : world.readiness);
  return world;
}

/** Tick enough times to clear the idle debounce. */
function tickThroughDebounce() {
  for (let i = 0; i < wake.IDLE_TICKS_REQUIRED; i++) wake._internal.tick();
}

/**
 * The skip reasons the tick recorded, in order.
 * @param {object} world
 * @returns {string[]}
 */
const reasons = (world) => world.recorded.map((r) => r.skipReason);

describe('#3578 medusa-wake — which startup hold is reported, and that none of them types', () => {
  let saved;
  beforeEach(() => { wake.stop(); saved = { ...wake._internal }; });
  afterEach(() => { Object.assign(wake._internal, saved); wake.stop(); });

  it('a launch genuinely still starting keeps the retryable startup-not-ready', () => {
    const world = installWorld();
    tickThroughDebounce();
    assert.equal(world.injected.length, 0);
    assert.ok(reasons(world).includes('startup-not-ready'), JSON.stringify(reasons(world)));
    assert.ok(!reasons(world).some((r) => r.startsWith('startup-control') || r.startsWith('startup-model')));
  });

  it('a HELD lane reports startup-control-held, and nothing is typed into it', () => {
    const world = installWorld({ controlBlocking: { blocked: true, code: 'CONTROL_HELD', stopped: false } });
    tickThroughDebounce();
    assert.equal(world.injected.length, 0, 'a held pane is never typed into (#1861)');
    assert.ok(reasons(world).includes('startup-control-held'), JSON.stringify(reasons(world)));
  });

  it('a STOPPED lane is reported the same way: no retry will clear it', () => {
    const world = installWorld({ controlBlocking: { blocked: true, code: 'CONTROL_STOPPED', stopped: true } });
    tickThroughDebounce();
    assert.equal(world.injected.length, 0);
    assert.ok(reasons(world).includes('startup-control-held'));
  });

  it('a launch whose model was never observed reports startup-model-unverified', () => {
    const world = installWorld({ readiness: { state: 'needs-attention', blocker: 'model-unverified' } });
    tickThroughDebounce();
    assert.equal(world.injected.length, 0);
    assert.ok(reasons(world).includes('startup-model-unverified'), JSON.stringify(reasons(world)));
  });

  it('when the hold and the model blocker coexist, the hold is the immediate blocker; after release the model blocker surfaces', () => {
    const world = installWorld({
      controlBlocking: { blocked: true, code: 'CONTROL_HELD', stopped: false },
      readiness: { state: 'needs-attention', blocker: 'model-unverified' }
    });
    tickThroughDebounce();
    assert.ok(reasons(world).includes('startup-control-held'));
    assert.ok(!reasons(world).includes('startup-model-unverified'), 'the model blocker is not reported while the hold stands');
    world.recorded.length = 0;
    world.controlBlocking = { blocked: false, code: null, stopped: false };
    world.inbox = [{ id: 'm2', from: 'peer', message: 'after release' }];
    tickThroughDebounce();
    assert.ok(reasons(world).includes('startup-model-unverified'), JSON.stringify(reasons(world)));
    assert.equal(world.injected.length, 0, 'still not READY, still nothing typed');
  });

  it('a verification still pending is the plain retryable hold, not a hard blocker', () => {
    const world = installWorld({ readiness: { state: 'starting', blocker: 'model-verification-pending' } });
    tickThroughDebounce();
    assert.ok(reasons(world).includes('startup-not-ready'));
    assert.ok(!reasons(world).includes('startup-model-unverified'));
  });

  it('a seam that throws falls back to startup-not-ready — never a hard blocker the monitor did not observe', () => {
    const held = installWorld({ controlBlocking: () => { throw new Error('control store locked'); } });
    tickThroughDebounce();
    assert.ok(reasons(held).includes('startup-not-ready'), JSON.stringify(reasons(held)));
    assert.ok(!reasons(held).some((r) => r !== 'startup-not-ready' && r.startsWith('startup-')));
    wake.stop();
    const readiness = installWorld({ readiness: () => { throw new Error('sequence unreadable'); } });
    tickThroughDebounce();
    assert.ok(reasons(readiness).includes('startup-not-ready'));
    assert.equal(held.injected.length + readiness.injected.length, 0);
  });

  it('a session with no sequence at all reads the hold too, and a hold is also reported there', () => {
    const world = installWorld({ launchSequence: null, controlBlocking: { blocked: true, code: 'CONTROL_HELD', stopped: false } });
    tickThroughDebounce();
    assert.ok(reasons(world).includes('startup-control-held'));
    assert.equal(world.injected.length, 0);
  });

  it('once the launch attests READY, the ordinary nudge fires exactly as before', () => {
    const world = installWorld();
    tickThroughDebounce();
    assert.equal(world.injected.length, 0);
    world.launchSequence = { ...world.launchSequence, readyAt: '2026-12-05T00:00:00.000Z' };
    world.readiness = { state: 'ready', blocker: null };
    tickThroughDebounce();
    assert.equal(world.injected.length, 1, 'the held nudge fires once READY');
  });

  it('declares both new codes in the monitor\'s own vocabulary, naming the actor', () => {
    assert.match(wake.PEER_REASON_MEANINGS['startup-control-held'], /HOLD/);
    assert.match(wake.PEER_REASON_MEANINGS['startup-control-held'], /Coordinator or Operator/);
    assert.match(wake.PEER_REASON_MEANINGS['startup-model-unverified'], /never observed/);
    assert.match(wake.PEER_REASON_MEANINGS['startup-model-unverified'], /running another model/, 'a READY session is mostly held for this one (#4240)');
    assert.match(wake.PEER_REASON_MEANINGS['startup-model-unverified'], /re-verify/i);
    assert.equal(wake.peerReasonMeaning('startup-control-held'), wake.PEER_REASON_MEANINGS['startup-control-held']);
  });
});

describe('#4240 medusa-wake — a READY launch whose model is not verified is held without trying', () => {
  const READY = { id: 77, sessionId: 1, applicability: 'applicable', readyAt: '2026-12-05T00:00:00.000Z', recovery: 'none', preflight: null, recoveryClearedAt: null };
  const UNVERIFIED = { state: 'needs-attention', blocker: 'model-unverified' };
  const PENDING = { state: 'starting', blocker: 'model-verification-pending' };
  const CLEAR = { state: 'ready', blocker: null };
  const REFUSED = { ok: false, error: 'Session 1 is held from admission', code: 'MODEL_ADMISSION_HELD', modelAdmission: 'model-unverified' };
  const TICK_MS = 5000;
  let saved;
  beforeEach(() => { wake.stop(); saved = { ...wake._internal }; });
  afterEach(() => { Object.assign(wake._internal, saved); wake.stop(); });

  /**
   * A world whose clock the test moves, counting pane reads and admission questions.
   * @param {object} [overrides]
   * @returns {object}
   */
  function heldWorld(overrides = {}) {
    const world = installWorld({ launchSequence: READY, answer: UNVERIFIED, clock: 1_000_000, paneReads: [], asked: [], ...overrides });
    wake._internal.now = () => world.clock;
    wake._internal.capturePane = (session) => { world.paneReads.push(session); return { lines: world.pane }; };
    wake._internal.startupReadiness = () => {
      world.asked.push(world.clock - 1_000_000);
      if (typeof world.answer === 'function') return world.answer();
      return world.answer;
    };
    return world;
  }

  /**
   * Run the monitor for a while at its own cadence.
   * @param {object} world
   * @param {number} ms
   * @returns {void}
   */
  function runFor(world, ms) {
    for (let t = 0; t < ms; t += TICK_MS) { wake._internal.tick(); world.clock += TICK_MS; }
  }

  it('reads no pane, types nothing and records no failure, however long it stands', () => {
    const world = heldWorld();
    runFor(world, 5 * 60 * 1000);
    assert.equal(world.paneReads.length, 0);
    assert.equal(world.injected.length, 0);
    assert.deepEqual([...new Set(world.recorded.map((r) => `${r.outcome}/${r.skipReason}`))], ['skipped/startup-model-unverified']);
    assert.equal(wake.verdictFor(1).reason, 'startup-model-unverified');
  });

  it('asks about it after 10 s, 30 s and then once a minute, not on every tick', () => {
    const world = heldWorld();
    runFor(world, 5 * 60 * 1000);
    assert.deepEqual(world.asked, [0, 10_000, 40_000, 100_000, 160_000, 220_000, 280_000]);
  });

  it('a launch that is not READY is asked about at the same steps', () => {
    const world = heldWorld({ launchSequence: { ...READY, readyAt: null } });
    runFor(world, 2 * 60 * 1000);
    assert.deepEqual(world.asked, [0, 10_000, 40_000, 100_000]);
    assert.equal(wake.verdictFor(1).reason, 'startup-model-unverified');
  });

  it('a session nothing holds is asked about once a minute at most', () => {
    const world = heldWorld({ answer: CLEAR, pane: ['still working', 'esc to interrupt'] });
    runFor(world, 3 * 60 * 1000);
    assert.deepEqual(world.asked, [0, 60_000, 120_000]);
    assert.equal(world.injected.length, 0);
  });

  it('is woken exactly once, within a minute of being verified', () => {
    const world = heldWorld();
    runFor(world, 5 * 60 * 1000);
    world.answer = CLEAR;
    const verifiedAt = world.clock;
    while (world.injected.length === 0 && world.clock < verifiedAt + 120_000) runFor(world, TICK_MS);
    assert.equal(world.injected.length, 1);
    assert.ok(world.clock - verifiedAt <= 60_000 + wake.IDLE_TICKS_REQUIRED * TICK_MS, `woken after ${world.clock - verifiedAt} ms`);
    runFor(world, 5 * 60 * 1000);
    assert.equal(world.injected.length, 1);
  });

  it('a launch that turns READY is asked about at once, so its first nudge is not late', () => {
    const world = heldWorld({ launchSequence: { ...READY, readyAt: null }, answer: PENDING });
    runFor(world, 45_000);
    assert.equal(wake.verdictFor(1).reason, 'startup-not-ready');
    world.launchSequence = READY;
    world.answer = CLEAR;
    runFor(world, wake.IDLE_TICKS_REQUIRED * TICK_MS);
    assert.equal(world.injected.length, 1);
  });

  it('a check still running is the plain hold, on a READY launch too', () => {
    const world = heldWorld({ answer: PENDING });
    runFor(world, 60_000);
    assert.equal(wake.verdictFor(1).reason, 'startup-not-ready');
    assert.equal(world.paneReads.length + world.injected.length, 0);
  });

  it('a hold that begins after the last question is named as the hold, not as a failed nudge', () => {
    const world = heldWorld({ answer: CLEAR, injectResult: REFUSED });
    runFor(world, wake.IDLE_TICKS_REQUIRED * TICK_MS);
    assert.equal(world.injected.length, 1, 'the typing step refused it before a key was sent');
    assert.equal(wake.verdictFor(1).reason, 'startup-model-unverified');
    world.answer = UNVERIFIED;
    runFor(world, 5 * 60 * 1000);
    assert.equal(world.injected.length, 1, 'and it is not tried again while the hold stands');
    assert.ok(!world.recorded.some((r) => r.outcome === 'failed'), JSON.stringify(world.recorded));
    world.answer = CLEAR;
    world.injectResult = { ok: true, error: null };
    runFor(world, 2 * 60 * 1000);
    assert.equal(world.injected.length, 2, 'the mail is still announced once the hold is gone');
  });

  it('a check that began again after the last question is the plain hold', () => {
    heldWorld({ answer: CLEAR, injectResult: { ...REFUSED, modelAdmission: 'model-verification-pending' } });
    tickThroughDebounce();
    assert.equal(wake.verdictFor(1).reason, 'startup-not-ready');
  });

  it('any other refusal is still a failed nudge', () => {
    const world = heldWorld({ answer: CLEAR, injectResult: { ok: false, error: 'tmux gone' } });
    tickThroughDebounce();
    assert.equal(wake.verdictFor(1).reason, 'inject-failed');
    assert.ok(world.recorded.some((r) => r.outcome === 'failed'));
  });

  it('an admission that cannot be read holds nothing by itself: the typing step decides', () => {
    const world = heldWorld({ answer: () => { throw new Error('database is locked'); } });
    tickThroughDebounce();
    assert.equal(world.injected.length, 1);
  });

  it('another session in the same scan is woken as usual', () => {
    const world = heldWorld({ sessions: [claudeSession(1), claudeSession(2)] });
    wake._internal.launchSequence = (id) => ({ ...READY, id: 77 + id, sessionId: id });
    wake._internal.startupReadiness = (sequence) => (sequence.sessionId === 1 ? UNVERIFIED : CLEAR);
    runFor(world, 30_000);
    assert.deepEqual(world.injected.map((i) => i.options.sessionId), [2]);
  });

  it('is not asked about without unread mail, or with the wake off', () => {
    const empty = heldWorld({ status: { state: 'listening', workspaceId: 'proj-a-abc123', unread: 0, lastError: null }, inbox: [] });
    runFor(empty, 60_000);
    assert.deepEqual(empty.asked, []);
    wake.stop();
    const off = heldWorld({ config: { medusaWake: false } });
    runFor(off, 60_000);
    assert.deepEqual(off.asked, []);
  });

  it('a nudge already typed is not recalled by a hold that begins later', () => {
    const world = heldWorld({ answer: CLEAR, facts: [] });
    wake._internal.recordWakeFacts = (workspaceId, fact, opts) => { world.facts.push({ fact, code: opts && opts.code }); return 1; };
    wake._internal.awaitingReadiness = () => true;
    tickThroughDebounce();
    assert.equal(world.injected.length, 1);
    world.answer = UNVERIFIED;
    world.recorded.length = 0;
    runFor(world, 3 * 60 * 1000);
    assert.equal(wake.verdictFor(1).reason, 'nudged');
    assert.equal(world.injected.length, 1);
    assert.ok(world.facts.some((f) => f.fact === 'wake_blocked' && f.code === 'startup-model-unverified'), 'the watchdog is told why');
    assert.deepEqual(world.recorded, [], 'the ledger does not say the earlier nudge was withheld');
  });

  it('a clock set back does not keep an old answer standing', () => {
    const world = heldWorld();
    runFor(world, 5 * 60 * 1000);
    world.clock -= 60 * 60 * 1000;
    const before = world.asked.length;
    runFor(world, TICK_MS);
    assert.equal(world.asked.length, before + 1);
  });

  it('is reported after ten minutes: one log line per hold, and the server info names it', () => {
    const logger = require('../lib/logger');
    const lines = [];
    logger.setLevel('warn');
    logger.setConsoleStream({ write: (line) => { lines.push(String(line)); return true; } });
    try {
      const said = () => lines.filter((l) => l.includes('its launch model is not verified')).length;
      const world = heldWorld();
      runFor(world, wake.WAKE_STALL_ALERT_MS - 60_000);
      assert.equal(said(), 0);
      assert.equal(wake.wakeStallSummary(), null);
      runFor(world, 10 * 60 * 1000);
      assert.equal(said(), 1);
      const summary = wake.wakeStallSummary();
      assert.equal(summary.count, 1);
      assert.equal(summary.oldest.reasonCode, 'startup-model-unverified');
      assert.equal(summary.oldest.meaning, wake.PEER_REASON_MEANINGS['startup-model-unverified']);
      world.answer = CLEAR;
      runFor(world, 2 * 60 * 1000);
      assert.equal(wake.wakeStallSummary(), null, 'gone once the session was woken');
    } finally {
      logger.setConsoleStream(null);
      logger.setLevel('error');
    }
  });
});

describe('#3578 delivery disposition — the two hard startup holds are configuration, with actor-naming next actions', () => {
  it('startup-control-held → configuration / release-hold', () => {
    const c = disposition.classifyReason('startup-control-held');
    assert.equal(c.known, true);
    assert.equal(c.class, 'configuration');
    assert.equal(c.nextAction, 'release-hold');
    assert.match(c.nextActionMeaning, /release or acknowledge the hold/);
    assert.match(c.nextActionMeaning, /tc control/);
  });

  it('startup-model-unverified → configuration / reverify-model', () => {
    const c = disposition.classifyReason('startup-model-unverified');
    assert.equal(c.known, true);
    assert.equal(c.class, 'configuration');
    assert.equal(c.nextAction, 'reverify-model');
    assert.match(c.nextActionMeaning, /Re-verify/);
    assert.match(c.nextActionMeaning, /model-recheck/);
    assert.match(c.nextActionMeaning, /never observed, or another model is running/);
    assert.match(c.nextActionMeaning, /needs a relaunch/);
  });

  it('startup-not-ready keeps its retryable meaning, and a sender is never told to wait on a hard hold', () => {
    assert.deepEqual([disposition.classifyReason('startup-not-ready').class, disposition.classifyReason('startup-not-ready').nextAction], ['actionable', 'wait']);
    for (const code of ['startup-control-held', 'startup-model-unverified']) {
      const forSender = disposition.classifyForSender(code, { monitorRunning: true });
      assert.equal(forSender.class, 'configuration');
      assert.notEqual(forSender.nextAction, 'wait');
      assert.doesNotMatch(forSender.nextActionMeaning, /retries by itself/);
    }
  });

  it('the fleet undelivered view files a live held session under configuration', () => {
    const view = disposition.buildView(
      [{ sessionId: '1', projectId: 10, workspaceId: 'ws-1', messageKey: 'm1', unread: 1, outcome: 'skipped', skipReason: 'startup-control-held', createdAt: '2026-12-05 00:00:00' }],
      { factsFor: () => ({ live: true }), monitorRunning: true, now: Date.parse('2026-12-05T00:10:00Z') }
    );
    assert.equal(view.summary.configuration, 1);
    assert.equal(view.summary.actionable, 0);
    assert.equal(view.configuration[0].nextAction, 'release-hold');
  });
});

describe('#3578 lib/medusa.js — carried-over mail and control notices are classified, counted apart, never dropped', () => {
  const OPEN = 1;
  const CONNECTING = 0;

  /** Minimal fake WebSocket matching what MedusaListener drives. */
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = CONNECTING; this.sent = []; this._h = Object.create(null); }
    addEventListener(t, h) { (this._h[t] || (this._h[t] = [])).push(h); }
    send(d) { this.sent.push(d); }
    close() {}
    _fire(t, e) { for (const h of this._h[t] || []) h(e); }
    _open() { this.readyState = OPEN; this._fire('open', {}); }
    _recv(obj) { this._fire('message', { data: JSON.stringify(obj) }); }
  }

  let projectPath;
  let seq = 0;

  /**
   * Start a listener for `sessionId` and drive it to `listening`.
   * @param {string|number} sessionId
   * @returns {{fake: FakeWS, workspaceId: string}}
   */
  function startListening(sessionId) {
    let fake;
    const status = medusa.startSession({ projectPath, sessionId, name: `session-${sessionId}`, wsFactory: (url) => (fake = new FakeWS(url)) });
    fake._open();
    fake._recv({ type: 'registered', workspaceId: status.workspaceId, connectionId: 'c1' });
    return { fake, workspaceId: status.workspaceId };
  }

  /**
   * Deliver one message to a listener.
   * @param {FakeWS} fake
   * @param {object} message - The body (`from`, `message`).
   * @returns {string} The message id.
   */
  function deliver(fake, message) {
    const id = `m-${++seq}`;
    fake._recv({ type: 'new_message', messageId: id, message: { id, ...message } });
    return id;
  }

  const controlChanged = () => JSON.stringify({ event: 'control_changed', assignmentId: 'asg_1', kind: 'hold', state: 'held', stateGeneration: 3, next: 'run `tc control status` and acknowledge with `tc control ack`' });

  before(() => {
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3578-carried-')));
  });

  after(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  afterEach(() => {
    medusa.stopSession('pred');
    medusa.stopSession('succ');
  });

  it('stamps carried mail with the predecessor\'s provenance, classifies control notices, keeps unread unchanged, and the buckets sum to it', () => {
    const pred = startListening('pred');
    const peerId = deliver(pred.fake, { from: 'tc-lane-pm-1', message: 'GOVERNED CONTINUITY RE-ENTRY' });
    deliver(pred.fake, { from: 'system', message: controlChanged() });
    deliver(pred.fake, { from: 'system', message: controlChanged() });
    assert.equal(medusa.getStatus('pred').unread, 3);
    const predBodies = medusa.getMessages('pred');
    assert.equal(predBodies.every((m) => m.carriedOver === false), true, 'mail addressed to the live session is current');
    assert.deepEqual(predBodies.map((m) => m.systemNotice), [null, 'control_changed', 'control_changed']);

    medusa.forgetSession({ projectPath, sessionId: 'pred' });
    const succ = startListening('succ');
    const carried = medusa.getMessages('succ');
    assert.equal(carried.length, 3, 'nothing is dropped at the hand-over');
    assert.equal(carried.every((m) => m.carriedOver === true), true);
    assert.equal(carried.every((m) => m.carriedFrom && m.carriedFrom.sessionId === 'pred' && m.carriedFrom.workspaceId === pred.workspaceId), true);
    assert.equal(carried.find((m) => m.id === peerId).systemNotice, null, 'carried peer mail is carried, not a notice');

    deliver(succ.fake, { from: 'tc-lane-arc-1', message: 'new work for the successor' });
    const status = medusa.getStatus('succ');
    assert.equal(status.unread, 4, 'the legacy counter is unchanged in meaning: everything unhandled since the badge was last cleared');
    assert.deepEqual(
      { c: status.unreadCurrent, k: status.unreadCarried, n: status.unreadSystemNotices },
      { c: 1, k: 1, n: 2 },
      'one current peer message; one carried peer message; two carried control notices count as notices, not carried mail'
    );
    assert.equal(status.unreadCurrent + status.unreadCarried + status.unreadSystemNotices, status.unread);
  });

  it('markRead zeroes every bucket with unread and removes nothing; markHandled is what removes, and only what it names', () => {
    const pred = startListening('pred');
    const peerId = deliver(pred.fake, { from: 'tc-lane-pm-1', message: 'carried peer mail' });
    deliver(pred.fake, { from: 'system', message: controlChanged() });
    medusa.forgetSession({ projectPath, sessionId: 'pred' });
    const succ = startListening('succ');
    const currentId = deliver(succ.fake, { from: 'tc-lane-arc-1', message: 'current' });

    medusa.markRead('succ');
    const afterRead = medusa.getStatus('succ');
    assert.deepEqual([afterRead.unread, afterRead.unreadCurrent, afterRead.unreadCarried, afterRead.unreadSystemNotices], [0, 0, 0, 0]);
    assert.equal(medusa.getMessages('succ').length, 3, 'reading the badge never removes mail — carried peer mail stays visible');

    medusa.markHandled('succ', [currentId]);
    const left = medusa.getMessages('succ');
    assert.equal(left.length, 2);
    assert.ok(left.some((m) => m.id === peerId && m.carriedOver === true), 'the carried peer message is still there until IT is handled');
    assert.ok(succ.fake.sent.some((frame) => frame.includes('ack')), 'handling still ACKs to the Hub as before');
  });

  it('a legacy body with no provenance stamp reads as current, and a peer who merely types JSON like a notice is not a notice', () => {
    const sess = startListening('succ');
    deliver(sess.fake, { from: 'tc-lane-b-1', message: controlChanged() });
    deliver(sess.fake, { from: 'tc-lane-c-1', message: 'plain text' });
    const bodies = medusa.getMessages('succ');
    assert.deepEqual(bodies.map((m) => [m.carriedOver, m.systemNotice]), [[false, null], [false, null]]);
    const status = medusa.getStatus('succ');
    assert.deepEqual([status.unread, status.unreadCurrent, status.unreadCarried, status.unreadSystemNotices], [2, 2, 0, 0]);
  });

  it('the buckets follow only the unread tail: mail received before the last markRead is not counted again', () => {
    const sess = startListening('succ');
    deliver(sess.fake, { from: 'system', message: controlChanged() });
    medusa.markRead('succ');
    deliver(sess.fake, { from: 'tc-lane-pm-1', message: 'fresh' });
    const status = medusa.getStatus('succ');
    assert.deepEqual([status.unread, status.unreadCurrent, status.unreadCarried, status.unreadSystemNotices], [1, 1, 0, 0]);
    assert.equal(medusa.getMessages('succ').length, 2, 'the earlier notice is still in the inbox, just not unread');
  });

  it('a session with no listener keeps the legacy status shape (no buckets claimed)', () => {
    const status = medusa.getStatus('no-such-session');
    assert.equal(status.unread, 0);
    assert.equal(status.unreadCurrent, undefined);
  });
});

// --------------------------------------------------------------------------
// public/api-helper.js — the shared Medusa control's badge and inbox panel,
// run for real (`test/_api-helper-globals.js` loads the whole file in a vm;
// `test/_mini-dom.js` gives it a document), the `test/medusa-control-
// component.test.js` pattern.
// --------------------------------------------------------------------------
describe('#3578 the shared badge counts current mail and shows the carried/notice split only when the buckets cohere', () => {
  const loadApiHelperGlobals = require('./_api-helper-globals');
  const { makeDocument } = require('./_mini-dom');
  const G = loadApiHelperGlobals();

  /**
   * A control over a mini document, with an `api` answering by url suffix.
   * @param {object} [answers]
   * @returns {{c: object, el: object, api: Function}}
   */
  function control(answers = {}) {
    const ids = G.tcMedusaIds('');
    const { doc, ids: el } = makeDocument(Object.values(ids).filter(Boolean));
    for (const key of ['control', 'badge', 'peers', 'panel']) el[ids[key]].hidden = true;
    doc.addEventListener = () => {};
    const api = async (url) => {
      const a = answers[url.replace(/^.*\/medusa\//, '')];
      return typeof a === 'function' ? a() : (a === undefined ? null : a);
    };
    const c = G.tcCreateMedusaControl({ doc, api, apiBase: '/api/sessions/p/medusa', ids });
    return { c, el: { badge: el[ids.badge], heads: el[ids.heads], panel: el[ids.panel] }, api };
  }
  const base = { state: 'listening', workspaceId: 'p-1', lastError: null, loops: [], outbound: { allowed: true, reason: null } };

  it('coherent buckets: the badge counts current mail and names the carried/notice extra visibly, in aria and in title', () => {
    const { c, el } = control();
    c.applyStatus({ ...base, unread: 4, unreadCurrent: 1, unreadCarried: 1, unreadSystemNotices: 2 });
    assert.equal(el.badge.hidden, false);
    assert.equal(el.badge.textContent, '1 +3');
    assert.match(el.badge.getAttribute('aria-label'), /1 unread, \+3 carried\/notices \(1 carried over from a previous session, 2 control notices\)/);
    assert.match(el.badge.title, /carried over from a previous session/);
    assert.match(el.heads.getAttribute('aria-label'), /1 unread, \+3 carried\/notices/);
    assert.match(el.heads.title, /1 unread, \+3 carried\/notices/);
  });

  it('coherent buckets with nothing extra: a plain count, no split, no title', () => {
    const { c, el } = control();
    c.applyStatus({ ...base, unread: 3, unreadCurrent: 3, unreadCarried: 0, unreadSystemNotices: 0 });
    assert.equal(el.badge.textContent, '3');
    assert.equal(el.badge.getAttribute('aria-label'), 'Open Medusa inbox (3 unread)');
    assert.equal(el.badge.title, '');
  });

  it('falls back to the legacy count when the buckets are absent, non-integers, negative, or do not sum to unread', () => {
    for (const bad of [
      {},
      { unreadCurrent: 1, unreadCarried: 1 },
      { unreadCurrent: 1.5, unreadCarried: 1, unreadSystemNotices: 1.5 },
      { unreadCurrent: -1, unreadCarried: 3, unreadSystemNotices: 2 },
      { unreadCurrent: 1, unreadCarried: 1, unreadSystemNotices: 1 }
    ]) {
      const { c, el } = control();
      c.applyStatus({ ...base, unread: 4, ...bad });
      assert.equal(el.badge.textContent, '4', JSON.stringify(bad));
      assert.equal(el.badge.getAttribute('aria-label'), 'Open Medusa inbox (4 unread)', JSON.stringify(bad));
    }
  });

  it('a single carried-over message reads in the singular, and a single notice too', () => {
    const { c, el } = control();
    c.applyStatus({ ...base, unread: 3, unreadCurrent: 1, unreadCarried: 1, unreadSystemNotices: 1 });
    assert.match(el.badge.getAttribute('aria-label'), /1 carried over from a previous session, 1 control notice\)/);
  });

  it('the inbox panel labels carried-over rows and control notices, and leaves current mail unlabelled', async () => {
    const messages = [
      { id: 'a', from: 'tc-lane-pm-1', message: 'current', carriedOver: false, systemNotice: null },
      { id: 'b', from: 'tc-lane-pm-1', message: 'carried', carriedOver: true, systemNotice: null },
      { id: 'c', from: 'system', message: '{"event":"control_changed"}', carriedOver: true, systemNotice: 'control_changed' }
    ];
    const { c, el } = control({ messages: { messages } });
    c.applyStatus({ ...base, unread: 3, unreadCurrent: 1, unreadCarried: 1, unreadSystemNotices: 1 });
    await c.openInbox();
    const html = el.panel.innerHTML;
    assert.equal((html.match(/medusa-msg-tag--carried/g) || []).length, 1, 'exactly the carried peer row is tagged carried');
    assert.equal((html.match(/medusa-msg-tag--notice/g) || []).length, 1, 'exactly the notice row is tagged notice');
    assert.match(html, /carried over from a previous session/);
    assert.match(html, /control notice/);
    assert.equal((html.match(/class="medusa-msg"/g) || []).length, 3, 'nothing is hidden');
  });
});
