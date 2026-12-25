'use strict';

// #3481: carrying out quota rebalances (lib/fleet-rebalance-executor.js) and
// its five routes in lib/routes/v6-fleets.js. Moves run through the real
// lib/model-switch.js. Only what would need a live pane is faked: the boundary
// facts, the wrap, the launch, the quota reader and the outgoing notice.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const executor = require('../lib/fleet-rebalance-executor');
const modelSwitch = require('../lib/model-switch');
const fleetSuccession = require('../lib/fleet-succession');
const { createV6FleetsRouter } = require('../lib/routes/v6-fleets');

const MIN = 60000;
const CLAUDE = { engine: 'claude', model: 'claude-opus-5-6' };
const GROK = { engine: 'grok', model: 'grok-4.7' };
const AIDER = { engine: 'aider', model: 'deepseek-v3' };
const ACTOR = 'operator:pat';

let tempDir;
let prevBase;
let counter = 0;
/** The world the fakes describe; every test starts with a healthy one. */
let world;

before(() => {
  prevBase = store._getBasePath();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rebalance-'));
  store.close();
  store._setBasePath(tempDir);
  store.init();
});

after(() => {
  store.close();
  store._setBasePath(prevBase);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  executor._resetForTests();
  world = {
    nowMs: Date.parse('2026-12-24T12:00:00Z'), left: { claude: 90, grok: 90 }, ageMs: MIN, resetsAt: '2026-12-24T15:00:00.000Z',
    activity: {}, blockers: {}, owed: 0, control: null, launchError: null, wrap: null,
    notices: [], probes: [], switches: [], launches: [], background: []
  };
});

/** Quota records as `readQuotaHeadroom` gives them, from `world`. @returns {object} */
function headroom() {
  return {
    nowMs: world.nowMs,
    records: Object.entries(world.left).map(([engine, remainingPct]) => ({
      provider: engine, engine, poolId: engine, windowKind: 'fiveHour', unit: 'percent', remainingPct, remaining: null, limit: null,
      resetsAt: world.resetsAt, freshnessMs: world.ageMs
    })),
    problems: []
  };
}

/** Start a session as a launch does: on the engine and model the project is set to. @returns {{session: object}} */
function launch(name, opts = {}) {
  world.launches.push(name);
  const project = store.projects.getByName(name);
  if (world.launchError && opts.engineOverride) return { session: null, error: world.launchError };
  return { session: store.sessions.start({ projectId: project.id, engineId: opts.engineOverride || project.engineId, tmuxSession: name, primePrompt: null }) };
}

/** The seams: everything outside this process, described by `world`. @returns {object} */
function deps(overrides = {}) {
  return {
    now: () => world.nowMs,
    observer: { get: (sessionId) => ({ activity: world.activity[store.sessions.get(sessionId).projectId] || 'at-rest' }) },
    readHeadroom: async () => headroom(),
    refreshProbe: async (engine) => { world.probes.push(engine); },
    checkControl: () => world.control,
    owedReplies: () => world.owed,
    sendNotice: async (_groupId, text) => { world.notices.push(text); return true; },
    background: (work) => { world.background.push(work); },
    launchSeat: (name) => launch(name),
    switchSeat: (name, opts, switchDeps) => {
      world.switches.push({ name, ...opts });
      return modelSwitch.switchSessionModel(name, opts, {
        ...switchDeps,
        checkBoundary: ({ project }) => ({ atBoundary: !world.blockers[project.id], blockers: world.blockers[project.id] || [], details: {} }),
        triggerWrap: async (projectName) => {
          const session = store.sessions.getActive(store.projects.getByName(projectName).id);
          if (world.wrap) await world.wrap(session);
          store.sessions.wrap(session.id, 'wrapped for the switch');
          return { ok: true, lifecycleCompleted: true, sessionId: session.id };
        },
        launchSession: launch
      });
    },
    ...overrides
  };
}

