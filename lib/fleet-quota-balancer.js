'use strict';

/**
 * Role-group and per-seat quota load balancing for one fleet (#3480): the
 * policy's schema, how its layers combine for a seat, and a deterministic
 * evaluator that says which seats should move to another engine, and when they
 * should come back.
 *
 * Pure: plain objects in, plain objects out. It never reads a config file, a
 * clock, a database or a provider. The caller supplies the seats, the headroom
 * readings and `nowMs`, and is the one that carries a move out. Nothing here
 * names an engine or assumes a fleet's size.
 *
 * ## Policy
 *
 *     {
 *       global:     { ...layer },
 *       fleet:      { mode: 'off' | 'advisory' | 'auto-boundary', ...layer },
 *       roleGroups: [{ id: 'builders', seats: ['a', 'b'], policy: { ...layer } }],
 *       seats:      { a: { ...layer, pinned: true, pinUntilReset: '<ISO time>' } }
 *     }
 *
 * A layer may set any of:
 *
 * - `primary`: `{ engine, model, effort?, poolId?, unmetered? }`
 * - `fallbackChain`: targets of the same shape, in the order to try them
 * - `priority`: `P1` protected, `P2` core, `P3` elastic
 * - `shedSteps`: `{ soft, hard }`, the share of a role group to move, in percent
 * - `burst`: the rule for the 5-hour window
 * - `weekly`: the rule for weekly, monthly and budget windows
 * - `cooldownMinutes`, `maxTelemetryAgeMinutes`
 *
 * The nearest layer wins: seat, then role group, then fleet, then global. A
 * target, a chain or a priority list is replaced whole. The fields of `burst`,
 * `weekly` and `shedSteps` are inherited one by one.
 *
 * All percentages are headroom REMAINING. A seat is under pressure at or below
 * `softShedPct` and, more strongly, at or below `hardShedPct`. It may return at
 * or above `restoreMinPct`. The gap between the two is what stops a seat from
 * bouncing.
 *
 * `mode` belongs to the fleet layer alone, so nothing can switch balancing on
 * for a fleet that did not ask for it.
 *
 * `pinned` keeps a seat where it is until the operator lifts it.
 * `pinUntilReset` does so until that time, after which the seat returns to its
 * primary like any other; whoever stores the policy should then remove it.
 *
 * @module lib/fleet-quota-balancer
 */

/** Thrown when the evaluator is given a policy or input it cannot act on. */
class FleetQuotaBalancerError extends Error {}

/** `off` decides nothing, `advisory` proposes, `auto-boundary` may be carried out at a seat's next safe boundary. */
const BALANCER_MODES = Object.freeze(['off', 'advisory', 'auto-boundary']);
/** Priority tiers, most protected first: the order seats come back in. They move away in the reverse order. */
const PRIORITY_TIERS = Object.freeze(['P1', 'P2', 'P3']);
/** Which rule governs each kind of quota window. */
const WINDOW_RULES = Object.freeze({ fiveHour: 'burst', weekly: 'weekly', monthly: 'weekly', budget: 'weekly' });

/**
 * What a policy gets when no layer says otherwise. A short burst moves elastic
 * seats first and never protected ones; a long window has to last, so it may
 * reach every tier.
 */
const DEFAULT_LAYER = _deepFreeze({
  fallbackChain: [],
  priority: 'P2',
  shedSteps: { soft: 50, hard: 100 },
  burst: {
    softShedPct: 25, hardShedPct: 10, restoreMinPct: 50, restoreOnReset: true,
    softPriorities: ['P3'], hardPriorities: ['P3', 'P2']
  },
  weekly: {
    softShedPct: 20, hardShedPct: 8, restoreMinPct: 40, restoreOnReset: true,
    softPriorities: ['P3', 'P2'], hardPriorities: ['P3', 'P2', 'P1']
  },
  cooldownMinutes: 30,
  maxTelemetryAgeMinutes: 15
});

const RULE_NAMES = ['burst', 'weekly'];
const LAYER_KEYS = ['primary', 'fallbackChain', 'priority', 'shedSteps', 'burst', 'weekly', 'cooldownMinutes', 'maxTelemetryAgeMinutes'];
const TARGET_KEYS = ['engine', 'model', 'effort', 'poolId', 'unmetered'];
const RULE_KEYS = ['softShedPct', 'hardShedPct', 'restoreMinPct', 'restoreOnReset', 'softPriorities', 'hardPriorities'];
const MINUTE_MS = 60000;

/**
 * Freeze an object and everything inside it.
 * @param {object} value
 * @returns {object} The same object.
 */
function _deepFreeze(value) {
  for (const inner of Object.values(value)) if (inner && typeof inner === 'object') _deepFreeze(inner);
  return Object.freeze(value);
}

