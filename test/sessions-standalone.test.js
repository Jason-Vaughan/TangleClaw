'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
// #4066: the one source of truth for Claude's project-folder encoding; never hand-spelled here.
const transcript = require('../lib/transcript');

require('./_tmux-guard').installTmuxGuard();


describe('stored launch blockers are kept true when nothing reads them (#2451)', () => {
  const sessions = require('../lib/sessions');
  const tmux = require('../lib/tmux');
  const startupDialog = require('../lib/startup-dialog');
  const { setConsoleStream } = require('../lib/logger');
  const realProbe = tmux.probeSession;
  const realLook = startupDialog.look;
  const BLOCKER = Object.freeze({ code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude' });
  // What one look at a pane answers. How a frame is read as each of these is
  // the subject of test/startup-dialog.test.js; here only the answer matters.
  const AT_PROMPT = Object.freeze({ declared: true, dialog: null, suspect: null, clear: true, noncomposer: false, unread: null, promptKnown: true, unreadable: null, unresolved: null });
  const AT_DIALOG = Object.freeze({ ...AT_PROMPT, clear: false, dialog: { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' } });
  const UNREAD = Object.freeze({ ...AT_PROMPT, clear: false, unread: 'the pane read came back empty' });
  let base;
  let counter = 0;
  let looks;
  let probes;

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-blocker-sweep-'));
    store._setBasePath(base);
    store.init();
  });

  after(() => {
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(base, { recursive: true, force: true });
  });

  beforeEach(() => {
    looks = [];
    probes = [];
    tmux.probeSession = (name) => { probes.push(name); return { answered: true, live: true, cause: null }; };
    startupDialog.look = (name) => { looks.push(name); return AT_PROMPT; };
  });

  afterEach(() => {
    tmux.probeSession = realProbe;
    startupDialog.look = realLook;
    sessions.stopLaunchBlockerSweep();
    for (const project of store.projects.list()) {
      const active = store.sessions.getActive(project.id);
      if (active) store.sessions.markCrashed(active.id, 'test cleanup');
    }
  });

  /**
   * A project with a live session, optionally carrying a stored blocker and
   * the `FIRST_TURN_DEFERRED_EVENT` marker a real `_deferEngineInit` deferral
   * would have left beside it, carrying whichever of deliveryBase/
   * pasteOutcomeBase that launch actually used (#2193; PM ruling on PRR-B C2).
   * @param {{blocker?: boolean, deferred?: boolean, carrier?: ('rules'|'pointer'),
   *   pasteOwed?: boolean, kickoffOwed?: boolean}} [opts] - Whether to store a blocker; whether
   *   it carries the matching deferral marker (false models a LATER, unrelated dialog
   *   `_reconcileLaunchBlocker` set after the first turn already delivered — PRR-B C1); which
   *   carrier the (simulated) launch used — 'rules' (deliveryBase, the ordinary path) or
   *   'pointer' (pasteOutcomeBase, the pull-pointer path); whether a paste/kickoff was owed at
   *   all (Addendum A483-R5 — a silent-prime/no-rules launch may owe neither, one, or both)
   * @returns {{project: object, session: object}}
   */
  const live = ({ blocker = true, deferred = true, carrier = 'rules', pasteOwed = true, kickoffOwed = false } = {}) => {
    counter += 1;
    const name = `sweep-proj-${counter}`;
    const project = store.projects.create({ name, path: path.join(base, name), engine: 'claude' });
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: `sweep-${counter}` });
    if (blocker) {
      const updated = store.sessions.setLaunchBlocker(session.id, BLOCKER);
      if (deferred && updated && updated.launchBlocker) {
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: sessions.FIRST_TURN_DEFERRED_EVENT,
          detail: {
            code: updated.launchBlocker.code, observedAt: updated.launchBlocker.observedAt,
            pasteOwed, kickoffOwed,
            deliveryBase: carrier === 'rules'
              ? { sessionId: session.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [], digest: '' }
              : null,
            pasteOutcomeBase: carrier === 'pointer'
              ? { sessionId: session.id, projectId: project.id, engineId: 'claude' }
              : null
          }
        });
      }
    }
    return { project, session };
  };
  const crashCause = (sessionId) => {
    store.sessions.markCrashed(sessionId, 'tmux session died');
    const [event] = store.activity.query({ sessionId, eventType: 'session.crashed' });
    return event.detail.cause;
  };

  it('the issue\'s case: answered and unread, the sweep clears it, and a later death names no dialog', () => {
    const { session } = live();
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 1, kept: 0 });
    assert.equal(store.sessions.get(session.id).launchBlocker, null);
    assert.equal(crashCause(session.id), undefined);
  });

  it('a dialog still on the pane keeps its blocker, and a death then names it', () => {
    const { session } = live();
    startupDialog.look = (name) => { looks.push(name); return AT_DIALOG; };
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 0, kept: 1 });
    assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
    assert.equal(crashCause(session.id), 'trust_required');
  });

  it('an empty or unreadable pane changes nothing: unread is not answered', () => {
    const { session } = live();
    const before = store.sessions.get(session.id).launchBlocker;
    startupDialog.look = (name) => { looks.push(name); return UNREAD; };
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 0, kept: 1 });
    assert.deepEqual(store.sessions.get(session.id).launchBlocker, before, 'the row was not rewritten');
  });

  it('a pane tmux says is dead is not read, not written, and not marked crashed by the sweep', () => {
    const { session } = live();
    tmux.probeSession = (name) => { probes.push(name); return { answered: true, live: false, cause: null }; };
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 0, cleared: 0, kept: 0 });
    assert.deepEqual(looks, []);
    const row = store.sessions.get(session.id);
    assert.equal(row.status, 'active', 'recording a death stays with the paths that do it');
    assert.equal(row.launchBlocker.code, 'trust_required');
  });

  it('a pane tmux did not answer for is not read, and its blocker stands', () => {
    const { session } = live();
    tmux.probeSession = (name) => { probes.push(name); return { answered: false, live: false, cause: 'timeout' }; };
    sessions.reconcileStoredLaunchBlockers();
    assert.deepEqual(looks, []);
    assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
  });

  it('a session with no stored blocker costs no tmux call and no pane read', () => {
    live({ blocker: false });
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 0, cleared: 0, kept: 0 });
    assert.deepEqual(probes, []);
    assert.deepEqual(looks, []);
  });

  it('one project that cannot be checked is logged, and the next is still swept', () => {
    const broken = live();
    const fine = live();
    tmux.probeSession = (name) => {
      if (name === broken.session.tmuxSession) throw new Error('tmux exploded');
      return { answered: true, live: true, cause: null };
    };
    let out = '';
    setConsoleStream({ write: (chunk) => { out += chunk; } });
    setLevel('warn');
    try {
      assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 1, kept: 0 });
    } finally {
      setLevel('error');
      setConsoleStream(null);
    }
    assert.match(out, /Could not check a session's stored launch blocker/);
    assert.match(out, /tmux exploded/);
    assert.equal(store.sessions.get(fine.session.id).launchBlocker, null);
    assert.equal(store.sessions.get(broken.session.id).launchBlocker.code, 'trust_required');
  });

  it('a clear that fails is not counted as cleared: the blocker stands, and the next sweep clears it', () => {
    const { session } = live();
    const realClear = store.sessions.clearLaunchBlocker;
    let clears = 0;
    store.sessions.clearLaunchBlocker = (id) => {
      clears += 1;
      if (clears === 1) throw new Error('database is locked');
      return realClear(id);
    };
    try {
      assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 0, kept: 1 }, 'the first sweep claims nothing it did not do');
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
      assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 1, kept: 0 });
    } finally {
      store.sessions.clearLaunchBlocker = realClear;
    }
    assert.equal(clears, 2);
    assert.equal(store.sessions.get(session.id).launchBlocker, null);
    assert.equal(crashCause(session.id), undefined);
  });

  describe('_deferredFirstTurnOwed (#2193, Addendum A483-R5)', () => {
    const CLAUDE_PROFILE = { capabilities: { supportsPrimePrompt: true } };
    const NO_PASTE_PROFILE = { capabilities: { supportsPrimePrompt: false } };

    it('an interactive-paste launch owes the paste, never a separate kickoff', () => {
      // Mutually exclusive by construction, not just by convention here:
      // `pasteOwed` requires `!silentPrime`, `kickoffOwed` requires
      // `silentPrime` -- `launchKickoff.kickoff()` itself returns
      // 'not-silent' immediately for a non-silent launch (PRR-B round 3,
      // verified against lib/launch-kickoff.js), since the pasted prime is
      // itself the first turn and there is nothing left to kick off.
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: false, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: true, kickoffOwed: false }
      );
    });

    it('a silent-prime launch with a sequence owes the kickoff, never the paste', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: true, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: true }
      );
    });

    it('a no-sequence SILENT launch owes no kickoff either (Critic BLOCKING finding): !nativeStartup alone is not enough', () => {
      // nativeStartup REQUIRES hasSequence, but not the reverse: a legacy
      // (non-native) launch with no sequence to read is `nativeStartup: false`
      // too. Testing only `!nativeStartup` misreads this shape as owing a
      // kickoff `launchKickoff.kickoff()` itself would answer 'no-sequence'
      // for, doing nothing -- exactly the false-positive Critic caught.
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: true, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: false }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });

    it('no primeText (no-rules): paste not owed, whatever silentPrime/kickoff say', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: null, silentPrime: false, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });

    it('an engine with no prime channel at all: paste not owed, regardless of kickoff', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: false, engineProfile: NO_PASTE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });

    it('no kickoffCtx at all (a caller that is not launching a real session): neither owed regardless of the rest', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: false, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: null, nativeStartup: false
        }),
        { pasteOwed: true, kickoffOwed: false }
      );
    });

    it('a native-startup launch: kickoff withheld to the bootstrap, never owed here, even silent with a sequence', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: true, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: true
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });
  });

  describe('on a timer', () => {
    const realSetInterval = global.setInterval;
    const realClearInterval = global.clearInterval;
    let armed;
    let cleared;

    beforeEach(() => {
      armed = [];
      cleared = [];
      global.setInterval = (fn, ms) => {
        const timer = { fn, ms, unrefed: false, unref() { this.unrefed = true; return this; } };
        armed.push(timer);
        return timer;
      };
      global.clearInterval = (timer) => { cleared.push(timer); };
    });

    afterEach(() => {
      sessions.stopLaunchBlockerSweep();
      global.setInterval = realSetInterval;
      global.clearInterval = realClearInterval;
    });

    it('start arms one unref\'d timer at the monitors\' cadence, a second start does nothing, and stop clears it', () => {
      sessions.startLaunchBlockerSweep();
      sessions.startLaunchBlockerSweep();
      assert.equal(armed.length, 1);
      assert.equal(armed[0].ms, sessions.LAUNCH_BLOCKER_SWEEP_MS);
      assert.equal(armed[0].ms, 15_000);
      assert.equal(armed[0].unrefed, true, 'never holds the process open');
      sessions.stopLaunchBlockerSweep();
      assert.deepEqual(cleared, [armed[0]]);
      sessions.stopLaunchBlockerSweep();
      assert.equal(cleared.length, 1, 'a stop with nothing running does nothing');
      sessions.startLaunchBlockerSweep({ intervalMs: 50 });
      assert.equal(armed.length, 2, 'a stopped sweep can be started again');
      assert.equal(armed[1].ms, 50);
    });

    it('a tick runs the sweep', () => {
      const { session } = live();
      sessions.startLaunchBlockerSweep();
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker, null);
    });

    it('a blocker stored before a restart is still there until the first tick, which clears it with no reader', () => {
      const { session } = live();
      sessions.startLaunchBlockerSweep();
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required', 'the restart-dropped-turn record (below) does not clear it; only a tick does');
      assert.deepEqual(looks, []);
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker, null);
      assert.equal(crashCause(session.id), undefined);
    });

    it('the issue\'s own case, ordinary (deliveryBase) carrier: a restart-dropped first turn is recorded once, durably, before the first tick (#2193)', () => {
      const { project, session } = live({ carrier: 'rules' });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
      sessions.startLaunchBlockerSweep();
      assert.deepEqual(looks, [], 'the record reads the stored row, never the pane');
      const events = store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT });
      assert.equal(events.length, 1);
      assert.equal(events[0].projectId, project.id);
      assert.deepEqual(events[0].detail, {
        code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude',
        observedAt: store.sessions.get(session.id).launchBlocker.observedAt
      });
      // Closes #2193 PRR-B C2: this also rides the delivery ledger
      // GET /api/launch-sequences already reads (server.js), with no change
      // to that route.
      const delivered = store.sessionRuleDeliveries.listForSession(session.id);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].channel, 'prime-paste');
      assert.equal(delivered[0].outcome, 'skipped');
      assert.match(delivered[0].skipReason, /restarted/);
      // The record does not stand in for the clearing sweep: the first tick
      // still reconciles the blocker against the pane exactly as before.
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker, null);
    });

    it('the same, pull-pointer (pasteOutcomeBase) carrier: rides pasteOutcome (PM ruling on PRR-B C2) instead of rulesDelivery (#2193)', () => {
      const { project, session } = live({ carrier: 'pointer' });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT }), []);
      sessions.startLaunchBlockerSweep();
      const pasted = store.activity.query({ sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT });
      assert.equal(pasted.length, 1);
      assert.equal(pasted[0].projectId, project.id);
      assert.equal(pasted[0].detail.engineId, 'claude');
      assert.equal(pasted[0].detail.outcome, sessions._pointerPasteIsGated('claude') ? 'readiness-gated' : 'blind');
      assert.match(pasted[0].detail.detail, /restarted/);
      // No rules-delivery row for this carrier — that ledger is not what this launch used.
      assert.deepEqual(store.sessionRuleDeliveries.listForSession(session.id), []);
      const dropped = store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT });
      assert.equal(dropped.length, 1);
    });

    it('ordinary carrier: a paste that genuinely SUCCEEDED despite a failed blocker-clear is not reported as dropped (PRR-B round 3)', () => {
      // Reachable, verified: `_deferEngineInit`'s `.then()` calls `run()` --
      // the actual paste attempt -- even when `clearLaunchBlocker` THREW and
      // left the blocker stored (the catch there only logs). A genuinely
      // delivered paste can therefore leave a real row on this channel
      // beside a blocker that still matches this marker.
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1, 'untouched -- not overwritten or duplicated');
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('pull-pointer carrier: a paste that genuinely SUCCEEDED despite a failed blocker-clear is not reported as dropped (PRR-B round 3)', () => {
      const { project, session } = live({ carrier: 'pointer' });
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT,
        detail: { engineId: 'claude', outcome: 'delivered', detail: null }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT }).length, 1,
        'untouched -- not duplicated');
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('a paste that was genuinely SKIPPED for an unrelated reason (not by this restart) also counts as resolved: no re-flag', () => {
      // "resolved" means ANY outcome on this watch's own channel, not only
      // 'delivered' -- a prior skip is just as much a real answer to "did
      // this watch's paste attempt conclude" as a success is.
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude',
        channel: 'prime-paste', outcome: 'skipped', skipReason: 'an unrelated withhold reason'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
    });

    it('a paste genuinely resolved, but kickoffOwed is ALSO true: still flagged, for the kickoff -- no duplicate ledger write for the paste', () => {
      const { project, session } = live({ carrier: 'rules', kickoffOwed: true });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'the kickoff has no ledger to resolve against, so it is still taken at face value');
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1, 'the resolved paste row is not touched again');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
    });

    it('a second restart does not re-flag even once the ledger already has an outcome from the first', () => {
      const { session } = live({ carrier: 'rules' });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'restart 1 writes the row');
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 },
        'restart 2: FIRST_TURN_DROPPED_ON_RESTART_EVENT already matches -- idempotency is keyed on THAT, not the ledger');
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1);
    });

    it('kickoffOwed alone (no paste owed at all -- a silent-prime launch with nothing to type): still recorded, with no ledger write', () => {
      const { session } = live({ carrier: 'rules', pasteOwed: false, kickoffOwed: true, deferred: true });
      // live() always writes a deliveryBase for carrier: 'rules'; a real
      // silent-prime launch would have pasteOwed: false regardless of which
      // base it carries, so the paste branch's own `pasteOwed &&` guard is
      // what is actually under test here, not the base's absence.
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
      assert.deepEqual(store.sessionRuleDeliveries.listForSession(session.id), [], 'no paste was owed -- nothing to write there');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
    });

    it('a kickoff that genuinely SENT despite a failed blocker-clear is not reported as dropped (PRR-B round 4)', () => {
      // Same race as the paste's, for the kickoff: `injectCommand`
      // (`launchSend: true`) is withheld by the stored blocker exactly like
      // the paste is, so a blocker whose clear write threw can equally sit
      // beside a kickoff that genuinely sent -- recorded, durably, by
      // `launchKickoff.kickoff()`'s own `'launch.kickoff'` activity entry.
      const { session } = live({ carrier: 'rules', pasteOwed: false, kickoffOwed: true });
      store.activity.log({
        projectId: store.sessions.get(session.id).projectId, sessionId: session.id,
        eventType: 'launch.kickoff', detail: { observed: 'sent' }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.equal(store.activity.query({ sessionId: session.id, eventType: 'launch.kickoff' }).length, 1, 'untouched -- not duplicated');
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('a kickoff that gave up on a busy pane typed nothing, so its first turn is still reported as dropped (#4144)', () => {
      const { session } = live({ carrier: 'rules', pasteOwed: false, kickoffOwed: true });
      store.activity.log({
        projectId: store.sessions.get(session.id).projectId, sessionId: session.id,
        eventType: 'launch.kickoff', detail: { observed: 'pane-busy', reason: 'pane-writing', digestChanges: 118, watchedMs: 571000 }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
    });

    it('a kickoff genuinely sent, but the PASTE is still owed and unresolved: still flagged, for the paste -- the kickoff receipt is not touched', () => {
      const { project, session } = live({ carrier: 'rules', pasteOwed: true, kickoffOwed: true });
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'launch.kickoff', detail: { observed: 'sent' }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'the paste has no resolution yet, so it is still owed');
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1);
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id)[0].channel, 'prime-paste');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: 'launch.kickoff' }).length, 1, 'the kickoff receipt is not touched');
    });

    it('both channels genuinely resolved despite the stored blocker never clearing: not flagged at all', () => {
      const { project, session } = live({ carrier: 'rules', pasteOwed: true, kickoffOwed: true });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered'
      });
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'launch.kickoff', detail: { observed: 'sent' }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('neither pasteOwed nor kickoffOwed (an older marker shape, or a launch that owed neither): not flagged', () => {
      const { session } = live({ carrier: 'rules', pasteOwed: false, kickoffOwed: false });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    // Addendum A483-R5: `0` server.js edits -- GET /api/sessions/:project/status
    // already returns whatever getSessionStatus returns, so adding
    // firstTurnDroppedOnRestart here is the whole visibility fix, covering all
    // four launch shapes (unlike GET /api/launch-sequences's rulesRow, which
    // only reaches two of them -- see test/api-launch-sequences.test.js).
    for (const shape of [
      { label: 'with-rules', carrier: 'rules', pasteOwed: true, kickoffOwed: false },
      { label: 'no-rules', carrier: 'rules', pasteOwed: false, kickoffOwed: true },
      { label: 'silent-prime', carrier: 'rules', pasteOwed: false, kickoffOwed: true },
      { label: 'pull-pointer', carrier: 'pointer', pasteOwed: true, kickoffOwed: false }
    ]) {
      it(`getSessionStatus surfaces firstTurnDroppedOnRestart beside launchBlocker for a ${shape.label} launch (#2193, Addendum A483-R5)`, () => {
        const { project, session } = live({ carrier: shape.carrier, pasteOwed: shape.pasteOwed, kickoffOwed: shape.kickoffOwed });
        const blockerBefore = store.sessions.get(session.id).launchBlocker;
        // Read via the activity log directly, not getSessionStatus, before
        // reconciling: getSessionStatus itself reads the live pane
        // (mocked AT_PROMPT in this describe) and would clear the blocker
        // first, which is the very thing under test, not a setup step.
        assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), [],
          'nothing recorded yet');
        assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
        const status = sessions.getSessionStatus(project.name);
        assert.ok(status.firstTurnDroppedOnRestart, 'present once the restart is confirmed to have dropped it');
        assert.equal(status.firstTurnDroppedOnRestart.code, blockerBefore.code);
        assert.equal(status.firstTurnDroppedOnRestart.engineId, 'claude');
        assert.equal(status.firstTurnDroppedOnRestart.observedAt, blockerBefore.observedAt, 'ties back to the exact blocker occurrence');
      });
    }

    it('getSessionStatus reads null for a session nothing has flagged', () => {
      const { project } = live({ deferred: false });
      assert.equal(sessions.getSessionStatus(project.name).firstTurnDroppedOnRestart, null);
    });

    it('a REAL no-rules ordinary launch (an eager unrelated row already exists): the drop is still recorded, and that row is preserved untouched (PRR-B C2 round 2)', () => {
      // _runEngineInit writes this row EAGERLY, before _deferEngineInit's
      // watch even starts, for every no-rules project (lib/sessions.js ~990) --
      // a true, complete, unrelated fact this function must never touch.
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'none', outcome: 'no-rules'
      });
      const eagerRowBefore = store.sessionRuleDeliveries.listForSession(session.id)[0];
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 },
        'a bare row-count guard would have skipped this -- the eager row must not blind it');
      const rows = store.sessionRuleDeliveries.listForSession(session.id);
      assert.equal(rows.length, 2, 'the eager row is preserved, not overwritten -- a SECOND row is added');
      assert.deepEqual(rows[0], eagerRowBefore, 'untouched');
      assert.equal(rows[1].channel, 'prime-paste');
      assert.equal(rows[1].outcome, 'skipped');
      assert.match(rows[1].skipReason, /restarted/);
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1,
        'the forensic trail fires even though the carrier ledger already had an unrelated row');
      // Acknowledged, not fixed here: GET /api/launch-sequences's `rulesRow`
      // still takes `[0]` (oldest), so the panel's `rulesDelivery` field
      // keeps showing the OLD, unrelated row for this launch, not the drop
      // just recorded -- `rows[0]` above is exactly what that field would
      // read. Closing this needs a one-line server.js change (prefer the
      // newest `prime-paste` row); out of this car's file scope, proposed to
      // PM/Arc rather than made here.
      assert.notEqual(rows[0].channel, 'prime-paste', 'documents the exact row the panel still shows for this launch shape');
    });

    it('a REAL silent-prime ordinary launch (an eager rules-hook row already exists): the drop is still recorded, and that row is preserved untouched (PRR-B C2 round 2)', () => {
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'rules-hook', outcome: 'written', ruleIds: [1], digest: 'abc'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
      const rows = store.sessionRuleDeliveries.listForSession(session.id);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].channel, 'rules-hook', 'untouched');
      assert.equal(rows[0].outcome, 'written', 'untouched -- a separate concern (#1063\'s receipt) this function must not disturb');
      assert.equal(rows[1].channel, 'prime-paste');
      assert.equal(rows[1].outcome, 'skipped');
    });

    it('a session with no stored blocker is not flagged at start', () => {
      const { session } = live({ blocker: false });
      sessions.startLaunchBlockerSweep();
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('a later, unrelated dialog with no matching deferral marker is not flagged (PRR-B C1: already-delivered case)', () => {
      // Models a session whose first turn delivered fine, long ago, and whose
      // admission gate (`_refuseAtStartupDialog`) later set a brand new
      // blocker for a dialog that reappeared well after — `deferred: false`
      // stores the blocker with no FIRST_TURN_DEFERRED_EVENT marker beside it,
      // exactly as that path does (it goes through `_reconcileLaunchBlocker`,
      // never `_deferEngineInit`'s `onDialog`).
      const { session } = live({ deferred: false });
      sessions.startLaunchBlockerSweep();
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
      assert.deepEqual(store.sessionRuleDeliveries.listForSession(session.id), [], 'no ledger row either -- nothing was owed');
      // The blocker itself is untouched either way: this function only ever reads it.
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
    });

    it('a second start, already running, does not re-flag', () => {
      const { session } = live();
      sessions.startLaunchBlockerSweep();
      sessions.startLaunchBlockerSweep();
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
    });

    it('a dialog still standing across several restarts (before it is ever answered) is recorded once, not once per restart', () => {
      const { session } = live();
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'restart 1');
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 }, 'restart 2: the ledger row from restart 1 already answers "owed?"');
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 }, 'restart 3');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1);
    });

    it('reconcileDeferredFirstTurnsOnRestart is callable directly and counts what it flagged', () => {
      const { session: a } = live();
      const { session: b } = live();
      live({ blocker: false });
      live({ deferred: false });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 2 });
      for (const session of [a, b]) {
        assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
      }
    });

    it('one project that cannot be checked is logged, and the next is still flagged', () => {
      const broken = live();
      const fine = live();
      const realGetActive = store.sessions.getActive;
      store.sessions.getActive = (projectId) => {
        if (projectId === broken.project.id) throw new Error('store exploded');
        return realGetActive(projectId);
      };
      let out = '';
      setConsoleStream({ write: (chunk) => { out += chunk; } });
      setLevel('warn');
      try {
        assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
      } finally {
        setLevel('error');
        setConsoleStream(null);
        store.sessions.getActive = realGetActive;
      }
      assert.match(out, /Could not record a restart-dropped first turn/);
      assert.match(out, /store exploded/);
      assert.equal(store.activity.query({ sessionId: fine.session.id, eventType: 'launch.first_turn_dropped_on_restart' }).length, 1);
      assert.deepEqual(store.activity.query({ sessionId: broken.session.id, eventType: 'launch.first_turn_dropped_on_restart' }), []);
    });

    it('the same, with the dialog still up after the restart: the first tick keeps it', () => {
      const { session } = live();
      startupDialog.look = (name) => { looks.push(name); return AT_DIALOG; };
      sessions.startLaunchBlockerSweep();
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
      assert.equal(crashCause(session.id), 'trust_required');
    });
  });

  describe('startupReadiness (#2953)', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    /**
     * A minimal launch-sequence row, as `store.launchSequences.getBySession`
     * would shape one. `sessionId: null` keeps this a pure unit test of
     * `startupReadiness`'s own branching: with no session id, the model-
     * admission check it runs first (#2188) short-circuits to null, which is
     * unrelated to the bug this describe block covers.
     * @param {object} [over] - Fields to override
     * @returns {object}
     */
    function seq(over = {}) {
      return {
        id: 1, sessionId: null, revision: 1, applicability: 'applicable', cursor: 3,
        recovery: 'none', recoveryMode: null, recoveryClearedAt: null,
        unreadyAt: null, readyAt: null, preflight: null,
        ...over
      };
    }

    it('reads "ready" once a sequence has attested READY, even though the 2-minute observation window stamped it unready first', () => {
      const out = sessions.startupReadiness(seq({ unreadyAt: '2026-11-09 00:56:00', readyAt: '2026-11-09 00:58:10' }));
      assert.equal(out.state, 'ready');
      assert.equal(out.blocker, null);
      assert.equal(out.readyAt, '2026-11-09 00:58:10');
    });

    it('still reads "needs-attention"/"unready" when the window fired and READY was never attested', () => {
      const out = sessions.startupReadiness(seq({ unreadyAt: '2026-11-09 00:56:00' }));
      assert.equal(out.state, 'needs-attention');
      assert.equal(out.blocker, 'unready');
      assert.equal(out.step, `Starting — step 4 of ${store.LAUNCH_STEP_IDS.length}`);
    });

    it('reads "starting" with neither readyAt nor unreadyAt set', () => {
      const out = sessions.startupReadiness(seq());
      assert.equal(out.state, 'starting');
      assert.equal(out.blocker, null);
    });

    it('a withheld recovery task step still wins over a stamped READY (defensive: recovery/damaged-handoff are checked before readyAt)', () => {
      const out = sessions.startupReadiness(seq({
        recovery: 'required', recoveryMode: 'strict', cursor: 3, readyAt: '2026-11-09 00:58:10', unreadyAt: '2026-11-09 00:56:00'
      }));
      assert.equal(out.state, 'needs-attention');
      assert.equal(out.blocker, 'recovery-required');
    });

    it('a not-applicable sequence with no damaged handoff reads "ready" regardless of a stamped unreadyAt', () => {
      const out = sessions.startupReadiness(seq({ applicability: 'not-applicable', unreadyAt: '2026-11-09 00:56:00' }));
      assert.equal(out.state, 'ready');
    });
  });

  describe('preflightSessionLaunch (#3202)', () => {
    let sessions;
    let tmux;
    let wrapRunRegistry;
    let controlGate;
    let enginesModule;
    let origDetectEngine;
    let projDir;
    let projectsDir;

    before(() => {
      sessions = require('../lib/sessions');
      tmux = require('../lib/tmux');
      wrapRunRegistry = require('../lib/wrap-run-registry');
      controlGate = require('../lib/control-gate');
      enginesModule = require('../lib/engines');
      // Ubuntu CI (GitHub Actions check run 137499825988): ubuntu-latest
      // runners have no real `claude`/`codex` CLI on PATH, so every test
      // below that uses engine: 'claude' and means to exercise a LATER
      // check hit ENGINE_BINARY_MISSING instead on that runner, never
      // reaching the condition each test actually names. Stubbed for the
      // whole block; the two tests that specifically target
      // ENGINE_BINARY_MISSING use a nonexistent engine id instead, which
      // fails earlier (no resolvable profile) and never reaches this stub.
      origDetectEngine = enginesModule.detectEngine;
      enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/engine' });
      // #3202's own describe sits after `describe('sessions', ...)` has
      // already closed, so its `projectsDir` local is out of scope — the
      // STORE it configured is still live (a file-scoped singleton), and
      // `store._getBasePath()` is the same value that outer block's own
      // `tmpDir` was, so this resolves the identical directory.
      projectsDir = path.join(store._getBasePath(), 'projects');

      projDir = path.join(projectsDir, 'preflight-test');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({ name: 'preflight-test', path: projDir, engine: 'claude' });
    });

    after(() => {
      enginesModule.detectEngine = origDetectEngine;
    });

    it('the healthy project reads ok:true with every check recorded', () => {
      const result = sessions.preflightSessionLaunch('preflight-test');
      assert.equal(result.ok, true);
      assert.equal(result.project, 'preflight-test');
      assert.equal(result.code, null);
      assert.equal(result.category, null);
      assert.equal(result.canEditProperties, false);
      assert.ok(result.checks.length > 0);
      assert.ok(result.checks.every((c) => c.ok === true), `expected every check to pass: ${JSON.stringify(result.checks)}`);
    });

    it('workspace_missing / WORKSPACE_MISSING: project not registered', () => {
      const result = sessions.preflightSessionLaunch('no-such-project-exists');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'WORKSPACE_MISSING');
      assert.equal(result.category, 'workspace_missing');
      assert.equal(result.canEditProperties, true);
      assert.ok(result.remediation);
    });

    it('workspace_missing / WORKSPACE_MISSING: configured path does not exist on disk', () => {
      const missingDir = path.join(projectsDir, 'preflight-missing-path');
      store.projects.create({ name: 'preflight-missing-path', path: missingDir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-missing-path');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'WORKSPACE_MISSING');
      assert.equal(result.category, 'workspace_missing');
    });

    it('workspace_missing / WORKSPACE_MISSING: configured path is a file, not a directory', () => {
      const filePath = path.join(projectsDir, 'preflight-not-a-dir.txt');
      fs.writeFileSync(filePath, 'not a directory');
      store.projects.create({ name: 'preflight-not-a-dir', path: filePath, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-not-a-dir');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'WORKSPACE_MISSING');
    });

    it('filesystem_permission_denied / TCC_PERMISSION_DENIED: an unreadable workspace directory', () => {
      // A real EACCES from chmod 0 — the same shape this check exists to
      // catch (an `ls` that is refused, not one that hangs), reached without
      // needing a real TCC-protected macOS directory. Skipped under root,
      // where chmod 0 does not actually block the owner from reading.
      if (process.getuid && process.getuid() === 0) return;
      const blockedDir = path.join(projectsDir, 'preflight-blocked');
      fs.mkdirSync(blockedDir, { recursive: true });
      store.projects.create({ name: 'preflight-blocked', path: blockedDir, engine: 'claude' });
      fs.chmodSync(blockedDir, 0o000);
      try {
        const result = sessions.preflightSessionLaunch('preflight-blocked');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'TCC_PERMISSION_DENIED');
        assert.equal(result.category, 'filesystem_permission_denied');
        assert.ok(result.retryable);
      } finally {
        fs.chmodSync(blockedDir, 0o755);
      }
    });

    it('engine_binary_missing / ENGINE_BINARY_MISSING: the configured engine has no resolvable profile', () => {
      const dir = path.join(projectsDir, 'preflight-bad-engine');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-bad-engine', path: dir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-bad-engine', { engineOverride: 'no-such-engine-at-all' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_BINARY_MISSING');
      assert.equal(result.category, 'engine_binary_missing');
    });

    it('engine_auth_or_config_invalid / ENGINE_AUTH_REQUIRED: the injected probeEngineAuth seam reports explicitly unauthenticated', () => {
      const dir = path.join(projectsDir, 'preflight-not-authed');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-not-authed', path: dir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-not-authed', {
        probeEngineAuth: () => ({ authenticated: false, reason: 'Not logged in' })
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_AUTH_REQUIRED');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
      assert.ok(result.retryable);
      assert.match(result.message, /Not logged in/);
    });

    it('engine_auth_or_config_invalid: ENGINE_AUTH_REQUIRED and ENGINE_CONFIG_INVALID are distinct codes under the same category', () => {
      const dir = path.join(projectsDir, 'preflight-authed-but-bad-config');
      fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), '{ not valid json');
      store.projects.create({ name: 'preflight-authed-but-bad-config', path: dir, engine: 'claude' });
      // Explicitly authenticated (never the default — proves the auth
      // check genuinely ran and passed, not merely that it was skipped).
      const result = sessions.preflightSessionLaunch('preflight-authed-but-bad-config', {
        probeEngineAuth: () => ({ authenticated: true })
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.notEqual(result.code, 'ENGINE_AUTH_REQUIRED');
    });

    it('_defaultProbeEngineAuth has no known probe for a non-Codex engine: always authenticated:true', () => {
      assert.deepEqual(sessions._defaultProbeEngineAuth({}, 'claude'), { authenticated: true });
    });

    it('_defaultProbeEngineAuth: fail-safe on an absent binary, a timeout, or unrecognized output — never flags unauthenticated', () => {
      assert.deepEqual(
        sessions._defaultProbeEngineAuth({}, 'codex', { spawnSyncFn: () => ({ error: new Error('ENOENT') }) }),
        { authenticated: true }, 'a genuinely missing codex CLI (the real Linux CI shape) must read as unknown, not unauthenticated'
      );
      assert.deepEqual(
        sessions._defaultProbeEngineAuth({}, 'codex', { spawnSyncFn: () => { throw new Error('spawn failed'); } }),
        { authenticated: true }, 'a spawn that throws outright must also read as unknown'
      );
      assert.deepEqual(
        sessions._defaultProbeEngineAuth({}, 'codex', { spawnSyncFn: () => ({ status: 0, stdout: 'something unrelated', stderr: '' }) }),
        { authenticated: true }, 'output matching neither pattern must never be guessed as unauthenticated'
      );
    });

    it('_defaultProbeEngineAuth: matches an explicit "not logged in" verdict on STDERR specifically — the real codex-preflight.js bug this avoids', () => {
      // Confirmed empirically (escalated, ruled on): `codex login status`'s
      // human-readable verdict prints to stderr, not stdout — the exact
      // reason `codexPreflight.readCodexAuthMode` (stdout only) could not
      // be reused as-is. stdout empty, stderr carrying the real verdict,
      // mirrors the shape a real `codex login status` actually produces.
      const result = sessions._defaultProbeEngineAuth({}, 'codex', {
        spawnSyncFn: () => ({ status: 0, stdout: '', stderr: 'Not logged in\n' })
      });
      assert.equal(result.authenticated, false);
      assert.match(result.reason, /Not logged in/);
    });

    it('_defaultProbeEngineAuth: a real, logged-in verdict ("Logged in using ChatGPT") never false-positives as unauthenticated', () => {
      const result = sessions._defaultProbeEngineAuth({}, 'codex', {
        spawnSyncFn: () => ({ status: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' })
      });
      assert.equal(result.authenticated, true);
    });

    it('engine_auth_or_config_invalid / ENGINE_CONFIG_INVALID: malformed .tangleclaw/project.json', () => {
      const dir = path.join(projectsDir, 'preflight-malformed-config');
      fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), '{ not valid json');
      store.projects.create({ name: 'preflight-malformed-config', path: dir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-malformed-config');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
    });

    it('engine_auth_or_config_invalid / ENGINE_CONFIG_INVALID: an unconfirmable selected model', () => {
      const dir = path.join(projectsDir, 'preflight-bad-model');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-bad-model', path: dir, engine: 'claude' });
      store.projectConfig.save(dir, { model: 'definitely-not-a-real-model-id' });
      const result = sessions.preflightSessionLaunch('preflight-bad-model');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
    });

    it('engine_auth_or_config_invalid / ENGINE_CONFIG_INVALID: a retired model names its replacement, never auto-remapped (#3440 MODEL_RETIRED)', () => {
      const dir = path.join(projectsDir, 'preflight-retired-model');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-retired-model', path: dir, engine: 'antigravity' });
      store.projectConfig.save(dir, { model: 'argon' });
      const result = sessions.preflightSessionLaunch('preflight-retired-model');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
      const check = result.checks.find((c) => c.id === 'model_confirmed');
      assert.equal(check.code, 'MODEL_RETIRED');
      assert.match(check.detail, /gemini-4-neon-high/);
      assert.match(result.message, /retired/);
      assert.match(result.message, /gemini-4-neon-high/);
    });

    it('launch_blocked_or_timeout / LAUNCH_BLOCKED: the lane is HELD', () => {
      const orig = controlGate.checkMutation;
      controlGate.checkMutation = () => ({ status: 423, code: 'CONTROL_HELD', message: 'this lane is on HOLD: test', details: {} });
      try {
        const result = sessions.preflightSessionLaunch('preflight-test');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_BLOCKED');
        assert.equal(result.category, 'launch_blocked_or_timeout');
      } finally {
        controlGate.checkMutation = orig;
      }
    });

    it('launch_blocked_or_timeout / LAUNCH_BLOCKED: the lane is STOPPED', () => {
      const orig = controlGate.checkMutation;
      controlGate.checkMutation = () => ({ status: 423, code: 'CONTROL_STOPPED', message: 'this lane is STOPPED: test', details: {} });
      try {
        const result = sessions.preflightSessionLaunch('preflight-test');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_BLOCKED');
      } finally {
        controlGate.checkMutation = orig;
      }
    });

    it('launch_blocked_or_timeout / LAUNCH_BLOCKED: a governed wrap is running', () => {
      const orig = wrapRunRegistry.get;
      wrapRunRegistry.get = () => ({ running: true, stale: false });
      try {
        const result = sessions.preflightSessionLaunch('preflight-test');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_BLOCKED');
        assert.equal(result.category, 'launch_blocked_or_timeout');
        assert.ok(result.retryable);
      } finally {
        wrapRunRegistry.get = orig;
      }
    });

    it('launch_blocked_or_timeout / LAUNCH_TIMEOUT: an existing session whose tmux probe never answers', () => {
      const dir = path.join(projectsDir, 'preflight-wedged');
      fs.mkdirSync(dir, { recursive: true });
      const project = store.projects.create({ name: 'preflight-wedged', path: dir, engine: 'claude' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'preflight-wedged-tmux' });
      const origProbe = tmux.probeSession;
      tmux.probeSession = () => ({ answered: false, live: false, cause: 'read-timed-out' });
      try {
        const result = sessions.preflightSessionLaunch('preflight-wedged');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_TIMEOUT');
        assert.equal(result.category, 'launch_blocked_or_timeout');
        assert.ok(result.retryable);
      } finally {
        tmux.probeSession = origProbe;
        store.sessions.markCrashed(session.id, 'test cleanup');
      }
    });

    describe('workspace readable by THIS process vs. by the tmux server that will actually host it (PRR-A R1 BLOCKING 1)', () => {
      let origHomedir;
      let n = 0;

      // A real, genuinely-readable directory (the first check,
      // _probeWorkspaceReadable, must pass) that ALSO resolves as "under a
      // TCC-protected root" once os.homedir() is stubbed to treat
      // projectsDir's parent as home — the exact split BLOCKING 1 is
      // about: readable by this node process, but that says nothing about
      // the tmux server that actually launches. Each call makes its own
      // fresh name/path: nothing here is shared across tests.
      function freshProtectedProject() {
        n += 1;
        const name = `blocking1-${n}-${Date.now()}`;
        const dir = path.join(projectsDir, 'Documents', name);
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name, path: dir, engine: 'claude' });
        return name;
      }

      beforeEach(() => {
        origHomedir = os.homedir;
        os.homedir = () => projectsDir;
      });

      afterEach(() => {
        os.homedir = origHomedir;
      });

      it('reads ok:true when the TCC-authorized server itself reports readable', () => {
        const origHealth = tmux.probeTccServerHealth;
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: true, anchorAlive: true, readable: true });
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true);
        } finally {
          tmux.probeTccServerHealth = origHealth;
        }
      });

      it('falls back to ok:true when the TCC-authorized server cannot read it but the default server can (#3148)', () => {
        const origHealth = tmux.probeTccServerHealth;
        const origReadable = tmux.probeTccReadable;
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: false, anchorAlive: false, readable: null });
        tmux.probeTccReadable = (cwd, opts) => !opts || !opts.socket; // default server (no socket arg) reads fine
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true);
        } finally {
          tmux.probeTccServerHealth = origHealth;
          tmux.probeTccReadable = origReadable;
        }
      });

      it('TCC_PERMISSION_DENIED when NEITHER tmux server can read a protected path, even though this node process can', () => {
        const origHealth = tmux.probeTccServerHealth;
        const origReadable = tmux.probeTccReadable;
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: true, anchorAlive: true, readable: false });
        tmux.probeTccReadable = () => false;
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, false);
          assert.equal(result.code, 'TCC_PERMISSION_DENIED');
          assert.equal(result.category, 'filesystem_permission_denied');
          const check = result.checks.find((c) => c.id === 'workspace_readable_by_tmux_server');
          assert.ok(check && check.ok === false);
        } finally {
          tmux.probeTccServerHealth = origHealth;
          tmux.probeTccReadable = origReadable;
        }
      });

      it('R3: ok:true with repairable:true when the TCC server is absent/anchor dead — launchSession\'s own bootstrap must get the chance, not a preflight denial', () => {
        const origHealth = tmux.probeTccServerHealth;
        const origReadable = tmux.probeTccReadable;
        // readable: null -- never attempted, the server/anchor weren't up
        // to attempt it against -- is NOT the same claim as readable:
        // false (attempted and explicitly refused). Only the latter may
        // refuse; createSessionWithTccBootstrap repairs/bootstraps the
        // former itself (#3148, #3130).
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: false, anchorAlive: false, readable: null });
        tmux.probeTccReadable = () => false; // default server can't read it either, right now
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true, 'must never refuse on an unattempted/repairable state');
          const check = result.checks.find((c) => c.id === 'workspace_readable_by_tmux_server');
          assert.ok(check && check.ok === true);
          assert.equal(check.repairable, true);
          assert.equal(check.bootstrapRequired, true);
        } finally {
          tmux.probeTccServerHealth = origHealth;
          tmux.probeTccReadable = origReadable;
        }
      });

      it('never runs the extra tmux-server check for a path outside every protected root', () => {
        const origHealth = tmux.probeTccServerHealth;
        let healthCalls = 0;
        tmux.probeTccServerHealth = () => { healthCalls += 1; return { socket: 'x', running: false, anchorAlive: false, readable: null }; };
        try {
          n += 1;
          const name = `blocking1-unprotected-${n}-${Date.now()}`;
          const dir = path.join(projectsDir, name);
          fs.mkdirSync(dir, { recursive: true });
          store.projects.create({ name, path: dir, engine: 'claude' });
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true);
          assert.equal(healthCalls, 0, 'an ordinary, non-protected path must never pay for the extra server probe');
        } finally {
          tmux.probeTccServerHealth = origHealth;
        }
      });
    });
  });

  describe('GET /api/sessions/:project/preflight (#3202)', () => {
    let server;
    let http;
    let operatorHeaders;
    let projectsDir;
    let enginesModule;
    let origDetectEngine;

    function request(method, urlPath) {
      return new Promise((resolve, reject) => {
        const addr = server.address();
        const headers = operatorHeaders(server);
        const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try { parsed = JSON.parse(raw); } catch { parsed = raw; }
            resolve({ status: res.statusCode, body: parsed });
          });
        });
        req.on('error', reject);
        req.end();
      });
    }

    before(async () => {
      http = require('node:http');
      ({ operatorHeaders } = require('./_shared-docs-callers'));
      const { createServer } = require('../server');
      enginesModule = require('../lib/engines');
      // Ubuntu CI (check run 137499825988): no real claude/codex CLI on
      // PATH — see the identical note on `describe('preflightSessionLaunch')`.
      origDetectEngine = enginesModule.detectEngineAsync;
      enginesModule.detectEngineAsync = async () => ({ available: true, path: '/fake/bin/engine' });
      projectsDir = path.join(store._getBasePath(), 'projects');

      const dir = path.join(projectsDir, 'preflight-route-test');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-route-test', path: dir, engine: 'claude' });

      server = createServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    after(async () => {
      enginesModule.detectEngineAsync = origDetectEngine;
      await new Promise((resolve) => server.close(resolve));
    });

    it('returns 200 with the structured preflight payload for a healthy project', async () => {
      const res = await request('GET', '/api/sessions/preflight-route-test/preflight');
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.project, 'preflight-route-test');
    });

    it('returns 404 when the project row does not exist', async () => {
      const res = await request('GET', '/api/sessions/no-such-project-at-all/preflight');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'NOT_FOUND');
    });

    it('returns 200 with ok:false and a structured diagnostic for an unhealthy project', async () => {
      const dir = path.join(projectsDir, 'preflight-route-unhealthy');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-route-unhealthy', path: dir, engine: 'no-such-engine-anywhere' });
      const res = await request('GET', '/api/sessions/preflight-route-unhealthy/preflight');
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'ENGINE_BINARY_MISSING');
      assert.equal(res.body.canEditProperties, true);
    });
  });

  describe('POST /api/sessions/:project diagnostic enrichment (#3202)', () => {
    let server;
    let http;
    let operatorHeaders;
    let projectsDir;
    let enginesModule;
    let origDetectEngine;
    let origDetectEngineAsync;

    function request(method, urlPath, body) {
      return new Promise((resolve, reject) => {
        const addr = server.address();
        const bodyStr = body !== undefined ? JSON.stringify(body) : null;
        const headers = { 'Content-Type': 'application/json', ...operatorHeaders(server) };
        if (bodyStr !== null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
        const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try { parsed = JSON.parse(raw); } catch { parsed = raw; }
            resolve({ status: res.statusCode, body: parsed });
          });
        });
        req.on('error', reject);
        if (bodyStr !== null) req.write(bodyStr);
        req.end();
      });
    }

    before(async () => {
      http = require('node:http');
      ({ operatorHeaders } = require('./_shared-docs-callers'));
      const { createServer } = require('../server');
      enginesModule = require('../lib/engines');
      // Ubuntu CI (check run 137499825988): no real claude/codex CLI on
      // PATH — see the identical note on `describe('preflightSessionLaunch')`.
      // Needed here specifically for the malformed-config test below, whose
      // check sits after the engine checks in preflightSessionLaunch's own
      // order.
      origDetectEngine = enginesModule.detectEngine;
      origDetectEngineAsync = enginesModule.detectEngineAsync;
      enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/engine' });
      enginesModule.detectEngineAsync = async () => ({ available: true, path: '/fake/bin/engine' });
      projectsDir = path.join(store._getBasePath(), 'projects');
      server = createServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    after(async () => {
      enginesModule.detectEngine = origDetectEngine;
      enginesModule.detectEngineAsync = origDetectEngineAsync;
      await new Promise((resolve) => server.close(resolve));
    });

    it('a launch against an unregistered project still returns the plain 404 (no diagnostic — this happens before launchSession runs)', async () => {
      const res = await request('POST', '/api/sessions/no-such-project-at-all');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'NOT_FOUND');
      assert.equal(res.body.diagnostic, undefined);
    });

    it('a launch whose configured engine has no profile attaches a structured ENGINE_BINARY_MISSING diagnostic', async () => {
      const dir = path.join(projectsDir, 'preflight-launch-bad-engine');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-launch-bad-engine', path: dir, engine: 'no-such-engine-anywhere' });
      const res = await request('POST', '/api/sessions/preflight-launch-bad-engine');
      assert.equal(res.body.diagnostic.code, 'ENGINE_BINARY_MISSING');
      assert.equal(res.body.diagnostic.category, 'engine_binary_missing');
      assert.equal(res.body.canEditProperties, true);
      assert.ok(res.body.remediation);
    });

    // PRR-A R1 BLOCKING 3 (#3202): the non-mutating preflight gate now runs
    // in this route BEFORE launchSession is ever called, so a condition
    // launchSession itself only warns about (a missing/unreadable path —
    // #2401's pathHealthWarning, deliberately lenient for launchSession's
    // own direct callers) instead refuses HERE, structurally — not just
    // wired through launchSession's own enrichment. These three no longer
    // need a real engine CLI/tmux to reach, unlike the comment this block
    // used to carry: the gate catches them before any of that runs.
    it('a launch against a missing workspace path refuses with 404 WORKSPACE_MISSING, never reaching launchSession', async () => {
      const dir = path.join(projectsDir, 'preflight-launch-missing-path');
      store.projects.create({ name: 'preflight-launch-missing-path', path: dir, engine: 'claude' });
      const res = await request('POST', '/api/sessions/preflight-launch-missing-path');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'WORKSPACE_MISSING');
      assert.equal(res.body.diagnostic.category, 'workspace_missing');
      assert.equal(store.sessions.getActive(store.projects.getByName('preflight-launch-missing-path').id), null,
        'nothing was launched');
    });

    it('a launch against an unreadable workspace path refuses with 403 TCC_PERMISSION_DENIED, never reaching launchSession', async () => {
      if (process.getuid && process.getuid() === 0) return; // chmod 0 doesn't block root
      const dir = path.join(projectsDir, 'preflight-launch-blocked');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-launch-blocked', path: dir, engine: 'claude' });
      fs.chmodSync(dir, 0o000);
      try {
        const res = await request('POST', '/api/sessions/preflight-launch-blocked');
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'TCC_PERMISSION_DENIED');
        assert.equal(res.body.diagnostic.category, 'filesystem_permission_denied');
      } finally {
        fs.chmodSync(dir, 0o755);
      }
    });

    it('a launch with a malformed project.json refuses with 409 ENGINE_CONFIG_INVALID, never reaching launchSession', async () => {
      const dir = path.join(projectsDir, 'preflight-launch-malformed-config');
      fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), '{ not valid json');
      store.projects.create({ name: 'preflight-launch-malformed-config', path: dir, engine: 'claude' });
      const res = await request('POST', '/api/sessions/preflight-launch-malformed-config');
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(res.body.diagnostic.category, 'engine_auth_or_config_invalid');
    });

    it('R3: a TCC-protected workspace with an absent/dead-anchor tmux server reaches launchSession, never a route-level 403 (PRR-A R2 BLOCKING)', async () => {
      const sessionsLib = require('../lib/sessions');
      const tmuxLib = require('../lib/tmux');
      const origHomedir = os.homedir;
      const origHealth = tmuxLib.probeTccServerHealth;
      const origReadable = tmuxLib.probeTccReadable;
      const origLaunch = sessionsLib.launchSession;
      let launchSessionCalled = false;
      os.homedir = () => projectsDir;
      tmuxLib.probeTccServerHealth = () => ({ socket: 'x', running: false, anchorAlive: false, readable: null });
      tmuxLib.probeTccReadable = () => false; // default server can't read it right now either
      sessionsLib.launchSession = (name, opts) => {
        launchSessionCalled = true;
        // Stubbed: the real createSessionWithTccBootstrap/Terminal.app
        // bootstrap path is exercised and tested elsewhere (lib/tmux.js's
        // own suite) — this test's only claim is that the ROUTE reaches
        // this function at all for this scenario, not what it then does.
        return { session: null, primePrompt: null, ttydUrl: null, error: 'stubbed for this test' };
      };
      try {
        const dir = path.join(projectsDir, 'Documents', 'protected-repairable-route');
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name: 'protected-repairable-route', path: dir, engine: 'claude' });
        const res = await request('POST', '/api/sessions/protected-repairable-route');
        assert.equal(launchSessionCalled, true, 'the route must reach launchSession — a bootstrap-repairable state must never be refused with a route-level 403');
        assert.notEqual(res.status, 403);
      } finally {
        os.homedir = origHomedir;
        tmuxLib.probeTccServerHealth = origHealth;
        tmuxLib.probeTccReadable = origReadable;
        sessionsLib.launchSession = origLaunch;
      }
    });

    it('R4: a TCC-protected workspace with the server up+anchored but EXPLICITLY denied also reaches launchSession, never a route-level 403 (PRR-A R2 BLOCKING — createSessionWithTccBootstrap can still evict a stale server and re-bootstrap)', async () => {
      const sessionsLib = require('../lib/sessions');
      const tmuxLib = require('../lib/tmux');
      const origHomedir = os.homedir;
      const origHealth = tmuxLib.probeTccServerHealth;
      const origReadable = tmuxLib.probeTccReadable;
      const origLaunch = sessionsLib.launchSession;
      let launchSessionCalled = false;
      os.homedir = () => projectsDir;
      // Up, anchored, and EXPLICITLY denied — the case R3 itself still
      // classified as TCC_PERMISSION_DENIED for preflight's own purposes.
      // createSessionWithTccBootstrap's own stale-anchor-eviction + fresh
      // Terminal.app rebootstrap step (lib/tmux.js ~1418-1438) still runs
      // for exactly this combination, so the route must not preempt it.
      tmuxLib.probeTccServerHealth = () => ({ socket: 'x', running: true, anchorAlive: true, readable: false });
      tmuxLib.probeTccReadable = () => false; // default server can't read it either
      sessionsLib.launchSession = (name, opts) => {
        launchSessionCalled = true;
        return { session: null, primePrompt: null, ttydUrl: null, error: 'stubbed for this test' };
      };
      try {
        const dir = path.join(projectsDir, 'Documents', 'protected-genuinely-denied-route');
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name: 'protected-genuinely-denied-route', path: dir, engine: 'claude' });
        const res = await request('POST', '/api/sessions/protected-genuinely-denied-route');
        assert.equal(launchSessionCalled, true, 'the route must reach launchSession — createSessionWithTccBootstrap\'s own eviction/rebootstrap step must get the chance even here');
        assert.notEqual(res.status, 403);
      } finally {
        os.homedir = origHomedir;
        tmuxLib.probeTccServerHealth = origHealth;
        tmuxLib.probeTccReadable = origReadable;
        sessionsLib.launchSession = origLaunch;
      }
    });
  });
});

