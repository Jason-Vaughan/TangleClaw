'use strict';

// #3480 — role-group and per-seat quota load balancing. Pure logic: no clock,
// no filesystem, no provider. Every time below is relative to NOW.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const balancer = require('../lib/fleet-quota-balancer');

const NOW = Date.UTC(2027, 0, 14, 12, 0, 0);
const MIN = 60000;
const at = (minutes) => new Date(NOW + minutes * MIN).toISOString();

const CLAUDE = { engine: 'claude', model: 'opus' };
const CODEX = { engine: 'codex', model: 'gpt' };
const AGY = { engine: 'antigravity', model: 'gemini' };
const LOCAL = { engine: 'aider', model: 'local', unmetered: true };

/** One headroom record: engine, window, percent remaining. */
const reading = (engine, windowKind, remainingPct, extra = {}) => ({ engine, windowKind, remainingPct, resetsAt: at(120), freshnessMs: MIN, ...extra });
/** Codex with plenty of room in both windows. */
const CODEX_OK = [reading('codex', 'fiveHour', 90), reading('codex', 'weekly', 90)];
/** Claude at the given 5-hour and weekly headroom. */
const claude = (fiveHour, weekly, extra) => [reading('claude', 'fiveHour', fiveHour, extra), reading('claude', 'weekly', weekly, extra)];

/** A policy with Claude first and Codex behind it. */
const policyOf = ({ fleet = {}, ...rest } = {}) => ({ fleet: { mode: 'auto-boundary', primary: CLAUDE, fallbackChain: [CODEX], ...fleet }, ...rest });
const onClaude = (seatId, extra = {}) => ({ seatId, current: { engine: 'claude', model: 'opus' }, ...extra });
/** A seat the balancer moved to Codex, by default an hour ago for the 5-hour window. */
const shedSeat = (seatId, move = {}) => ({
  seatId,
  current: { engine: 'codex', model: 'gpt' },
  lastMove: { action: 'shed', atMs: NOW - 60 * MIN, to: CODEX, windowKind: 'fiveHour', resetsAt: at(120), ...move }
});
const evaluate = (policy, seats, headroom, nowMs = NOW) => balancer.evaluateFleetBalance({ policy, seats, headroom, nowMs });
const moved = (result) => result.moves.map((m) => `${m.seatId} ${m.action} ${m.to.engine}`);
const held = (result) => Object.fromEntries(result.holds.map((h) => [h.seatId, h.reason]));