/**
 * Whether a value is a plain keyed object.
 * @param {*} v
 * @returns {boolean}
 */
function _isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Whether a value is a string with something in it.
 * @param {*} v
 * @returns {boolean}
 */
function _isText(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Whether a value is a percentage.
 * @param {*} v
 * @returns {boolean}
 */
function _isPct(v) {
  return Number.isFinite(v) && v >= 0 && v <= 100;
}

/**
 * A full ISO-8601 time as epoch milliseconds, or null for anything else,
 * including a date that does not exist: `Date.parse` alone would roll
 * 31 February over to March.
 * @param {*} v
 * @returns {number|null}
 */
function _timeMs(v) {
  const m = typeof v === 'string'
    && /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(v);
  if (!m) return null;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (day.getUTCMonth() !== Number(m[2]) - 1 || day.getUTCDate() !== Number(m[3])) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Report every key an object has that the schema does not. A misspelt
 * threshold that was silently dropped would leave the default in force.
 * @param {object} obj
 * @param {string[]} allowed
 * @param {string} at - Where the object sits, for the message.
 * @param {string[]} errors - Appended to.
 * @returns {void}
 */
function _checkKeys(obj, allowed, at, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) errors.push(`${at}.${key} is not a known setting`);
  }
}

/**
 * Check one engine target.
 * @param {*} target
 * @param {string} at
 * @param {string[]} errors - Appended to.
 * @returns {void}
 */
function _checkTarget(target, at, errors) {
  if (!_isObject(target)) {
    errors.push(`${at} must be an object`);
    return;
  }
  _checkKeys(target, TARGET_KEYS, at, errors);
  for (const key of ['engine', 'model']) {
    if (!_isText(target[key])) errors.push(`${at}.${key} must be a non-empty string`);
  }
  for (const key of ['effort', 'poolId']) {
    if (target[key] !== undefined && !_isText(target[key])) errors.push(`${at}.${key} must be a non-empty string when given`);
  }
  if (target.unmetered !== undefined && typeof target.unmetered !== 'boolean') errors.push(`${at}.unmetered must be true or false`);
}

/**
 * Check a `burst` or `weekly` rule's own fields. How the three thresholds
 * relate is checked once a seat's layers are combined.
 * @param {*} rule
 * @param {string} at
 * @param {string[]} errors - Appended to.
 * @returns {void}
 */
function _checkRule(rule, at, errors) {
  if (!_isObject(rule)) {
    errors.push(`${at} must be an object`);
    return;
  }
  _checkKeys(rule, RULE_KEYS, at, errors);
  for (const key of ['softShedPct', 'hardShedPct', 'restoreMinPct']) {
    if (rule[key] !== undefined && !_isPct(rule[key])) errors.push(`${at}.${key} must be a number from 0 to 100`);
  }
  if (rule.restoreOnReset !== undefined && typeof rule.restoreOnReset !== 'boolean') errors.push(`${at}.restoreOnReset must be true or false`);
  for (const key of ['softPriorities', 'hardPriorities']) {
    const list = rule[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.some((tier) => !PRIORITY_TIERS.includes(tier)) || new Set(list).size !== list.length) {
      errors.push(`${at}.${key} must list priority tiers (${PRIORITY_TIERS.join(', ')}), each at most once`);
    }
  }
}

/**
 * Check one policy layer.
 * @param {*} layer
 * @param {string} at
 * @param {string[]} errors - Appended to.
 * @param {string[]} [extraKeys] - Settings this layer may carry besides the common ones.
 * @returns {boolean} Whether it is an object at all, so its extra settings can be checked.
 */
function _checkLayer(layer, at, errors, extraKeys = []) {
  if (!_isObject(layer)) {
    errors.push(`${at} must be an object`);
    return false;
  }
  _checkKeys(layer, [...LAYER_KEYS, ...extraKeys], at, errors);
  if (layer.primary !== undefined) _checkTarget(layer.primary, `${at}.primary`, errors);
  if (layer.fallbackChain !== undefined) {
    if (!Array.isArray(layer.fallbackChain)) errors.push(`${at}.fallbackChain must be a list`);
    else {
      layer.fallbackChain.forEach((target, i) => _checkTarget(target, `${at}.fallbackChain[${i}]`, errors));
      const seen = layer.fallbackChain.filter(_isObject).map((t) => JSON.stringify([t.engine, t.model, t.poolId || null]));
      if (new Set(seen).size !== seen.length) errors.push(`${at}.fallbackChain lists a target twice`);
    }
  }
  if (layer.priority !== undefined && !PRIORITY_TIERS.includes(layer.priority)) errors.push(`${at}.priority must be one of ${PRIORITY_TIERS.join(', ')}`);
  if (layer.shedSteps !== undefined) {
    if (!_isObject(layer.shedSteps)) errors.push(`${at}.shedSteps must be an object`);
    else {
      _checkKeys(layer.shedSteps, ['soft', 'hard'], `${at}.shedSteps`, errors);
      for (const [key, pct] of Object.entries(layer.shedSteps)) {
        if (!_isPct(pct)) errors.push(`${at}.shedSteps.${key} must be a number from 0 to 100`);
      }
    }
  }
  for (const name of RULE_NAMES) if (layer[name] !== undefined) _checkRule(layer[name], `${at}.${name}`, errors);
  if (layer.cooldownMinutes !== undefined && !(Number.isFinite(layer.cooldownMinutes) && layer.cooldownMinutes >= 0)) {
    errors.push(`${at}.cooldownMinutes must be zero or more`);
  }
  if (layer.maxTelemetryAgeMinutes !== undefined && !(Number.isFinite(layer.maxTelemetryAgeMinutes) && layer.maxTelemetryAgeMinutes > 0)) {
    errors.push(`${at}.maxTelemetryAgeMinutes must be more than zero`);
  }
  return true;
}