/** A fleet of `n` running seats, by default all on claude with claude as their primary and grok to fall back to. */
function fleet(n, layer = {}, more = {}) {
  counter += 1;
  const group = store.projectGroups.create({ name: `fleet-${counter}` });
  const ids = [];
  for (let i = 0; i < n; i++) {
    const dir = path.join(tempDir, `seat-${counter}-${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const project = store.projects.create({ name: `seat-${counter}-${i}`, path: dir, engine: 'claude' });
    store.projectConfig.save(dir, { ...store.projectConfig.load(dir), ...CLAUDE, defaultLaunchMode: 'bypassPermissions' });
    store.projectGroups.addMember(group.id, project.id);
    ids.push(project.id);
    launch(project.name);
  }
  world.launches = [];
  const policy = { fleet: { mode: 'auto-boundary', primary: CLAUDE, fallbackChain: [GROK], priority: 'P3', ...layer }, ...more };
  const written = executor.writePolicy(group.id, { expectedRevision: 0, policy }, ACTOR, deps());
  assert.equal(written.ok, true, JSON.stringify(written));
  return { groupId: group.id, ids, id: ids[0], policy };
}

const run = (groupId, d) => executor.runFleet(groupId, d || deps());
const engineOf = (id) => (store.sessions.getActive(id) || {}).engineId;
const configOf = (id) => store.projectConfig.load(store.projects.get(id).path);
const seatOf = (groupId, id) => executor.readPolicy(groupId).seats.find((s) => s.seatId === String(id));
const audits = (type, projectId) => store.activity.query({ eventType: `fleet.rebalance_${type}`, ...(projectId ? { projectId } : {}), limit: 100 });

describe('moving a seat at its boundary (#3481)', () => {
  it('moves an idle seat off an engine that runs low, and records and announces it', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    await run(groupId);
    assert.equal(engineOf(id), 'grok');
    assert.equal(configOf(id).model, GROK.model);
    assert.deepEqual([world.switches[0].mode, world.switches[0].forceRelaunch], ['boundary', true]);
    const seat = seatOf(groupId, id);
    assert.equal(seat.queued, null);
    assert.deepEqual([seat.lastMove.action, seat.lastMove.atMs, seat.lastMove.resetsAt], ['shed', world.nowMs, world.resetsAt]);
    const [moved] = audits('moved', id);
    assert.deepEqual([moved.detail.actor, moved.detail.from, moved.detail.to], ['system:fleet-balancer', CLAUDE, GROK]);
    assert.equal(audits('queued', id).length, 1);
    assert.match(world.notices[0], /queued for 1 seat.*claude\/claude-opus-5-6 to grok\/grok-4\.7/);
    assert.match(world.notices[1], /moved from claude\/claude-opus-5-6 to grok\/grok-4\.7 \(burst-hard\)/);
  });

  it('waits while the seat works, and says what for', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    const waits = async (reason) => {
      await run(groupId);
      assert.equal(engineOf(id), 'claude');
      assert.equal(seatOf(groupId, id).queued.state, 'waiting');
      assert.match(seatOf(groupId, id).queued.waitingFor[0], reason);
    };
    world.activity[id] = 'busy';
    await waits(/not at rest \(busy\)/);
    world.activity[id] = 'unknown';
    await waits(/not at rest \(unknown\)/);
    world.activity[id] = 'at-rest';
    world.owed = 2;
    await waits(/2 message\(s\) still need a reply/);
    world.owed = 0;
    world.control = { message: 'this lane is on HOLD' };
    await waits(/on HOLD/);
    assert.equal(world.switches.length, 0, 'nothing was asked of the switch so far');
    world.control = null;
    world.blockers[id] = ['git worktree is not clean'];
    await waits(/worktree is not clean/);
    assert.deepEqual([audits('queued', id).length, world.notices.length], [1, 1], 'one record and one notice, however long it waits');
    world.blockers = {};
    await run(groupId);
    assert.equal(engineOf(id), 'grok');
  });

  it('waits while a coordinator rotation is running', async (t) => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    t.mock.method(store.coordinatorRotations, 'getOpenForProject', (projectId) => (projectId === id ? { id: 'r1' } : null));
    await run(groupId);
    assert.deepEqual([seatOf(groupId, id).queued.waitingFor, world.switches.length], [['a coordinator rotation is running'], 0]);
  });

  it('moves a seat of two fleets once, not twice at the same time', async () => {
    const { groupId, id, policy } = fleet(1);
    const other = store.projectGroups.create({ name: `${groupId}-other` });
    store.projectGroups.addMember(other.id, id);
    executor.writePolicy(other.id, { expectedRevision: 0, policy }, ACTOR);
    world.left.claude = 5;
    let release;
    const wrapping = new Promise((started) => { world.wrap = () => { started(); return new Promise((done) => { release = done; }); }; });
    const first = run(groupId);
    await wrapping;
    await run(other.id);
    assert.deepEqual(seatOf(other.id, id).queued.waitingFor, ['another fleet is moving this seat']);
    release();
    await first;
    assert.deepEqual([engineOf(id), world.switches.length], ['grok', 1]);
  });

  it('never moves a seat it cannot observe', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    await run(groupId, deps({ observer: null }));
    assert.match(seatOf(groupId, id).queued.waitingFor[0], /unknown/);
  });

  it('gives a seat its launch mode back on its own engine, and never carries it to another', async () => {
    const { groupId, id } = fleet(1, { cooldownMinutes: 0 });
    world.left.claude = 5;
    await run(groupId);
    assert.equal(configOf(id).defaultLaunchMode, 'default');
    assert.match(world.notices[1], /default launch mode of grok, not in "bypassPermissions"/);
    world.left.claude = 95;
    world.nowMs += MIN;
    await run(groupId);
    assert.equal(engineOf(id), 'claude');
    assert.equal(configOf(id).defaultLaunchMode, 'bypassPermissions');
    assert.equal(seatOf(groupId, id).lastMove.action, 'restore');
  });

  it('applies an effort level the new engine offers, and reports one it does not', async () => {
    const { groupId, id } = fleet(1, { fallbackChain: [{ ...GROK, effort: 'high' }] });
    store.projectConfig.save(store.projects.get(id).path, { ...configOf(id), effort: 'max' });
    world.left.claude = 5;
    await run(groupId);
    assert.equal(engineOf(id), 'grok');
    assert.equal(configOf(id).effort, null, 'the old engine\'s effort would make the next launch fail');
    assert.match(world.notices[1], /effort "high" was not applied/);
  });

  it('decides again after each move, so a role group gives up only its share', async () => {
    const { groupId, ids } = fleet(4);
    const { revision, policy } = executor.readPolicy(groupId);
    const roleGroups = [{ id: 'builders', seats: ids.map(String), policy: {} }];
    assert.equal(executor.writePolicy(groupId, { expectedRevision: revision, policy: { ...policy, roleGroups } }, ACTOR).ok, true);
    world.left.claude = 20;
    await run(groupId);
    assert.deepEqual(ids.map(engineOf), ['claude', 'claude', 'grok', 'grok']);
  });

  it('lets a busy seat wait without holding up the others', async () => {
    const { groupId, ids } = fleet(3);
    world.left.claude = 5;
    world.activity[ids[0]] = 'busy';
    await run(groupId);
    assert.deepEqual(ids.map(engineOf), ['claude', 'grok', 'grok']);
  });
});

describe('a queued move that is no longer right (#3481)', () => {
  it('is dropped when the quota recovers, balancing is switched off, or the session ends', async () => {
    for (const [change, reason] of [
      [() => { world.left.claude = 80; }, 'on-primary'],
      [({ groupId, policy }) => {
        const off = { ...policy, fleet: { ...policy.fleet, mode: 'off' } };
        assert.equal(executor.writePolicy(groupId, { expectedRevision: 1, policy: off }, ACTOR).ok, true);
      }, 'quota balancing was turned off'],
      [({ id }) => { store.sessions.kill(store.sessions.getActive(id).id, 'done'); }, 'the session has ended']
    ]) {
      const f = fleet(1);
      world.left.claude = 5;
      world.activity[f.id] = 'busy';
      await run(f.groupId);
      assert.equal(seatOf(f.groupId, f.id).queued.state, 'waiting');
      change(f);
      world.activity = {};
      await run(f.groupId);
      assert.equal(seatOf(f.groupId, f.id).queued, null);
      assert.equal(audits('cancelled', f.id)[0].detail.reason, reason);
    }
    assert.equal(world.switches.length, 0);
  });

  it('leaves a seat alone that an outage takeover or the operator moved meanwhile', async () => {
    const { groupId, id } = fleet(1);
    world.left = { claude: 5, grok: 90, aider: 90 };
    world.activity[id] = 'busy';
    await run(groupId);
    store.sessions.kill(store.sessions.getActive(id).id, 'taken over');
    store.projects.update(id, { engine_id: AIDER.engine });
    store.projectConfig.save(store.projects.get(id).path, { ...configOf(id), ...AIDER });
    launch(store.projects.get(id).name);
    world.activity = {};
    await run(groupId);
    assert.equal(engineOf(id), 'aider');
    assert.equal(audits('cancelled', id)[0].detail.reason, 'moved-by-hand');
  });

  it('is dropped when the session ends just before the switch', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    await run(groupId, deps({ switchSeat: async () => ({ ok: false, code: 'NO_ACTIVE_SESSION', error: 'gone' }) }));
    assert.equal(audits('cancelled', id)[0].detail.reason, 'the session has ended');
    assert.equal(audits('failed', id).length, 0);
  });

  it('is replaced when another engine is the better one now', async () => {
    const { groupId, id } = fleet(1, { fallbackChain: [GROK, AIDER] });
    world.left = { claude: 5, grok: 90, aider: 90 };
    world.activity[id] = 'busy';
    await run(groupId);
    world.left.grok = 3;
    world.activity = {};
    await run(groupId);
    assert.equal(engineOf(id), 'aider');
    assert.equal(audits('cancelled', id)[0].detail.reason, 'another move is better now');
  });
});

describe('quota readings that are too old (#3481)', () => {
  it('are refreshed before a seat moves', async () => {
    const { groupId, id } = fleet(1);
    Object.assign(world, { left: { claude: 5, grok: 90 }, ageMs: 16 * MIN });
    await run(groupId, deps({ refreshProbe: async (engine) => { world.probes.push(engine); world.ageMs = 0; } }));
    assert.deepEqual(world.probes, ['claude']);
    assert.equal(engineOf(id), 'grok');
  });

  it('move nothing when the refresh fails, and are not refreshed again at once', async () => {
    const { groupId, id } = fleet(1);
    Object.assign(world, { left: { claude: 5, grok: 90 }, ageMs: 16 * MIN });
    const d = deps({ refreshProbe: async (engine) => { world.probes.push(engine); throw new Error('no answer'); } });
    await run(groupId, d);
    await run(groupId, d);
    assert.deepEqual(world.probes, ['claude']);
    world.nowMs += 5 * MIN;
    await run(groupId, d);
    assert.deepEqual([world.probes.length, world.switches.length, engineOf(id)], [2, 0, 'claude']);
    const shown = await executor.preview(groupId, d);
    assert.deepEqual([shown.moves, shown.holds[0].reason, shown.staleReadings], [[], 'stale-telemetry', [{ engine: 'claude', poolId: null }]]);
  });

  it('keep a move that is already queued waiting', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    world.activity[id] = 'busy';
    await run(groupId);
    Object.assign(world, { ageMs: 16 * MIN, activity: {} });
    await run(groupId);
    assert.deepEqual(seatOf(groupId, id).queued.waitingFor, ['a current quota reading']);
    assert.equal(engineOf(id), 'claude');
  });

  it('move nothing without a reader, or when reading fails', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    for (const [readHeadroom, says] of [[() => null, /no reader/], [async () => { throw new Error('disk gone'); }, /disk gone/]]) {
      const shown = await executor.preview(groupId, deps({ readHeadroom }));
      assert.deepEqual(shown.moves, []);
      assert.match(shown.warnings[0], says);
      await run(groupId, deps({ readHeadroom }));
    }
    assert.equal(engineOf(id), 'claude');
  });

  it('never lead to a move to another account of the same engine and model', async () => {
    const { groupId, id } = fleet(1, { primary: { ...CLAUDE, poolId: 'a' }, fallbackChain: [{ ...CLAUDE, poolId: 'b' }] });
    const pool = (poolId, remainingPct) => ({ ...headroom().records[0], poolId, remainingPct });
    const d = deps({ readHeadroom: async () => ({ nowMs: world.nowMs, records: [pool('a', 5), pool('b', 90)], problems: [] }) });
    const shown = await executor.preview(groupId, d);
    assert.deepEqual([shown.moves, shown.holds.map((h) => h.reason)], [[], ['no-fallback-with-room']]);
    await run(groupId, d);
    assert.equal(seatOf(groupId, id).queued, null);
  });

  it('come from lib/usage-windows.js by default', async () => {
    const { groupId } = fleet(1);
    const usage = require('../lib/usage-windows');
    const had = Object.getOwnPropertyDescriptor(usage, 'readQuotaHeadroom');
    world.left.claude = 5;
    usage.readQuotaHeadroom = async () => headroom();
    try {
      const { readHeadroom: _omit, ...rest } = deps();
      assert.equal((await executor.preview(groupId, rest)).moves.length, 1);
    } finally {
      if (had) Object.defineProperty(usage, 'readQuotaHeadroom', had);
      else delete usage.readQuotaHeadroom;
    }
  });
});

describe('a move that fails (#3481)', () => {
  it('starts the seat again on its old engine, reports it, and does not repeat it', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    world.launchError = 'the engine did not start';
    await run(groupId);
    await run(groupId);
    assert.equal(world.switches.length, 1);
    assert.equal(engineOf(id), 'claude');
    assert.deepEqual([configOf(id).model, configOf(id).defaultLaunchMode], [CLAUDE.model, 'bypassPermissions']);
    const { queued, lastMove } = seatOf(groupId, id);
    assert.deepEqual([queued.state, queued.error.code, lastMove], ['failed', 'LAUNCH_FAILED', null]);
    assert.match(world.notices[1], /could not move.*did not start.*started again on its old engine/);
    assert.equal(audits('failed', id).length, 1);

    // The operator's own yes, or a changed policy, allows another try.
    world.launchError = null;
    const { revision, policy } = executor.readPolicy(groupId);
    executor.writePolicy(groupId, { expectedRevision: revision, policy }, ACTOR);
    await run(groupId);
    assert.equal(engineOf(id), 'grok');
  });

  it('says so when the seat could not be started again', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    world.launchError = 'the engine did not start';
    await run(groupId, deps({ launchSeat: () => { throw new Error('tmux is gone'); } }));
    assert.equal(engineOf(id), undefined);
    assert.match(seatOf(groupId, id).queued.error.after, /no running session.*tmux is gone/);
  });

  it('counts a switch that throws as failed, and leaves the running session alone', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    await run(groupId, deps({ switchSeat: async () => { throw new Error('boom'); } }));
    const { queued } = seatOf(groupId, id);
    assert.deepEqual([queued.state, queued.error.code, queued.error.after], ['failed', 'SWITCH_THREW', 'Its session is still running.']);
    assert.deepEqual(world.launches, []);
  });

  it('settles a move the server stopped in the middle of', async () => {
    const { groupId, ids } = fleet(2);
    world.left.claude = 5;
    let seen = 0;
    // Both seats are left as a stopped server leaves them: marked, the first one switched.
    await run(groupId, deps({ switchSeat: async () => ({ ok: false, code: 'SESSION_NOT_AT_BOUNDARY', blockers: [String(seen++)] }) }));
    const db = store.getDb();
    db.prepare("UPDATE fleet_rebalance_seats SET queued_json = json_set(queued_json, '$.state', 'moving') WHERE group_id = ?").run(groupId);
    store.sessions.kill(store.sessions.getActive(ids[0]).id, 'switched');
    store.projects.update(ids[0], { engine_id: GROK.engine });
    store.projectConfig.save(store.projects.get(ids[0]).path, { ...configOf(ids[0]), ...GROK });
    launch(store.projects.get(ids[0]).name);
    // The other one's model is not known, which must not read as "already there".
    store.projectConfig.save(store.projects.get(ids[1]).path, { ...configOf(ids[1]), model: null });
    world.activity[ids[1]] = 'busy';
    await run(groupId);
    assert.deepEqual([seatOf(groupId, ids[0]).queued, seatOf(groupId, ids[0]).lastMove.action], [null, 'shed']);
    assert.equal(seatOf(groupId, ids[1]).queued.state, 'waiting');
  });
});

describe('pins (#3481)', () => {
  it('take a queued move away and keep the seat where it is, until it is released', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    world.activity[id] = 'busy';
    await run(groupId);
    const pinned = await executor.setPin(groupId, id, { pinned: true }, ACTOR, deps());
    assert.deepEqual([pinned.ok, pinned.pinUntilReset, pinned.revision, pinned.moveRunning], [true, null, 2, false]);
    assert.equal(audits('cancelled', id)[0].detail.reason, 'pinned');
    world.activity = {};
    await run(groupId);
    assert.equal(engineOf(id), 'claude');
    assert.equal((await executor.preview(groupId, deps())).holds[0].reason, 'pinned');
    await executor.setPin(groupId, id, { pinned: false }, ACTOR, deps());
    assert.deepEqual(executor.readPolicy(groupId).policy.seats, {});
    await run(groupId);
    assert.equal(engineOf(id), 'grok');
    assert.deepEqual(audits('pin', id).map((a) => a.detail.actor), [ACTOR, ACTOR]);
  });

  it('can end with the quota window, after which the pin is removed', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    const pinned = await executor.setPin(groupId, id, { pinned: true, untilReset: true }, ACTOR, deps());
    assert.equal(pinned.pinUntilReset, world.resetsAt);
    await run(groupId);
    assert.equal(engineOf(id), 'claude');
    world.nowMs = Date.parse(world.resetsAt) + MIN;
    Object.assign(world, { left: { claude: 100, grok: 90 }, resetsAt: '2026-12-24T20:00:00.000Z' });
    await run(groupId);
    const { policy, revision, updatedBy } = executor.readPolicy(groupId);
    assert.deepEqual([policy.seats, revision, updatedBy], [{}, 2, ACTOR], 'the operator\'s revision stays valid');
  });

  it('that end with the window also go once the balancer has moved the seat since', async () => {
    const { groupId, id } = fleet(1);
    await executor.setPin(groupId, id, { pinned: true, untilReset: true }, ACTOR, deps());
    world.nowMs = Date.parse(world.resetsAt) + MIN;
    Object.assign(world, { left: { claude: 5, grok: 90 }, resetsAt: '2026-12-24T20:00:00.000Z' });
    store.projectConfig.save(store.projects.get(id).path, { ...configOf(id), model: 'claude-sonnet-5-6' });
    await run(groupId);
    assert.equal(engineOf(id), 'grok');
    await run(groupId);
    assert.deepEqual(executor.readPolicy(groupId).policy.seats, {});
  });

  it('end with the tightest window that lasts longer than a minute', async () => {
    const { groupId, id } = fleet(1);
    const [base] = headroom().records;
    const records = [
      { ...base, windowKind: 'minute', remainingPct: 1, resetsAt: '2026-12-24T12:01:00.000Z' }, base,
      { ...base, windowKind: 'weekly', remainingPct: 20, resetsAt: '2026-12-28T00:00:00.000Z' }
    ];
    const pinned = await executor.setPin(groupId, id, { pinned: true, untilReset: true }, ACTOR, deps({ readHeadroom: async () => ({ nowMs: world.nowMs, records, problems: [] }) }));
    assert.equal(pinned.pinUntilReset, '2026-12-28T00:00:00.000Z');
  });

  it('change nothing when the reset is not known, even after a refresh', async () => {
    const { groupId, id } = fleet(1);
    world.resetsAt = null;
    const refused = await executor.setPin(groupId, id, { pinned: true, untilReset: true }, ACTOR, deps());
    assert.deepEqual([refused.code, world.probes, executor.readPolicy(groupId).revision], ['RESET_UNKNOWN', ['claude'], 1]);
  });

  it('do not stop a move that is already running, and say so', async () => {
    const { groupId, id } = fleet(1);
    world.left.claude = 5;
    let pinned;
    world.wrap = async () => { pinned = await executor.setPin(groupId, id, { pinned: true }, ACTOR, deps()); };
    await run(groupId);
    assert.equal(pinned.moveRunning, true);
    assert.deepEqual([engineOf(id), seatOf(groupId, id).queued, audits('cancelled', id)], ['grok', null, []]);
  });

  it('refuse a seat outside the fleet and a request that makes no sense', async () => {
    const { groupId, id } = fleet(1);
    assert.equal((await executor.setPin(groupId, 999999, { pinned: true }, ACTOR, deps())).code, 'SEAT_NOT_FOUND');
    for (const body of [null, {}, { pinned: 'yes' }, { pinned: false, untilReset: true }, { pinned: true, until: 'x' }]) {
      assert.equal((await executor.setPin(groupId, id, body, ACTOR, deps())).code, 'INVALID_REQUEST', JSON.stringify(body));
    }
  });
});

describe('the policy (#3481)', () => {
  it('is refused for a seat outside the fleet, an unknown engine, a bad shape or a stale revision', () => {
    const { groupId, id, policy } = fleet(1);
    const write = (p, expectedRevision = 1) => executor.writePolicy(groupId, { expectedRevision, policy: p }, ACTOR);
    assert.match(write({ seats: { 999999: { priority: 'P1' } } }).errors[0], /"999999" is not a member/);
    assert.match(write({ roleGroups: [{ id: 'g', seats: ['x'] }] }).errors[0], /"x" is not a member/);
    assert.match(write({ seats: { [id]: { fallbackChain: [{ engine: 'nope', model: 'm' }] } } }).errors[0], /"nope" is not an installed engine/);
    assert.equal(write({ fleet: { mode: 'on' } }).code, 'INVALID_REQUEST');
    assert.equal(write(policy, 'x').code, 'INVALID_REQUEST');
    const stale = write(policy, 0);
    assert.deepEqual([stale.code, stale.currentRevision], ['REVISION_CONFLICT', 1]);
    assert.equal(executor.writePolicy('no-such-fleet', { expectedRevision: 0, policy: {} }, ACTOR).code, 'FLEET_NOT_FOUND');
    assert.equal(executor.readPolicy(groupId).revision, 1);
  });

  it('goes away with its fleet', () => {
    const { groupId } = fleet(1);
    store.projectGroups.delete(groupId);
    assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM fleet_rebalance_policies WHERE group_id = ?').get(groupId).n, 0);
  });

  it('is off until it says otherwise', async () => {
    const { groupId, ids } = fleet(1, { mode: undefined });
    world.left.claude = 1;
    await run(groupId);
    assert.deepEqual([engineOf(ids[0]), (await executor.preview(groupId, deps())).mode], ['claude', 'off']);
  });
});

describe('the monitor (#3481)', () => {
  it('works through every fleet, and one that fails does not stop the others', async () => {
    const broken = fleet(1);
    const sound = fleet(1);
    world.left.claude = 5;
    const d = deps();
    await executor.runAllFleets({ ...d, checkControl: (id) => { if (id === broken.id) throw new Error('unreadable'); return null; } });
    assert.deepEqual([engineOf(broken.id), engineOf(sound.id)], ['claude', 'grok']);
  });

  it('looks from time to time until it is stopped, and runs one pass per fleet at a time', async (t) => {
    const { groupId } = fleet(1);
    const reads = { monitor: 0, own: 0 };
    const reader = (who) => deps({ readHeadroom: async () => { reads[who] += 1; return headroom(); } });
    const own = reader('own');
    assert.equal(executor.runFleet(groupId, own), executor.runFleet(groupId, own));
    await executor.runFleet(groupId, own);
    reads.own = 0;

    t.mock.timers.enable({ apis: ['setInterval'] });
    const timers = t.mock.method(globalThis, 'setInterval');
    executor.startFleetRebalanceMonitor(reader('monitor'));
    executor.startFleetRebalanceMonitor(reader('monitor'));
    assert.equal(timers.mock.callCount(), 1, 'a second start adds no second timer');
    t.mock.timers.tick(MIN);
    await executor.runAllFleets(own);
    assert.equal(reads.own, 0, 'these calls got the passes the monitor had started');
    const seen = reads.monitor;
    assert.ok(seen > 0);
    executor.stopFleetRebalanceMonitor();
    executor.stopFleetRebalanceMonitor();
    t.mock.timers.tick(5 * MIN);
    await executor.runAllFleets(own);
    assert.equal(reads.monitor, seen);
  });
});

describe('who is told (#3481)', () => {
  it('is the coordinator that holds the fleet\'s baton, and a move does not need one', async () => {
    const medusa = require('../lib/medusa');
    const registry = require('../lib/medusa-registry');
    const { groupId, id } = fleet(1);
    const saved = [medusa.sendSystemMessage, registry.getWorkspaceId];
    const sent = [];
    const { sendNotice: _omit, ...rest } = deps();
    medusa.sendSystemMessage = async (m) => { sent.push(m); throw new Error('bridge down'); };
    registry.getWorkspaceId = (_path, sessionId) => `ws-${sessionId}`;
    try {
      world.left.claude = 5;
      world.activity[id] = 'busy';
      await run(groupId, rest);
      assert.equal(sent.length, 0, 'this fleet names no coordinator');
      fleetSuccession.updateSettings(groupId, { primaryDeciderId: id }, { expectedRevision: 0, actor: ACTOR });
      world.activity = {};
      await run(groupId, rest);
      assert.deepEqual([sent.length, sent[0].to], [1, `ws-${store.sessions.getActive(id).id}`]);
      assert.equal(engineOf(id), 'grok', 'a notice that fails does not undo the move');
    } finally {
      [medusa.sendSystemMessage, registry.getWorkspaceId] = saved;
    }
  });

  it('counts the replies a seat owes from its open exchanges', async () => {
    const registry = require('../lib/medusa-registry');
    const { groupId, id } = fleet(1);
    const saved = [registry.getWorkspaceId, store.medusaExchanges.listOpenForRecipient];
    registry.getWorkspaceId = () => 'ws-1';
    store.medusaExchanges.listOpenForRecipient = (workspaceId) => (workspaceId === 'ws-1'
      ? [{ reply_required: 1, state: 'read', terminal_at: null }, { reply_required: 0, state: 'read', terminal_at: null }] : []);
    try {
      const { owedReplies: _omit, ...rest } = deps();
      world.left.claude = 5;
      await run(groupId, rest);
      assert.deepEqual(seatOf(groupId, id).queued.waitingFor, ['1 message(s) still need a reply']);
    } finally {
      [registry.getWorkspaceId, store.medusaExchanges.listOpenForRecipient] = saved;
    }
  });
});

describe('the routes (#3481)', () => {
  /** One request to a router whose operator check answers `proof`. @returns {Promise<{status: number, data: object}>} */
  async function call(method, route, params, body, proof = { clearance: 'operator-verified', actor: 'pat' }) {
    const { endpoints } = createV6FleetsRouter({ authorizeOperator: () => proof, rebalanceDeps: deps() });
    const endpoint = endpoints.find((e) => e.method === method && e.pattern === `/api/v6/fleets/:groupId/${route}`);
    const out = {};
    const res = { setHeader() {}, writeHead(status) { out.status = status; }, end(chunk) { out.data = JSON.parse(String(chunk)); } };
    await endpoint.handler({ method, headers: {} }, res, params, body);
    return out;
  }

  it('preview, apply, and move once the seat is at rest, for a fleet in advisory mode', async () => {
    const { groupId, id } = fleet(1, { mode: 'advisory' });
    world.left.claude = 5;
    await run(groupId);
    assert.equal(seatOf(groupId, id).queued, null, 'advisory mode queues nothing by itself');

    const shown = await call('GET', 'rebalance/preview', { groupId });
    assert.equal(shown.status, 200);
    const { planId, moves, mode, revision } = shown.data;
    assert.deepEqual([mode, revision, moves.length, moves[0].name, moves[0].to], ['advisory', 1, 1, store.projects.get(id).name, GROK]);

    world.activity[id] = 'busy';
    const applied = await call('POST', 'rebalance/apply', { groupId }, { planId });
    assert.deepEqual([applied.status, applied.data.queued.length, applied.data.notified], [200, 1, true]);
    assert.equal(engineOf(id), 'claude', 'applying only queues');
    const [entry] = audits('applied').filter((a) => a.detail.groupId === groupId);
    assert.deepEqual([entry.detail.actor, entry.detail.planId, entry.detail.seats], [ACTOR, planId, [id]]);
    assert.equal((await call('GET', 'rebalance/preview', { groupId })).data.queued[0].requestedBy, ACTOR);
    assert.equal((await call('POST', 'rebalance/apply', { groupId }, { planId })).status, 200);
    assert.equal(audits('queued', id).length, 1, 'applying twice queues once');

    assert.equal(world.background.length, 2);
    world.activity = {};
    world.background[0]();
    await executor.runFleet(groupId);
    assert.equal(engineOf(id), 'grok');
    assert.equal(audits('moved', id)[0].detail.actor, ACTOR);
    const nothing = await call('GET', 'rebalance/preview', { groupId });
    assert.deepEqual([nothing.data.moves, nothing.data.nextRestoreAt], [[], world.resetsAt]);
    const again = await call('POST', 'rebalance/apply', { groupId }, { planId: nothing.data.planId });
    assert.deepEqual([again.status, again.data.code], [409, 'NOTHING_PLANNED']);
  });

  it('apply only the plan the operator saw', async () => {
    const { groupId, policy } = fleet(1, { mode: 'advisory', fallbackChain: [GROK, AIDER] });
    world.left = { claude: 5, grok: 90, aider: 90 };
    const { planId } = (await call('GET', 'rebalance/preview', { groupId })).data;
    world.left.grok = 2;
    const changed = await call('POST', 'rebalance/apply', { groupId }, { planId });
    assert.deepEqual([changed.status, changed.data.code], [409, 'PLAN_CHANGED']);
    assert.deepEqual([(await call('POST', 'rebalance/apply', { groupId }, {})).status, world.background.length], [400, 0]);
    executor.writePolicy(groupId, { expectedRevision: 1, policy: { ...policy, fleet: { ...policy.fleet, mode: 'off' } } }, ACTOR);
    assert.equal((await call('POST', 'rebalance/apply', { groupId }, { planId })).data.code, 'BALANCER_OFF');
  });

  it('queue only what was applied, once, even while it is being carried out', async () => {
    const { groupId, ids } = fleet(2, { mode: 'advisory' });
    world.left.claude = 5;
    let reads = 0;
    const d = deps({ readHeadroom: async () => { reads += 1; return headroom(); } });
    await run(groupId, d);
    assert.equal(reads, 0, 'nothing waits, so there is nothing to look up');
    const seats = executor.readPolicy(groupId).policy;
    // Only the first seat is planned: the second one is pinned until the first is queued.
    await executor.setPin(groupId, ids[1], { pinned: true }, ACTOR, d);
    await executor.applyPlan(groupId, { planId: (await executor.preview(groupId, d)).planId }, ACTOR, d);
    executor.writePolicy(groupId, { expectedRevision: 2, policy: seats }, ACTOR);
    let again;
    world.wrap = async () => {
      // Only the first seat has been applied; its move is running now.
      assert.equal(seatOf(groupId, ids[1]).queued, null, 'advisory mode adds nothing by itself');
      again = await executor.applyPlan(groupId, { planId: (await executor.preview(groupId, d)).planId }, ACTOR, d);
      world.wrap = null;
    };
    await run(groupId, d);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.deepEqual(ids.map((id) => audits('queued', id).length), [1, 1]);
    assert.deepEqual(ids.map(engineOf), ['grok', 'grok']);
  });

  it('replace a queued move with the one the operator applied instead', async () => {
    const { groupId, id } = fleet(1, { mode: 'advisory', fallbackChain: [GROK, AIDER] });
    world.left = { claude: 5, grok: 90, aider: 90 };
    world.activity[id] = 'busy';
    await call('POST', 'rebalance/apply', { groupId }, { planId: (await executor.preview(groupId, deps())).planId });
    world.left.grok = 2;
    await call('POST', 'rebalance/apply', { groupId }, { planId: (await executor.preview(groupId, deps())).planId });
    assert.deepEqual(seatOf(groupId, id).queued.to, AIDER);
  });

  it('read and write the policy, and pin a seat', async () => {
    const { groupId, id, policy } = fleet(1);
    const read = await call('GET', 'rebalance/policy', { groupId });
    assert.deepEqual([read.status, read.data.revision, read.data.policy.fleet.priority, read.data.seats[0].current], [200, 1, 'P3', CLAUDE]);
    const written = await call('PUT', 'rebalance/policy', { groupId }, { expectedRevision: 1, policy });
    assert.deepEqual([written.status, written.data.revision, written.data.updatedBy], [200, 2, ACTOR]);
    assert.equal((await call('PUT', 'rebalance/policy', { groupId }, { expectedRevision: 1, policy })).status, 409);
    assert.equal((await call('PUT', 'rebalance/policy', { groupId }, null)).status, 400);
    assert.equal(audits('policy_updated').filter((a) => a.detail.groupId === groupId).length, 2);
    const pinned = await call('POST', 'seats/:projectId/pin', { groupId, projectId: String(id) }, { pinned: true });
    assert.deepEqual([pinned.status, pinned.data.seatId], [200, String(id)]);
    assert.equal((await call('POST', 'seats/:projectId/pin', { groupId, projectId: '0' }, { pinned: true })).status, 404);
  });

  it('answer 404 for an unknown fleet, and refuse everyone but the operator', async () => {
    const { groupId, id } = fleet(1);
    const routes = [
      ['GET', 'rebalance/policy'], ['PUT', 'rebalance/policy', { expectedRevision: 1, policy: {} }], ['GET', 'rebalance/preview'],
      ['POST', 'rebalance/apply', { planId: 'x' }], ['POST', 'seats/:projectId/pin', { pinned: true }]
    ];
    for (const [method, route, body] of routes) {
      const unknown = await call(method, route, { groupId: 'nope', projectId: String(id) }, body);
      assert.deepEqual([unknown.status, unknown.data.code], [404, 'FLEET_NOT_FOUND'], `${method} ${route}`);
      const refused = await call(method, route, { groupId, projectId: String(id) }, body, null);
      assert.deepEqual([refused.status, refused.data.code], [403, 'OPERATOR_ONLY'], `${method} ${route}`);
    }
    // A proof without a sign-in, as an install with no login gives it, may read and set the policy.
    const unsigned = { clearance: 'open-token' };
    for (const [method, route, body] of routes) {
      const answer = await call(method, route, { groupId, projectId: String(id) }, body, unsigned);
      if (method === 'POST') assert.deepEqual([answer.status, answer.data.code], [403, 'LOGIN_GATE_REQUIRED'], route);
      else assert.equal(answer.status, 200, route);
    }
    assert.deepEqual([executor.readPolicy(groupId).revision, executor.readPolicy(groupId).updatedBy], [2, 'operator (open-token)']);
  });
});