describe('the balancing policy schema', () => {
  it('accepts an empty policy, which leaves balancing off', () => {
    assert.deepEqual(balancer.validateBalancerPolicy({}), []);
    const result = evaluate({}, [onClaude('a')], claude(1, 1));
    assert.deepEqual(result, { mode: 'off', autoApply: false, moves: [], holds: [], needsProbe: [], nextRestoreAt: null, warnings: [] });
  });

  for (const [name, policy, message] of [
    ['something that is not an object', [], /policy must be an object/],
    ['an unknown section', { groups: [] }, /policy\.groups is not a known setting/],
    ['a misspelt threshold', { fleet: { burst: { softShedPc: 10 } } }, /burst\.softShedPc is not a known setting/],
    ['an unknown mode', { fleet: { mode: 'on' } }, /fleet\.mode must be one of off, advisory, auto-boundary/],
    ['a mode outside the fleet layer', { global: { mode: 'advisory' } }, /global\.mode is not a known setting/],
    ['a target without a model', { fleet: { primary: { engine: 'claude' } } }, /primary\.model must be a non-empty string/],
    ['a blank engine in the chain', { fleet: { fallbackChain: [{ engine: ' ', model: 'x' }] } }, /fallbackChain\[0\]\.engine/],
    ['a repeated fallback', { fleet: { fallbackChain: [CODEX, { ...CODEX, effort: 'high' }] } }, /lists a target twice/],
    ['an unknown priority', { global: { priority: 'P4' } }, /priority must be one of P1, P2, P3/],
    ['a repeated priority in a rule', { global: { burst: { softPriorities: ['P3', 'P3'] } } }, /softPriorities must list priority tiers/],
    ['a percentage over 100', { global: { weekly: { restoreMinPct: 101 } } }, /restoreMinPct must be a number from 0 to 100/],
    ['a percentage given as text', { global: { weekly: { restoreMinPct: '40' } } }, /restoreMinPct must be a number from 0 to 100/],
    ['a shed step over 100', { global: { shedSteps: { hard: 120 } } }, /shedSteps\.hard must be a number from 0 to 100/],
    ['shed steps that shrink under more pressure', { global: { shedSteps: { soft: 80, hard: 50 } } }, /shedSteps\.soft \(80\) is more than shedSteps\.hard \(50\)/],
    ['a negative cooldown', { global: { cooldownMinutes: -1 } }, /cooldownMinutes must be zero or more/],
    ['a telemetry age of zero', { global: { maxTelemetryAgeMinutes: 0 } }, /maxTelemetryAgeMinutes must be more than zero/],
    ['a repeated role group', { roleGroups: [{ id: 'g', seats: [] }, { id: 'g', seats: [] }] }, /"g" is used by another role group/],
    ['a seat in two role groups', { roleGroups: [{ id: 'g', seats: ['a'] }, { id: 'h', seats: ['a'] }] }, /"a", which is already in "g"/],
    ['a group share set on one seat', { seats: { a: { shedSteps: { soft: 50 } } } }, /cannot be set on one seat/],
    ['a pin with only a date', { seats: { a: { pinUntilReset: '2027-01-14' } } }, /pinUntilReset must be a full ISO-8601 time/],
    ['a pin on a day that does not exist', { seats: { a: { pinUntilReset: '2027-02-31T00:00:00Z' } } }, /pinUntilReset must be a full ISO-8601 time/],
    ['a pin followed by a newline', { seats: { a: { pinUntilReset: '2027-01-14T00:00:00Z\n' } } }, /pinUntilReset must be a full ISO-8601 time/]
  ]) {
    it(`refuses ${name}`, () => {
      const errors = balancer.validateBalancerPolicy(policy);
      assert.equal(errors.length, 1, errors.join('; '));
      assert.match(errors[0], message);
      assert.throws(() => evaluate(policy, [], []), balancer.FleetQuotaBalancerError);
    });
  }

  it('refuses layers that are each fine but combine into a band with no gap', () => {
    const policy = { fleet: { burst: { softShedPct: 30, restoreMinPct: 45 } }, seats: { a: { burst: { softShedPct: 45 } } } };
    assert.deepEqual(balancer.validateBalancerPolicy({ fleet: policy.fleet }), []);
    assert.deepEqual(balancer.validateBalancerPolicy(policy), ['seat "a": burst needs hardShedPct < softShedPct < restoreMinPct, and has 10, 45, 45']);
  });

  it('reports a fault every seat inherits once, not once per seat', () => {
    const policy = { fleet: { weekly: { hardShedPct: 60 } }, roleGroups: [{ id: 'g', seats: ['a'] }], seats: { a: {}, b: {} } };
    assert.equal(balancer.validateBalancerPolicy(policy).length, 1);
  });
});