describe('private temp root in the pane environment (#1904)', () => {
  const sessions = require('../lib/sessions');
  const engineTempRoot = require('../lib/engine-temp-root');
  const project = { id: 7 };

  it('layers the root above the ambient floor and below the profile\'s own launch.env', () => {
    const tempEnv = { CLAUDE_CODE_TMPDIR: '/private/root', TANGLECLAW_LAUNCH_ID: 'from-root' };
    const env = sessions._paneEnvironment(project, { launch: { env: {} } }, 'launch-1', null, tempEnv);
    assert.equal(env.CLAUDE_CODE_TMPDIR, '/private/root');
    assert.equal(env.TANGLECLAW_LAUNCH_ID, 'from-root', 'the root layer sits above the floor');

    const operator = sessions._paneEnvironment(project, { launch: { env: { CLAUDE_CODE_TMPDIR: '/operator/choice' } } }, 'launch-1', null, tempEnv);
    assert.equal(operator.CLAUDE_CODE_TMPDIR, '/operator/choice', 'a profile that names the variable keeps it');
  });

  it('gives the pane this install\'s base directory, which a profile can still replace (#4010)', () => {
    const { baseDir } = require('../lib/tangleclaw-home');
    const env = sessions._paneEnvironment(project, { launch: { env: {} } }, 'launch-1', null);
    assert.equal(env.TANGLECLAW_HOME, baseDir());

    const operator = sessions._paneEnvironment(project, { launch: { env: { TANGLECLAW_HOME: '/operator/choice' } } }, 'launch-1', null);
    assert.equal(operator.TANGLECLAW_HOME, '/operator/choice');
  });

  it('adds nothing when no root applies', () => {
    const env = sessions._paneEnvironment(project, { launch: { env: {} } }, 'launch-1', null);
    assert.equal(env.CLAUDE_CODE_TMPDIR, undefined);
  });

  it('resolves against the store\'s live base, so a relocated store never touches the real home', () => {
    const seen = [];
    const original = engineTempRoot.resolve;
    engineTempRoot.resolve = (args) => { seen.push(args); return { state: 'not-declared', env: {} }; };
    try {
      sessions._privateTempRoot('claude', { capabilities: {} }, 'proj');
    } finally {
      engineTempRoot.resolve = original;
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0].baseDir, store._getBasePath());
    assert.equal(seen[0].engineId, 'claude');
  });

  it('summarizes each state for the launch result without leaking internals', () => {
    assert.equal(sessions._privateTempRootSummary({ state: 'not-declared', env: {} }), null);
    assert.deepEqual(sessions._privateTempRootSummary({ state: 'applied', dir: '/r', env: { X: '/r' } }), { state: 'applied', dir: '/r' });
    assert.deepEqual(sessions._privateTempRootSummary({ state: 'operator-set', env: {}, source: 'TangleClaw environment' }),
      { state: 'operator-set', source: 'TangleClaw environment' });
    const refused = sessions._privateTempRootSummary({
      state: 'refused', env: {},
      failure: { path: '/a', problem: 'world-writable', uid: 0 },
      remediation: 'fix /a',
      defaultRoot: { path: '/private/tmp', failure: { problem: 'world-writable' }, remediation: 'sudo chmod +t /private/tmp' }
    });
    assert.deepEqual(refused, {
      state: 'refused', refusedPath: '/a', problem: 'world-writable', remediation: 'fix /a',
      defaultRoot: { path: '/private/tmp', usable: false, remediation: 'sudo chmod +t /private/tmp' }
    });
  });
});


