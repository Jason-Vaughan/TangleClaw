'use strict';

/**
 * Sibling fleet-health preflight (#3620, V6-010b).
 *
 * Two halves, tested separately: `lib/launch-preflight.js#evaluateFleetHealth`
 * is pure and tested against synthetic contexts (no I/O at all); this file's
 * other describe blocks exercise `lib/launch-preflight-context.js
 * #gatherFleetHealthContext`, the half that pays for that purity, against a
 * real store and real throwaway git repositories.
 *
 * The one rule every test here ultimately protects: a sibling scan that could
 * not be completed must never read as a healthy fleet.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { initRepo } = require('./_temp-repo');
const tmux = require('../lib/tmux');
const engines = require('../lib/engines');
const launchSequence = require('../lib/launch-sequence');
const launchPage = require('../lib/launch-page');
const sessions = require('../lib/sessions');

const store = require('../lib/store.js');
const {
  FLEET_HEALTH, evaluateFleetHealth, needsFleetReconciliation, renderFleetHealthPrompt
} = require('../lib/launch-preflight.js');
const { gatherFleetHealthContext } = require('../lib/launch-preflight-context.js');

require('./_tmux-guard').installTmuxGuard();

// ---------------------------------------------------------------------------
// Pure: evaluateFleetHealth / needsFleetReconciliation / renderFleetHealthPrompt
// ---------------------------------------------------------------------------

describe('evaluateFleetHealth (pure)', () => {
  it('reads not-applicable as OK, with zero friction', () => {
    const result = evaluateFleetHealth({ applicable: false, siblings: [] });
    assert.equal(result.fleetHealth, FLEET_HEALTH.OK);
    assert.equal(result.applicable, false);
    assert.equal(result.requiresReconciliation, false);
    assert.equal(needsFleetReconciliation(result), false);
  });

  it('a Fleet Coordinator with no siblings yet is OK', () => {
    const result = evaluateFleetHealth({ applicable: true, siblings: [] });
    assert.equal(result.fleetHealth, FLEET_HEALTH.OK);
    assert.equal(result.requiresReconciliation, false);
  });

  it('every sibling clean is OK', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [
        { name: 'X-Lane-A', projectId: 1, reached: true, lastSession: { id: 1, status: 'wrapped' }, sessionHealth: null, worktree: { probed: true, dirty: false, ahead: null, behind: null, noUpstream: false, branch: 'main' }, liveActivity: null },
        { name: 'X-Lane-B', projectId: 2, reached: true, lastSession: null, sessionHealth: null, worktree: { probed: true, dirty: false, ahead: 0, behind: 0, noUpstream: false, branch: 'main' }, liveActivity: null }
      ]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.OK);
    assert.equal(result.requiresReconciliation, false);
    assert.ok(result.siblings.every((s) => s.clean));
  });

  it('a crashed/killed sibling is ATTENTION, and requires reconciliation', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [
        { name: 'X-Lane-A', projectId: 1, reached: true, lastSession: { id: 5, status: 'killed' }, sessionHealth: null, worktree: { probed: true, dirty: false, ahead: null, behind: null, noUpstream: false, branch: 'main' }, liveActivity: null }
      ]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.ATTENTION);
    assert.equal(result.requiresReconciliation, true);
    assert.equal(needsFleetReconciliation(result), true);
    assert.match(result.reasons[0], /X-Lane-A: its last session ended killed/);
  });

  it('left-work, dirty worktree and ahead-of-upstream each surface as their own issue', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [
        {
          name: 'X-Lane-A', projectId: 1, reached: true,
          lastSession: { id: 5, status: 'killed' },
          sessionHealth: { state: 'left-work', reason: null, newPathCount: 2, unpushed: 1 },
          worktree: { probed: true, dirty: true, ahead: 2, behind: 0, noUpstream: false, branch: 'main' },
          liveActivity: null
        }
      ]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.ATTENTION);
    const sib = result.siblings[0];
    assert.equal(sib.clean, false);
    assert.equal(sib.unavailable, false);
    assert.ok(sib.issues.some((i) => /ended killed/.test(i)));
    assert.ok(sib.issues.some((i) => /left work behind/.test(i)));
    assert.ok(sib.issues.some((i) => /uncommitted changes/.test(i)));
    assert.ok(sib.issues.some((i) => /2 commit\(s\) ahead/.test(i)));
  });

  it('a branch with no upstream at all is NOT an issue on its own — a local-only lane is not a fleet-health problem', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [{ name: 'X-Lane-A', projectId: 1, reached: true, lastSession: null, sessionHealth: null, worktree: { probed: true, dirty: false, ahead: null, behind: null, noUpstream: true, branch: 'feature' }, liveActivity: null }]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.OK);
    assert.equal(result.siblings[0].clean, true);
    assert.deepEqual(result.siblings[0].issues, []);
  });

  it('a confirmed issue still counts even when a DIFFERENT check on the same sibling is unavailable', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [{
        name: 'X-Lane-A', projectId: 1, reached: true,
        lastSession: { id: 1, status: 'crashed' },
        sessionHealth: { state: 'unknown', reason: 'no baseline recorded', newPathCount: 0, unpushed: null },
        worktree: { probed: true, dirty: false, ahead: null, behind: null, noUpstream: false, branch: 'main' },
        liveActivity: null
      }]
    });
    // The crashed status is a real, confirmed problem; it must not be
    // demoted to UNKNOWN just because the left-work check separately
    // couldn't complete.
    assert.equal(result.fleetHealth, FLEET_HEALTH.ATTENTION);
    assert.equal(result.siblings[0].unavailable, true, 'still reports the unavailable check too');
    assert.ok(result.siblings[0].issues.some((i) => /ended crashed/.test(i)));
    assert.ok(result.siblings[0].issues.some((i) => /left-work check could not be completed/.test(i)));
  });

  it('BINDING: a sibling the scan never reached is UNKNOWN, never OK', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [{ name: 'X-Lane-A', projectId: 1, reached: false, lastSession: null, sessionHealth: null, worktree: null, liveActivity: null }]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.UNKNOWN);
    assert.equal(result.requiresReconciliation, true);
    assert.equal(result.siblings[0].unavailable, true);
    assert.equal(result.siblings[0].clean, false);
  });

  it('BINDING: an unreadable worktree is UNKNOWN, never OK, even with no other issue', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [{ name: 'X-Lane-A', projectId: 1, reached: true, lastSession: { id: 1, status: 'wrapped' }, sessionHealth: null, worktree: { probed: false, dirty: null, ahead: null, behind: null, noUpstream: false, branch: null, reason: 'git could not be read' }, liveActivity: null }]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.UNKNOWN);
  });

  it('BINDING: a left-work check still "checking" is UNKNOWN, never OK', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [{ name: 'X-Lane-A', projectId: 1, reached: true, lastSession: { id: 1, status: 'active' }, sessionHealth: { state: 'checking', reason: null, newPathCount: 0, unpushed: null }, worktree: { probed: true, dirty: false, ahead: null, behind: null, noUpstream: false, branch: 'main' }, liveActivity: null }]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.UNKNOWN);
  });

  it('an active sibling with missing or stale live-activity evidence is UNKNOWN, never OK', () => {
    for (const liveActivity of [null, { activity: 'unknown', reason: 'stale-observation' }]) {
      const result = evaluateFleetHealth({
        applicable: true,
        siblings: [{ name: 'X-Lane-A', projectId: 1, reached: true,
          lastSession: { id: 1, status: 'active' }, sessionHealth: null,
          worktree: { probed: true, dirty: false, ahead: 0, behind: 0, noUpstream: false, branch: 'main' },
          liveActivity }]
      });
      assert.equal(result.fleetHealth, FLEET_HEALTH.UNKNOWN);
      assert.equal(result.siblings[0].unavailable, true);
    }
  });

  it('ATTENTION outranks UNKNOWN: a confirmed issue on one sibling is reported even while another is unavailable', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [
        { name: 'X-Lane-A', projectId: 1, reached: true, lastSession: { id: 1, status: 'killed' }, sessionHealth: null, worktree: { probed: true, dirty: false, ahead: null, behind: null, noUpstream: false, branch: 'main' }, liveActivity: null },
        { name: 'X-Lane-B', projectId: 2, reached: false, lastSession: null, sessionHealth: null, worktree: null, liveActivity: null }
      ]
    });
    assert.equal(result.fleetHealth, FLEET_HEALTH.ATTENTION);
    assert.ok(result.reasons.some((r) => r.startsWith('X-Lane-A:')));
  });

  it('rejects a malformed context gracefully rather than throwing', () => {
    assert.doesNotThrow(() => evaluateFleetHealth(null));
    assert.doesNotThrow(() => evaluateFleetHealth(undefined));
    assert.doesNotThrow(() => evaluateFleetHealth({}));
    assert.equal(evaluateFleetHealth(null).fleetHealth, FLEET_HEALTH.OK);
  });
});

describe('renderFleetHealthPrompt (pure)', () => {
  it('says not-applicable plainly', () => {
    const text = renderFleetHealthPrompt(evaluateFleetHealth({ applicable: false, siblings: [] }));
    assert.match(text, /not applicable/);
  });

  it('says clean plainly when the fleet is applicable and healthy', () => {
    const text = renderFleetHealthPrompt(evaluateFleetHealth({ applicable: true, siblings: [] }));
    assert.match(text, /every sibling lane reads clean/);
  });

  it('lists each unclean sibling with its issues, and the HITL choice', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [{ name: 'X-Lane-A', projectId: 1, reached: true, lastSession: { id: 1, status: 'killed' }, sessionHealth: null, worktree: { probed: true, dirty: true, ahead: null, behind: null, noUpstream: false, branch: 'main' }, liveActivity: null }]
    });
    const text = renderFleetHealthPrompt(result);
    assert.match(text, /ATTENTION/);
    assert.match(text, /X-Lane-A: its last session ended killed; its worktree has uncommitted changes/);
    assert.match(text, /reconcile .*clean & reset.*proceed as-is/);
  });

  it('bounds how many sibling lines it shows, naming how many more there are', () => {
    const siblings = Array.from({ length: 25 }, (_, i) => ({
      name: `X-Lane-${i}`, projectId: i, reached: true, lastSession: { id: i, status: 'killed' },
      sessionHealth: null, worktree: { probed: true, dirty: false, ahead: null, behind: null, noUpstream: false, branch: 'main' }, liveActivity: null
    }));
    const text = renderFleetHealthPrompt(evaluateFleetHealth({ applicable: true, siblings }));
    const shownLines = text.split('\n').filter((l) => l.trim().startsWith('- X-Lane-'));
    assert.ok(shownLines.length < 25, 'the whole roster is not dumped unbounded');
    assert.match(text, /and 15 more lane\(s\)/);
  });

  it('UNKNOWN headline reads differently from ATTENTION', () => {
    const result = evaluateFleetHealth({
      applicable: true,
      siblings: [{ name: 'X-Lane-A', projectId: 1, reached: false, lastSession: null, sessionHealth: null, worktree: null, liveActivity: null }]
    });
    assert.match(renderFleetHealthPrompt(result), /UNKNOWN/);
  });
});

// ---------------------------------------------------------------------------
// gatherFleetHealthContext — real store, real throwaway git repositories
// ---------------------------------------------------------------------------

const tmpDirs = [];

/** Create a registered project at a fresh temp directory. */
function makeProject(name, { git = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-health-'));
  tmpDirs.push(dir);
  if (git) {
    initRepo(dir);
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: dir });
  }
  return store.projects.create({ name, path: dir, engine: 'claude' });
}