describe('resolving a seat\'s policy', () => {
  const policy = {
    global: { priority: 'P3', cooldownMinutes: 5, burst: { softShedPct: 30 } },
    fleet: { primary: CLAUDE, fallbackChain: [CODEX, AGY], burst: { hardShedPct: 12 } },
    roleGroups: [{ id: 'builders', seats: ['a', 'b'], policy: { priority: 'P2', fallbackChain: [AGY], burst: { softShedPct: 35 } } }],
    seats: { a: { primary: CODEX, burst: { restoreMinPct: 70 } } }
  };

  it('takes each setting from the nearest layer: seat, role group, fleet, global, default', () => {
    const seat = balancer.resolveSeatPolicy(policy, 'a');
    assert.deepEqual(seat.primary, CODEX);
    assert.deepEqual(seat.fallbackChain, [AGY], 'a chain is replaced whole');
    assert.equal(seat.priority, 'P2');
    assert.equal(seat.cooldownMinutes, 5);
    assert.equal(seat.maxTelemetryAgeMinutes, 15);
    assert.equal(seat.roleGroupId, 'builders');
    assert.deepEqual(seat.sources, {
      primary: 'seat', fallbackChain: 'roleGroup', priority: 'roleGroup', shedSteps: 'default',
      burst: 'seat', weekly: 'default', cooldownMinutes: 'global', maxTelemetryAgeMinutes: 'default'
    });
  });

  it('inherits a rule field by field', () => {
    const { softShedPct, hardShedPct, restoreMinPct, restoreOnReset } = balancer.resolveSeatPolicy(policy, 'a').burst;
    assert.deepEqual([softShedPct, hardShedPct, restoreMinPct, restoreOnReset], [35, 12, 70, true]);
  });

  it('gives a seat in no role group the fleet and global settings', () => {
    const seat = balancer.resolveSeatPolicy(policy, 'constructor');
    assert.equal(seat.roleGroupId, null);
    assert.equal(seat.priority, 'P3');
    assert.deepEqual(seat.primary, CLAUDE);
  });

  it('hands out a copy, so a caller cannot change the policy or the defaults through it', () => {
    const seat = balancer.resolveSeatPolicy(policy, 'b');
    seat.fallbackChain.push(CODEX);
    seat.weekly.softPriorities.push('P1');
    assert.deepEqual(balancer.resolveSeatPolicy(policy, 'b').fallbackChain, [AGY]);
    assert.deepEqual(balancer.resolveSeatPolicy(policy, 'b').weekly.softPriorities, ['P3', 'P2']);
  });
});

describe('shedding on the 5-hour window and on long windows', () => {
  const seats = [onClaude('one'), onClaude('two'), onClaude('three')];
  const policy = policyOf({ seats: { one: { priority: 'P1' }, two: { priority: 'P2' }, three: { priority: 'P3' } } });

  for (const [name, fiveHour, weekly, expected, holds] of [
    ['nothing above both soft thresholds', 26, 21, [], { one: 'on-primary', two: 'on-primary', three: 'on-primary' }],
    ['elastic seats alone at the soft burst threshold', 25, 90, ['three shed codex'], { one: 'protected-by-priority', two: 'protected-by-priority' }],
    ['core seats too at the hard burst threshold, never protected ones', 10, 90, ['three shed codex', 'two shed codex'], { one: 'protected-by-priority' }],
    ['elastic and core seats at the soft weekly threshold', 90, 20, ['three shed codex', 'two shed codex'], { one: 'protected-by-priority' }],
    ['every tier at the hard weekly threshold', 90, 8, ['three shed codex', 'two shed codex', 'one shed codex'], {}]
  ]) {
    it(`moves ${name}`, () => {
      const result = evaluate(policy, seats, [...claude(fiveHour, weekly), ...CODEX_OK]);
      assert.deepEqual(moved(result), expected);
      assert.deepEqual(held(result), holds);
    });
  }

  it('names the rule that applied and what to store once the move has happened', () => {
    const [move] = evaluate(policy, [onClaude('three')], [...claude(20, 90), ...CODEX_OK]).moves;
    assert.equal(move.reason, 'burst-soft');
    assert.deepEqual(move.trigger, { engine: 'claude', poolId: null, windowKind: 'fiveHour', remainingPct: 20, resetsAt: at(120) });
    assert.deepEqual(move.lastMove, { action: 'shed', atMs: NOW, to: CODEX, windowKind: 'fiveHour', resetsAt: at(120) });
  });

  it('waits for the longer window when both are equally low', () => {
    const headroom = [reading('claude', 'fiveHour', 5), reading('claude', 'weekly', 5, { resetsAt: at(5000) }), ...CODEX_OK];
    assert.equal(evaluate(policy, [onClaude('three')], headroom).moves[0].lastMove.resetsAt, at(5000));
  });

  it('treats monthly and budget windows like the weekly one', () => {
    for (const kind of ['monthly', 'budget']) {
      const [move] = evaluate(policy, [onClaude('two')], [reading('claude', kind, 20), ...CODEX_OK]).moves;
      assert.equal(move.reason, 'weekly-soft', kind);
    }
  });

  it('lets a fleet choose which tiers each rule may move', () => {
    const own = policyOf({ fleet: { priority: 'P1', burst: { softPriorities: ['P1'] } } });
    assert.deepEqual(moved(evaluate(own, [onClaude('a')], [...claude(25, 90), ...CODEX_OK])), ['a shed codex']);
  });

  it('acts on the window whose rule covers the seat when a lower one does not', () => {
    const own = policyOf({ fleet: { burst: { hardPriorities: ['P3'] } } });
    assert.equal(evaluate(own, [onClaude('a')], [...claude(1, 20), ...CODEX_OK]).moves[0].reason, 'weekly-soft');
  });

  it('knows a seat is on its primary when the session does not name its model', () => {
    const seat = { seatId: 'a', current: { engine: 'claude' } };
    assert.deepEqual(held(evaluate(policyOf(), [seat], [...claude(90, 90), ...CODEX_OK])), { a: 'on-primary' });
  });
});

