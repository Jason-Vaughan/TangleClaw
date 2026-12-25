'use strict';

/**
 * The unready-launch monitor (Train 21, car 21.5).
 *
 * The store half is real — the stamp and the nudge count are the durable facts
 * this monitor exists to write — and only the pane is stubbed: capturing tmux
 * and typing into it are the two things a test must not do for real.
 *
 * The cases that matter are the ones where the nudge must NOT go out: a pane
 * that is working or holds the operator's half-typed input, a session with no
 * pane at all, an engine with no probed signature, and a launch that has
 * already had its one nudge.
 */

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const launchUnready = require('../lib/launch-unready');
const launchSequence = require('../lib/launch-sequence');
const projectConfig = require('../lib/project-config');
const paneWriter = require('../lib/launch-pane-writer');
const profileReconciler = require('../lib/profile-reconciler');
const tmux = require('../lib/tmux');
const { TRUST_DIALOG, COMPOSER, WAKE, at, cursorOf, served } = require('./_startup-dialog-fixtures');
const medusaWake = require('../lib/medusa-wake');
const wakeTransports = require('../lib/wake-transports');

const MINUTE = 60_000;

describe('unready-launch monitor (Train 21, car 21.5)', () => {
  let tmpDir;
  let projectsDir;
  let sessions;
  let realSeams;
  let injected;
  let retryKickoffCalls;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-unready-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
    sessions = require('../lib/sessions');
    realSeams = { ...launchUnready._internal };
  });

  after(() => {
    Object.assign(launchUnready._internal, realSeams);
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    Object.assign(launchUnready._internal, realSeams);
    injected = [];
    // A pane that is at rest and safe to type into, without touching tmux.
    launchUnready._internal.wakeProfiles = () => ({ claude: { busyMarker: 'esc to interrupt', promptRe: /^> / } });
    launchUnready._internal.capturePane = () => ({ lines: ['> '], alternateScreen: false });
    launchUnready._internal.cursorInfo = () => null;
    launchUnready._internal.assessIdle = () => ({ idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 2 });
    launchUnready._internal.inject = (projectName, command, options) => {
      injected.push({ projectName, command, options });
      return { ok: true, error: null };
    };
    // (#3581) The native branch's own recovery call is a DIFFERENT
    // module's concern (lib/launch-bootstrap.js, covered in depth by
    // test/launch-bootstrap-pane-retry.test.js) -- stubbed here, exactly
    // like every other seam above, so this file's own native-startup
    // case never runs the real retry chain (real timers, real
    // startup-prompt.fire(), real store) detached in the background
    // against this file's shared store and sessions with no real tmux
    // pane. Deterministic: always resolves synchronously to a fixed
    // code, arms nothing.
    retryKickoffCalls = [];
    launchUnready._internal.retryKickoff = (sessionId) => {
      retryKickoffCalls.push(sessionId);
      return 'retry-scheduled';
    };
  });

  /**
   * An explicitly evaluated, benign preflight.
   *
   * Every fixture here means "a launch with nothing wrong", and that is a
   * POSITIVE verdict the evaluator reached — not the absence of one. Leaving
   * `preflight` out states the opposite (no evidence arrived), which owes
   * recovery.
   */
  const HEALTHY_PREFLIGHT = Object.freeze({
    verdict: 'ok',
    reason: 'nothing was left behind',
    requiresRecovery: false,
    requiresReconciliation: false,
    worktreeDirty: false,
    evaluationFailed: false,
    evaluationMissing: false
  });

  /**
   * Create a project and bind a launch sequence to a session of it, without
   * starting a pane.
   * @param {string} name - Project name
   * @param {object} [opts]
   * @param {string} [opts.engine] - Engine id for the session row
   * @param {string} [opts.sessionMode] - 'tmux' (default) or 'webui'
   * @param {object} [opts.config] - Project config to save
   * @param {object} [opts.preflight] - Override the benign default
   * @returns {{project: object, session: object, sequence: object}}
   */
  function bindSequence(name, opts = {}) {
    const dir = path.join(projectsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    const project = store.projects.create({ name, path: dir, engine: 'claude' });
    if (opts.config) store.projectConfig.save(dir, opts.config);
    const engine = store.engines.get('claude');
    const launchId = launchSequence.mintLaunchId();
    const rendered = sessions.renderLaunchSteps(project, engine, {});
    const snapshot = launchSequence.buildSnapshot({
      launchId,
      project,
      engineProfile: engine,
      applicability: { applicable: true, reason: null },
      rendered,
      rules: [],
      // These sequences intend a HEALTHY launch, so they must supply an explicit
      // successfully-evaluated preflight. Omitting it is missing evidence, which
      // owes recovery — the task step would be withheld and this fixture would be
      // testing the recovery gate rather than the monitor. A healthy launch is
      // stated, never inherited from a default.
      preflight: opts.preflight || HEALTHY_PREFLIGHT
    });
    // #1825 B3: a launch that selected its native startup channel.
    if (opts.startupDelivery) snapshot.startupDelivery = opts.startupDelivery;
    const session = store.sessions.start({
      projectId: project.id,
      engineId: opts.engine || 'claude',
      tmuxSession: opts.sessionMode === 'webui' ? null : `tc-${name}`,
      sessionMode: opts.sessionMode || undefined,
      launchSequence: snapshot
    });
    return { project, session, sequence: store.launchSequences.getBySession(session.id) };
  }

  /**
   * What this tick typed into one session's pane. Scoped by session on purpose:
   * `tick` judges every unready sequence of every live session, so a test that
   * counted the whole list would be counting the other tests' projects.
   * @param {number} sessionId - The session to look at
   * @returns {object[]} The injections addressed to it
   */
  function injectedFor(sessionId) {
    return injected.filter((i) => i.options && i.options.sessionId === sessionId);
  }

  /**
   * The verdict a tick returns for one sequence.
   * @param {object} sequence - The sequence
   * @param {number} elapsedMs - How long after its creation the tick runs
   * @returns {Promise<string>}
   */
  async function verdictFor(sequence, elapsedMs) {
    const created = sessions._parseSqliteUtcMs(store.launchSequences.getByLaunchId(sequence.launchId).createdAt);
    return (await launchUnready.tick(created + elapsedMs))[sequence.id];
  }

  it('does nothing while the launch is still inside its window', async () => {
    const { session, sequence } = bindSequence('unready-inside');
    assert.equal(await verdictFor(sequence, 5 * MINUTE), 'within-window');
    const row = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.equal(row.unreadyAt, null);
    assert.equal(row.nudgeCount, 0);
    assert.deepEqual(injectedFor(session.id), []);
  });

  it('stamps the window and nudges once, in that session\'s own pane', async () => {
    const { project, session, sequence } = bindSequence('unready-nudged');
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'nudged');
    const row = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.ok(row.unreadyAt);
    assert.equal(row.nudgeCount, 1);
    assert.ok(row.lastNudgedAt);
    const mine = injectedFor(session.id);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].projectName, project.name,
      'addressed to the session it judged, never to whatever session is active now');
    assert.ok(!mine[0].command.includes('\n'), 'one line: sendKeys sends a single Enter');

    // The budget is one. A later tick says so and types nothing.
    injected = [];
    assert.equal(await verdictFor(sequence, 30 * MINUTE), 'already-nudged');
    assert.deepEqual(injectedFor(session.id), []);
    assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 1);
  });

  // #1937, end to end: the row the monitor reads carries the frozen recovery
  // fields, so a launch parked at the withheld task step gets the gate's line.
  it('nudges a launch the operator is holding with the gate, never with a READY it would refuse', async () => {
    const { session, sequence } = bindSequence('unready-recovery', {
      preflight: { ...HEALTHY_PREFLIGHT, verdict: 'crash-recovery', reason: 'the last session was killed', requiresRecovery: true }
    });
    for (let i = 0; i < 3; i++) store.launchSequences.ackStep(sequence.id, sequence.revision, i);
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'nudged');
    const [nudge] = injectedFor(session.id);
    assert.ok(!nudge.command.includes('\n'));
    assert.match(nudge.command, /is waiting: its preflight asked for recovery/);
    assert.ok(nudge.command.endsWith(launchSequence.operatorHeldHintFor(sequence).text),
      'the monitor asks the gate for its sentence and types that, not one of its own');
    assert.doesNotMatch(nudge.command, /Launch readiness/,
      'this process cannot ask the login gate, so the line must not promise a clear from the panel');
    assert.doesNotMatch(nudge.command, /tc start ready|tc start next/);
  });

  it('nudges a cleared recovery the ordinary way, because the gate no longer withholds', async () => {
    const { session, sequence } = bindSequence('unready-recovery-cleared', {
      preflight: { ...HEALTHY_PREFLIGHT, verdict: 'crash-recovery', reason: 'the last session was killed', requiresRecovery: true }
    });
    for (let i = 0; i < 3; i++) store.launchSequences.ackStep(sequence.id, sequence.revision, i);
    store.launchSequences.clearRecoveryAsOperator(sequence.id, {
      sessionId: sequence.sessionId, recoveryRevision: sequence.recoveryRevision, clearance: 'operator-verified', clearedBy: 'op'
    });
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'nudged');
    const [nudge] = injectedFor(session.id);
    assert.doesNotMatch(nudge.command, /is waiting: its preflight asked for recovery/);
    assert.match(nudge.command, /tc start next/);
  });

  it('stamps the window but never types into a launch that selected native startup control (#1825 F2)', async () => {
    const { session, sequence } = bindSequence('unready-native', { startupDelivery: 'native' });
    // (#3581) `tick` awaits only what it types, and types nothing here:
    // `_judge`'s native branch calls the STUBBED `retryKickoff` above,
    // never the real lib/launch-bootstrap.js function (which would arm a
    // real setTimeout-driven retry against the real store). The stub
    // fully replaces the real one; there is no real chain left to escape.
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'native-startup');
    assert.deepEqual(retryKickoffCalls, [session.id], 'the native branch calls the retry-kickoff seam, not a real background chain');
    const row = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.ok(row.unreadyAt, 'the observation is still recorded');
    assert.equal(row.nudgeCount, 0);
    assert.deepEqual(injectedFor(session.id), [], 'the nudge is a keystroke fallback and the native pane gets none');
    // And not on the next tick either: the answer is the launch's, not the tick's.
    assert.equal(await verdictFor(sequence, 30 * MINUTE), 'native-startup');
    assert.deepEqual(retryKickoffCalls, [session.id, session.id], 'recovery is attempted again on a later tick, still through the stub only');
    assert.deepEqual(injectedFor(session.id), []);
  });

  it('stamps the window even when the pane can never be nudged', async () => {
    // The observation must not depend on a typeable pane: a session whose pane
    // cannot be typed into is exactly the one the operator needs to see.
    const { session, sequence } = bindSequence('unready-webui', { sessionMode: 'webui' });
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'no-pane');
    assert.ok(store.launchSequences.getByLaunchId(sequence.launchId).unreadyAt);
    assert.deepEqual(injectedFor(session.id), []);
  });

  it('holds the nudge while the pane is working or holds unsent input', async () => {
    const { session, sequence } = bindSequence('unready-busy');
    launchUnready._internal.assessIdle = () => ({ idle: false, reason: 'composer-has-input', digest: 'd', idleTicks: 0 });
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'pane-busy');
    assert.ok(store.launchSequences.getByLaunchId(sequence.launchId).unreadyAt, 'the window is still recorded');
    assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 0);
    assert.deepEqual(injectedFor(session.id), []);

    // The next tick tries again, and this one lands.
    launchUnready._internal.assessIdle = () => ({ idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 2 });
    assert.equal(await verdictFor(sequence, 12 * MINUTE), 'nudged');
    assert.equal(injectedFor(session.id).length, 1);
  });

  it('counts a nudge only when the pane actually took it', async () => {
    const { sequence } = bindSequence('unready-inject-failed');
    launchUnready._internal.inject = () => ({ ok: false, error: 'tmux session not found' });
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'inject-failed');
    assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 0,
      'a failed paste told the session nothing, so nothing is counted');
  });

  it('a held lane is reported as control-held, never as an inject failure, and nothing is counted (#1861)', async () => {
    const { sequence } = bindSequence('unready-control-held');
    launchUnready._internal.inject = () => ({
      ok: false, error: 'CONTROL_HELD: held', controlRefusal: { status: 423, code: 'CONTROL_HELD', message: 'held', details: {} }
    });
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'control-held');
    assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 0);
  });

  it('refuses to type into an engine with no probed pane signature', async () => {
    const { session, sequence } = bindSequence('unready-unprofiled');
    launchUnready._internal.wakeProfiles = () => ({});
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'unprofiled-engine');
    assert.deepEqual(injectedFor(session.id), []);
  });

  it('survives a pane that cannot be read, and retries next tick', async () => {
    const { sequence } = bindSequence('unready-capture-failed');
    launchUnready._internal.capturePane = () => { throw new Error('pane vanished'); };
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'pane-capture-failed');
    assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 0);
  });

  it('keeps the moment a repeated verdict first held, and only moves it when the verdict changes (#1596)', async () => {
    const { sequence } = bindSequence('unready-verdict-onset');
    store.launchSequences.recordUnreadyVerdict(sequence.id, 'already-nudged');
    const first = store.launchSequences.getByLaunchId(sequence.launchId).lastUnreadyVerdictAt;
    assert.ok(first);

    // Past the second boundary `datetime('now')` stamps with, so an unfixed
    // "always re-stamp" write would visibly move the timestamp here.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    store.launchSequences.recordUnreadyVerdict(sequence.id, 'already-nudged');
    const repeated = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.equal(repeated.lastUnreadyVerdict, 'already-nudged');
    assert.equal(repeated.lastUnreadyVerdictAt, first, 'an unchanged verdict keeps its onset timestamp');

    store.launchSequences.recordUnreadyVerdict(sequence.id, 'nudged');
    const changed = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.equal(changed.lastUnreadyVerdict, 'nudged');
    assert.notEqual(changed.lastUnreadyVerdictAt, first, 'a changed verdict is re-stamped to when it changed');
  });

  it('honours each project\'s own window', async () => {
    const { sequence } = bindSequence('unready-short-window', {
      config: { launchSequence: { unreadyWindowMinutes: 2 } }
    });
    assert.equal(await verdictFor(sequence, 1 * MINUTE), 'within-window');
    assert.equal(await verdictFor(sequence, 3 * MINUTE), 'nudged');
  });

  it('stops watching a sequence once it attests', async () => {
    const { sequence } = bindSequence('unready-attested');
    const id = { launchId: sequence.launchId, projectId: sequence.projectId };
    for (let i = 0; i < store.LAUNCH_STEP_IDS.length; i++) {
      let body = launchSequence.next(id).body;
      while (!body.ack) body = launchSequence.next({ ...id, page: body.page.index + 1 }).body;
      launchSequence.next({ ...id, ack: { step: body.step.id, revision: body.revision, digest: body.ack.digest } });
    }
    const current = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.equal(launchSequence.ready({
      ...id,
      artifact: {
        schema: 'tc.ready/1',
        preflightVerdict: current.preflight.verdict,
        proposedFirstAction: 'confirm the next chunk with the operator'
      }
    }).status, 200);
    assert.equal(await verdictFor(sequence, 60 * MINUTE), undefined, 'an attested launch is not judged at all');
  });

  // #1596: the tick's verdict is durable, not just the in-memory map `tick`
  // returns to its caller — a dashboard reading the store between ticks must
  // see the same answer the last tick reached.
  it('persists each tick\'s verdict on the sequence row, and overwrites it next tick', async () => {
    const { sequence } = bindSequence('unready-verdict-persisted');
    assert.equal(await verdictFor(sequence, 5 * MINUTE), 'within-window');
    let row = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.equal(row.lastUnreadyVerdict, 'within-window');
    assert.ok(row.lastUnreadyVerdictAt, 'the tick stamped when it reached this verdict');

    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'nudged');
    row = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.equal(row.lastUnreadyVerdict, 'nudged', 'the later tick\'s verdict replaces the earlier one');

    assert.equal(await verdictFor(sequence, 30 * MINUTE), 'already-nudged');
    row = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.equal(row.lastUnreadyVerdict, 'already-nudged');
  });

  // The kickoff is refused or never typed, nothing has run a first turn, and so
  // no record says which model the engine runs. Only a launch's own send may
  // pass that hold, and this nudge is the last one a launch has.
  describe('a launch whose model was not observed yet (#4144)', () => {
    const OPUS = 'claude-opus-5-5';
    const SEAMS = ['hasSession', 'capturePane', 'sendKeys', 'probeSessionAsync', 'readPaneAsync', 'sendKeysAsync'];
    const realTmux = Object.fromEntries(SEAMS.map((fn) => [fn, tmux[fn]]));
    const realRecheck = profileReconciler.recheckUnobservedModel;
    let typed;
    let asked;
    let screen;
    let recordShows;

    beforeEach(() => {
      typed = [];
      asked = [];
      screen = COMPOSER;
      recordShows = null;
      require('./helpers/background-tmux').throughStandIns();
      tmux.hasSession = () => true;
      tmux.capturePane = () => served(screen);
      tmux.sendKeys = (name, text) => { typed.push({ name, text }); };
      profileReconciler.recheckUnobservedModel = () => ({ ok: false, observed: recordShows });
      // The real way in, with every check a line for a session meets there.
      launchUnready._internal.inject = (name, line, options) => {
        asked.push([options.sessionId, options.launchSend === true ? 'launch' : 'ordinary']);
        return realSeams.inject(name, line, options);
      };
    });

    afterEach(() => {
      Object.assign(tmux, realTmux);
      profileReconciler.recheckUnobservedModel = realRecheck;
    });

    /**
     * How the nudge was sent to one session; a tick judges the other tests' sessions too.
     * @param {{id: number}} session - The session
     * @returns {string[]} 'ordinary' or 'launch' per attempt
     */
    const askedFor = (session) => asked.filter(([id]) => id === session.id).map(([, as]) => as);

    /**
     * A launch that asked for a model and whose verification ended without a yes.
     * @param {string} name - Project name
     * @param {{engine: string, model: string}|null} observed - What the verification saw the engine run
     * @returns {{project: object, session: object, sequence: object}} From `bindSequence`
     */
    function held(name, observed) {
      const launch = bindSequence(name);
      store.activity.log({
        projectId: launch.project.id, sessionId: launch.session.id, eventType: 'session.model-launch-verified',
        detail: { model: OPUS, effort: null, engine: 'claude', ok: false, state: 'hold', observed }
      });
      assert.equal(sessions.injectCommand(launch.project.name, 'work', { sessionId: launch.session.id }).code, 'MODEL_ADMISSION_HELD',
        'precondition: an ordinary line is held');
      return launch;
    }

    it('gets the nudge, which is its first turn, and the passage is on record', async () => {
      const { session, sequence } = held('unready-unobserved', null);
      assert.equal(await verdictFor(sequence, 11 * MINUTE), 'nudged');
      assert.deepEqual(typed.map((t) => t.name), [session.tmuxSession]);
      assert.match(typed[0].text, /^\[TangleClaw\] Your launch context is not acknowledged/);
      const passed = store.activity.query({ sessionId: session.id, eventType: 'session.model-admission-launch-first-turn' });
      assert.equal(passed.length, 1);
      assert.equal(sessions.injectCommand('unready-unobserved', 'work', { sessionId: session.id }).code, 'MODEL_ADMISSION_HELD',
        'and other lines stay held until the model is seen');
      assert.deepEqual(askedFor(session), ['ordinary', 'launch'], 'it is a launch send only because the ordinary one was held');
      assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 1);
    });

    it('gets no nudge when it began to read between the two asks', async () => {
      const { session, sequence } = held('unready-moved-on', null);
      const { inject } = launchUnready._internal;
      launchUnready._internal.inject = async (name, line, options) => {
        const answer = await inject(name, line, options);
        if (options.sessionId === session.id && !options.launchSend) store.launchSequences.recordNudge(sequence.id);
        return answer;
      };
      assert.equal(await verdictFor(sequence, 11 * MINUTE), 'pane-busy');
      assert.deepEqual([typed, askedFor(session)], [[], ['ordinary', 'launch']]);
    });

    for (const [what, model] of [['another model', 'claude-sonnet-5'], ['the model it asked for, by a verification that still said no', OPUS]]) {
      it(`gets no nudge once the launch was seen running ${what}`, async () => {
        const { sequence } = held(`unready-observed-${model}`, { engine: 'claude', model });
        assert.equal(await verdictFor(sequence, 11 * MINUTE), 'inject-failed');
        assert.deepEqual(typed, []);
        assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 0);
      });
    }

    it('gets no nudge when the engine\'s own record shows another model by now', async () => {
      const { sequence } = held('unready-observed-late', null);
      recordShows = { engine: 'claude', model: 'claude-sonnet-5' };
      const realNow = Date.now;
      Date.now = () => realNow() + MINUTE; // past the pause between two reads of that record
      try {
        assert.equal(await verdictFor(sequence, 11 * MINUTE), 'inject-failed');
      } finally {
        Date.now = realNow;
      }
      assert.deepEqual(typed, []);
    });

    it('gets no nudge while a startup dialog is up', async () => {
      const { session, sequence } = held('unready-dialog', null);
      screen = TRUST_DIALOG;
      assert.equal(await verdictFor(sequence, 11 * MINUTE), 'inject-failed');
      assert.deepEqual(typed, []);
      assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 0);
      assert.deepEqual(askedFor(session), ['ordinary'], 'a refusal that is not the hold is not asked again');
    });

    // An ordinary send clears such text away, and the idle gate lets it through for that reason. A
    // launch's own send is refused at any input line that is not empty, so it must not be the first try.
    describe('a session without a hold whose input line holds text nobody typed', () => {
      const HOLDS = {
        'the terminal\'s own reply': '[?1;2c',
        'a switchboard line that lost its Enter': wakeTransports.withNonce(
          medusaWake._nudgeLineFor('/api/sessions/proj-a/medusa', 1, 'http://localhost:3102'), 'a1b2c3d4e5f6')
      };

      /**
       * A Claude pane at rest whose input line holds this text, wrapped as Claude Code wraps it.
       * @param {string} text - What the input line holds
       * @returns {string[]} The rows, with the cursor stated for them
       */
      function holding(text) {
        const rows = text.match(/.{1,60}/g).map((part, i) => `${i ? '  ' : '❯\u00a0'}${part}`);
        const line = rows[rows.length - 1];
        return at([...COMPOSER.slice(0, 5), ...rows, ...COMPOSER.slice(6)], { visible: true, x: line.length, y: 4 + rows.length, line });
      }

      for (const [what, text] of Object.entries(HOLDS)) {
        it(`${what}: gets the nudge, once`, async () => {
          const { project, session, sequence } = bindSequence(`unready-holds-${text.length}`);
          screen = holding(text);
          Object.assign(launchUnready._internal, {
            wakeProfiles: () => ({ claude: WAKE }), assessIdle: realSeams.assessIdle,
            capturePane: () => served(screen), cursorInfo: () => cursorOf(screen)
          });
          assert.match(sessions.injectCommand(project.name, 'work', { sessionId: session.id, launchSend: true }).error, /empty input line/,
            'precondition: a launch send is refused here');
          assert.equal(await verdictFor(sequence, 11 * MINUTE), 'pane-busy', 'one look is not yet rest');
          assert.equal(await verdictFor(sequence, 11 * MINUTE), 'nudged');
          assert.equal(await verdictFor(sequence, 12 * MINUTE), 'already-nudged');
          assert.equal(typed.filter((t) => t.name === session.tmuxSession).length, 1);
          assert.deepEqual(askedFor(session), ['ordinary']);
          assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 1);
        });
      }
    });
  });

  describe('the verdict vocabulary', () => {
    it('explains every code the monitor can return, and returns every code it explains', () => {
      // Derived from the source, not from a list written here: a new branch
      // returning a code nobody documented, or a documented code no branch can
      // produce, is exactly the drift this asserts against — the second is how
      // a guard that cannot fire reads as a state that can.
      const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'launch-unready.js'), 'utf8');
      const returned = new Set();
      for (const m of src.matchAll(/return '([a-z-]+)';/g)) returned.add(m[1]);
      // The catch-all in `tick` names an existing code rather than a new one.
      for (const m of src.matchAll(/verdicts\[sequence\.id\] = '([a-z-]+)'/g)) returned.add(m[1]);
      assert.deepEqual([...returned].sort(), Object.keys(launchUnready.VERDICT_MEANINGS).sort());
      for (const [code, meaning] of Object.entries(launchUnready.VERDICT_MEANINGS)) {
        assert.ok(meaning.length > 10, `${code} owes a reader a sentence`);
      }
    });
  });

  describe('the nudge line', () => {
    it('is one line of TangleClaw bytes that names both commands and claims no authority', () => {
      const line = launchUnready.nudgeLine({ cursor: 1 }, 4);
      assert.ok(!line.includes('\n'));
      assert.match(line, /1 of 4 step/);
      assert.match(line, /tc start next/);
      assert.match(line, /tc start ready/);
      assert.match(line, /authorizes nothing/);
      assert.match(line, /say so rather than working from context you never received/);
    });

    // #1599: the cursor-at-the-end case had no test, so the line could
    // contradict its own number ("not acknowledged: 4 of 4") and send a session
    // back to re-read steps it had already acknowledged.
    it('does not claim the steps are unacknowledged when only the attestation is missing', () => {
      const line = launchUnready.nudgeLine({ cursor: 4 }, 4);
      assert.ok(!line.includes('\n'));
      assert.doesNotMatch(line, /not acknowledged/,
        'every step IS acknowledged; only the attestation is outstanding');
      assert.doesNotMatch(line, /tc start next/,
        'there is nothing left to read, so it must not send the session back');
      assert.match(line, /Every step of your launch context is acknowledged \(4 of 4\)/);
      assert.match(line, /tc start ready/);
      assert.match(line, /authorizes nothing/);
    });

    it('still asks for the remaining steps when some are genuinely outstanding', () => {
      const line = launchUnready.nudgeLine({ cursor: 0 }, 4);
      assert.match(line, /not acknowledged: 0 of 4 step/);
      assert.match(line, /tc start next/);
    });

    // #1937: behind the operator-mode recovery gate the task step is withheld
    // and READY is refused, so a nudge asking for either can never be
    // satisfied. The line names the gate and the one person who can open it.
    it('names the recovery gate, not a READY it would refuse, when the operator holds the task step', () => {
      const line = launchUnready.nudgeLine({ cursor: 3 }, 4, { taskWithheld: true });
      assert.ok(!line.includes('\n'));
      assert.doesNotMatch(line, /tc start ready/, 'READY is refused until the operator clears recovery');
      assert.doesNotMatch(line, /tc start next/, 'the step it would pull is withheld');
      assert.match(line, /withheld/);
      assert.match(line, /Tell the operator; nothing you can run opens it\.$/);
      assert.doesNotMatch(line, /Launch readiness/, 'with no sentence from the gate it does not promise a way through');
      assert.doesNotMatch(line, /advisory|recoveryMode/, 'the line describes the gate; it does not advertise another mode');
    });

    it('carries the gate\'s own sentence when it is given one, whole and on one line', () => {
      const heldHint = 'This project is pinned to operator-cleared recovery by the operator. Ask the operator to sign in '
        + 'and clear it from this project\'s Launch readiness panel.';
      const line = launchUnready.nudgeLine({ cursor: 3 }, 4, { taskWithheld: true, heldHint });
      assert.ok(!line.includes('\n'));
      assert.ok(line.endsWith(heldHint));
      assert.doesNotMatch(line, /nothing you can run opens it/, 'the fallback sentence is not added to a real one');
      assert.doesNotMatch(launchUnready.nudgeLine({ cursor: 3 }, 4, { taskWithheld: false, heldHint }), /pinned/,
        'and a launch that is not withheld never carries it');
    });

    it('keeps the ordinary shapes whenever the gate is not withholding the task step', () => {
      // Whether it is withheld is the gate's decision (`taskStepWithheld`); the
      // end-to-end test below proves the monitor asks it.
      const served = launchUnready.nudgeLine({ cursor: 3 }, 4, { taskWithheld: false });
      assert.match(served, /tc start next/);
      assert.match(launchUnready.nudgeLine({ cursor: 3 }, 4), /tc start next/, 'not withheld unless told so');
      const early = launchUnready.nudgeLine({ cursor: 1 }, 4, { taskWithheld: false });
      assert.match(early, /not acknowledged: 1 of 4 step/);
    });
  });

  describe('the monitor\'s lifecycle', () => {
    it('starts once and stops cleanly', () => {
      launchUnready._internal.listUnready = () => [];
      launchUnready.start({ intervalMs: 50 });
      launchUnready.start({ intervalMs: 50 });
      launchUnready.stop();
      launchUnready.stop();
      assert.equal(launchUnready.DEFAULT_INTERVAL_MS, 15_000);
    });

    it('never nudges more often than the window it reads', () => {
      // The cadence has to be shorter than the shortest configurable window, or
      // the monitor could not observe the streak it needs before nudging.
      assert.ok(launchUnready.DEFAULT_INTERVAL_MS < projectConfig.UNREADY_WINDOW_MIN_MINUTES * MINUTE);
    });
  });
});