/**
 * Check the role groups, including that no seat is in two of them: a seat with
 * two parents would have no single inherited policy.
 * @param {*} roleGroups
 * @param {string[]} errors - Appended to.
 * @returns {void}
 */
function _checkRoleGroups(roleGroups, errors) {
  if (!Array.isArray(roleGroups)) {
    errors.push('policy.roleGroups must be a list');
    return;
  }
  const ids = new Set();
  const groupOfSeat = new Map();
  roleGroups.forEach((group, i) => {
    const at = `policy.roleGroups[${i}]`;
    if (!_isObject(group)) {
      errors.push(`${at} must be an object`);
      return;
    }
    _checkKeys(group, ['id', 'seats', 'policy'], at, errors);
    if (!_isText(group.id)) errors.push(`${at}.id must be a non-empty string`);
    else if (ids.has(group.id)) errors.push(`${at}.id "${group.id}" is used by another role group`);
    ids.add(group.id);
    if (!Array.isArray(group.seats) || group.seats.some((seatId) => !_isText(seatId))) errors.push(`${at}.seats must be a list of seat ids`);
    else {
      for (const seatId of group.seats) {
        if (groupOfSeat.has(seatId)) errors.push(`${at}.seats lists "${seatId}", which is already in "${groupOfSeat.get(seatId)}"`);
        else groupOfSeat.set(seatId, group.id);
      }
    }
    if (group.policy !== undefined) _checkLayer(group.policy, `${at}.policy`, errors);
  });
}

/**
 * Check that a seat's combined thresholds leave a gap: hard below soft, soft
 * below restore. Two layers can each be fine and still combine into a band
 * where a seat returns at a level that sends it away again.
 * @param {object} resolved - From {@link _resolve}.
 * @param {string} who - Whose policy it is, for the message.
 * @param {string[]} errors - Appended to.
 * @returns {void}
 */
function _checkBands(resolved, who, errors) {
  for (const name of RULE_NAMES) {
    const { softShedPct: soft, hardShedPct: hard, restoreMinPct: restore } = resolved[name];
    if (!(hard < soft && soft < restore)) {
      errors.push(`${who}: ${name} needs hardShedPct < softShedPct < restoreMinPct, and has ${hard}, ${soft}, ${restore}`);
    }
  }
  if (resolved.shedSteps.soft > resolved.shedSteps.hard) {
    errors.push(`${who}: shedSteps.soft (${resolved.shedSteps.soft}) is more than shedSteps.hard (${resolved.shedSteps.hard})`);
  }
}

/**
 * Every problem with a balancing policy, in words an operator can act on.
 * @param {*} policy
 * @returns {string[]} Empty when the policy is usable.
 */