describe('moving part of a role group', () => {
  const ids = ['b1', 'b2', 'b3', 'b4'];
  const group = (fleet = {}, seats = {}) => policyOf({ fleet: { priority: 'P3', ...fleet }, roleGroups: [{ id: 'builders', seats: ids }], seats });
  const soft = [...claude(20, 90), ...CODEX_OK];

  it('moves half the group at the soft step, last-listed seats first, and all of it at the hard one', () => {
    const half = evaluate(group(), ids.map((id) => onClaude(id)), soft);
    assert.deepEqual(moved(half).sort(), ['b3 shed codex', 'b4 shed codex']);
    assert.deepEqual(held(half), { b1: 'group-share-reached', b2: 'group-share-reached' });
    assert.equal(evaluate(group(), ids.map((id) => onClaude(id)), [...claude(5, 90), ...CODEX_OK]).moves.length, 4);
  });

  it('counts seats that are already away', () => {
    const result = evaluate(group(), [onClaude('b1'), onClaude('b2'), onClaude('b3'), shedSeat('b4')], soft);
    assert.deepEqual(moved(result), ['b3 shed codex']);
  });

  it('rounds a share up, and moves nobody at a step of zero', () => {
    const three = ids.slice(0, 3).map((id) => onClaude(id));
    assert.equal(evaluate(group(), three, soft).moves.length, 2);
    assert.equal(evaluate(group({ shedSteps: { soft: 1 } }), three, soft).moves.length, 1);
    assert.equal(evaluate(group({ shedSteps: { soft: 0 } }), three, soft).moves.length, 0);
  });

  it('takes the most elastic seats of a mixed group first, whatever their place in the list', () => {
    const result = evaluate(group({ burst: { softPriorities: ['P3', 'P2'] } }, { b3: { priority: 'P2' }, b4: { priority: 'P2' } }), ids.map((id) => onClaude(id)), soft);
    assert.deepEqual(moved(result).sort(), ['b1 shed codex', 'b2 shed codex']);
  });

  it('counts each role group\'s share on its own', () => {
    const policy = policyOf({ fleet: { priority: 'P3' }, roleGroups: [{ id: 'g', seats: ['b1', 'b2'] }, { id: 'h', seats: ['b3', 'b4'] }] });
    assert.deepEqual(moved(evaluate(policy, ids.map((id) => onClaude(id)), soft)).sort(), ['b2 shed codex', 'b4 shed codex']);
  });
});

