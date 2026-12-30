'use strict';

/*
 * Non-blocking pane reads in the wake monitor (#2086).
 *
 * The timer-driven tick starts a read for every session holding mail and
 * returns. Each read is judged when it answers, on its own. What must hold:
 *
 *   - a hung pane delays nobody: a later recipient is woken as fast as if the
 *     hung pane were not there, and the tick itself takes no time;
 *   - a read's answer is never acted on blind: the whole gate chain runs again
 *     on the session as it is NOW, so a wrap, a rotation, a replacement, mail
 *     already read or a wake already recorded refuses the nudge;
 *   - a tick that did not get a look at a pane (a read still in flight, a
 *     timeout, a read error, a backoff) is not an observation of it;
 *   - one read per session at a time, and nothing after `stop()`.
 *
 * Time is the synthetic fleet's virtual clock.
 */

const { describe, it, after } = require('node:test');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const { setLevel } = require('../lib/logger');
const { useThrowawayStore } = require('./_engine-store');

setLevel('error');

const _store = useThrowawayStore('medusa-wake-async');
after(() => _store.cleanup());

const wake = require('../lib/medusa-wake');
const matrix = require('./helpers/medusa-wake-matrix');
const { TYPING_PANE } = require('./_wake-fixtures');

/**
 * Install a fleet, run `fn` against it, and always restore the monitor.
 * @template T
 * @param {object[]} fleet - Sessions
 * @param {object} opts - `matrix.install` options
 * @param {(world: object) => Promise<T>} fn - The test body
 * @returns {Promise<T>}
 */
async function withFleet(fleet, opts, fn) {
  const world = matrix.install(fleet, opts);
  try {
    return await fn(world);
  } finally {
    world.restore();
  }
}

/**
 * One async tick, then every read it started answered.
 * @param {object} world - The installed world
 * @returns {Promise<void>}
 */
async function tickAndSettle(world) {
  await matrix.runTicksAsync(world, 1);
  // The Master's read starts a moment after the tick, once tmux has said it runs.
  await matrix.advance(world, world.clockMs + matrix.MASTER_PROBE_MS);
  await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
}

/**
 * One async tick, up to the moment the Master's pane is being read.
 * @param {object} world - The installed world, with no project session
 * @returns {Promise<void>}
 */
async function tickIntoMasterRead(world) {
  await matrix.runTicksAsync(world, 1);
  await matrix.advance(world, world.clockMs + matrix.MASTER_PROBE_MS);
  assert.deepEqual(world.pending.map((r) => r.sessionId), [matrix.MASTER_ID], 'the read of the Master is in flight');
}

/**
 * Nudges typed into one session.
 * @param {object} world - The installed world
 * @param {number} id - Session id
 * @returns {number}
 */
const nudged = (world, id) => world.injected.filter((n) => n.sessionId === id).length;

/**
 * Pane reads started for one session.
 * @param {object} world - The installed world
 * @param {number} id - Session id
 * @returns {number}
 */
const reads = (world, id) => world.paneReads.filter((r) => r.sessionId === id).length;