function validateBalancerPolicy(policy) {
  if (!_isObject(policy)) return ['policy must be an object'];
  const errors = [];
  _checkKeys(policy, ['global', 'fleet', 'roleGroups', 'seats'], 'policy', errors);
  if (policy.global !== undefined) _checkLayer(policy.global, 'policy.global', errors);
  if (policy.fleet !== undefined && _checkLayer(policy.fleet, 'policy.fleet', errors, ['mode'])
    && policy.fleet.mode !== undefined && !BALANCER_MODES.includes(policy.fleet.mode)) {
    errors.push(`policy.fleet.mode must be one of ${BALANCER_MODES.join(', ')}`);
  }
  if (policy.roleGroups !== undefined) _checkRoleGroups(policy.roleGroups, errors);
  if (policy.seats !== undefined) {
    if (!_isObject(policy.seats)) errors.push('policy.seats must be an object keyed by seat id');
    else {
      for (const [seatId, layer] of Object.entries(policy.seats)) {
        const at = `policy.seats["${seatId}"]`;
        if (!_checkLayer(layer, at, errors, ['pinned', 'pinUntilReset'])) continue;
        if (layer.shedSteps !== undefined) errors.push(`${at}.shedSteps is a share of a role group, so it cannot be set on one seat`);
        if (layer.pinned !== undefined && typeof layer.pinned !== 'boolean') errors.push(`${at}.pinned must be true or false`);
        if (layer.pinUntilReset !== undefined && _timeMs(layer.pinUntilReset) === null) errors.push(`${at}.pinUntilReset must be a full ISO-8601 time`);
      }
    }
  }
  // Combining layers only means something once each one is sound.
  if (errors.length > 0) return errors;
  _checkBands(_combine([['global', policy.global], ['fleet', policy.fleet]]), 'policy.fleet', errors);
  // Every group and seat would repeat a fault they all inherit.
  if (errors.length > 0) return errors;
  for (const group of policy.roleGroups || []) {
    _checkBands(_combine([['global', policy.global], ['fleet', policy.fleet], ['roleGroup', group.policy]]), `role group "${group.id}"`, errors);
  }
  for (const seatId of Object.keys(policy.seats || {})) _checkBands(_resolve(policy, seatId), `seat "${seatId}"`, errors);
  return errors;
}

/**
 * Combine layers, farthest first, on top of the defaults.
 * @param {Array<[string, object|undefined]>} layers - Name and layer.
 * @returns {object} The combined settings, plus `sources`: which layer each came from.
 */
function _combine(layers) {
  const out = { primary: null, ...DEFAULT_LAYER, sources: {} };
  for (const key of LAYER_KEYS) out.sources[key] = 'default';
  for (const [name, layer] of layers) {
    for (const key of LAYER_KEYS) {
      if (!layer || layer[key] === undefined) continue;
      const byField = RULE_NAMES.includes(key) || key === 'shedSteps';
      out[key] = byField ? { ...out[key], ...layer[key] } : layer[key];
      out.sources[key] = name;
    }
  }
  return out;
}

/**
 * A seat's role group, or null.
 * @param {object} policy
 * @param {string} seatId
 * @returns {object|null}
 */
function _groupOf(policy, seatId) {
  return (policy.roleGroups || []).find((group) => group.seats.includes(seatId)) || null;
}

/**
 * Combine a seat's four layers. The policy must already be valid.
 * @param {object} policy
 * @param {string} seatId
 * @returns {object}
 */
function _resolve(policy, seatId) {
  const group = _groupOf(policy, seatId);
  const own = policy.seats && policy.seats[seatId];
  return {
    seatId,
    roleGroupId: group ? group.id : null,
    ..._combine([['global', policy.global], ['fleet', policy.fleet], ['roleGroup', group && group.policy], ['seat', own]]),
    pinned: Boolean(own && own.pinned),
    pinUntilReset: (own && own.pinUntilReset) || null
  };
}

/**
 * Refuse a policy the evaluator cannot act on.
 * @param {*} policy
 * @returns {void}
 * @throws {FleetQuotaBalancerError}
 */
function _requireValid(policy) {
  const errors = validateBalancerPolicy(policy);
  if (errors.length > 0) throw new FleetQuotaBalancerError(`invalid balancing policy: ${errors.join('; ')}`);
}

/**
 * The settings in force for one seat, and the layer each came from
 * (`default`, `global`, `fleet`, `roleGroup` or `seat`). For the three settings
 * inherited field by field, that is the nearest layer that set any field.
 * @param {object} policy
 * @param {string} seatId
 * @returns {object} The caller's own copy.
 * @throws {FleetQuotaBalancerError} When the policy is invalid.
 */
function resolveSeatPolicy(policy, seatId) {
  _requireValid(policy);
  return structuredClone(_resolve(policy, seatId));
}

/**
 * Whether two targets are the same place to run. An unknown model or pool on
 * either side matches: a session often runs its engine's default model without
 * naming it.
 * @param {object|null} a
 * @param {object|null} b
 * @returns {boolean}
 */
function _sameTarget(a, b) {
  if (!a || !b || a.engine !== b.engine) return false;
  return ['model', 'poolId'].every((key) => !a[key] || !b[key] || a[key] === b[key]);
}

/**
 * Turn the caller's headroom records into readings, dropping any that cannot
 * be read as one.
 * @param {object[]} headroom
 * @param {number} nowMs
 * @param {string[]} warnings - Appended to.
 * @returns {object[]}
 */