describe('choosing where a seat goes', () => {
  const policy = (chain) => policyOf({ fleet: { priority: 'P3', fallbackChain: chain } });
  const low = claude(5, 90);

  it('takes the first fallback with room', () => {
    const headroom = [...low, reading('codex', 'fiveHour', 15), reading('antigravity', 'weekly', 60)];
    assert.deepEqual(moved(evaluate(policy([CODEX, AGY]), [onClaude('a')], headroom)), ['a shed antigravity']);
  });

  it('does not take unknown headroom for room, and asks for a reading', () => {
    const none = evaluate(policy([CODEX]), [onClaude('a')], low);
    assert.deepEqual(held(none), { a: 'no-fallback-with-room' });
    assert.deepEqual(none.needsProbe, [{ engine: 'codex', poolId: null }]);
    const stale = evaluate(policy([CODEX]), [onClaude('a')], [...low, reading('codex', 'weekly', 90, { freshnessMs: 16 * MIN })]);
    assert.deepEqual(held(stale), { a: 'no-fallback-with-room' });
  });

  it('accepts a target marked unmetered without a reading', () => {
    const result = evaluate(policy([CODEX, LOCAL]), [onClaude('a')], [...low, reading('codex', 'weekly', 1)]);
    assert.deepEqual(moved(result), ['a shed aider']);
  });

  it('moves to another pool of the same engine before another engine', () => {
    const pool = (poolId) => ({ ...CLAUDE, poolId });
    const pooled = policyOf({ fleet: { priority: 'P3', primary: pool('p1'), fallbackChain: [pool('p2'), CODEX] } });
    const headroom = [reading('claude', 'weekly', 5, { poolId: 'p1' }), reading('claude', 'weekly', 80, { poolId: 'p2' }), ...CODEX_OK];
    const [move] = evaluate(pooled, [{ seatId: 'a', current: pool('p1') }], headroom).moves;
    assert.equal(move.to.poolId, 'p2');
  });

  it('moves a seat on when its fallback runs low too, still waiting for its own primary', () => {
    const headroom = [...low, reading('codex', 'weekly', 5), reading('antigravity', 'weekly', 60)];
    const [move] = evaluate(policy([CODEX, AGY]), [shedSeat('a')], headroom).moves;
    assert.deepEqual([move.action, move.to.engine, move.reason], ['shed', 'antigravity', 'fallback-low']);
    assert.deepEqual([move.lastMove.windowKind, move.lastMove.resetsAt], ['fiveHour', at(120)]);
  });

  it('does not move a seat on within its cooldown, or when its priority protects it', () => {
    const headroom = [...low, reading('codex', 'fiveHour', 5), reading('antigravity', 'weekly', 60)];
    assert.deepEqual(held(evaluate(policy([CODEX, AGY]), [shedSeat('a', { atMs: NOW - MIN })], headroom)), { a: 'awaiting-headroom' });
    const protectedSeat = { ...policy([CODEX, AGY]), seats: { a: { priority: 'P1' } } };
    assert.deepEqual(held(evaluate(protectedSeat, [shedSeat('a')], headroom)), { a: 'awaiting-headroom' });
  });

  it('never treats the primary as a fallback, which would skip the restore threshold', () => {
    const headroom = [...claude(45, 90), reading('codex', 'weekly', 5), reading('antigravity', 'weekly', 60)];
    assert.deepEqual(moved(evaluate(policy([CODEX, CLAUDE, AGY]), [shedSeat('a')], headroom)), ['a shed antigravity']);
  });

  it('keeps a seat on an unmetered primary, and brings it back there without a reading', () => {
    const own = policyOf({ fleet: { primary: LOCAL } });
    assert.deepEqual(held(evaluate(own, [{ seatId: 'a', current: LOCAL }], [])), { a: 'on-primary' });
    assert.deepEqual(moved(evaluate(own, [shedSeat('a')], [])), ['a restore aider']);
  });
});