/** Flip a project's own `fleetCoordinator` config flag on. */
function makeCoordinator(project) {
  const config = store.projectConfig.load(project.path);
  store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
  return project;
}

beforeEach(() => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-health-store-'));
  tmpDirs.push(storeDir);
  store._setBasePath(storeDir);
  store.init();
});

after(() => {
  try { store.close(); } catch { /* already closed */ }
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe('gatherFleetHealthContext — applicability', () => {
  it('a plain project (no fleetCoordinator flag) is not applicable', () => {
    const project = makeProject('Plain-Lane-A');
    const ctx = gatherFleetHealthContext(project);
    assert.equal(ctx.applicable, false);
    assert.deepEqual(ctx.siblings, []);
  });

  it('fleetCoordinator:true with a non-"-PM" name is not applicable (no derivable namespace)', () => {
    const project = makeCoordinator(makeProject('NotNamedPM'));
    const ctx = gatherFleetHealthContext(project);
    assert.equal(ctx.applicable, false);
  });

  it('fleetCoordinator:true with a "-PM" name but no siblings yet is applicable, zero friction', () => {
    const project = makeCoordinator(makeProject('Solo-PM'));
    const ctx = gatherFleetHealthContext(project);
    assert.equal(ctx.applicable, true);
    assert.equal(ctx.prefix, 'Solo');
    assert.deepEqual(ctx.siblings, []);
  });

  it('an unreadable project config is treated as not applicable, never thrown', () => {
    const project = makeCoordinator(makeProject('Sandy-PM'));
    fs.rmSync(project.path, { recursive: true, force: true });
    assert.doesNotThrow(() => gatherFleetHealthContext(project));
  });
});

describe('gatherFleetHealthContext — sibling discovery', () => {
  it('finds exactly the "<prefix>-*" siblings, excluding itself and unrelated projects', () => {
    const coordinator = makeCoordinator(makeProject('Fleet-PM'));
    const laneA = makeProject('Fleet-Lane-A', { git: true });
    makeProject('Fleet-Lane-B', { git: true });
    makeProject('Unrelated-Other');
    makeProject('FleetX-Decoy');

    const ctx = gatherFleetHealthContext(coordinator);
    const names = ctx.siblings.map((s) => s.name).sort();
    assert.deepEqual(names, ['Fleet-Lane-A', 'Fleet-Lane-B']);
    assert.ok(!names.includes('Fleet-PM'), 'the coordinator never lists itself');
    assert.equal(ctx.siblings.find((s) => s.name === 'Fleet-Lane-A').projectId, laneA.id);
  });

  it('a clean, wrapped sibling reads with no issues', () => {
    const coordinator = makeCoordinator(makeProject('Clean-PM'));
    makeProject('Clean-Lane-A', { git: true });

    const ctx = gatherFleetHealthContext(coordinator);
    const result = evaluateFleetHealth(ctx);
    assert.equal(result.fleetHealth, FLEET_HEALTH.OK);
    assert.equal(ctx.siblings[0].reached, true);
    assert.equal(ctx.siblings[0].worktree.probed, true);
    assert.equal(ctx.siblings[0].worktree.dirty, false);
  });

  it('a sibling with a dirty worktree is caught by the direct git probe', () => {
    const coordinator = makeCoordinator(makeProject('Dirty-PM'));
    const laneA = makeProject('Dirty-Lane-A', { git: true });
    fs.writeFileSync(path.join(laneA.path, 'AGENTS.md'), 'scratch notes\n');

    const ctx = gatherFleetHealthContext(coordinator);
    assert.equal(ctx.siblings[0].worktree.dirty, true);
    assert.equal(evaluateFleetHealth(ctx).fleetHealth, FLEET_HEALTH.ATTENTION);
  });

  it('a sibling whose last session ended crashed is caught, independent of its worktree', () => {
    const coordinator = makeCoordinator(makeProject('Crashed-PM'));
    const laneA = makeProject('Crashed-Lane-A', { git: true });
    const session = store.sessions.start({ projectId: laneA.id, engineId: 'claude', tmuxSession: 'crashed-test' });
    store.sessions.markCrashed(session.id, 'test');

    const ctx = gatherFleetHealthContext(coordinator);
    assert.equal(ctx.siblings[0].lastSession.status, 'crashed');
    assert.equal(evaluateFleetHealth(ctx).fleetHealth, FLEET_HEALTH.ATTENTION);
  });

  it('a sibling whose checkout vanished reports unavailable, not clean', () => {
    const coordinator = makeCoordinator(makeProject('Gone-PM'));
    const laneA = makeProject('Gone-Lane-A', { git: true });
    fs.rmSync(laneA.path, { recursive: true, force: true });

    const ctx = gatherFleetHealthContext(coordinator);
    assert.equal(ctx.siblings[0].worktree.probed, false);
    assert.equal(evaluateFleetHealth(ctx).fleetHealth, FLEET_HEALTH.UNKNOWN);
  });

  it('never mutates a sibling checkout: the dirty file is still there after the scan', () => {
    const coordinator = makeCoordinator(makeProject('Hygiene-PM'));
    const laneA = makeProject('Hygiene-Lane-A', { git: true });
    const scratch = path.join(laneA.path, 'scratch.txt');
    fs.writeFileSync(scratch, 'untouched\n');

    gatherFleetHealthContext(coordinator);
    assert.equal(fs.readFileSync(scratch, 'utf8'), 'untouched\n');
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: laneA.path, encoding: 'utf8' });
    assert.match(status, /scratch\.txt/, 'still untracked and uncommitted — nothing staged or committed it');
  });
});