function _readings(headroom, nowMs, warnings) {
  const out = [];
  headroom.forEach((record, i) => {
    const at = `headroom[${i}]`;
    if (!_isObject(record) || !_isText(record.engine)) warnings.push(`${at} names no engine and was ignored`);
    else if (!Object.hasOwn(WINDOW_RULES, record.windowKind)) warnings.push(`${at} (${record.engine}) has an unknown window kind "${record.windowKind}" and was ignored`);
    else if (!_isPct(record.remainingPct)) warnings.push(`${at} (${record.engine}) has no usable remainingPct and was ignored`);
    else {
      const ageMs = Number.isFinite(record.freshnessMs) && record.freshnessMs >= 0 ? record.freshnessMs : null;
      out.push({
        engine: record.engine,
        poolId: record.poolId || null,
        windowKind: record.windowKind,
        ruleName: WINDOW_RULES[record.windowKind],
        remainingPct: record.remainingPct,
        resetsAtMs: _timeMs(record.resetsAt),
        resetsAt: _timeMs(record.resetsAt) === null ? null : record.resetsAt,
        ageMs,
        observedAtMs: ageMs === null ? null : nowMs - ageMs
      });
    }
  });
  return out;
}

/**
 * The readings that apply to a target, each marked fresh or not. A target
 * without a pool is governed by every pool of its engine, because nothing says
 * which one it draws on.
 * @param {object} target
 * @param {object} seatPolicy
 * @param {object} ctx - Evaluation context.
 * @returns {object[]}
 */
function _readingsFor(target, seatPolicy, ctx) {
  const maxAgeMs = seatPolicy.maxTelemetryAgeMinutes * MINUTE_MS;
  return ctx.readings
    .filter((r) => r.engine === target.engine && (!target.poolId || r.poolId === target.poolId))
    .map((r) => ({
      ...r,
      // A reading taken before a reset that has since happened describes a window that is over.
      fresh: r.ageMs !== null && r.ageMs <= maxAgeMs && !(r.resetsAtMs !== null && r.resetsAtMs <= ctx.nowMs && r.observedAtMs < r.resetsAtMs)
    }));
}

/**
 * The strongest pressure on a target that this seat's priority lets it act on.
 * `hard` outranks `soft`; at the same level the longer window comes first,
 * because it takes longer to refill.
 * @param {object[]} readings - From {@link _readingsFor}.
 * @param {object} seatPolicy
 * @returns {{level: 'soft'|'hard', reading: object, eligible: boolean}|null}
 */
function _pressure(readings, seatPolicy) {
  const found = [];
  for (const reading of readings) {
    const rule = seatPolicy[reading.ruleName];
    if (!reading.fresh || reading.remainingPct > rule.softShedPct) continue;
    const level = reading.remainingPct <= rule.hardShedPct ? 'hard' : 'soft';
    found.push({ level, reading, eligible: rule[`${level}Priorities`].includes(seatPolicy.priority) });
  }
  const rank = (p) => (p.eligible ? 0 : 4) + (p.level === 'hard' ? 0 : 2) + (p.reading.ruleName === 'weekly' ? 0 : 1);
  found.sort((a, b) => rank(a) - rank(b) || a.reading.remainingPct - b.reading.remainingPct);
  return found[0] || null;
}

/**
 * Whether a target can take a seat now. A target nobody has a fresh reading
 * for cannot, unless the policy marks it `unmetered`: an unknown quota is not
 * an unlimited one.
 * @param {object} target
 * @param {object} seatPolicy
 * @param {object} ctx
 * @returns {boolean}
 */
function _hasRoom(target, seatPolicy, ctx) {
  if (target.unmetered) return true;
  const readings = _readingsFor(target, seatPolicy, ctx);
  if (readings.length === 0 || readings.some((r) => !r.fresh)) {
    ctx.probe(target);
    return false;
  }
  return _pressure(readings, seatPolicy) === null;
}

/**
 * The first fallback with room, other than where the seat already is.
 * @param {object} seat - Evaluated seat.
 * @param {object} ctx
 * @returns {object|null}
 */
function _pickFallback(seat, ctx) {
  const { policy, current } = seat;
  return policy.fallbackChain.find((t) => !_sameTarget(t, current) && !_sameTarget(t, policy.primary) && _hasRoom(t, policy, ctx)) || null;
}

/**
 * Whether the balancer moved this seat too recently to move it again.
 * @param {object} seat
 * @param {object} ctx
 * @returns {boolean}
 */
function _coolingDown(seat, ctx) {
  return Boolean(seat.lastMove) && ctx.nowMs - seat.lastMove.atMs < seat.policy.cooldownMinutes * MINUTE_MS;
}

/**
 * When the seat's timed pin ends, or null when it has none, or when the
 * balancer has moved the seat since: that pin has done its work.
 * @param {object} seat
 * @returns {number|null}
 */
function _openPinEndMs(seat) {
  const endMs = _timeMs(seat.policy.pinUntilReset);
  return endMs !== null && !(seat.lastMove && seat.lastMove.atMs >= endMs) ? endMs : null;
}

