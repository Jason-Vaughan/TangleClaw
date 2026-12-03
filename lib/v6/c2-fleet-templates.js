'use strict';

/**
 * v6 (#2984, V6-11 / C2, Car V60-T2-W1-B): the Starter Fleet Template
 * Catalog and its guided-apply planner.
 *
 * Two versioned templates — `small-4-seat` and `large-configurable` — plus
 * {@link planFleetApply}, which decides which seats a fleet launch starts
 * IMMEDIATELY (the supervisory PM seat only, for zero idle worker token
 * burn) and which stay DEFERRED until woken on demand (every worker/
 * reviewer/observer seat).
 *
 * This car (Ruling A555-V60-T2-CHARTER-WAVE-DECOMPOSITION / A555-SUPPLEMENT-
 * COSIGN) ships the template DATA and the PLANNING logic only — pure
 * functions over plain objects, zero `lib/store/_schema.js` or `server.js`
 * edits, zero `public/**` files. Issue #2984 names `BRIDGE-2`/`BRIDGE-5` as
 * the required integration bridges that will later wire a real Preview/Apply
 * Wizard UI and real session-launch machinery to this planner; neither
 * exists yet, and this module starts no process and touches no database.
 *
 * #3497 removed this catalog's third template, `recommended-10-role` (a
 * commercial/methodology blueprint exclusive to TangleStore, Visual Works
 * LLC) — open-source core now ships only the two generic starters below.
 *
 * Issue #2984 cites canonical prototypes `P31` and `P19` for the wizard's
 * visual design — unavailable to this session (no match found in this repo
 * or its shared docs), so the template ROSTERS below are a documented,
 * reasonable design choice (`small-4-seat`'s and `large-configurable`'s
 * composition) rather than guessed at silently. A future UI-wiring car
 * should confirm this against the real prototypes before building the
 * Preview/Apply Wizard screen itself.
 *
 * @module lib/v6/c2-fleet-templates
 */

/** Every role this catalog can seat, matching this fleet's own live role vocabulary (PM, Architect, Builder, PRR, Integrator, Observer). */
const ROLES = Object.freeze(['PM', 'Architect', 'Builder', 'PRR', 'Integrator', 'Observer']);

/**
 * Build a fixed (non-configurable) seat list.
 * @param {Array<[string, string]>} roleSeatIdPairs - `[role, seatId]` tuples.
 * @returns {Array<{role: string, seatId: string, supervisory: boolean}>}
 */
function _fixedSeats(roleSeatIdPairs) {
  // PRR-B R1 HOLD (Ruling A560-PR3012-R1-HOLD-RECONCILED): Object.freeze on
  // the ARRAY and the template object is not deep — each individual seat
  // object must be frozen too, or getFleetTemplate(id).seats[0].supervisory
  // = false mutates the one shared canonical template every later call
  // reads from.
  return roleSeatIdPairs.map(([role, seatId]) => Object.freeze({ role, seatId, supervisory: role === 'PM' }));
}

/**
 * The two versioned starter templates (#2984 deliverable 1, narrowed by
 * #3497).
 *
 * `small-4-seat`: PM + one of each of Architect/Builder/Integrator — the
 * minimum roster capable of planning, building, and landing work, without
 * a dedicated reviewer or observer. Design choice (issue #2984 names the
 * seat COUNT, "4-Seat", but not its composition); documented here rather
 * than invented silently at the call site.
 *
 * `large-configurable`: PM is the one fixed, always-supervisory seat;
 * every other role is a seat GROUP whose count the caller configures via
 * {@link instantiateFleetTemplate}'s `config`, lettered in order
 * (`Builder-A`, `Builder-B`, ...). `seatGroups` below is this template's
 * configuration schema, not a concrete seat list. Its defaults are uniform,
 * one seat per role (#3497), so instantiating it with no config yields
 * PM + Architect + Builder + PRR + Integrator + Observer and no
 * methodology-specific weighting.
 */
const FLEET_TEMPLATES = Object.freeze({
  'small-4-seat': Object.freeze({
    id: 'small-4-seat',
    version: 1,
    name: 'Small 4-Seat Fleet',
    configurable: false,
    seats: Object.freeze(_fixedSeats([
      ['PM', 'pm'],
      ['Architect', 'architect'],
      ['Builder', 'builder'],
      ['Integrator', 'integrator']
    ]))
  }),
  'large-configurable': Object.freeze({
    id: 'large-configurable',
    version: 1,
    name: 'Large Configurable Fleet',
    configurable: true,
    // Neutral, bare defaults (#3497): exactly one seat per supporting role
    // beyond the fixed PM seat, no role weighted above another. Any
    // weighting (more Builders, a reviewer pair) is a methodology's call,
    // and methodology rosters ship outside open-source core, so the operator
    // sets those counts via config, clamped to each group's declared min/max.
    seatGroups: Object.freeze({
      Architect: Object.freeze({ min: 0, max: 8, default: 1 }),
      Builder: Object.freeze({ min: 0, max: 26, default: 1 }),
      PRR: Object.freeze({ min: 0, max: 8, default: 1 }),
      Integrator: Object.freeze({ min: 0, max: 4, default: 1 }),
      Observer: Object.freeze({ min: 0, max: 4, default: 1 })
    })
  })
});