describe('async pane reads — a hung pane delays nobody (#2086)', () => {
  it('a tick takes no time to speak of, however many panes hang', async () => {
    const fleet = matrix.buildFleet({ size: 30, lead: new Array(10).fill('slow') });
    await withFleet(fleet, {}, async (world) => {
      const ticks = await matrix.runTicksAsync(world, 3);
      for (const [i, t] of ticks.entries()) assert.ok(t.durationMs < 100, `tick ${i + 1} held the thread for ${t.durationMs} ms`);
    });
  });

  for (const hung of [0, 1, 3, 10]) {
    it(`30 sessions with ${hung} hung pane(s) scanned first: the last recipient is woken on its second tick, once`, async () => {
      const cell = await matrix.runCellAsync({ size: 30, lead: new Array(hung).fill('slow') });
      assert.equal(cell.nudgesToEligible, 1);
      assert.equal(cell.nudgesToOthers, 0);
      assert.equal(cell.ticks, wake.IDLE_TICKS_REQUIRED);
      assert.ok(cell.wakeMs < 2 * matrix.INTERVAL_MS + matrix.READ_TIMEOUT_MS, `woken at ${cell.wakeMs} ms`);
    });
  }

  it('a fast pane scanned after a slow one is judged first', async () => {
    const slow = matrix.makeSession(1, 'slow');
    const fast = matrix.makeSession(2, 'idle-mail');
    await withFleet([slow, fast], {}, async (world) => {
      await matrix.runTicksAsync(world, 1);
      await matrix.advance(world, world.clockMs + 1000);
      assert.equal(wake.peerReachability(fast.status.workspaceId).reason, 'pane-at-prompt', 'the fast pane has its verdict');
      assert.equal(world.pending.length, 1, 'while the slow read is still out');
      assert.equal(world.pending[0].sessionId, 1);
    });
  });

  it('every session holding mail is read on the same tick', async () => {
    const fleet = matrix.buildFleet({ size: 30, fillers: ['busy', 'draft'] });
    await withFleet(fleet, {}, async (world) => {
      await matrix.runTicksAsync(world, 1);
      assert.equal(world.paneReads.length, 30);
      assert.equal(new Set(world.paneReads.map((r) => r.at)).size <= 30, true);
      assert.ok(world.paneReads.every((r) => r.at - world.paneReads[0].at < 100), 'all started within the one tick');
    });
  });

  for (const size of matrix.SIZES) {
    it(`${size} session(s): each state gets the verdict the synchronous scan gives it`, async () => {
      const blocking = matrix.runCell({ size });
      const nonBlocking = await matrix.runCellAsync({ size });
      assert.deepEqual(nonBlocking.verdicts, blocking.verdicts);
      assert.equal(nonBlocking.nudgesToEligible, 1);
      assert.equal(nonBlocking.nudgesToOthers, 0);
    });
  }

  for (const engine of ['claude', 'antigravity']) {
    it(`${engine}: a mixed fleet behind hung panes nudges the one eligible recipient and no other`, async () => {
      const cell = await matrix.runCellAsync({ size: 10, engine, lead: ['slow', 'slow'] });
      assert.equal(cell.nudgesToEligible, 1);
      assert.equal(cell.nudgesToOthers, 0);
    });
  }
});

describe('async pane reads — an answer is judged against the session as it is now (#2086)', () => {
  /**
   * A recipient one observation from its nudge, with its second read in flight.
   * @param {(world: object, session: object) => void} change - What happens while tmux is being asked
   * @returns {Promise<{world: object, verdict: string|null, nudges: number}>}
   */
  async function changeDuringRead(change) {
    const session = matrix.makeSession(1, 'idle-mail');
    return withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      assert.equal(nudged(world, 1), 0);
      await matrix.runTicksAsync(world, 1);
      assert.equal(world.pending.length, 1, 'the second read is in flight');
      change(world, session);
      await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
      let verdict = null;
      try { verdict = wake.peerReachability(session.status.workspaceId).reason; } catch { /* the workspace changed */ }
      return { world, verdict, nudges: world.injected.length };
    });
  }

  it('control: with nothing changing, that second read nudges', async () => {
    const r = await changeDuringRead(() => {});
    assert.equal(r.nudges, 1);
  });

  it('a wrap that began during the read refuses the nudge', async () => {
    const r = await changeDuringRead(() => { wake._internal.wrapRunning = () => true; });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'wrap-running');
  });

  it('a rotation that opened during the read refuses the nudge', async () => {
    const r = await changeDuringRead(() => { wake._internal.rotationOpen = () => true; });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'coordinator-rotating');
  });

  it('mail read during the read leaves nothing to nudge about', async () => {
    const r = await changeDuringRead((world, s) => { s.status.unread = 0; });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'no-mail');
  });

  it('a listener that dropped during the read holds the nudge', async () => {
    const r = await changeDuringRead((world, s) => { s.status.state = 'connecting'; });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'listener-connecting');
  });

  it('a wake recorded durably during the read is not repeated', async () => {
    const r = await changeDuringRead((world, s) => { world.attempted.add(s.status.workspaceId); });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'nudged');
  });

  it('a wake opt-in withdrawn during the read refuses the nudge', async () => {
    const r = await changeDuringRead(() => { wake._internal.loadProjectConfig = () => ({ medusaWake: false }); });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'wake-not-opted-in');
  });

  it('a session that ended during the read is not typed into', async () => {
    const r = await changeDuringRead((world, s) => { s.gone = true; });
    assert.equal(r.nudges, 0);
  });

  it('a session whose status left active during the read is not typed into', async () => {
    const r = await changeDuringRead((world, s) => { s.record.status = 'ended'; });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'session-ended');
  });

  it('a session id that now names another pane is not typed into', async () => {
    const r = await changeDuringRead((world, s) => { s.record = { ...s.record, tmuxSession: 'syn-replacement' }; });
    assert.equal(r.nudges, 0);
  });

  it('a session row restarted during the read is not typed into', async () => {
    const r = await changeDuringRead((world, s) => { s.record = { ...s.record, startedAt: '2026-10-04 09:09:09' }; });
    assert.equal(r.nudges, 0);
  });

  it('a session id that now belongs to another project is not typed into', async () => {
    const r = await changeDuringRead((world, s) => { s.record = { ...s.record, projectId: 999 }; });
    assert.equal(r.nudges, 0);
  });

  it('a workspace that changed during the read discards it, and the next nudge needs two fresh observations', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      await matrix.runTicksAsync(world, 1);
      session.status = { ...session.status, workspaceId: 'syn-ws-replacement' };
      await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
      assert.equal(world.injected.length, 0);
      assert.equal(wake.peerReachability('syn-ws-replacement').reason, 'pane-read-stale');
      await tickAndSettle(world);
      assert.equal(world.injected.length, 0, 'one observation after the discarded read is not enough');
      await tickAndSettle(world);
      assert.equal(world.injected.length, 1);
    });
  });

  it('what is judged is the pane as tmux returned it: a draft typed during the read refuses the nudge', async () => {
    const r = await changeDuringRead((world, s) => { s.pane = TYPING_PANE; });
    assert.equal(r.nudges, 0);
    assert.equal(r.verdict, 'pane-no-prompt');
  });
});