/**
 * Where a seat stands before any headroom is looked at.
 *
 * A seat away from its primary is the balancer's to bring back only when the
 * balancer put it exactly there, or when the operator's pin on it has run out.
 * Any other seat was moved by hand, and stays where the operator put it.
 * @param {object} seat
 * @param {object} ctx
 * @returns {'pinned'|'no-primary'|'on-primary'|'shed'|'moved-by-hand'}
 */
function _standing(seat, ctx) {
  const { policy, current, lastMove } = seat;
  const pinEndsMs = _openPinEndMs(seat);
  if (policy.pinned || (pinEndsMs !== null && ctx.nowMs < pinEndsMs)) return 'pinned';
  if (!policy.primary) return 'no-primary';
  if (_sameTarget(current, policy.primary)) return 'on-primary';
  if (pinEndsMs !== null) return 'shed';
  return lastMove && lastMove.action === 'shed' && _sameTarget(current, lastMove.to) ? 'shed' : 'moved-by-hand';
}

/**
 * The reset a shed seat is waiting for: the one its move recorded, or the end
 * of the operator's pin.
 * @param {object} seat
 * @returns {{resetsAtMs: number|null, resetsAt: string|null, windowKind: string|null}}
 */
function _anchor(seat) {
  if (_openPinEndMs(seat) !== null) return { resetsAt: seat.policy.pinUntilReset, resetsAtMs: _openPinEndMs(seat), windowKind: null };
  const { resetsAt = null, windowKind = null } = seat.lastMove;
  return { resetsAt, resetsAtMs: _timeMs(resetsAt), windowKind };
}

/**
 * Whether a shed seat may go back to its primary, and if not, what it waits for.
 * @param {object} seat
 * @param {object} ctx
 * @returns {{ok: boolean, reason: string}}
 */
function _restoreCheck(seat, ctx) {
  const { policy } = seat;
  const cooling = _coolingDown(seat, ctx);
  if (policy.primary.unmetered) return { ok: !cooling, reason: cooling ? 'cooldown' : 'headroom-restored' };

  const anchor = _anchor(seat);
  const readings = _readingsFor(policy.primary, policy, ctx);
  const causes = readings.filter((r) => !anchor.windowKind || r.windowKind === anchor.windowKind);
  if (causes.length === 0 || readings.some((r) => !r.fresh)) {
    ctx.probe(policy.primary);
    return { ok: false, reason: causes.length === 0 ? 'no-telemetry' : 'stale-telemetry' };
  }
  if (readings.some((r) => r.remainingPct < policy[r.ruleName].restoreMinPct)) return { ok: false, reason: 'awaiting-headroom' };

  // A quota that has refilled is not a wobble, so the cooldown does not apply
  // to it. The reading has to come from after the reset: the clock passing
  // that time does not prove the provider refilled anything.
  const resetConfirmed = anchor.resetsAtMs !== null && anchor.resetsAtMs <= ctx.nowMs
    && causes.every((r) => policy[r.ruleName].restoreOnReset && r.observedAtMs >= anchor.resetsAtMs);
  if (resetConfirmed) return { ok: true, reason: 'reset-confirmed' };
  return { ok: !cooling, reason: cooling ? 'cooldown' : 'headroom-restored' };
}

/**
 * Build a move, with the record to store as the seat's `lastMove` once it has
 * really happened.
 * @param {object} seat
 * @param {'shed'|'restore'} action
 * @param {object} to
 * @param {string} reason
 * @param {object} ctx
 * @param {object} [pressure] - What caused a shed.
 * @returns {object}
 */
function _move(seat, action, to, reason, ctx, pressure) {
  const reading = pressure ? pressure.reading : null;
  // A seat moved on from one fallback to the next still waits for its primary.
  const cause = reading && seat.standing === 'shed' ? _anchor(seat) : reading;
  return {
    seatId: seat.seatId,
    roleGroupId: seat.policy.roleGroupId,
    priority: seat.policy.priority,
    action,
    from: seat.current,
    to,
    reason,
    level: pressure ? pressure.level : null,
    trigger: reading ? { engine: reading.engine, poolId: reading.poolId, windowKind: reading.windowKind, remainingPct: reading.remainingPct, resetsAt: reading.resetsAt } : null,
    lastMove: { action, atMs: ctx.nowMs, to, windowKind: cause ? cause.windowKind : null, resetsAt: cause ? cause.resetsAt : null }
  };
}

/**
 * Decide a seat that is on its primary, without yet limiting how much of its
 * role group moves.
 * @param {object} seat
 * @param {object} ctx
 * @returns {{hold: string}|{pressure: object}}
 */