describe('coming back without bouncing', () => {
  const policy = policyOf({ fleet: { priority: 'P3' } });
  const back = (fiveHour, weekly = 90, extra) => [...claude(fiveHour, weekly, extra), ...CODEX_OK];

  it('stays away between the shed and restore thresholds', () => {
    const result = evaluate(policy, [shedSeat('a')], back(49));
    assert.deepEqual(held(result), { a: 'awaiting-headroom' });
    assert.equal(result.nextRestoreAt, at(120));
  });

  it('returns at the restore threshold, once every window clears its own', () => {
    assert.deepEqual(moved(evaluate(policy, [shedSeat('a')], back(50))), ['a restore claude']);
    assert.deepEqual(held(evaluate(policy, [shedSeat('a')], back(50, 39))), { a: 'awaiting-headroom' });
  });

  it('holds a seat it moved within the cooldown, in both directions', () => {
    const recent = { atMs: NOW - 29 * MIN };
    assert.deepEqual(held(evaluate(policy, [shedSeat('a', recent)], back(90))), { a: 'cooldown' });
    const restored = onClaude('a', { lastMove: { action: 'restore', to: CLAUDE, ...recent } });
    assert.deepEqual(held(evaluate(policy, [restored], back(5))), { a: 'cooldown' });
    restored.lastMove.atMs = NOW - 30 * MIN;
    assert.deepEqual(moved(evaluate(policy, [restored], back(5))), ['a shed codex']);
  });

  it('settles when headroom wobbles around a threshold', () => {
    let seat = onClaude('a');
    const actions = [];
    for (let minute = 0; minute < 240; minute += 5) {
      const headroom = back(minute % 10 === 0 ? 24 : 27);
      const [move] = evaluate(policy, [seat], headroom, NOW + minute * MIN).moves;
      if (move) {
        actions.push(move.action);
        seat = { seatId: 'a', current: move.to, lastMove: move.lastMove };
      }
    }
    assert.deepEqual(actions, ['shed']);
  });
});

describe('returning after a quota reset', () => {
  const policy = policyOf({ fleet: { priority: 'P3' } });
  // Moved 10 minutes ago, so still cooling down; the reset came 5 minutes ago.
  const seat = shedSeat('a', { atMs: NOW - 10 * MIN, resetsAt: at(-5) });
  const headroom = (freshnessMs, pct = 100) => [...claude(pct, 90, { freshnessMs, resetsAt: at(295) }), ...CODEX_OK];

  it('needs a reading taken after the reset, and then does not wait out the cooldown', () => {
    const result = evaluate(policy, [seat], headroom(4 * MIN));
    assert.deepEqual(result.moves.map((m) => [m.action, m.reason]), [['restore', 'reset-confirmed']]);
    assert.deepEqual(held(evaluate(policy, [seat], headroom(6 * MIN))), { a: 'cooldown' });
  });

  it('still needs enough headroom', () => {
    assert.deepEqual(held(evaluate(policy, [seat], headroom(MIN, 49))), { a: 'awaiting-headroom' });
  });

  it('waits out the cooldown when restoreOnReset is off', () => {
    const off = policyOf({ fleet: { priority: 'P3', burst: { restoreOnReset: false } } });
    assert.deepEqual(held(evaluate(off, [seat], headroom(MIN))), { a: 'cooldown' });
  });

  it('distrusts a reading of the window that has just ended', () => {
    const ended = [...claude(90, 90, { freshnessMs: 6 * MIN, resetsAt: at(-5) }), ...CODEX_OK];
    const result = evaluate(policy, [seat], ended);
    assert.deepEqual(held(result), { a: 'stale-telemetry' });
    assert.deepEqual(result.needsProbe, [{ engine: 'claude', poolId: null }]);
  });

  it('needs a reading of the window that sent the seat away', () => {
    assert.deepEqual(held(evaluate(policy, [seat], [reading('claude', 'weekly', 90), ...CODEX_OK])), { a: 'no-telemetry' });
  });

  it('brings back one tier at a time, protected seats first', () => {
    const tiers = policyOf({ seats: { one: { priority: 'P1' }, two: { priority: 'P2' }, three: { priority: 'P3' } } });
    const seats = ['three', 'two', 'one'].map((id) => shedSeat(id));
    const order = [];
    for (let round = 0; round < 3; round += 1) {
      const result = evaluate(tiers, seats, [...claude(90, 90), ...CODEX_OK]);
      assert.equal(result.moves.length, 1);
      order.push(result.moves[0].seatId);
      const i = seats.findIndex((s) => s.seatId === result.moves[0].seatId);
      seats[i] = { seatId: seats[i].seatId, current: CLAUDE, lastMove: result.moves[0].lastMove };
    }
    assert.deepEqual(order, ['one', 'two', 'three']);
  });

  it('does not hold a seat back for a protected one that cannot return', () => {
    const tiers = policyOf({ seats: { one: { priority: 'P1', burst: { restoreMinPct: 95 } }, three: { priority: 'P3' } } });
    const result = evaluate(tiers, [shedSeat('one'), shedSeat('three')], [...claude(90, 90), ...CODEX_OK]);
    assert.deepEqual(moved(result), ['three restore claude']);
    assert.deepEqual(held(result), { one: 'awaiting-headroom' });
  });

  it('holds a seat back for a protected one that is only cooling down, on the same engine', () => {
    const tiers = (primary) => policyOf({ seats: { one: { priority: 'P1', primary }, three: { priority: 'P3' } } });
    const seats = [shedSeat('one', { atMs: NOW - MIN }), shedSeat('three')];
    const headroom = [...claude(90, 90), ...CODEX_OK, reading('antigravity', 'fiveHour', 90)];
    assert.deepEqual(held(evaluate(tiers(CLAUDE), seats, headroom)), { one: 'cooldown', three: 'higher-priority-first' });
    assert.deepEqual(moved(evaluate(tiers(AGY), seats, headroom)), ['three restore claude']);
  });

  it('reports the next reset that a seat still away is waiting for', () => {
    const seats = [shedSeat('late', { resetsAt: at(300) }), shedSeat('soon', { resetsAt: at(60) }), shedSeat('past', { resetsAt: at(-60) })];
    assert.equal(evaluate(policy, seats, [...claude(30, 90), ...CODEX_OK]).nextRestoreAt, at(60));
    assert.equal(evaluate(policy, seats, [...claude(90, 90), ...CODEX_OK]).nextRestoreAt, null, 'all of them are on their way back');
  });
});