describe('async pane reads — a tick that got no look at a pane is not an observation (#2086)', () => {
  it('a read that times out ends the idle streak and backs the pane off; the nudge then needs two fresh observations', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      session.slowReadsLeft = 1;
      await tickAndSettle(world);
      assert.equal(wake.peerReachability(session.status.workspaceId).reason, 'pane-capture-failed');
      await tickAndSettle(world);
      assert.equal(wake.peerReachability(session.status.workspaceId).reason, 'pane-read-backoff');
      assert.equal(reads(world, 1), 2, 'a backed-off pane is not read');
      let ticks = 0;
      while (ticks < 10 && world.injected.length === 0) { await tickAndSettle(world); ticks += 1; }
      assert.equal(world.injected.length, 1);
      // At rest, timed out, then two ordinary reads on consecutive ticks.
      const before = world.paneReads.filter((r) => r.at < world.injected[0].at);
      assert.equal(before.length, 4);
      assert.equal(before[3].at - before[2].at, matrix.INTERVAL_MS);
    });
  });

  it('a read that fails ends the idle streak without a backoff', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      session.failReadsLeft = 1;
      await tickAndSettle(world);
      assert.equal(wake.peerReachability(session.status.workspaceId).reason, 'pane-capture-failed');
      await tickAndSettle(world);
      assert.equal(world.injected.length, 0, 'one observation after the failed read is not enough');
      assert.equal(reads(world, 1), 3, 'and the pane was read again at once: a failed read is not a slow one');
      await tickAndSettle(world);
      assert.equal(world.injected.length, 1);
    });
  });

  it('a slow read that still answers is backed off, and does not count towards the streak', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    session.slowAnswersLeft = 1;
    await withFleet([session], { slowMs: wake.SLOW_PANE_READ_MS }, async (world) => {
      let ticks = 0;
      while (ticks < 12 && world.injected.length === 0) { await tickAndSettle(world); ticks += 1; }
      assert.equal(world.injected.length, 1);
      assert.equal(world.paneReads.filter((r) => r.at < world.injected[0].at).length, 1 + wake.IDLE_TICKS_REQUIRED);
    });
  });

  it('a slow answer as the second observation types nothing: its capture is seconds old', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    // The second read answers after the slow line and before the timeout, with the pane at rest.
    session.readDelays = [100, wake.SLOW_PANE_READ_MS + 200];
    assert.ok(wake.SLOW_PANE_READ_MS + 200 < matrix.READ_TIMEOUT_MS);
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      await tickAndSettle(world);
      assert.equal(world.injected.length, 0, 'the at-rest pane was not typed into from a slow capture');
      assert.equal(wake.peerReachability(session.status.workspaceId).reason, 'pane-read-backoff');
      let ticks = 0;
      while (ticks < 10 && world.injected.length === 0) { await tickAndSettle(world); ticks += 1; }
      assert.equal(world.injected.length, 1);
      const before = world.paneReads.filter((r) => r.at < world.injected[0].at);
      assert.equal(before.length, 4, 'at rest, the slow answer, then two fresh ones');
      assert.equal(before[3].at - before[2].at, matrix.INTERVAL_MS);
    });
  });

  it('a tick that finds the last read still in flight starts no second read and ends the streak', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      // The second read is held back past the next tick.
      await matrix.runTicksAsync(world, 1);
      world.pending[0].at += 2 * matrix.INTERVAL_MS;
      wake._internal.tick({ async: true });
      assert.equal(reads(world, 1), 2, 'no overlapping read');
      await matrix.advance(world, world.clockMs + 3 * matrix.INTERVAL_MS);
      assert.equal(world.injected.length, 0, 'the late answer is not the second observation');
      // A read that outlived a tick was slow, so the pane is backed off as well.
      await tickAndSettle(world);
      assert.equal(wake.peerReachability(session.status.workspaceId).reason, 'pane-read-backoff');
      let ticks = 0;
      while (ticks < 10 && world.injected.length === 0) { await tickAndSettle(world); ticks += 1; }
      assert.equal(world.injected.length, 1);
      const before = world.paneReads.filter((r) => r.at < world.injected[0].at);
      assert.equal(before.length, 4, 'at rest, the late read, then two fresh ones');
      assert.equal(before[3].at - before[2].at, matrix.INTERVAL_MS);
    });
  });
});