/*
 * The shared pane-writer behind `launch-unready.js` and `launch-kickoff.js`
 * (#1669).
 *
 * This module owns no state machine of its own, so its tests are plain
 * function tests: given these seams, does it capture, assess, inject and log
 * the way both callers' own test suites prove they rely on.
 */
describe('launch-pane-writer (#1669)', () => {
  describe('assessPaneIdle', () => {
    it('captures the pane and assesses it idle', () => {
      const verdict = paneWriter.assessPaneIdle('tc-session', {
        capturePane: () => ({ lines: ['> '] }),
        cursorInfo: () => ({ row: 0, col: 2 }),
        assessIdle: ({ lines, profile, cursor, prevDigest, idleTicks }) => {
          assert.deepEqual(lines, ['> ']);
          assert.equal(profile, 'a-profile');
          assert.deepEqual(cursor, { row: 0, col: 2 });
          assert.equal(prevDigest, 'd0');
          assert.equal(idleTicks, 2);
          return { idle: true, reason: 'at-prompt', digest: 'd1', idleTicks: 3 };
        },
        profile: 'a-profile',
        lineCount: 15,
        prevDigest: 'd0',
        idleTicks: 2
      });
      assert.deepEqual(verdict, { idle: true, reason: 'at-prompt', digest: 'd1', idleTicks: 3 });
    });

    it('defaults idleTicks to 0 when the caller has no prior observation', () => {
      let seen;
      paneWriter.assessPaneIdle('tc-session', {
        capturePane: () => ({ lines: [] }),
        cursorInfo: () => null,
        assessIdle: (opts) => { seen = opts; return { idle: false, reason: 'x', digest: 'd', idleTicks: 0 }; },
        profile: 'p',
        lineCount: 15
      });
      assert.equal(seen.idleTicks, 0);
    });

    it('treats an empty capture as no lines, not a throw', () => {
      let seen;
      paneWriter.assessPaneIdle('tc-session', {
        capturePane: () => null,
        cursorInfo: () => null,
        assessIdle: (opts) => { seen = opts; return { idle: false, reason: 'x', digest: 'd', idleTicks: 0 }; },
        profile: 'p',
        lineCount: 15
      });
      assert.deepEqual(seen.lines, []);
    });

    it('falls back to a null cursor, best-effort, when the cursor probe throws', () => {
      let seen;
      let caught;
      const verdict = paneWriter.assessPaneIdle('tc-session', {
        capturePane: () => ({ lines: ['> '] }),
        cursorInfo: () => { throw new Error('cursor unavailable'); },
        assessIdle: (opts) => { seen = opts; return { idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 1 }; },
        profile: 'p',
        lineCount: 15,
        onCursorError: (err) => { caught = err; }
      });
      assert.equal(seen.cursor, null);
      assert.equal(verdict.idle, true);
      assert.equal(caught.message, 'cursor unavailable');
    });

    it('never calls onCursorError when no cursor probe fails', () => {
      let called = false;
      paneWriter.assessPaneIdle('tc-session', {
        capturePane: () => ({ lines: ['> '] }),
        cursorInfo: () => ({ row: 0, col: 0 }),
        assessIdle: () => ({ idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 1 }),
        profile: 'p',
        lineCount: 15,
        onCursorError: () => { called = true; }
      });
      assert.equal(called, false);
    });

    it('does not require onCursorError: a cursor failure with none given is silently best-effort', () => {
      assert.doesNotThrow(() => paneWriter.assessPaneIdle('tc-session', {
        capturePane: () => ({ lines: ['> '] }),
        cursorInfo: () => { throw new Error('boom'); },
        assessIdle: () => ({ idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 1 }),
        profile: 'p',
        lineCount: 15
      }));
    });

    it('propagates a pane-capture failure to the caller rather than swallowing it', () => {
      assert.throws(() => paneWriter.assessPaneIdle('tc-session', {
        capturePane: () => { throw new Error('pane vanished'); },
        cursorInfo: () => null,
        assessIdle: () => { throw new Error('must not be reached'); },
        profile: 'p',
        lineCount: 15
      }), /pane vanished/);
    });
  });

  describe('injectLine', () => {
    it('classifies a successful send as sent', async () => {
      const { code, sent } = await paneWriter.injectLine(
        () => ({ ok: true, error: null }), 'proj', 'one line', { sessionId: 1 }
      );
      assert.equal(code, 'sent');
      assert.equal(sent.ok, true);
    });

    it('classifies a control refusal as control-held, not inject-failed', async () => {
      const refusal = { status: 423, code: 'CONTROL_HELD', message: 'held', details: {} };
      const { code, sent } = await paneWriter.injectLine(
        () => ({ ok: false, error: 'CONTROL_HELD: held', controlRefusal: refusal }), 'proj', 'one line', {}
      );
      assert.equal(code, 'control-held');
      assert.equal(sent.controlRefusal, refusal);
    });

    it('classifies an ordinary failed send as inject-failed', async () => {
      const { code, sent } = await paneWriter.injectLine(
        () => ({ ok: false, error: 'tmux session not found' }), 'proj', 'one line', {}
      );
      assert.equal(code, 'inject-failed');
      assert.equal(sent.error, 'tmux session not found');
    });

    it('says that another send had the pane, and that the line no longer holds, apart from a failed send', async () => {
      const refusedWith = (sent) => paneWriter.injectLine(async () => ({ ok: false, error: 'no', ...sent }), 'proj', 'one line', {});
      assert.equal((await refusedWith({ code: 'PANE_TAKEN' })).code, 'pane-taken');
      assert.equal((await refusedWith({ moot: true })).code, 'moot');
      assert.equal((await refusedWith({ code: 'MODEL_ADMISSION_HELD' })).code, 'inject-failed');
    });

    it('passes the project name, line and options through unchanged', async () => {
      let seen;
      await paneWriter.injectLine((projectName, line, options) => {
        seen = { projectName, line, options };
        return { ok: true, error: null };
      }, 'my-project', 'the line', { sessionId: 7, launchSend: true });
      assert.deepEqual(seen, { projectName: 'my-project', line: 'the line', options: { sessionId: 7, launchSend: true } });
    });
  });

  describe('logActivityBestEffort', () => {
    it('logs the entry and nothing else on success', () => {
      const logged = [];
      let warned = false;
      paneWriter.logActivityBestEffort(
        (entry) => logged.push(entry), { warn: () => { warned = true; } },
        'should not be logged', { eventType: 'launch.nudged', detail: {} }
      );
      assert.deepEqual(logged, [{ eventType: 'launch.nudged', detail: {} }]);
      assert.equal(warned, false);
    });

    it('swallows a logging failure and warns with the entry\'s eventType and the error', () => {
      let warning;
      paneWriter.logActivityBestEffort(
        () => { throw new Error('disk full'); },
        { warn: (message, context) => { warning = { message, context }; } },
        'caller-module: failed to log an activity entry',
        { eventType: 'launch.kickoff', detail: { observed: 'sent' } }
      );
      assert.equal(warning.message, 'caller-module: failed to log an activity entry');
      assert.equal(warning.context.eventType, 'launch.kickoff');
      assert.equal(warning.context.error, 'disk full');
    });

    it('never throws, whatever the activity log does', () => {
      assert.doesNotThrow(() => paneWriter.logActivityBestEffort(
        () => { throw new Error('boom'); }, { warn: () => {} }, 'msg', { eventType: 'x' }
      ));
    });
  });
});