describe('the operator\'s own choice of engine', () => {
  const pin = (settings) => policyOf({ fleet: { priority: 'P3' }, seats: { a: settings } });
  const low = [...claude(1, 1), ...CODEX_OK];
  const high = [...claude(100, 100), ...CODEX_OK];

  it('never moves a pinned seat, under pressure or on the way back', () => {
    for (const settings of [{ pinned: true }, { pinUntilReset: at(1) }]) {
      assert.deepEqual(held(evaluate(pin(settings), [onClaude('a')], low)), { a: 'pinned' });
      assert.deepEqual(held(evaluate(pin(settings), [shedSeat('a')], high)), { a: 'pinned' });
    }
  });

  it('returns a seat to its primary once a timed pin has run out', () => {
    const byHand = { seatId: 'a', current: { engine: 'grok', model: 'grok' } };
    assert.deepEqual(moved(evaluate(pin({ pinUntilReset: at(0) }), [byHand], high)), ['a restore claude']);
    assert.deepEqual(held(evaluate(pin({ pinned: true, pinUntilReset: at(-1) }), [byHand], high)), { a: 'pinned' });
  });

  it('leaves a seat alone when it was moved by hand without a pin', () => {
    const grok = { engine: 'grok', model: 'grok' };
    assert.deepEqual(held(evaluate(pin({}), [{ seatId: 'a', current: grok }], high)), { a: 'moved-by-hand' });
    assert.deepEqual(held(evaluate(pin({}), [{ ...shedSeat('a'), current: grok }], high)), { a: 'moved-by-hand' });
    // The old pin was used up by the balancer's later move.
    assert.deepEqual(held(evaluate(pin({ pinUntilReset: at(-90) }), [{ ...shedSeat('a'), current: grok }], high)), { a: 'moved-by-hand' });
  });

  it('counts a pinned seat in its group\'s size but moves the others', () => {
    const policy = policyOf({ fleet: { priority: 'P3' }, roleGroups: [{ id: 'g', seats: ['a', 'b'] }], seats: { b: { pinned: true } } });
    const result = evaluate(policy, [onClaude('a'), onClaude('b')], low);
    assert.deepEqual(moved(result), ['a shed codex']);
    assert.deepEqual(held(result), { b: 'pinned' });
  });
});