describe('async pane reads — stopping and restarting (#2086)', () => {
  it('a read that answers after stop() types nothing and stamps no verdict', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      await matrix.runTicksAsync(world, 1);
      assert.equal(world.pending.length, 1);
      wake.stop();
      await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
      assert.equal(world.injected.length, 0);
      assert.equal(wake.peerReachability(session.status.workspaceId).reason, 'not-observed');
    });
  });

  it('a restart with a read in flight does not let the old read count: the new monitor needs its own two observations', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      await matrix.runTicksAsync(world, 1);
      wake.stop();
      await tickAndSettle(world);
      assert.equal(world.injected.length, 0);
      await tickAndSettle(world);
      assert.equal(world.injected.length, 1);
    });
  });

  it('a restart after the nudge does not repeat it while the durable attempt record is readable', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      await tickAndSettle(world);
      assert.equal(world.injected.length, 1);
      wake.stop();
      for (let i = 0; i < 5; i++) await tickAndSettle(world);
      assert.equal(world.injected.length, 1);
    });
  });

  it('a reader that throws instead of returning a promise is a failed read, not a crashed tick', async () => {
    const a = matrix.makeSession(1, 'idle-mail');
    const b = matrix.makeSession(2, 'idle-mail');
    await withFleet([a, b], {}, async (world) => {
      const real = wake._internal.readPaneAsync;
      wake._internal.readPaneAsync = (name, o) => { if (name === a.record.tmuxSession) throw new Error('spawn failed'); return real(name, o); };
      await tickAndSettle(world);
      await tickAndSettle(world);
      assert.equal(nudged(world, 2), 1, 'the other session is unaffected');
      assert.equal(nudged(world, 1), 0);
      assert.equal(wake.peerReachability(a.status.workspaceId).reason, 'pane-capture-failed');
    });
  });
});