function _checkPrimary(seat, ctx) {
  const { policy } = seat;
  if (policy.primary.unmetered) return { hold: 'on-primary' };
  const readings = _readingsFor(policy.primary, policy, ctx);
  const stale = readings.some((r) => !r.fresh);
  if (stale || readings.length === 0) ctx.probe(policy.primary);
  const pressure = _pressure(readings, policy);
  if (!pressure) return { hold: readings.length === 0 ? 'no-telemetry' : stale ? 'stale-telemetry' : 'on-primary' };
  if (!pressure.eligible) return { hold: 'protected-by-priority' };
  return _coolingDown(seat, ctx) ? { hold: 'cooldown' } : { pressure };
}

/**
 * Decide a seat the balancer has already moved: back to its primary, on to
 * another fallback when the one it is on runs low, or neither.
 * @param {object} seat
 * @param {object} ctx
 * @returns {{hold: string}|{restore: string}|{move: object}}
 */
function _checkShed(seat, ctx) {
  const restore = _restoreCheck(seat, ctx);
  if (restore.ok) return { restore: restore.reason };
  const pressure = _pressure(_readingsFor(seat.current, seat.policy, ctx), seat.policy);
  if (!pressure || !pressure.eligible || _coolingDown(seat, ctx)) return { hold: restore.reason };
  const to = _pickFallback(seat, ctx);
  return to ? { move: _move(seat, 'shed', to, 'fallback-low', ctx, pressure) } : { hold: 'no-fallback-with-room' };
}

/**
 * Pick which seats under pressure leave their primary. Elastic seats go first;
 * within a tier, the seat listed last in its role group goes first. A group
 * gives up at most its `shedSteps` share, rounded up so that a step above zero
 * always moves someone, and seats already away count towards it.
 * @param {object[]} seats - All evaluated seats.
 * @param {object} ctx
 * @returns {void} Sets each candidate's `move` or `hold`.
 */
function _shedByGroup(seats, ctx) {
  const unitOf = (seat) => JSON.stringify([seat.policy.roleGroupId || `seat:${seat.seatId}`, Boolean(seat.policy.roleGroupId),
    seat.policy.primary.engine, seat.policy.primary.poolId || null]);
  const units = new Map();
  for (const seat of seats) {
    if (!seat.policy.primary) continue;
    const unit = units.get(unitOf(seat)) || { size: 0, away: 0 };
    unit.size += 1;
    if (seat.standing === 'shed') unit.away += 1;
    units.set(unitOf(seat), unit);
  }
  const candidates = seats.filter((seat) => seat.pressure);
  candidates.sort((a, b) => PRIORITY_TIERS.indexOf(b.policy.priority) - PRIORITY_TIERS.indexOf(a.policy.priority) || b.order - a.order);
  for (const seat of candidates) {
    const unit = units.get(unitOf(seat));
    if (unit.away >= Math.ceil((unit.size * seat.policy.shedSteps[seat.pressure.level]) / 100)) {
      seat.hold = 'group-share-reached';
      continue;
    }
    const to = _pickFallback(seat, ctx);
    if (!to) {
      seat.hold = 'no-fallback-with-room';
      continue;
    }
    unit.away += 1;
    seat.move = _move(seat, 'shed', to, `${seat.pressure.reading.ruleName}-${seat.pressure.level}`, ctx, seat.pressure);
  }
}

/**
 * Bring seats back one priority tier at a time, protected seats first. A seat
 * waits while a higher tier is on its way back to the same engine, or is only
 * waiting out its cooldown. It does not wait for one that is held for any other
 * reason: that seat might never return.
 * @param {object[]} seats
 * @param {object} ctx
 * @returns {void} Sets each candidate's `move` or `hold`.
 */
function _restoreByTier(seats, ctx) {
  const returning = seats.filter((seat) => seat.standing === 'shed' && (seat.restore || seat.hold === 'cooldown'));
  for (const seat of seats.filter((s) => s.restore)) {
    const ahead = returning.some((other) => other.policy.primary.engine === seat.policy.primary.engine
      && PRIORITY_TIERS.indexOf(other.policy.priority) < PRIORITY_TIERS.indexOf(seat.policy.priority));
    if (ahead) seat.hold = 'higher-priority-first';
    else seat.move = _move(seat, 'restore', seat.policy.primary, seat.restore, ctx);
  }
}

/**
 * Check the evaluator's input other than the policy.
 * @param {object} input
 * @returns {void}
 * @throws {FleetQuotaBalancerError}
 */