describe('POST /api/sessions/:project { async: true } holds its single-flight claim through a WebUI continuation (#3216 R4)', () => {
  let server;
  let http;
  let operatorHeaders;
  let sessionsLib;
  let base;

  function request(method, urlPath, body) {
    return new Promise((resolve, reject) => {
      const addr = server.address();
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      const headers = { 'Content-Type': 'application/json', ...operatorHeaders(server) };
      if (bodyStr !== null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
      const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (bodyStr !== null) req.write(bodyStr);
      req.end();
    });
  }

  before(async () => {
    // #3216 R4: each top-level describe in this file owns its own store
    // lifecycle (`describe('stored launch blockers...')`'s own identical
    // before/after is the established convention) — `describe('sessions',
    // ...)`'s own `after()` already closed the store this one inherited by
    // the time a LATER top-level block runs.
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-webui-single-flight-'));
    store._setBasePath(base);
    store.init();
    http = require('node:http');
    ({ operatorHeaders } = require('./_shared-docs-callers'));
    const { createServer } = require('../server');
    sessionsLib = require('../lib/sessions');
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('a second async launch for the same project, issued while the first\'s launchWebuiSession continuation is still pending, is refused 409', async () => {
    const conn = store.openclawConnections.create({
      name: 'webui-single-flight-conn', host: '192.0.2.50', sshUser: 'user', sshKeyPath: '/tmp/key',
      auditSecret: 'webui-single-flight-secret', defaultMode: 'webui', availableAsEngine: true
    });
    const dir = path.join(store._getBasePath(), 'projects', 'webui-single-flight-proj');
    fs.mkdirSync(dir, { recursive: true });
    store.projects.create({ name: 'webui-single-flight-proj', path: dir, engine: `openclaw:${conn.id}` });
    // launchSession's own `engines.resolveProfile`/availability check runs
    // before the webui branch -- stubbed the same way
    // `describe('POST /api/sessions/:project diagnostic enrichment')`
    // already does for an ordinary engine, so this never needs a real
    // openclaw-cli binary on PATH.
    const enginesModule = require('../lib/engines');
    const origDetectEngine = enginesModule.detectEngine;
    enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/openclaw-cli' });
    const origLaunchWebuiSession = sessionsLib.launchWebuiSession;
    let resolveWebui = null;
    sessionsLib.launchWebuiSession = () => new Promise((resolve) => { resolveWebui = resolve; });
    try {
      const first = await request('POST', '/api/sessions/webui-single-flight-proj', { async: true });
      assert.equal(first.status, 202);
      // Poll for the stub's OWN invocation (resolveWebui captured) rather
      // than a fixed tick count -- launchSession's webui branch returns
      // long before any tmux work, but the exact number of event-loop
      // phases between this HTTP response settling and the deferred
      // setImmediate actually running is not something to hardcode.
      const deadline = Date.now() + 5000;
      while (!resolveWebui && Date.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.ok(resolveWebui, 'launchWebuiSession was called -- the deferred launch reached the webui branch');
      const second = await request('POST', '/api/sessions/webui-single-flight-proj', { async: true });
      assert.equal(second.status, 409, JSON.stringify(second.body));
      assert.equal(second.body.code, 'ALREADY_STARTING');
    } finally {
      if (resolveWebui) {
        resolveWebui({ error: null, session: { id: 999999, engineId: `openclaw:${conn.id}`, startedAt: new Date().toISOString() } });
      }
      sessionsLib.launchWebuiSession = origLaunchWebuiSession;
      enginesModule.detectEngine = origDetectEngine;
      // Flush the (now-resolved) continuation so it does not leak into
      // a later test as an unawaited background promise.
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
});


describe('#3216 R5: snapshotExistingSessionIdsAsync matches the sync version exactly (PRR-A\'s own finding — the encoded transcript directory is not injective)', () => {
  const profileReconciler = require('../lib/profile-reconciler');
  let claudeHome;

  beforeEach(() => {
    claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-r5-claude-home-'));
  });

  afterEach(() => {
    fs.rmSync(claudeHome, { recursive: true, force: true });
  });

  it('absent: no history at all for this project — both resolve an empty set', async () => {
    const projectPath = '/Users/jasonvaughan/never-launched-anywhere';
    const syncResult = profileReconciler.snapshotExistingSessionIds(projectPath, 'claude', { claudeHome });
    const asyncResult = await profileReconciler.snapshotExistingSessionIdsAsync(projectPath, 'claude', { claudeHome });
    assert.deepEqual([...syncResult], []);
    assert.deepEqual([...asyncResult], []);
  });

  it('colliding: the project\'s own encoded directory also holds a DIFFERENT project\'s session (a different cwd) — only the real match is included, by either version', async () => {
    const projectPath = '/Users/jasonvaughan/colliding-project';
    const dir = path.join(claudeHome, 'projects', transcript._encodeDir(projectPath));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session-mine.jsonl'), `${JSON.stringify({ cwd: projectPath })}\n`);
    fs.writeFileSync(path.join(dir, 'session-other.jsonl'), `${JSON.stringify({ cwd: '/Users/jasonvaughan/a-different-real-path' })}\n`);
    const syncResult = profileReconciler.snapshotExistingSessionIds(projectPath, 'claude', { claudeHome });
    const asyncResult = await profileReconciler.snapshotExistingSessionIdsAsync(projectPath, 'claude', { claudeHome });
    assert.deepEqual([...syncResult], ['session-mine']);
    assert.deepEqual([...asyncResult], ['session-mine']);
  });

  it('alternate/split: this project\'s own real history is split between its expected encoded directory and a totally differently-named one (e.g. an older Claude Code encoding scheme) — BOTH ids are found, by either version', async () => {
    const projectPath = '/Users/jasonvaughan/split-history-project';
    const expectedDir = path.join(claudeHome, 'projects', transcript._encodeDir(projectPath));
    fs.mkdirSync(expectedDir, { recursive: true });
    fs.writeFileSync(path.join(expectedDir, 'session-A.jsonl'), `${JSON.stringify({ cwd: projectPath })}\n`);
    const altDir = path.join(claudeHome, 'projects', 'totally-unrelated-old-encoding');
    fs.mkdirSync(altDir, { recursive: true });
    fs.writeFileSync(path.join(altDir, 'session-B.jsonl'), `${JSON.stringify({ cwd: projectPath })}\n`);
    const syncResult = profileReconciler.snapshotExistingSessionIds(projectPath, 'claude', { claudeHome });
    const asyncResult = await profileReconciler.snapshotExistingSessionIdsAsync(projectPath, 'claude', { claudeHome });
    assert.deepEqual([...syncResult].sort(), ['session-A', 'session-B']);
    assert.deepEqual([...asyncResult].sort(), ['session-A', 'session-B']);
  });
});


describe('_ensureGrokFolderTrust (#3373)', () => {
  let sessions;
  let tmpDir;

  before(() => {
    sessions = require('../lib/sessions');
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-grok-trust-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function tomlPath() {
    return path.join(tmpDir, '.grok', 'trusted_folders.toml');
  }

  it('creates ~/.grok/trusted_folders.toml with the project\'s own table when none exists yet', () => {
    const written = sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    assert.equal(written, true);
    const content = fs.readFileSync(tomlPath(), 'utf8');
    assert.match(content, /\[folders\."\/repo\/p1"\]/);
    assert.match(content, /trusted = true/);
  });

  it('appends a second project\'s table, preserving the first\'s exactly', () => {
    sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    const written = sessions._ensureGrokFolderTrust('/repo/p2', { homedir: () => tmpDir });
    assert.equal(written, true);
    const content = fs.readFileSync(tomlPath(), 'utf8');
    assert.match(content, /\[folders\."\/repo\/p1"\][^[]*trusted = true/);
    assert.match(content, /\[folders\."\/repo\/p2"\][^[]*trusted = true/);
  });

  it('is a no-op (returns false, writes nothing new) when the project is already trusted', () => {
    sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    const before = fs.readFileSync(tomlPath(), 'utf8');
    const written = sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    assert.equal(written, false);
    const after = fs.readFileSync(tomlPath(), 'utf8');
    assert.equal(after, before);
    assert.equal((after.match(/\/repo\/p1/g) || []).length, 1, 'never a duplicate table for the same project');
  });

  it('escapes a double quote and a backslash in the project path so the TOML key stays well-formed', () => {
    sessions._ensureGrokFolderTrust('/repo/weird"path\\here', { homedir: () => tmpDir });
    const content = fs.readFileSync(tomlPath(), 'utf8');
    assert.match(content, /\[folders\."\/repo\/weird\\"path\\\\here"\]/);
  });

  it('never throws, and returns false, when the dependency it is given throws (e.g. an unreadable home directory)', () => {
    assert.doesNotThrow(() => {
      const written = sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => { throw new Error('boom'); } });
      assert.equal(written, false);
    });
  });

  it('never throws, and returns false, when writeFile itself fails', () => {
    const written = sessions._ensureGrokFolderTrust('/repo/p1', {
      homedir: () => tmpDir,
      writeFile: () => { throw new Error('disk full'); }
    });
    assert.equal(written, false);
    assert.ok(!fs.existsSync(tomlPath()), 'a failed write must not leave a partial file behind');
  });
});

describe('_preseedFolderTrust (#3702)', () => {
  let sessions;
  const project = { id: 7, name: 'trust-proj', path: '/repo/trust-proj' };

  before(() => {
    sessions = require('../lib/sessions');
  });

  /** Seams that record each writer call and audit row instead of touching a real store. */
  function seams(answer) {
    const calls = { ensure: [], grok: [], audit: [] };
    return {
      calls,
      deps: {
        ensure: (engine, p) => { calls.ensure.push([engine, p]); return answer; },
        grok: (p) => { calls.grok.push(p); return answer.written; },
        logActivity: (e) => calls.audit.push(e)
      }
    };
  }

  it('touches no trust store unless the project says exactly acceptFolderTrust: true', () => {
    for (const cfg of [null, {}, { acceptFolderTrust: false }, { acceptFolderTrust: 'true' }, { acceptFolderTrust: 1 }]) {
      for (const engine of ['antigravity', 'claude', 'codex', 'grok']) {
        const { calls, deps } = seams({ written: true, reason: 'seeded', store: '/s' });
        assert.equal(sessions._preseedFolderTrust(project, cfg, engine, deps).reason, 'not-opted-in', `${JSON.stringify(cfg)} ${engine}`);
        assert.deepEqual(calls, { ensure: [], grok: [], audit: [] });
      }
    }
  });

  it('seeds every engine-native writer through lib/folder-trust and records each write as launch.folder_trust_preseeded', () => {
    for (const engine of ['antigravity', 'claude', 'codex', 'grok']) {
      const { calls, deps } = seams({ written: true, reason: 'seeded', store: `/home/${engine}-store` });
      if (engine === 'grok') delete deps.grok;
      const r = sessions._preseedFolderTrust(project, { acceptFolderTrust: true }, engine, deps);
      assert.equal(r.written, true);
      assert.deepEqual(calls.ensure, [[engine, '/repo/trust-proj']]);
      assert.equal(calls.audit.length, 1);
      assert.equal(calls.audit[0].eventType, sessions.FOLDER_TRUST_PRESEEDED_EVENT);
      assert.equal(calls.audit[0].eventType, 'launch.folder_trust_preseeded');
      assert.equal(calls.audit[0].projectId, 7);
      assert.equal(calls.audit[0].sessionId, null, 'logged before the session row exists');
      assert.deepEqual(calls.audit[0].detail, { projectName: 'trust-proj', workDir: '/repo/trust-proj', engine, store: `/home/${engine}-store`, acceptFolderTrust: true });
    }
  });

  it('keeps the legacy Grok boolean seam for isolated callers and records a write the same way', () => {
    const { calls, deps } = seams({ written: true });
    assert.equal(sessions._preseedFolderTrust(project, { acceptFolderTrust: true }, 'grok', deps).written, true);
    assert.deepEqual(calls.grok, ['/repo/trust-proj']);
    assert.deepEqual(calls.ensure, []);
    assert.equal(calls.audit.length, 1);
    assert.equal(calls.audit[0].detail.engine, 'grok');
  });

  it('records nothing when nothing was written (already trusted, no store, no writer for the engine)', () => {
    for (const reason of ['already-trusted', 'no-store', 'no-writer', 'entry-exists']) {
      const { calls, deps } = seams({ written: false, reason, store: null });
      assert.equal(sessions._preseedFolderTrust(project, { acceptFolderTrust: true }, 'aider', deps).reason, reason);
      assert.deepEqual(calls.audit, []);
    }
  });

  it('never throws: a writer or audit failure leaves the launch to go ahead', () => {
    assert.equal(sessions._preseedFolderTrust(project, { acceptFolderTrust: true }, 'claude', { ensure: () => { throw new Error('boom'); } }).reason, 'error');
    const r = sessions._preseedFolderTrust(project, { acceptFolderTrust: true }, 'claude', {
      ensure: () => ({ written: true, reason: 'seeded', store: '/s' }), logActivity: () => { throw new Error('db gone'); }
    });
    assert.equal(r.written, true, 'the write stands even though its audit row failed');
  });
});