describe('async pane reads — judging an answer never blocks on tmux (#2086)', () => {
  it('no blocking tmux call is made while answers are judged, with the Master in the scan', async () => {
    const fleet = matrix.buildFleet({ size: 30, fillers: ['busy', 'draft'] });
    // Every blocking tmux seam throws if it is reached while an answer is judged.
    await withFleet(fleet, { master: matrix.makeMaster(), forbidBlockingOnAnswer: true }, async (world) => {
      for (let i = 0; i < 3; i++) await tickAndSettle(world);
      const onAnswer = world.blockingTmux.filter((c) => c.phase === 'answer');
      assert.deepEqual(onAnswer, [], 'a blocking tmux call was made on the answer path');
      // And the answers were judged to the end: both recipients at rest were nudged, once.
      assert.equal(nudged(world, fleet[29].record.id), 1);
      assert.equal(nudged(world, matrix.MASTER_ID), 1);
      assert.equal(world.injected.length, 2);
      // And neither did a tick: it asks whether the Master runs without blocking (#4055).
      assert.deepEqual(world.blockingTmux, []);
      assert.equal(world.paneReads.length >= 31, true, 'the Master and every session holding mail were read');
    });
  });

  it('the Master is nudged through its own injector on its second observation, once', async () => {
    await withFleet([matrix.makeSession(1, 'busy')], { master: matrix.makeMaster(), forbidBlockingOnAnswer: true }, async (world) => {
      await tickAndSettle(world);
      assert.equal(nudged(world, matrix.MASTER_ID), 0);
      await tickAndSettle(world);
      assert.equal(nudged(world, matrix.MASTER_ID), 1);
      for (let i = 0; i < 4; i++) await tickAndSettle(world);
      assert.equal(nudged(world, matrix.MASTER_ID), 1);
      assert.equal(world.injected.length, 1, 'and nothing was typed into the busy project session');
    });
  });

  it('the Master\'s opt-in withdrawn during its read refuses the nudge', async () => {
    const master = matrix.makeMaster();
    await withFleet([], { master }, async (world) => {
      await tickAndSettle(world);
      await tickIntoMasterRead(world);
      master.record = { ...master.record, medusaWake: false };
      await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
      assert.equal(world.injected.length, 0);
      assert.equal(wake.peerReachability(master.status.workspaceId).reason, 'wake-not-opted-in');
    });
  });

  it('a Master whose read fails is recorded as unreadable and never typed into, without a probe', async () => {
    const master = matrix.makeMaster();
    await withFleet([], { master, forbidBlockingOnAnswer: true }, async (world) => {
      await tickAndSettle(world);
      master.slowReadsLeft = 1;
      await tickAndSettle(world);
      assert.equal(world.injected.length, 0);
      assert.equal(wake.peerReachability(master.status.workspaceId).reason, 'pane-capture-failed');
      await tickAndSettle(world);
      assert.equal(wake.peerReachability(master.status.workspaceId).reason, 'pane-read-backoff');
      assert.deepEqual(world.blockingTmux.filter((c) => c.phase === 'answer'), []);
    });
  });

  it('thirty wedged reads answering together leave the event loop turning, with real child processes', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmux = require('../lib/tmux');
    const logger = require('../lib/logger');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wedged-'));
    const pidDir = path.join(dir, 'pids');
    fs.mkdirSync(pidDir);
    const savedBin = tmux._async.bin;
    const fleet = matrix.buildFleet({ size: 30, fillers: ['busy', 'draft'] });
    const master = matrix.makeMaster();
    const readers = [...fleet, master];
    // Longer than any wait below, so no read can end by itself: each one ends
    // only when the test kills its child. The proof then rests on what is
    // counted while every read is certainly in flight, not on how many timer
    // turns fit in a window, which host load alone can shrink.
    const READ_TIMEOUT_MS = 60000;
    const GUARD_MS = 60000;
    /**
     * The PIDs the stand-in children recorded, one file per child.
     * @returns {number[]}
     */
    const recorded = () => fs.readdirSync(pidDir).map(Number).filter((pid) => pid > 0);
    /**
     * Whether a process still exists.
     * @param {number} pid - Process id
     * @returns {boolean}
     */
    const alive = (pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    /**
     * What a session's wake reports, or why it could not say.
     * @param {object} x - A fleet session or the Master
     * @returns {string}
     */
    const reasonOf = (x) => {
      try { return wake.peerReachability(x.status.workspaceId).reason; } catch (err) { return `threw: ${err.message}`; }
    };
    /**
     * For a failure's message: each reader whose reason is not `want`, and what it reads as instead.
     * @param {string} want - The expected reason
     * @returns {string[]}
     */
    const otherThan = (want) => readers.flatMap((x) => {
      const reason = reasonOf(x);
      return reason === want ? [] : [`${x.status.workspaceId}: ${reason}`];
    });
    try {
      // A stand-in for a wedged tmux: it records its PID, then never answers.
      // `exec` keeps that PID for the `sleep`, so the file names the child to
      // release. It sleeps past the guard, so it cannot end by itself mid-proof;
      // the read's own timeout still kills it if the test never does.
      fs.writeFileSync(path.join(dir, 'wedged'), `#!/bin/sh\n: > '${pidDir}'/$$\nexec sleep 120\n`, { mode: 0o755 });
      tmux._async.bin = path.join(dir, 'wedged');
      logger.setConsoleStream({ write: () => {} });
      await withFleet(fleet, { master, forbidBlockingOnAnswer: true }, async (world) => {
        wake._internal.readPaneAsync = (name) => tmux.readPaneAsync(name, { timeout: READ_TIMEOUT_MS });
        // Real time runs here, not the virtual clock that would answer this.
        wake._internal.probeMaster = async () => ({ live: true, answered: true, cause: null });
        // The monitor's own clock, so a real timeout is seen as one.
        wake._internal.clock = () => performance.now();
        const spawnedAt = performance.now();
        // Measured from before the tick, so the guard ends before any read's own timeout could.
        const guardEnds = spawnedAt + GUARD_MS;
        wake._internal.tick({ async: true });
        const tickMs = Math.round(performance.now() - spawnedAt);
        world.phase = 'answer';
        // No read has answered yet, so no session has a verdict: a read that
        // blocked would have been judged inside the tick.
        assert.deepEqual(otherThan('not-observed'), [], 'every read was still in flight when the tick returned');

        let turns = 0;
        const timer = setInterval(() => { turns += 1; }, 10);
        try {
          while ((turns < 10 || recorded().length < readers.length) && performance.now() < guardEnds) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        } finally {
          clearInterval(timer);
        }
        const waitMs = Math.round(performance.now() - spawnedAt);
        const pids = recorded();
        assert.ok(turns >= 10 && pids.length === readers.length,
          `the event loop turned ${turns} times and ${pids.length} of ${readers.length} wedged children started, within ${waitMs} ms (spawning took ${tickMs} ms)`);
        // The turns above happened while every one of the thirty-one reads was wedged.
        assert.deepEqual(pids.filter((pid) => !alive(pid)), [], 'a wedged child ended before the test released it');
        assert.deepEqual(otherThan('not-observed'), [], 'a read was judged before its child was released');

        for (const pid of pids) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
        while (otherThan('pane-capture-failed').length > 0 && performance.now() < spawnedAt + 2 * GUARD_MS) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const settledMs = Math.round(performance.now() - spawnedAt);
        assert.deepEqual(otherThan('pane-capture-failed'), [], `every released read was judged as an unreadable pane, after ${settledMs} ms`);
        assert.equal(world.injected.length, 0);
        assert.deepEqual(world.blockingTmux.filter((c) => c.phase === 'answer'), []);
        assert.deepEqual(pids.filter(alive), [], 'every wedged child is gone');
      });
    } finally {
      for (const pid of recorded()) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      logger.setConsoleStream(null);
      tmux._async.bin = savedBin;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a Master that stopped during its read is not typed into', async () => {
    const master = matrix.makeMaster();
    await withFleet([], { master }, async (world) => {
      await tickAndSettle(world);
      await tickIntoMasterRead(world);
      master.gone = true;
      await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
      assert.equal(world.injected.length, 0);
    });
  });

  it('a store failure while judging an answer is contained: nothing is typed and no rejection goes unhandled', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      const unhandled = [];
      const onUnhandled = (err) => unhandled.push(err);
      process.on('unhandledRejection', onUnhandled);
      try {
        await matrix.runTicksAsync(world, 1);
        // The store read the answer path makes fails.
        wake._internal.listLiveAll = () => { throw new Error('store locked'); };
        await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
        await matrix.flush();
        assert.deepEqual(unhandled, []);
        assert.equal(world.injected.length, 0);
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
      }
    });
  });
});