function _requireInput({ seats, headroom, nowMs }) {
  const problems = [];
  if (!Number.isFinite(nowMs)) problems.push('nowMs must be a time in milliseconds');
  if (!Array.isArray(headroom)) problems.push('headroom must be a list');
  if (!Array.isArray(seats)) problems.push('seats must be a list');
  else {
    const ids = new Set();
    seats.forEach((seat, i) => {
      if (!_isObject(seat) || !_isText(seat.seatId)) problems.push(`seats[${i}].seatId must be a non-empty string`);
      else {
        if (ids.has(seat.seatId)) problems.push(`seats[${i}] repeats seat "${seat.seatId}"`);
        ids.add(seat.seatId);
        if (!_isObject(seat.current) || !_isText(seat.current.engine)) problems.push(`seat "${seat.seatId}" does not say which engine it runs`);
        const move = seat.lastMove;
        if (move && !(Number.isFinite(move.atMs) && ['shed', 'restore'].includes(move.action))) problems.push(`seat "${seat.seatId}" has an unreadable lastMove`);
      }
    });
  }
  if (problems.length > 0) throw new FleetQuotaBalancerError(problems.join('; '));
}

/**
 * Decide what a fleet's seats should do now.
 *
 * The same input always gives the same answer. It is a proposal: the caller
 * carries a move out, at the seat's next safe boundary and only when
 * `autoApply` is true or an operator agrees, and then stores the move's
 * `lastMove` with the seat for the next call.
 *
 * @param {object} input
 * @param {object} input.policy - See the module's description.
 * @param {Array<{seatId: string, current: {engine: string, model?: string, poolId?: string}, lastMove?: object}>} input.seats -
 *   The fleet's running seats. A role group's share is counted over these.
 * @param {Array<{engine: string, windowKind: string, remainingPct: number, resetsAt: (string|null), freshnessMs: number, poolId?: string}>} input.headroom -
 *   One record per engine, pool and window. `freshnessMs` is the reading's age at `nowMs`.
 * @param {number} input.nowMs
 * @returns {{mode: string, autoApply: boolean, moves: object[], holds: Array<{seatId: string, reason: string}>, needsProbe: Array<{engine: string, poolId: (string|null)}>, nextRestoreAt: (string|null), warnings: string[]}}
 *   Every seat is in either `moves` or `holds`; both are empty when the mode is
 *   `off`. `needsProbe` lists the engines a fresh reading could change the
 *   answer for. `nextRestoreAt` is the next reset a moved seat is waiting for.
 * @throws {FleetQuotaBalancerError} When the policy or the input is malformed.
 */
function evaluateFleetBalance(input) {
  if (!_isObject(input)) throw new FleetQuotaBalancerError('input must be an object');
  const { policy, nowMs } = input;
  _requireValid(policy);
  _requireInput(input);
  const mode = (policy.fleet && policy.fleet.mode) || 'off';
  const result = { mode, autoApply: mode === 'auto-boundary', moves: [], holds: [], needsProbe: [], nextRestoreAt: null, warnings: [] };
  if (mode === 'off') return result;

  const probes = new Map();
  const ctx = {
    nowMs,
    readings: _readings(input.headroom, nowMs, result.warnings),
    probe: ({ engine, poolId = null }) => probes.set(JSON.stringify([engine, poolId]), { engine, poolId })
  };
  const seats = input.seats.map((given, i) => {
    const seatPolicy = _resolve(policy, given.seatId);
    const group = _groupOf(policy, given.seatId);
    const seat = { seatId: given.seatId, current: given.current, lastMove: given.lastMove || null, policy: seatPolicy, order: group ? group.seats.indexOf(given.seatId) : i };
    seat.standing = _standing(seat, ctx);
    if (seat.standing === 'on-primary') Object.assign(seat, _checkPrimary(seat, ctx));
    else if (seat.standing === 'shed') Object.assign(seat, _checkShed(seat, ctx));
    else seat.hold = seat.standing;
    return seat;
  });
  _shedByGroup(seats, ctx);
  _restoreByTier(seats, ctx);

  const tier = (move) => PRIORITY_TIERS.indexOf(move.priority);
  const moves = seats.filter((seat) => seat.move).map((seat) => seat.move);
  result.moves = structuredClone([
    ...moves.filter((m) => m.action === 'shed').sort((a, b) => tier(b) - tier(a)),
    ...moves.filter((m) => m.action === 'restore').sort((a, b) => tier(a) - tier(b))
  ]);
  result.holds = seats.filter((seat) => !seat.move).map((seat) => ({ seatId: seat.seatId, reason: seat.hold }));
  result.needsProbe = [...probes.values()];
  const waiting = seats.filter((seat) => seat.standing === 'shed' && !(seat.move && seat.move.action === 'restore')).map(_anchor)
    .filter((anchor) => anchor.resetsAtMs !== null && anchor.resetsAtMs > nowMs);
  waiting.sort((a, b) => a.resetsAtMs - b.resetsAtMs);
  result.nextRestoreAt = waiting.length > 0 ? waiting[0].resetsAt : null;
  return result;
}

module.exports = {
  FleetQuotaBalancerError,
  evaluateFleetBalance,
  resolveSeatPolicy,
  validateBalancerPolicy
};
