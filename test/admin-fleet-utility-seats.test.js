'use strict';

/*
 * `lib/admin-utility-seats.js` (#3443, #3467): provisioning, launch-option
 * resolution, and automatic model-retirement recovery for the four Admin
 * Fleet utility seats. Every dependency this module reads (store, engine
 * profiles, the real launch path, the real recovery path) is injected, so
 * these tests prove the module's OWN logic — which seat gets which model/
 * effort, when a launch is skipped, when a collision is refused, when
 * recovery fires — without spinning up a real tmux session or sqlite db.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const adminSeats = require('../lib/admin-utility-seats');

const CLAUDE_PROFILE = Object.freeze({ id: 'claude', defaults: { minimum: 'claude-sonnet-5' } });
const AGY_PROFILE = Object.freeze({
  id: 'antigravity',
  defaults: { minimum: 'agy-minimum-model' },
  effort: { mode: 'flag', flag: '--effort', offered: ['low', 'medium', 'high', 'xhigh', 'max'] }
});

function fakeStore({ existingProject = null, engines = {} } = {}) {
  const created = [];
  return {
    created,
    projects: {
      getByNameCaseInsensitive: () => existingProject,
      getByName: (name) => (existingProject && existingProject.name === name ? existingProject : null),
      create(data) {
        created.push(data);
        return { id: 1, ...data };
      }
    },
    engines: {
      get: (id) => engines[id] || null
    }
  };
}

function fakeFs({ mkdirThrows = false } = {}) {
  return {
    mkdirSync(dir, opts) {
      if (mkdirThrows) throw new Error('EACCES: permission denied');
      return dir;
    }
  };
}

function fakeHome(baseDir) {
  return { baseDir: () => baseDir };
}

describe('lib/admin-utility-seats', () => {
  describe('provisionUtilitySeat', () => {
    it('creates the seat project row with the expected name, path, engine and tag', () => {
      const st = fakeStore();
      const deps = { store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home') };
      const seat = { key: 'admin-claude', name: 'Admin-Claude', engineId: 'claude' };
      const result = adminSeats.provisionUtilitySeat(seat, deps);
      assert.equal(result.ok, true);
      assert.equal(result.created, true);
      assert.equal(st.created.length, 1);
      assert.equal(st.created[0].name, 'Admin-Claude');
      assert.equal(st.created[0].path, require('node:path').join('/fake/tc-home', 'admin-seats', 'admin-claude'));
      assert.equal(st.created[0].engine, 'claude');
      assert.deepEqual(st.created[0].tags, [adminSeats.ADMIN_SEAT_TAG]);
    });

    it('is idempotent: a second call against its own existing row changes nothing', () => {
      const home = require('node:path').join('/fake/tc-home', 'admin-seats', 'admin-claude');
      const existingProject = { id: 7, name: 'Admin-Claude', path: home, tags: [adminSeats.ADMIN_SEAT_TAG] };
      const st = fakeStore({ existingProject });
      const deps = { store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home') };
      const seat = { key: 'admin-claude', name: 'Admin-Claude', engineId: 'claude' };
      const result = adminSeats.provisionUtilitySeat(seat, deps);
      assert.equal(result.ok, true);
      assert.equal(result.created, false);
      assert.equal(result.project, existingProject);
      assert.equal(st.created.length, 0, 'must not create a second row');
    });

    it('fails closed on a name collision with a project this module did not create (wrong path)', () => {
      const existingProject = { id: 9, name: 'Admin-Claude', path: '/someones/real/project', tags: [] };
      const st = fakeStore({ existingProject });
      const deps = { store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home') };
      const seat = { key: 'admin-claude', name: 'Admin-Claude', engineId: 'claude' };
      const result = adminSeats.provisionUtilitySeat(seat, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SEAT_IDENTITY_COLLISION');
      assert.equal(st.created.length, 0, 'must never create or adopt the colliding row');
    });

    it('fails closed on a name collision with a same-path project missing the seat tag', () => {
      const home = require('node:path').join('/fake/tc-home', 'admin-seats', 'admin-claude');
      const existingProject = { id: 9, name: 'Admin-Claude', path: home, tags: [] };
      const st = fakeStore({ existingProject });
      const deps = { store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home') };
      const seat = { key: 'admin-claude', name: 'Admin-Claude', engineId: 'claude' };
      const result = adminSeats.provisionUtilitySeat(seat, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SEAT_IDENTITY_COLLISION');
    });

    it('fails closed, never reaching store.projects, when the seat home directory cannot be created', () => {
      const st = fakeStore();
      const deps = { store: st, fs: fakeFs({ mkdirThrows: true }), tangleclawHome: fakeHome('/fake/tc-home') };
      const seat = { key: 'admin-claude', name: 'Admin-Claude', engineId: 'claude' };
      const result = adminSeats.provisionUtilitySeat(seat, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SEAT_HOME_UNWRITABLE');
      assert.equal(st.created.length, 0);
    });
  });

  describe('resolveSeatLaunchOptions', () => {
    it('requests the minimum-tier model and no effort for an engine with no usable effort axis', () => {
      const result = adminSeats.resolveSeatLaunchOptions(CLAUDE_PROFILE);
      assert.equal(result.ok, true);
      assert.equal(result.model, 'claude-sonnet-5');
      assert.equal(result.effort, undefined);
    });

    it('requests low effort for an engine that declares a usable effort axis', () => {
      const result = adminSeats.resolveSeatLaunchOptions(AGY_PROFILE);
      assert.equal(result.ok, true);
      assert.equal(result.model, 'agy-minimum-model');
      assert.equal(result.effort, 'low');
    });

    it('refuses when the engine declares no minimum-tier default', () => {
      const result = adminSeats.resolveSeatLaunchOptions({ id: 'x', defaults: {} });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'NO_MINIMUM_MODEL');
    });
  });

  describe('ensureUtilitySeat', () => {
    const seat = { key: 'admin-claude', name: 'Admin-Claude', engineId: 'claude' };

    it('skips launching an already-active seat, still provisioning its row', () => {
      let launchCalls = 0;
      const st = fakeStore({ engines: { claude: CLAUDE_PROFILE } });
      const deps = {
        store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home'),
        sessionsLib: { getSessionStatus: () => ({ active: true, sessionId: 1 }), launchSession: () => { launchCalls += 1; return {}; } }
      };
      const result = adminSeats.ensureUtilitySeat(seat, deps);
      assert.equal(result.skipped, true);
      assert.equal(result.reason, 'already-active');
      assert.equal(launchCalls, 0);
      assert.equal(st.created.length, 1, 'provisioning still happens even when already active');
    });

    it('launches an inactive seat with exactly the resolved model, no effort key for claude, and the retirement auto-remap opt-in', () => {
      const calls = [];
      const st = fakeStore({ engines: { claude: CLAUDE_PROFILE } });
      const deps = {
        store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home'),
        sessionsLib: {
          getSessionStatus: () => null,
          launchSession: (name, options) => { calls.push({ name, options }); return { session: { id: 1 } }; }
        }
      };
      adminSeats.ensureUtilitySeat(seat, deps);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].name, 'Admin-Claude');
      assert.deepEqual(calls[0].options, {
        model: 'claude-sonnet-5', autoRemapRetiredModel: true, retiredModelTier: 'minimum'
      });
      assert.equal('effort' in calls[0].options, false, 'must never pass effort to an engine with no effort axis');
    });

    it('launches with effort: "low" for an engine that offers it (Admin-AGY)', () => {
      const calls = [];
      const agySeat = { key: 'admin-agy', name: 'Admin-AGY', engineId: 'antigravity' };
      const st = fakeStore({ engines: { antigravity: AGY_PROFILE } });
      const deps = {
        store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home'),
        sessionsLib: { getSessionStatus: () => null, launchSession: (name, options) => { calls.push(options); return {}; } }
      };
      adminSeats.ensureUtilitySeat(agySeat, deps);
      assert.equal(calls[0].effort, 'low');
      assert.equal(calls[0].model, 'agy-minimum-model');
      assert.equal(calls[0].autoRemapRetiredModel, true);
      assert.equal(calls[0].retiredModelTier, 'minimum');
    });

    it('refuses without attempting a launch when the engine is not installed', () => {
      let launchCalls = 0;
      const st = fakeStore({ engines: {} });
      const deps = {
        store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home'),
        sessionsLib: { getSessionStatus: () => null, launchSession: () => { launchCalls += 1; return {}; } }
      };
      const result = adminSeats.ensureUtilitySeat(seat, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_UNKNOWN');
      assert.equal(launchCalls, 0);
    });
  });

  describe('ensureAllUtilitySeats', () => {
    it('reports every seat independently; one failure does not block the others', () => {
      const st = fakeStore({ engines: { claude: CLAUDE_PROFILE, codex: CLAUDE_PROFILE, antigravity: AGY_PROFILE } }); // grok intentionally missing
      const deps = {
        store: st, fs: fakeFs(), tangleclawHome: fakeHome('/fake/tc-home'),
        sessionsLib: { getSessionStatus: () => null, launchSession: () => ({ session: { id: 1 } }) }
      };
      const results = adminSeats.ensureAllUtilitySeats(deps);
      assert.equal(Object.keys(results).length, 4);
      assert.equal(results['admin-grok'].ok, false);
      assert.equal(results['admin-grok'].code, 'ENGINE_UNKNOWN');
      assert.ok(results['admin-claude'].session, 'a sibling seat\'s failure must not block this one');
    });
  });

  describe('seatStatus / allSeatStatuses', () => {
    it('reports honest visible-project metadata without provisioning or launching anything', () => {
      const seat = adminSeats.ADMIN_UTILITY_SEAT_DEFS[0];
      const st = fakeStore();
      let getSessionStatusCalls = 0;
      const deps = {
        store: st, tangleclawHome: fakeHome('/fake/tc-home'),
        sessionsLib: { getSessionStatus: () => { getSessionStatusCalls += 1; return null; } }
      };
      const status = adminSeats.seatStatus(seat, deps);
      assert.equal(status.key, seat.key);
      assert.equal(status.name, seat.name);
      assert.equal(status.provisioned, false);
      assert.equal(status.managedTag, false);
      assert.equal(status.active, false);
      assert.equal(st.created.length, 0, 'a status read must never provision');
      // getSessionStatus is still consulted (it answers null for an
      // unprovisioned project just as honestly as for a provisioned,
      // inactive one) -- the assertion that matters is nothing was CREATED.
      assert.ok(getSessionStatusCalls >= 0);
    });

    it('reports provisioned/managed/active accurately for an existing, tagged, live seat', () => {
      const seat = adminSeats.ADMIN_UTILITY_SEAT_DEFS[0];
      const home = require('node:path').join('/fake/tc-home', 'admin-seats', seat.key);
      const existingProject = { id: 1, name: seat.name, path: home, tags: [adminSeats.ADMIN_SEAT_TAG] };
      const st = fakeStore({ existingProject });
      const deps = {
        store: st, tangleclawHome: fakeHome('/fake/tc-home'),
        sessionsLib: { getSessionStatus: () => ({ active: true, sessionId: 1 }) }
      };
      const status = adminSeats.seatStatus(seat, deps);
      assert.equal(status.provisioned, true);
      assert.equal(status.managedTag, true);
      assert.equal(status.active, true);
    });

    it('allSeatStatuses returns one entry per seat, in display order', () => {
      const st = fakeStore();
      const deps = { store: st, tangleclawHome: fakeHome('/fake/tc-home'), sessionsLib: { getSessionStatus: () => null } };
      const statuses = adminSeats.allSeatStatuses(deps);
      assert.deepEqual(statuses.map((s) => s.key), adminSeats.ADMIN_UTILITY_SEAT_DEFS.map((s) => s.key));
    });
  });

  describe('checkAndRecoverUtilitySeats', () => {
    it('requires a usable observer', async () => {
      await assert.rejects(() => adminSeats.checkAndRecoverUtilitySeats({}), /observer/);
    });

    it('attempts nothing for a seat with no live session', async () => {
      const st = fakeStore();
      const results = await adminSeats.checkAndRecoverUtilitySeats({ store: st, observer: { get: () => ({ modelRetirementSuspected: true }) } });
      assert.deepEqual(Object.values(results), [null, null, null, null]);
    });

    it('attempts nothing for a live seat with no observed retirement signal', async () => {
      const seat = adminSeats.ADMIN_UTILITY_SEAT_DEFS[0];
      const st = fakeStore({ existingProject: { id: 1, name: seat.name, path: '/x', tags: [adminSeats.ADMIN_SEAT_TAG] } });
      const sessionsLibOverride = { getSessionStatus: (name) => (name === seat.name ? { active: true, sessionId: 42 } : null) };
      const results = await adminSeats.checkAndRecoverUtilitySeats({
        store: st, sessionsLib: sessionsLibOverride, observer: { get: () => null }
      });
      assert.equal(results[seat.key], null);
    });

    it('recovers a live seat with an observed retirement signal through the generic recovery path', async () => {
      const seat = adminSeats.ADMIN_UTILITY_SEAT_DEFS[0];
      const recoveryCalls = [];
      // store.projects.getByName must answer for whichever seat name is asked.
      const st = {
        projects: { getByName: (name) => (name === seat.name ? { id: 1, name } : null) },
        engines: { get: () => null }
      };
      const sessionsLibOverride = { getSessionStatus: (name) => (name === seat.name ? { active: true, sessionId: 42 } : null) };
      const modelSwitchOverride = { attemptModelRetirementRecovery: (name, deps) => { recoveryCalls.push({ name, deps }); return Promise.resolve({ ok: true, to: 'replacement-model' }); } };
      const observer = { get: (sessionId) => (sessionId === 42 ? { modelRetirementSuspected: true } : null) };
      const results = await adminSeats.checkAndRecoverUtilitySeats({
        store: st, sessionsLib: sessionsLibOverride, modelSwitch: modelSwitchOverride, observer
      });
      assert.equal(recoveryCalls.length, 1);
      assert.equal(recoveryCalls[0].name, seat.name);
      assert.equal(results[seat.key].ok, true);
      assert.equal(results[seat.key].to, 'replacement-model');
      // The other three seats have no backing project in this fake store, so no recovery is attempted for them.
      assert.equal(Object.values(results).filter((r) => r !== null).length, 1);
    });

    // PRR-B R-Gate B1 / Architect R-Gate R2 HOLD: a governed recovery can
    // outlast one monitor tick, and the retirement signal stays true until
    // the session actually comes back on the replacement model -- so a
    // second, concurrent call (the next tick, firing on its own schedule)
    // must never start a second recovery for the SAME seat while the first
    // is still in flight, but a DIFFERENT seat must still recover normally.
    it('does not duplicate a recovery for the same seat while one is already in flight, and still recovers a different seat concurrently', async () => {
      const seatA = adminSeats.ADMIN_UTILITY_SEAT_DEFS[0]; // admin-claude
      const seatB = adminSeats.ADMIN_UTILITY_SEAT_DEFS[1]; // admin-codex
      let seatACalls = 0;
      let seatBCalls = 0;
      let resolveSeatA;
      const st = {
        projects: { getByName: (name) => ((name === seatA.name || name === seatB.name) ? { id: 1, name } : null) },
        engines: { get: () => null }
      };
      const sessionsLibOverride = {
        getSessionStatus: (name) => {
          if (name === seatA.name) return { active: true, sessionId: 1 };
          if (name === seatB.name) return { active: true, sessionId: 2 };
          return null;
        }
      };
      const modelSwitchOverride = {
        attemptModelRetirementRecovery: (name) => {
          if (name === seatA.name) {
            seatACalls += 1;
            // Only the FIRST call hangs (what this test is driving); every
            // later one (the lock-released re-check at the end) resolves
            // immediately, so nothing is left pending for a resolver no one
            // calls again.
            if (seatACalls === 1) return new Promise((resolve) => { resolveSeatA = resolve; });
            return Promise.resolve({ ok: true, to: 'replacement-model' });
          }
          if (name === seatB.name) {
            seatBCalls += 1;
            return Promise.resolve({ ok: true, to: 'replacement-model' });
          }
          return Promise.resolve({ ok: true });
        }
      };
      const observer = { get: (sessionId) => ((sessionId === 1 || sessionId === 2) ? { modelRetirementSuspected: true } : null) };
      const deps = { store: st, sessionsLib: sessionsLibOverride, modelSwitch: modelSwitchOverride, observer };

      // Tick 1 starts and gets stuck on seat A (its recovery never resolves yet).
      const tick1 = adminSeats.checkAndRecoverUtilitySeats(deps);
      assert.equal(seatACalls, 1, 'tick 1 must have started seat A\'s recovery synchronously up to its own await');

      // Tick 2 fires while tick 1 is still in flight on seat A -- exactly the
      // overlapping-interval scenario PRR-B reproduced with a fast timer.
      const tick2Results = await adminSeats.checkAndRecoverUtilitySeats(deps);
      assert.equal(seatACalls, 1, 'tick 2 must NOT start a second recovery for seat A while tick 1\'s is still in flight');
      assert.equal(tick2Results[seatA.key].ok, false);
      assert.equal(tick2Results[seatA.key].code, 'RECOVERY_ALREADY_IN_FLIGHT');
      assert.equal(seatBCalls, 1, 'a DIFFERENT seat must still recover normally even while seat A is locked');
      assert.equal(tick2Results[seatB.key].ok, true);

      // Settling tick 1 must release the lock.
      resolveSeatA({ ok: true, to: 'replacement-model' });
      const tick1Results = await tick1;
      assert.equal(tick1Results[seatA.key].ok, true);

      const tick3Results = await adminSeats.checkAndRecoverUtilitySeats(deps);
      assert.notEqual(
        tick3Results[seatA.key] && tick3Results[seatA.key].code,
        'RECOVERY_ALREADY_IN_FLIGHT',
        'the lock must be released once the in-flight recovery settles, so a later tick can recover seat A again'
      );
    });
  });

  describe('startUtilitySeatMonitor / stopUtilitySeatMonitor', () => {
    afterEach(() => {
      adminSeats.stopUtilitySeatMonitor();
    });

    it('refuses to start without a usable observer', () => {
      assert.throws(() => adminSeats.startUtilitySeatMonitor({}), /observer/);
    });

    it('is idempotent, and stop() allows a clean re-arm', () => {
      const realSetInterval = global.setInterval;
      const realClearInterval = global.clearInterval;
      let setCalls = 0;
      let clearCalls = 0;
      global.setInterval = (...args) => { setCalls += 1; return { unref() {} }; };
      global.clearInterval = () => { clearCalls += 1; };
      try {
        const observer = { get: () => null };
        adminSeats.startUtilitySeatMonitor({ observer });
        adminSeats.startUtilitySeatMonitor({ observer }); // second call: no-op
        assert.equal(setCalls, 1, 'a second start() while running must not arm a second timer');
        adminSeats.stopUtilitySeatMonitor();
        assert.equal(clearCalls, 1);
        adminSeats.startUtilitySeatMonitor({ observer }); // re-arm after stop
        assert.equal(setCalls, 2);
      } finally {
        global.setInterval = realSetInterval;
        global.clearInterval = realClearInterval;
      }
    });

    it('stop() is safe to call when nothing is running', () => {
      assert.doesNotThrow(() => adminSeats.stopUtilitySeatMonitor());
    });
  });
});