describe('async pane reads — two observations must be a tick apart (#2086)', () => {
  it('an unsafe completed answer breaks continuous safe idle recovery (#3796 R1)', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    const idlePane = session.pane;
    await withFleet([session], {}, async (world) => {
      const workspaceId = session.status.workspaceId;
      const attemptNonce = '123456789abc';
      let negatives = 0;
      let rearms = 0;
      world.attempted.add(workspaceId);
      wake._internal.awaitingReadiness = () => true;
      wake._internal.unsettledAttemptNonce = () => attemptNonce;
      wake._internal.recordWakeFacts = (id, fact, opts) => {
        if (id === workspaceId && fact === 'wake_not_accepted' && opts.attemptNonce === attemptNonce) negatives += 1;
        return 1;
      };
      wake._internal.rearmWorkspace = () => { rearms += 1; return 1; };

      await tickAndSettle(world);
      await tickAndSettle(world); // safe owned-idle clock starts here
      await matrix.advance(world, world.clockMs + wake.UNCONFIRMED_IDLE_REARM_MS - matrix.INTERVAL_MS);

      session.pane = TYPING_PANE;
      await tickAndSettle(world); // completed async unsafe judgment must reset the clock
      session.pane = idlePane;
      await tickAndSettle(world);
      await tickAndSettle(world);
      assert.deepEqual([negatives, rearms], [0, 0], 'safe time before the draft cannot carry across it');

      const ticksToBound = Math.ceil(wake.UNCONFIRMED_IDLE_REARM_MS / matrix.INTERVAL_MS) + 1;
      for (let i = 0; i < ticksToBound; i += 1) await tickAndSettle(world);
      assert.deepEqual([negatives, rearms], [1, 1], 'a fresh continuous safe interval still performs the bounded recovery');
    });
  });

  it('an answer late in one tick and early in the next are too close together to count as two', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    // The first read answers 2.9 s into its tick, the second 0.1 s into the next: 2.2 s apart.
    session.readDelays = [2900, 100, 100];
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      await tickAndSettle(world);
      assert.equal(world.injected.length, 0, 'the pane was seen at rest twice, 2.2 s apart, and is not nudged');
      await tickAndSettle(world);
      assert.equal(world.injected.length, 1, 'a third observation, a full tick after the second, nudges');
    });
  });

  it('control: two answers a tick apart nudge on the second', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    session.readDelays = [100, 100];
    await withFleet([session], {}, async (world) => {
      await tickAndSettle(world);
      await tickAndSettle(world);
      assert.equal(world.injected.length, 1);
    });
  });

  it('a model hold that begins while the nudge is on its way is named as the hold, not as a failed nudge (#4240)', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      wake._internal.injectCommand = () => {
        world.injected.push({ sessionId: 1, at: world.clockMs });
        return Promise.resolve({ ok: false, error: 'held from admission', code: 'MODEL_ADMISSION_HELD', modelAdmission: 'model-unverified' });
      };
      for (let i = 0; i < 3; i++) await tickAndSettle(world);
      assert.equal(nudged(world, 1), 1, 'tried once, and not again while the hold stands');
      assert.equal(wake.peerReachability(session.status.workspaceId).reason, 'startup-model-unverified');
    });
  });

  it('the least gap is under the tick interval and well over a pause in output', () => {
    assert.ok(wake.MIN_OBSERVATION_GAP_MS < matrix.INTERVAL_MS);
    assert.ok(wake.MIN_OBSERVATION_GAP_MS >= 0.5 * matrix.INTERVAL_MS);
  });
});