/**
 * List every template in the catalog (#2984 deliverable 1), read-only.
 * @returns {Array<object>}
 */
function listFleetTemplates() {
  return Object.values(FLEET_TEMPLATES);
}

/**
 * Look up one template by id. Guarded with `Object.hasOwn` rather than a
 * bare `FLEET_TEMPLATES[templateId]` lookup (PRR-B R1 HOLD, Ruling
 * A560-PR3012-R1-HOLD-RECONCILED): `templateId: '__proto__'` would
 * otherwise read the special `__proto__` accessor and return
 * `Object.prototype` itself — truthy, so `|| null` never caught it, and a
 * downstream caller reading `.seatGroups` off that object would throw.
 * @param {string} templateId
 * @returns {object|null}
 */
function getFleetTemplate(templateId) {
  return Object.hasOwn(FLEET_TEMPLATES, templateId) ? FLEET_TEMPLATES[templateId] : null;
}

/** Letter suffixes for a configured seat group: a, b, ..., z, then aa, bb, ... (never needed in practice given `max` caps below 27, but total rather than silently truncating). */
function _letterSuffix(index) {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  if (index < letters.length) return letters[index];
  return letters[Math.floor(index / letters.length) - 1] + letters[index % letters.length];
}

/**
 * Produce the concrete seat list for a template: the fixed templates'
 * seats verbatim, or `large-configurable`'s seats built from `config`
 * (role -> count), each group's count clamped to its declared `min`/`max`
 * and defaulted when the caller omits it.
 * @param {string} templateId
 * @param {Record<string, number>} [config] - Only consulted for
 *   `large-configurable`; ignored (not refused) for a fixed template, since
 *   passing an empty/default config for every template is a harmless,
 *   uniform call shape for a caller that doesn't yet know which template
 *   it has.
 * @returns {{templateId: string, version: number, seats: Array<{role: string, seatId: string, supervisory: boolean}>}|null}
 *   `null` when `templateId` doesn't name a real template.
 */
function instantiateFleetTemplate(templateId, config = {}) {
  const template = getFleetTemplate(templateId);
  if (!template) return null;
  if (!template.configurable) {
    return { templateId, version: template.version, seats: template.seats.map((s) => ({ ...s })) };
  }
  const seats = [{ role: 'PM', seatId: 'pm', supervisory: true }];
  for (const [role, group] of Object.entries(template.seatGroups)) {
    const requested = Number.isSafeInteger(config[role]) ? config[role] : group.default;
    const count = Math.max(group.min, Math.min(group.max, requested));
    const roleSlug = role.toLowerCase();
    for (let i = 0; i < count; i += 1) {
      seats.push({ role, seatId: `${roleSlug}-${_letterSuffix(i)}`, supervisory: false });
    }
  }
  return { templateId, version: template.version, seats };
}

/**
 * The guided apply-wizard planner (#2984 deliverable 2): split a template's
 * instantiated seats into `immediateSeats` (started on fleet launch — the
 * supervisory PM seat, and ONLY that seat, so an idle worker never burns a
 * token before there is work for it) and `deferredSeats` (woken later, on
 * demand, by {@link admitDeferredSeat}).
 * @param {string} templateId
 * @param {Record<string, number>} [config]
 * @returns {{templateId: string, version: number, immediateSeats: Array<object>, deferredSeats: Array<object>}|null}
 *   `null` when `templateId` doesn't name a real template.
 */
function planFleetApply(templateId, config = {}) {
  const instantiated = instantiateFleetTemplate(templateId, config);
  if (!instantiated) return null;
  const immediateSeats = instantiated.seats.filter((s) => s.supervisory);
  const deferredSeats = instantiated.seats.filter((s) => !s.supervisory).map((s) => ({ ...s, trigger: 'on-demand' }));
  return { templateId: instantiated.templateId, version: instantiated.version, immediateSeats, deferredSeats };
}

/**
 * Wake one deferred seat on demand, moving it from `deferredSeats` to
 * `immediateSeats` on a COPY of `plan` (pure — `plan` itself is untouched).
 * @param {{immediateSeats: Array<object>, deferredSeats: Array<object>}} plan - A {@link planFleetApply} result.
 * @param {string} seatId
 * @returns {{plan: object, admitted: boolean}} `admitted` is false (and
 *   `plan` is returned unchanged) when `seatId` is not a deferred seat on
 *   this plan — already admitted, or never part of it.
 */
function admitDeferredSeat(plan, seatId) {
  const index = plan.deferredSeats.findIndex((s) => s.seatId === seatId);
  if (index === -1) return { plan, admitted: false };
  const seat = plan.deferredSeats[index];
  const { trigger: _trigger, ...admitted } = seat;
  return {
    plan: {
      ...plan,
      immediateSeats: [...plan.immediateSeats, admitted],
      deferredSeats: plan.deferredSeats.filter((_, i) => i !== index)
    },
    admitted: true
  };
}

module.exports = {
  ROLES,
  listFleetTemplates,
  getFleetTemplate,
  instantiateFleetTemplate,
  planFleetApply,
  admitDeferredSeat
};