describe('gatherFleetHealthContext — bounded deadline (#3620 binding rule)', () => {
  it('a sibling reached only after the scan\'s overall deadline is spent is reported unreached, not skipped silently', () => {
    const coordinator = makeCoordinator(makeProject('Deadline-PM'));
    makeProject('Deadline-Lane-A', { git: true });
    makeProject('Deadline-Lane-B', { git: true });

    // A clock seam that reports the deadline already elapsed from the very
    // first read: every sibling must come back `reached: false`, proving the
    // loop checks the budget BEFORE doing any per-sibling work, not after.
    let calls = 0;
    const now = () => { calls += 1; return calls === 1 ? 0 : 999999; };
    const ctx = gatherFleetHealthContext(coordinator, { now });

    assert.equal(ctx.siblings.length, 2, 'every sibling is still reported');
    assert.ok(ctx.siblings.every((s) => s.reached === false));
    assert.ok(ctx.siblings.every((s) => s.worktree === null && s.sessionHealth === null));
    assert.equal(evaluateFleetHealth(ctx).fleetHealth, FLEET_HEALTH.UNKNOWN);
  });

  it('a slow sibling\'s own probes are each capped to a slice of the remaining budget, never the single-project 5s default', () => {
    const coordinator = makeCoordinator(makeProject('Budget-PM'));
    makeProject('Budget-Lane-A', { git: true });

    const seenTimeouts = [];
    const exec = (bin, args, options) => {
      seenTimeouts.push(options.timeout);
      if (args[0] === 'status') return '';
      if (args.includes('--abbrev-ref')) return 'main\n';
      throw new Error('no upstream');
    };
    gatherFleetHealthContext(coordinator, { exec });
    assert.ok(seenTimeouts.length > 0);
    assert.ok(seenTimeouts.every((t) => t < 5000), `every sibling probe's timeout must be well under the single-project 5s default: ${seenTimeouts}`);
  });

  it('rev-list failure and malformed branch output are UNKNOWN, while only an explicit no-upstream response is benign', () => {
    const coordinator = makeCoordinator(makeProject('GitFailClosed-PM'));
    const lane = makeProject('GitFailClosed-Lane-A', { git: true });
    const baseExec = (bin, args) => {
      if (args[0] === 'status') return '';
      if (args[0] === 'rev-parse' && args.includes('--abbrev-ref') && args.includes('HEAD')) return 'main\n';
      if (args[0] === 'rev-parse') return 'origin/main\n';
      if (args[0] === 'check-ref-format') return '';
      if (args[0] === 'rev-list') { const err = new Error('rev-list failed'); err.status = 1; throw err; }
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const revListFailure = gatherFleetHealthContext(coordinator, { exec: baseExec });
    assert.equal(revListFailure.siblings[0].worktree.probed, false);
    assert.equal(evaluateFleetHealth(revListFailure).fleetHealth, FLEET_HEALTH.UNKNOWN);

    const malformedBranch = gatherFleetHealthContext(coordinator, { exec: (bin, args, options) => {
      if (args[0] === 'status') return '';
      if (args[0] === 'rev-parse' && args.includes('--abbrev-ref') && args.includes('HEAD')) return '(HEAD detached at abc)\n';
      return baseExec(bin, args, options);
    } });
    assert.equal(malformedBranch.siblings[0].worktree.probed, false);
    assert.match(malformedBranch.siblings[0].worktree.reason, /invalid current branch/);
    assert.equal(evaluateFleetHealth(malformedBranch).fleetHealth, FLEET_HEALTH.UNKNOWN);

    const noUpstream = gatherFleetHealthContext(coordinator, { exec: (bin, args, options) => {
      if (args[0] === 'status') return '';
      if (args[0] === 'rev-parse' && args.includes('--abbrev-ref') && args.includes('HEAD')) return 'main\n';
      if (args[0] === 'check-ref-format') return '';
      if (args[0] === 'rev-parse') {
        const err = new Error('no upstream'); err.status = 128; err.stderr = Buffer.from("fatal: no upstream configured for branch 'main'\n"); throw err;
      }
      return baseExec(bin, args, options);
    } });
    assert.equal(noUpstream.siblings[0].worktree.probed, true);
    assert.equal(noUpstream.siblings[0].worktree.noUpstream, true);
    assert.equal(evaluateFleetHealth(noUpstream).fleetHealth, FLEET_HEALTH.OK);
    assert.ok(fs.existsSync(lane.path));
  });
});

describe('gatherFleetHealthContext — optional live-activity injection', () => {
  it('omits liveActivity entirely when no reader is injected — "not checked", never a failure', () => {
    const coordinator = makeCoordinator(makeProject('NoActivity-PM'));
    makeProject('NoActivity-Lane-A', { git: true });
    const ctx = gatherFleetHealthContext(coordinator);
    assert.equal(ctx.siblings[0].liveActivity, null);
    assert.equal(evaluateFleetHealth(ctx).fleetHealth, FLEET_HEALTH.OK, 'an unwired live-activity reader must never force UNKNOWN');
  });

  it('a reader that throws is swallowed, never escapes the scan', () => {
    const coordinator = makeCoordinator(makeProject('ThrowActivity-PM'));
    const laneA = makeProject('ThrowActivity-Lane-A', { git: true });
    store.sessions.start({ projectId: laneA.id, engineId: 'claude', tmuxSession: 'live-test' });
    assert.doesNotThrow(() => gatherFleetHealthContext(coordinator, { activityObserverGet: () => { throw new Error('boom'); } }));
  });

  it('a reader is called only for a sibling with an ACTIVE session', () => {
    const coordinator = makeCoordinator(makeProject('Active-PM'));
    const laneA = makeProject('Active-Lane-A', { git: true });
    const laneB = makeProject('Active-Lane-B', { git: true });
    const session = store.sessions.start({ projectId: laneA.id, engineId: 'claude', tmuxSession: 'active-test' });

    const askedFor = [];
    const ctx = gatherFleetHealthContext(coordinator, {
      activityObserverGet: (sessionId) => { askedFor.push(sessionId); return { activity: 'busy', reason: 'turn-in-flight' }; }
    });
    assert.deepEqual(askedFor, [session.id]);
    const withActivity = ctx.siblings.find((s) => s.name === 'Active-Lane-A');
    const withoutActivity = ctx.siblings.find((s) => s.name === 'Active-Lane-B');
    assert.deepEqual(withActivity.liveActivity, { activity: 'busy', reason: 'turn-in-flight' });
    assert.equal(withoutActivity.liveActivity, null);
  });

  it('does not count the delegated launching companion\'s own turn-in-flight as fleet attention (#3731)', () => {
    const coordinator = makeCoordinator(makeProject('Companion-PM'));
    const lane = makeProject('Companion-Lane-Arc', { git: true });
    store.sessions.start({ projectId: lane.id, engineId: 'codex', tmuxSession: 'companion-launch-turn' });
    const ctx = gatherFleetHealthContext(coordinator, {
      launchingProjectId: lane.id,
      activityObserverGet: () => ({ activity: 'not-at-rest', reason: 'turn-in-flight' })
    });
    assert.deepEqual(ctx.siblings[0].liveActivity, { activity: 'at-rest', reason: 'launching-companion-turn-in-flight' });
    assert.equal(evaluateFleetHealth(ctx).fleetHealth, FLEET_HEALTH.OK);
  });
});

describe('production tc start wiring', () => {
  it('stores live per-lane evidence and withholds a degraded coordinator before task and READY', () => {
    const coordinator = makeCoordinator(makeProject('FleetWire-PM'));
    const lane = makeProject('FleetWire-Lane-A', { git: true });
    const live = store.sessions.start({ projectId: lane.id, engineId: 'claude', tmuxSession: 'fleet-wire-live' });
    const server = require('../server');
    const real = {
      create: tmux.createSession, has: tmux.hasSession, kill: tmux.killSession,
      detect: engines.detectEngine, activityGet: server._activityObserver.get
    };
    tmux.createSession = () => true;
    tmux.hasSession = () => false;
    tmux.killSession = () => true;
    engines.detectEngine = () => ({ available: true, path: '/usr/bin/fake-engine' });
    server._activityObserver.get = (sessionId) => {
      assert.equal(sessionId, live.id);
      return { activity: 'not-at-rest', reason: 'permission-menu' };
    };

    let result;
    try {
      result = sessions.launchSession(coordinator.name);
    } finally {
      tmux.createSession = real.create;
      tmux.hasSession = real.has;
      tmux.killSession = real.kill;
      engines.detectEngine = real.detect;
      server._activityObserver.get = real.activityGet;
    }

    assert.equal(result.error, null);
    const sequence = store.launchSequences.getBySession(result.session.id);
    assert.equal(sequence.preflight.fleetHealth.fleetHealth, FLEET_HEALTH.ATTENTION);
    assert.equal(sequence.preflight.fleetHealth.siblings[0].evidence.liveActivity.reason, 'permission-menu');
    assert.equal(sequence.recovery, 'required');
    assert.equal(sequence.recoveryMode, 'operator');
    const state = store.launchSequences.listSteps(sequence.id, 1).find((step) => step.id === 'state');
    assert.match(state.content, /Fleet Health Preflight: ATTENTION/);
    assert.match(state.content, /FleetWire-Lane-A/);
    assert.match(state.content, /permission-menu/);
    assert.match(state.content, /HITL gate:.*Operator’s explicit clearance/s);

    for (let i = 0; i < 3; i++) {
      let envelope = launchSequence.next({ launchId: sequence.launchId, projectId: coordinator.id }).body;
      while (envelope.next === 'page') envelope = launchSequence.next({ launchId: sequence.launchId, projectId: coordinator.id }).body;
      assert.ok(envelope.ack);
      if (envelope.step.id === 'state') {
        const renderedPage = launchPage.renderPage(envelope);
        assert.match(renderedPage, /Fleet Health Preflight: ATTENTION/);
        assert.match(renderedPage, /FleetWire-Lane-A/);
        assert.match(renderedPage, /permission-menu/);
      }
      launchSequence.next({ launchId: sequence.launchId, projectId: coordinator.id,
        ack: { step: envelope.step.id, revision: envelope.revision, digest: envelope.ack.digest } });
    }
    const withheld = launchSequence.next({ launchId: sequence.launchId, projectId: coordinator.id });
    assert.equal(withheld.body.withheld, true);
    assert.match(withheld.body.content, /coordinator Fleet Health is `attention`/);
    assert.match(withheld.body.content, /Operator must explicitly clear/);
    const ready = launchSequence.ready({ launchId: sequence.launchId, projectId: coordinator.id, artifact: {
      schema: launchSequence.READY_SCHEMA,
      preflightVerdict: sequence.preflight.verdict,
      proposedFirstAction: 'Review the coordinator fleet evidence before taking a first action.'
    } });
    assert.equal(ready.status, 409);
    assert.equal(ready.body.code, 'RECOVERY_UNCLEARED');
    assert.match(ready.body.error, /Coordinator Fleet Health is `attention`/);
  });

  it('keeps a fully checked clean fleet zero-friction on the real launch path', () => {
    const coordinator = makeCoordinator(makeProject('FleetClean-PM'));
    makeProject('FleetClean-Lane-A', { git: true });
    const real = {
      create: tmux.createSession, has: tmux.hasSession, kill: tmux.killSession, detect: engines.detectEngine
    };
    tmux.createSession = () => true;
    tmux.hasSession = () => false;
    tmux.killSession = () => true;
    engines.detectEngine = () => ({ available: true, path: '/usr/bin/fake-engine' });
    let result;
    try { result = sessions.launchSession(coordinator.name); }
    finally {
      tmux.createSession = real.create;
      tmux.hasSession = real.has;
      tmux.killSession = real.kill;
      engines.detectEngine = real.detect;
    }
    assert.equal(result.error, null);
    const sequence = store.launchSequences.getBySession(result.session.id);
    assert.equal(sequence.preflight.fleetHealth.fleetHealth, FLEET_HEALTH.OK);
    assert.equal(sequence.recovery, 'none');
    assert.equal(sequence.recoveryMode, 'operator');
    assert.equal(launchSequence.status({ launchId: sequence.launchId, projectId: coordinator.id }).body.status.taskWithheld, false);
    const state = store.launchSequences.listSteps(sequence.id, 1).find((step) => step.id === 'state');
    assert.match(state.content, /Fleet Health Preflight: every sibling lane reads clean\. Proceeding\./);
  });

  it('honors advisory mode for degraded Fleet Health and requires written READY reconciliation (#3731)', () => {
    const coordinator = makeCoordinator(makeProject('FleetAdvisory-PM'));
    const config = store.projectConfig.load(coordinator.path);
    store.projectConfig.save(coordinator.path, { ...config, launchSequence: { ...(config.launchSequence || {}), recoveryMode: 'advisory' } });
    store.projectRecoveryState.recordDecision(coordinator.id, 'advisory', 'operator');
    const lane = makeProject('FleetAdvisory-Lane-A', { git: true });
    const live = store.sessions.start({ projectId: lane.id, engineId: 'claude', tmuxSession: 'fleet-advisory-live' });
    const server = require('../server');
    const real = {
      create: tmux.createSession, has: tmux.hasSession, kill: tmux.killSession,
      detect: engines.detectEngine, activityGet: server._activityObserver.get
    };
    tmux.createSession = () => true;
    tmux.hasSession = () => false;
    tmux.killSession = () => true;
    engines.detectEngine = () => ({ available: true, path: '/usr/bin/fake-engine' });
    server._activityObserver.get = (sessionId) => {
      assert.equal(sessionId, live.id);
      return { activity: 'not-at-rest', reason: 'permission-menu' };
    };
    let result;
    try { result = sessions.launchSession(coordinator.name); }
    finally {
      tmux.createSession = real.create;
      tmux.hasSession = real.has;
      tmux.killSession = real.kill;
      engines.detectEngine = real.detect;
      server._activityObserver.get = real.activityGet;
    }
    assert.equal(result.error, null);
    const sequence = store.launchSequences.getBySession(result.session.id);
    assert.equal(sequence.preflight.fleetHealth.fleetHealth, FLEET_HEALTH.ATTENTION);
    assert.equal(sequence.recoveryMode, 'advisory');
    const id = { launchId: sequence.launchId, projectId: coordinator.id };
    for (let i = 0; i < 4; i++) {
      let envelope = launchSequence.next(id).body;
      while (!envelope.ack) envelope = launchSequence.next({ ...id, page: envelope.page.index + 1 }).body;
      assert.notEqual(envelope.withheld, true, 'advisory Fleet Health serves every step');
      launchSequence.next({ ...id, ack: { step: envelope.step.id, revision: envelope.revision, digest: envelope.ack.digest } });
    }
    const without = launchSequence.ready({ ...id, artifact: {
      schema: launchSequence.READY_SCHEMA, preflightVerdict: sequence.preflight.verdict,
      proposedFirstAction: 'Reconcile the frozen Fleet Health evidence.'
    } });
    assert.equal(without.body.code, 'RECONCILIATION_REQUIRED');
    const withWritten = launchSequence.ready({ ...id, artifact: {
      schema: launchSequence.READY_SCHEMA, preflightVerdict: sequence.preflight.verdict,
      proposedFirstAction: 'Reconcile the frozen Fleet Health evidence.',
      reconciliation: 'The frozen sibling evidence shows a permission menu; I will not dispatch work there until the lane is at rest.'
    } });
    assert.equal(withWritten.status, 200, JSON.stringify(withWritten.body));
  });
});