describe('async pane reads — the timer uses them (#2086)', () => {
  it('start() ticks with non-blocking reads, and a hand-driven tick stays synchronous', async () => {
    const session = matrix.makeSession(1, 'idle-mail');
    await withFleet([session], {}, async (world) => {
      let asyncReads = 0;
      let syncReads = 0;
      const realAsync = wake._internal.readPaneAsync;
      const realSync = wake._internal.capturePane;
      wake._internal.readPaneAsync = (...a) => { asyncReads += 1; return realAsync(...a); };
      wake._internal.capturePane = (...a) => { syncReads += 1; return realSync(...a); };
      wake.start({ intervalMs: 20 });
      await new Promise((resolve) => setTimeout(resolve, 90));
      wake.stop();
      assert.ok(asyncReads >= 1, 'the timer read the pane without blocking');
      assert.equal(syncReads, 0, 'and never through the blocking seam');
      wake._internal.tick();
      assert.equal(syncReads, 1);
    });
  });
});

describe('completed wake observations (#4457)', () => {
  it('rejects an in-flight read that crosses into another delivery episode', async () => {
    const cell = matrix.makeSession(1, 'busy');
    await withFleet([cell], {}, async (world) => {
      await tickAndSettle(world);
      await matrix.advance(world, world.clockMs + 90000);
      await matrix.runTicksAsync(world, 1);
      assert.equal(wake.wakeBlockFor(cell.record), null);
      cell.inbox.splice(0, 1, { id: 'replacement', from: 'peer' });
      await matrix.advance(world, world.clockMs + matrix.READ_TIMEOUT_MS);
      assert.equal(wake.wakeBlockFor(cell.record), null);
      await tickAndSettle(world);
      assert.equal(wake.wakeBlockFor(cell.record), null);
      await matrix.advance(world, world.clockMs + 90000);
      await tickAndSettle(world);
      assert.equal(wake.wakeBlockFor(cell.record).reason, 'busy');
      assert.equal(world.injected.length, 0);
    });
  });
});