describe('modes, telemetry and input', () => {
  const seats = [onClaude('a')];
  const low = [...claude(5, 90), ...CODEX_OK];

  it('proposes the same moves in advisory and auto-boundary, and only the latter may apply them', () => {
    const [advisory, auto] = ['advisory', 'auto-boundary'].map((mode) => evaluate(policyOf({ fleet: { mode, priority: 'P3' } }), seats, low));
    assert.deepEqual(advisory.moves, auto.moves);
    assert.equal(advisory.moves.length, 1);
    assert.deepEqual([advisory.autoApply, auto.autoApply], [false, true]);
  });

  it('does not act on stale or missing readings, and says which engine to probe', () => {
    for (const [headroom, reason] of [
      [claude(5, 5, { freshnessMs: 15 * MIN + 1 }), 'stale-telemetry'],
      [claude(5, 5, { freshnessMs: undefined }), 'stale-telemetry'],
      [[], 'no-telemetry']
    ]) {
      const result = evaluate(policyOf(), seats, [...headroom, ...CODEX_OK]);
      assert.deepEqual(held(result), { a: reason });
      assert.deepEqual(result.needsProbe, [{ engine: 'claude', poolId: null }]);
    }
    assert.equal(evaluate(policyOf(), seats, [...claude(5, 5, { freshnessMs: 15 * MIN }), ...CODEX_OK]).moves.length, 1);
  });

  it('acts on a fresh low reading even when another window\'s is stale', () => {
    const headroom = [reading('claude', 'weekly', 5), reading('claude', 'fiveHour', 90, { freshnessMs: 99 * MIN }), ...CODEX_OK];
    assert.equal(evaluate(policyOf(), seats, headroom).moves.length, 1);
  });

  it('warns about records it cannot use instead of guessing', () => {
    const result = evaluate(policyOf(), seats, [reading('claude', 'hourly', 1), reading('claude', 'weekly', 101), { windowKind: 'weekly' }]);
    assert.equal(result.warnings.length, 3);
    assert.deepEqual(held(result), { a: 'no-telemetry' });
  });

  it('holds a seat whose policy names no primary', () => {
    assert.deepEqual(held(evaluate({ fleet: { mode: 'advisory' } }, seats, low)), { a: 'no-primary' });
  });

  it('refuses input it cannot read', () => {
    const base = { policy: policyOf(), seats, headroom: low, nowMs: NOW };
    for (const [change, message] of [
      [{ nowMs: undefined }, /nowMs/],
      [{ headroom: null }, /headroom must be a list/],
      [{ seats: {} }, /seats must be a list/],
      [{ seats: [onClaude('a'), onClaude('a')] }, /repeats seat "a"/],
      [{ seats: [{ seatId: 'a' }] }, /does not say which engine/],
      [{ seats: [onClaude('a', { lastMove: { action: 'shed' } })] }, /unreadable lastMove/]
    ]) assert.throws(() => balancer.evaluateFleetBalance({ ...base, ...change }), (err) => err instanceof balancer.FleetQuotaBalancerError && message.test(err.message));
    assert.throws(() => balancer.evaluateFleetBalance(), balancer.FleetQuotaBalancerError);
  });

  it('gives the same answer twice, leaves its input alone, and accounts for every seat once', () => {
    const many = Array.from({ length: 200 }, (_, i) => (i % 3 ? onClaude(`s${i}`) : shedSeat(`s${i}`)));
    const policy = policyOf({ fleet: { priority: 'P3' }, roleGroups: [{ id: 'g', seats: many.slice(0, 120).map((s) => s.seatId) }] });
    const input = { policy, seats: many, headroom: low, nowMs: NOW };
    const before = structuredClone(input);
    const first = balancer.evaluateFleetBalance(input);
    assert.deepEqual(balancer.evaluateFleetBalance(input), first);
    assert.deepEqual(input, before);
    const seen = [...first.moves, ...first.holds].map((x) => x.seatId).sort();
    assert.deepEqual(seen, many.map((s) => s.seatId).sort());
    assert.ok(first.holds.every((h) => typeof h.reason === 'string' && h.reason));
  });
});
