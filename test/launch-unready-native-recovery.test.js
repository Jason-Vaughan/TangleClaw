'use strict';

/**
 * Native startup-control recovery (#3581, Car v6.8.7 Phase 1).
 *
 * `lib/launch-unready.js` used to skip EVERY native-delivery launch outright
 * (#1825 F2): the window was stamped, but nothing toward recovery ever
 * happened, and the launch panel's Fire was the human's only recourse. This
 * file covers the replacement: a native sequence's own recovery now goes
 * exclusively through `lib/launch-bootstrap.js#retryKickoff`, never this
 * module's idle/profile/`injectLine` nudge chain -- and that legacy chain
 * keeps its exact existing behavior for a legacy-delivery launch, confirmed
 * by running (not just reading) its own untouched coverage alongside this.
 *
 * The store half is real, matching this module's own existing test
 * convention; `retryKickoff` itself (a DIFFERENT module's concern, already
 * covered in depth by `test/launch-bootstrap-pane-retry.test.js`) is
 * stubbed here, and `capturePane`/`inject` are stubbed to FAIL the test if
 * a native sequence's recovery ever reaches them.
 */

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const launchUnready = require('../lib/launch-unready');
const launchSequence = require('../lib/launch-sequence');

const MINUTE = 60_000;

describe('native startup-control recovery (#3581)', () => {
  let tmpDir;
  let projectsDir;
  let sessions;
  let realSeams;
  let retryKickoffCalls;
  let retryKickoffReturns;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-unready-native-'));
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
    retryKickoffCalls = [];
    retryKickoffReturns = 'retry-scheduled';
    launchUnready._internal.retryKickoff = (sessionId) => {
      retryKickoffCalls.push(sessionId);
      return typeof retryKickoffReturns === 'function' ? retryKickoffReturns(sessionId) : retryKickoffReturns;
    };
    // A native sequence's recovery must never reach either of these --
    // failing loudly rather than silently passing is the point.
    launchUnready._internal.capturePane = () => { throw new Error('native recovery must never call capturePane'); };
    launchUnready._internal.inject = () => { throw new Error('native recovery must never call injectLine/inject'); };
    launchUnready._internal.cursorInfo = () => null;
    launchUnready._internal.assessIdle = () => { throw new Error('native recovery must never call assessIdle'); };
    launchUnready._internal.wakeProfiles = () => ({ claude: { busyMarker: 'esc to interrupt', promptRe: /^> / } });
  });

  const HEALTHY_PREFLIGHT = Object.freeze({
    verdict: 'ok', reason: 'nothing was left behind', requiresRecovery: false,
    requiresReconciliation: false, worktreeDirty: false, evaluationFailed: false, evaluationMissing: false
  });

  /**
   * Create a project and bind a native-delivery launch sequence to a
   * session of it, without starting a pane. Mirrors
   * `test/launch-unready.test.js`'s own `bindSequence` helper exactly
   * (private to that file, so duplicated here rather than touching it).
   * @param {string} name
   * @returns {{project: object, session: object, sequence: object}}
   */
  function bindNativeSequence(name) {
    const dir = path.join(projectsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    const project = store.projects.create({ name, path: dir, engine: 'claude' });
    const engine = store.engines.get('claude');
    const launchId = launchSequence.mintLaunchId();
    const rendered = sessions.renderLaunchSteps(project, engine, {});
    const snapshot = launchSequence.buildSnapshot({
      launchId, project, engineProfile: engine, applicability: { applicable: true, reason: null },
      rendered, rules: [], preflight: HEALTHY_PREFLIGHT
    });
    snapshot.startupDelivery = 'native';
    const session = store.sessions.start({
      projectId: project.id, engineId: 'claude', tmuxSession: `tc-${name}`, launchSequence: snapshot
    });
    return { project, session, sequence: store.launchSequences.getBySession(session.id) };
  }

  /**
   * The verdict a tick returns for one sequence.
   * @param {object} sequence
   * @param {number} elapsedMs
   * @returns {Promise<string>}
   */
  async function verdictFor(sequence, elapsedMs) {
    const created = sessions._parseSqliteUtcMs(store.launchSequences.getByLaunchId(sequence.launchId).createdAt);
    return (await launchUnready.tick(created + elapsedMs))[sequence.id];
  }

  it('calls retryKickoff for a native sequence past its window, returning the pre-existing native-startup verdict regardless of retryKickoff\'s own result', async () => {
    const { session, sequence } = bindNativeSequence('native-recovery-scheduled');
    retryKickoffReturns = 'retry-scheduled';
    // `launch_sequences.last_unready_verdict` has a DB-level CHECK
    // constraint enumerating its exact allowed values (`UNREADY_VERDICTS`
    // in `lib/store/_schema.js`) -- a persisted verdict outside that list
    // would throw at the first write, not merely look wrong, so the
    // returned/persisted code must stay this one pre-existing string no
    // matter what retryKickoff itself reports.
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'native-startup');
    assert.deepEqual(retryKickoffCalls, [session.id]);
    const row = store.launchSequences.getByLaunchId(sequence.launchId);
    assert.ok(row.unreadyAt, 'the observation is still durably stamped');
    assert.equal(row.nudgeCount, 0, 'native delivery never spends the one-nudge budget');
  });

  it('returns native-startup for every retryKickoff result, never a value outside the schema\'s allowed verdict set', async () => {
    const { sequence } = bindNativeSequence('native-recovery-mapping');
    for (const code of ['retry-scheduled', 'retry-in-progress', 'already-fired', 'control-refused', 'session-gone', 'some-future-code-this-monitor-predates']) {
      retryKickoffReturns = code;
      assert.equal(await verdictFor(sequence, 11 * MINUTE), 'native-startup', code);
    }
  });

  it('calls retryKickoff again on a LATER tick -- recovery is retried, not a one-shot nudge', async () => {
    const { session, sequence } = bindNativeSequence('native-recovery-repeated');
    retryKickoffReturns = 'retry-in-progress';
    // `tick()` judges every unready sequence of every live session, not
    // just this test's own -- scoped the same way the sibling file's own
    // `injectedFor(sessionId)` helper scopes injections, for the same
    // reason (a shared store across tests in this file).
    assert.equal(await verdictFor(sequence, 11 * MINUTE), 'native-startup');
    assert.equal(await verdictFor(sequence, 12 * MINUTE), 'native-startup');
    assert.deepEqual(retryKickoffCalls.filter((id) => id === session.id), [session.id, session.id]);
  });

  it('the monitor asks the recovery that looks first, not the retry a person asks for (#4317)', () => {
    const bootstrap = require('../lib/launch-bootstrap');
    const { recoverUnready, retryKickoff } = bootstrap;
    const asked = [];
    bootstrap.recoverUnready = (id) => { asked.push(id); return 'look-scheduled'; };
    bootstrap.retryKickoff = () => { throw new Error('a person\'s retry is not the monitor\'s'); };
    try {
      assert.equal(realSeams.retryKickoff(42), 'look-scheduled');
      assert.deepEqual(asked, [42]);
    } finally {
      Object.assign(bootstrap, { recoverUnready, retryKickoff });
    }
  });

  it('never reaches assessPaneIdle, capturePane, or inject for a native sequence -- confirmed by throwing stubs, not merely by absence of a call list', async () => {
    const { sequence } = bindNativeSequence('native-recovery-no-legacy-chain');
    // If this reaches capturePane/inject/assessIdle, the throwing stub fails
    // the test outright -- a stronger guarantee than asserting an empty list.
    await assert.doesNotReject(verdictFor(sequence, 11 * MINUTE));
  });

  it('a native sequence never spends the one-nudge budget, so nudgeCount cannot gate its recovery', async () => {
    const { session, sequence } = bindNativeSequence('native-recovery-no-nudge-budget');
    retryKickoffReturns = 'retry-scheduled';
    await verdictFor(sequence, 11 * MINUTE);
    assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).nudgeCount, 0);
    // A later tick still calls retryKickoff -- not short-circuited by any
    // nudge-budget check, since that check is scoped to the legacy path.
    retryKickoffCalls = [];
    await verdictFor(sequence, 30 * MINUTE);
    assert.equal(retryKickoffCalls.filter((id) => id === session.id).length, 1);
  });
});
