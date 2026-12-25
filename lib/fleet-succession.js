'use strict';

/**
 * Fleet Decider, 2-slot succession plan, fleet-level rules and bulk seat
 * configuration (#3460).
 *
 * A fleet is a `project_groups` roster (the same id `lib/routes/v6-fleets.js`
 * calls `:groupId`). Its governance row (`store.fleetGovernance`, table
 * `fleet_governance`) names:
 *   - a primary decider and up to two ordered backups: the succession chain,
 *     always distinct and always current members of the roster;
 *   - a failover policy: `manual` (only an operator moves the baton) or
 *     `auto-when-offline-or-rotating` (the baton passes down the chain when its
 *     holder has no active session or is mid coordinator rotation);
 *   - the active succession baton holder, always a member of the chain;
 *   - who the fleet's chat talks to (#3556): the baton holder, unless the
 *     operator separates the Chat Delegate from the Decider and names a second
 *     chain for it. That chain grants no authority: `verifyBatonHolder`
 *     (`lib/fleet-provisioner.js`) never reads it. {@link resolveChatDelegate}
 *     says who it is now;
 *   - fleet-level rules, stored apart from Global Rules and per-seat
 *     `session_rules` and never merged into either here.
 *
 * Every write is compare-and-swap on the row's `revision` and writes its audit
 * row in the same transaction, so a governance change and its record land or
 * fail together.
 *
 * Membership can change after governance is written (a member removed from
 * the roster, a project deleted and its column set to NULL). Reads therefore
 * report the configured chain, the effective chain (configured members that
 * are still on the roster) and the stale ids, and succession only ever hands
 * the baton to a member of the effective chain.
 *
 * Every function takes a `deps` object so tests and the routes can inject the
 * store and the liveness probe; the defaults read the real store.
 *
 * @module lib/fleet-succession
 */

const store = require('./store');

/** The failover policies, as the table's CHECK admits them (owned by the store domain). */
const FAILOVER_POLICIES = store.FLEET_FAILOVER_POLICIES;
/** Ordered backups a fleet may name after its primary. */
const MAX_BACKUPS = 2;
/** Fleet-level rules a fleet may hold. */
const MAX_FLEET_RULES = 100;
/** Characters one fleet-level rule may hold. */
const MAX_RULE_CHARS = 4000;
/** The per-seat fields a bulk configuration may set, and nothing else. */
const BULK_CONFIG_FIELDS = Object.freeze(['engine', 'model', 'effort', 'defaultLaunchMode']);
/** The settings fields a PATCH may name, besides `expectedRevision`. */
const SETTINGS_FIELDS = Object.freeze(['primaryDeciderId', 'backupDeciderIds', 'failoverPolicy', 'batonHolderId',
  'separateChatDelegate', 'primaryChatDelegateId', 'backupChatDelegateIds', 'fleetRules']);

/**
 * Whether a project is live enough to hold the baton: it has an active
 * session and no coordinator rotation in flight.
 * @param {number} projectId
 * @param {object} s - The store (or a stand-in with `sessions` and `coordinatorRotations`).
 * @returns {{live: boolean, reason: (null|'offline'|'rotating')}}
 */
function defaultLiveness(projectId, s) {
  if (!s.sessions.getActive(projectId)) return { live: false, reason: 'offline' };
  if (s.coordinatorRotations.getOpenForProject(projectId)) return { live: false, reason: 'rotating' };
  return { live: true, reason: null };
}

/**
 * Resolve `deps` against the real store and liveness probe.
 * @param {object} [deps]
 * @returns {{store: object, liveness: Function}}
 */
function _deps(deps) {
  const d = deps || {};
  const s = d.store || store;
  return { store: s, liveness: d.liveness || ((id) => defaultLiveness(id, s)) };
}

/**
 * The settings a fleet reads as before its first governance write.
 * @param {string} groupId
 * @returns {object}
 */
function defaultSettings(groupId) {
  return {
    groupId,
    primaryDeciderId: null,
    backupDeciderIds: [],
    failoverPolicy: 'manual',
    batonHolderId: null,
    separateChatDelegate: false,
    primaryChatDelegateId: null,
    backupChatDelegateIds: [],
    fleetRules: [],
    revision: 0,
    updatedAt: null,
    updatedBy: null
  };
}

/**
 * The configured succession chain: primary first, then backups in order.
 * @param {object} settings
 * @returns {number[]}
 */
function chainOf(settings) {
  return [settings.primaryDeciderId, ...(settings.backupDeciderIds || [])].filter((id) => id !== null && id !== undefined);
}

/**
 * The stored Chat Delegate chain, in order, whether or not it is in use.
 * @param {object} settings
 * @returns {number[]}
 */
function chatChainOf(settings) {
  return [settings.primaryChatDelegateId, ...(settings.backupChatDelegateIds || [])].filter((id) => id !== null && id !== undefined);
}

/**
 * Whether `v` is a positive safe integer project id.
 * @param {*} v
 * @returns {boolean}
 */
function _isId(v) {
  return Number.isSafeInteger(v) && v > 0;
}

/**
 * Read a fleet's governance with its chain resolved against the roster.
 * @param {string} groupId - The `project_groups` id.
 * @param {object} [deps]
 * @returns {{ok: false, code: 'FLEET_NOT_FOUND'} | {ok: true, settings: object, chain: number[],
 *   effectiveChain: number[], stale: number[], members: number[]}}
 */
function readSettings(groupId, deps) {
  const { store: s } = _deps(deps);
  if (!s.projectGroups.get(groupId)) return { ok: false, code: 'FLEET_NOT_FOUND' };
  const members = s.projectGroups.listMembers(groupId);
  const settings = s.fleetGovernance.get(groupId) || defaultSettings(groupId);
  const chain = chainOf(settings);
  const memberSet = new Set(members);
  return {
    ok: true,
    settings,
    chain,
    effectiveChain: chain.filter((id) => memberSet.has(id)),
    stale: chain.filter((id) => !memberSet.has(id)),
    members
  };
}

/**
 * The Chat Delegate settings a patch leads to, reporting what is wrong with them.
 *
 * The chain is judged only when the patch names it or switches it on, so a seat
 * that has since left the roster never blocks an unrelated change, nor
 * switching the chain off.
 * @param {object} current - The current settings.
 * @param {object} patch - Fields to change, already known to be an object.
 * @param {(number|null)} primaryDeciderId - The primary decider the patch leads to.
 * @param {Set<number>} members - The roster's current member ids.
 * @param {string[]} errors - Collects each problem found.
 * @returns {{separateChatDelegate: boolean, primaryChatDelegateId: (number|null), backupChatDelegateIds: number[]}}
 */
function _nextChatDelegate(current, patch, primaryDeciderId, members, errors) {
  const pick = (k) => (Object.prototype.hasOwnProperty.call(patch, k) ? patch[k] : current[k]);
  const next = {
    separateChatDelegate: pick('separateChatDelegate'),
    primaryChatDelegateId: pick('primaryChatDelegateId'),
    backupChatDelegateIds: [...pick('backupChatDelegateIds')]
  };
  const touched = patch.separateChatDelegate === true || 'primaryChatDelegateId' in patch || 'backupChatDelegateIds' in patch;
  if (next.separateChatDelegate && primaryDeciderId === null && (touched || 'primaryDeciderId' in patch)) {
    errors.push('a separate chat delegate needs a primary decider to be separate from');
  }
  if (!touched) return next;
  const chain = chatChainOf(next);
  if (next.primaryChatDelegateId === null && (next.separateChatDelegate || chain.length)) {
    errors.push(chain.length ? 'chat delegate backups need a primary chat delegate first' : 'a separate chat delegate needs a primary chat delegate');
  }
  if (new Set(chain).size !== chain.length) errors.push('the primary chat delegate and its backups must be distinct projects');
  const outsiders = chain.filter((id) => !members.has(id));
  if (outsiders.length) errors.push(`chat delegates must be current members of the fleet (not members: ${outsiders.join(', ')})`);
  return next;
}

/**
 * Validate a settings patch against the current settings and roster, and
 * compute the settings it would write. Unknown fields are refused, never
 * ignored.
 *
 * The baton follows the chain: an explicit `batonHolderId` must be a member of
 * the resulting chain; with none given, a holder still in the chain keeps it
 * and otherwise it falls to the primary. An empty chain holds no baton.
 * @param {object} current - The current settings ({@link defaultSettings} shape).
 * @param {object} patch - Fields to change (see {@link SETTINGS_FIELDS}).
 * @param {number[]} members - The roster's current member ids.
 * @returns {{ok: boolean, errors: string[], next: object|null}}
 */
function validatePatch(current, patch, members) {
  const errors = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, errors: ['settings must be an object'], next: null };
  }
  for (const key of Object.keys(patch)) {
    if (!SETTINGS_FIELDS.includes(key)) errors.push(`unknown field ${JSON.stringify(key)}; allowed: ${SETTINGS_FIELDS.join(', ')}`);
  }
  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);
  if (has('primaryDeciderId') && patch.primaryDeciderId !== null && !_isId(patch.primaryDeciderId)) {
    errors.push('primaryDeciderId must be a project id or null');
  }
  if (has('backupDeciderIds')) {
    const b = patch.backupDeciderIds;
    if (!Array.isArray(b) || b.length > MAX_BACKUPS || !b.every(_isId)) {
      errors.push(`backupDeciderIds must be an array of at most ${MAX_BACKUPS} project ids, in succession order`);
    }
  }
  if (has('failoverPolicy') && !FAILOVER_POLICIES.includes(patch.failoverPolicy)) {
    errors.push(`failoverPolicy must be one of ${FAILOVER_POLICIES.join(', ')}`);
  }
  if (has('batonHolderId') && patch.batonHolderId !== null && !_isId(patch.batonHolderId)) {
    errors.push('batonHolderId must be a project id or null');
  }
  if (has('separateChatDelegate') && typeof patch.separateChatDelegate !== 'boolean') {
    errors.push('separateChatDelegate must be true or false');
  }
  if (has('primaryChatDelegateId') && patch.primaryChatDelegateId !== null && !_isId(patch.primaryChatDelegateId)) {
    errors.push('primaryChatDelegateId must be a project id or null');
  }
  if (has('backupChatDelegateIds')) {
    const b = patch.backupChatDelegateIds;
    if (!Array.isArray(b) || b.length > MAX_BACKUPS || !b.every(_isId)) {
      errors.push(`backupChatDelegateIds must be an array of at most ${MAX_BACKUPS} project ids, in succession order`);
    }
  }
  if (has('fleetRules')) {
    const r = patch.fleetRules;
    if (!Array.isArray(r) || r.length > MAX_FLEET_RULES) {
      errors.push(`fleetRules must be an array of at most ${MAX_FLEET_RULES} rules`);
    } else {
      r.forEach((rule, i) => {
        if (typeof rule !== 'string' || !rule.trim() || rule.length > MAX_RULE_CHARS || rule.includes('\u0000')) {
          errors.push(`fleetRules[${i}] must be non-blank text of at most ${MAX_RULE_CHARS} characters`);
        }
      });
      if (errors.length === 0 && new Set(r.map((x) => x.trim())).size !== r.length) errors.push('fleetRules must not repeat a rule');
    }
  }
  if (errors.length) return { ok: false, errors, next: null };

  const next = {
    primaryDeciderId: has('primaryDeciderId') ? patch.primaryDeciderId : current.primaryDeciderId,
    backupDeciderIds: has('backupDeciderIds') ? [...patch.backupDeciderIds] : [...current.backupDeciderIds],
    failoverPolicy: has('failoverPolicy') ? patch.failoverPolicy : current.failoverPolicy,
    batonHolderId: null,
    fleetRules: has('fleetRules') ? patch.fleetRules.map((x) => x.trim()) : [...current.fleetRules]
  };
  if (next.backupDeciderIds.length && next.primaryDeciderId === null) {
    errors.push('backups need a primary decider first');
  }
  const chain = chainOf(next);
  if (new Set(chain).size !== chain.length) errors.push('the primary and backups must be distinct projects');
  const memberSet = new Set(members);
  const outsiders = chain.filter((id) => !memberSet.has(id));
  if (outsiders.length) errors.push(`deciders must be current members of the fleet (not members: ${outsiders.join(', ')})`);
  if (has('batonHolderId')) {
    if (patch.batonHolderId === null ? chain.length > 0 : !chain.includes(patch.batonHolderId)) {
      errors.push('batonHolderId must be a member of the succession chain (and is required while the chain is non-empty)');
    }
    next.batonHolderId = patch.batonHolderId;
  } else if (chain.includes(current.batonHolderId)) {
    next.batonHolderId = current.batonHolderId;
  } else {
    next.batonHolderId = chain.length ? chain[0] : null;
  }
  Object.assign(next, _nextChatDelegate(current, patch, next.primaryDeciderId, memberSet, errors));
  if (errors.length) return { ok: false, errors, next: null };
  return { ok: true, errors: [], next };
}

/**
 * Map a store write failure to a result, rethrowing anything unexpected.
 * @param {Error} err
 * @returns {object}
 */
function _writeFailure(err) {
  if (err && err.code === 'REVISION_CONFLICT') {
    return { ok: false, code: 'REVISION_CONFLICT', message: err.message, currentRevision: err.currentRevision };
  }
  throw err;
}

/**
 * Apply a validated settings patch under compare-and-swap, writing a
 * `fleet.governance_updated` activity row in the same transaction.
 * @param {string} groupId
 * @param {object} patch - Fields to change.
 * @param {object} opts
 * @param {number} opts.expectedRevision - The revision the caller read (0 for none yet).
 * @param {string} opts.actor - Who is writing, recorded as `updated_by` and in the audit row.
 * @param {object} [deps]
 * @returns {object} `{ok: true, settings, chain, chatDelegate}` or `{ok: false, code, ...}`.
 */
function updateSettings(groupId, patch, { expectedRevision, actor } = {}, deps) {
  const { store: s } = _deps(deps);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    return { ok: false, code: 'INVALID_REQUEST', errors: ['expectedRevision must be the revision you read (0 before the first write)'] };
  }
  if (typeof actor !== 'string' || !actor || actor.length > 200) {
    return { ok: false, code: 'INVALID_REQUEST', errors: ['actor must be 1..200 characters'] };
  }
  const read = readSettings(groupId, deps);
  if (!read.ok) return read;
  const checked = validatePatch(read.settings, patch, read.members);
  if (!checked.ok) return { ok: false, code: 'INVALID_REQUEST', errors: checked.errors };
  try {
    const settings = s.fleetGovernance.write(groupId, checked.next, {
      expectedRevision,
      updatedBy: actor,
      audit: (row) => s.activity.logOrThrow({
        eventType: 'fleet.governance_updated',
        detail: {
          groupId, revision: row.revision, actor, fields: Object.keys(patch),
          chain: chainOf(row), batonHolderId: row.batonHolderId, failoverPolicy: row.failoverPolicy,
          separateChatDelegate: row.separateChatDelegate, chatDelegateChain: chatChainOf(row),
          fleetRuleCount: row.fleetRules.length
        }
      })
    });
    return { ok: true, settings, chain: chainOf(settings), chatDelegate: readChatDelegate({ settings, members: read.members }, deps) };
  } catch (err) {
    return _writeFailure(err);
  }
}

/**
 * Decide who should hold the baton now. Pure: reads nothing but its
 * arguments.
 *
 * Under `manual` the holder never changes here. Under
 * `auto-when-offline-or-rotating` a holder that is live and still in the
 * effective chain keeps it (the baton does not drift back to the primary on
 * its own); otherwise (no holder at all, as a deleted holder's project leaves
 * it, a holder off the roster, or one offline or rotating) it passes to the
 * first live member of the effective chain, in chain order. With no live
 * candidate it stays where it is and the reason says so.
 * @param {object} settings
 * @param {number[]} effectiveChain - The chain filtered to current members.
 * @param {(id: number) => {live: boolean, reason: (string|null)}} liveness
 * @returns {{holderId: (number|null), move: boolean, from: (number|null), reason: (string|null)}}
 */
function resolveSuccession(settings, effectiveChain, liveness) {
  const holder = settings.batonHolderId;
  if (settings.failoverPolicy !== 'auto-when-offline-or-rotating' || effectiveChain.length === 0) {
    return { holderId: holder, move: false, from: holder, reason: null };
  }
  let reason;
  if (holder === null || holder === undefined) {
    reason = 'no-holder';
  } else if (!effectiveChain.includes(holder)) {
    reason = 'holder-not-in-chain';
  } else {
    const state = liveness(holder);
    if (state.live) return { holderId: holder, move: false, from: holder, reason: null };
    reason = `holder-${state.reason || 'unavailable'}`;
  }
  const next = effectiveChain.find((id) => id !== holder && liveness(id).live);
  if (next === undefined) return { holderId: holder, move: false, from: holder, reason: `${reason}; no-live-successor` };
  return { holderId: next, move: true, from: holder, reason };
}

/**
 * Who the fleet's chat should talk to now. Pure: reads nothing but its
 * arguments, and nothing is stored, as no authority moves with it.
 *
 * Unless separated it is the baton holder. Separated, it is the first member of
 * the chat chain still on the roster; under `auto-when-offline-or-rotating` the
 * first of those that is live, so it returns to the primary when the primary
 * does. When none is live the first stays, and when none is left on the roster
 * the baton holder answers, so a fleet with a decider always has someone.
 * @param {object} settings
 * @param {number[]} members - The roster's current member ids.
 * @param {(id: number) => {live: boolean, reason: (string|null)}} liveness
 * @returns {{projectId: (number|null), source: ('decider'|'chat-delegate'), reason: (string|null)}}
 *   `reason` says why it is not the primary chat delegate, and is null when it is, or when not separated.
 */
function resolveChatDelegate(settings, members, liveness) {
  const holder = members.includes(settings.batonHolderId) ? settings.batonHolderId : null;
  if (!settings.separateChatDelegate) return { projectId: holder, source: 'decider', reason: null };
  const chain = chatChainOf(settings).filter((id) => members.includes(id));
  if (!chain.length) return { projectId: holder, source: 'decider', reason: 'no-chat-delegate-on-roster' };
  const primary = settings.primaryChatDelegateId;
  const missing = chain[0] === primary ? null : 'primary-not-on-roster';
  if (settings.failoverPolicy !== 'auto-when-offline-or-rotating') return { projectId: chain[0], source: 'chat-delegate', reason: missing };
  const live = chain.find((id) => liveness(id).live);
  if (live === undefined) return { projectId: chain[0], source: 'chat-delegate', reason: 'no-live-chat-delegate' };
  const reason = live === primary ? null : missing || `primary-${liveness(primary).reason || 'unavailable'}`;
  return { projectId: live, source: 'chat-delegate', reason };
}

/**
 * {@link resolveChatDelegate} for settings already read, with the chain members no longer on the roster.
 * @param {{settings: object, members: number[]}} read - From {@link readSettings}.
 * @param {object} [deps]
 * @returns {{projectId: (number|null), source: string, reason: (string|null), stale: number[]}}
 */
function readChatDelegate({ settings, members }, deps) {
  return {
    ...resolveChatDelegate(settings, members, _deps(deps).liveness),
    stale: chatChainOf(settings).filter((id) => !members.includes(id))
  };
}

/**
 * Apply {@link resolveSuccession} to a fleet: when the baton should move, move
 * it under compare-and-swap and write a `fleet.baton_moved` activity row in
 * the same transaction.
 * @param {string} groupId
 * @param {object} opts
 * @param {string} opts.actor - Who is advancing it (e.g. `system:fleet-provisioner`).
 * @param {object} [deps]
 * @returns {object} `{ok: true, moved, holderId, from, reason, settings}` or `{ok: false, code, ...}`.
 */
function advanceBaton(groupId, { actor } = {}, deps) {
  const { store: s, liveness } = _deps(deps);
  const read = readSettings(groupId, deps);
  if (!read.ok) return read;
  const decision = resolveSuccession(read.settings, read.effectiveChain, liveness);
  if (!decision.move) {
    return { ok: true, moved: false, holderId: decision.holderId, from: decision.from, reason: decision.reason, settings: read.settings };
  }
  try {
    const settings = s.fleetGovernance.setBaton(groupId, decision.holderId, {
      expectedRevision: read.settings.revision,
      updatedBy: actor,
      audit: (row) => s.activity.logOrThrow({
        projectId: decision.holderId,
        eventType: 'fleet.baton_moved',
        detail: { groupId, from: decision.from, to: decision.holderId, reason: decision.reason, actor, revision: row.revision }
      })
    });
    return { ok: true, moved: true, holderId: decision.holderId, from: decision.from, reason: decision.reason, settings };
  } catch (err) {
    return _writeFailure(err);
  }
}

/**
 * Validate one member's seat update the way `lib/projects.js#updateProject`
 * does, without writing: its own `_PROJECT_UPDATE_VALIDATORS` over the
 * member's on-disk config. Read-only; never edits that module.
 * @param {object} project - A `store.projects.get` row.
 * @param {object} updates - The bulk configuration.
 * @returns {string|null} The rejection message, or null when acceptable.
 */
function defaultValidateSeatUpdate(project, updates) {
  const projects = require('./projects');
  let projConfig;
  try {
    projConfig = projects.loadConfigForWrite(project.path);
  } catch (err) {
    return `config unreadable: ${err.message}`;
  }
  const ctx = { name: project.name, project, updates, projConfig };
  for (const validator of projects._PROJECT_UPDATE_VALIDATORS) {
    if (!validator.keys.some((k) => updates[k] !== undefined)) continue;
    const error = validator.validate(ctx);
    if (error) return typeof error === 'string' ? error : error.message;
  }
  return null;
}

/**
 * Apply one member's seat update through `lib/projects.js#updateProject`.
 * @param {object} project
 * @param {object} updates
 * @returns {Promise<{ok: boolean, errors: string[], warnings: string[]}>}
 */
async function defaultApplySeatUpdate(project, updates) {
  const projects = require('./projects');
  const result = await projects.updateProject(project.name, updates);
  return { ok: Boolean(result.project) && !(result.errors && result.errors.length), errors: result.errors || [], warnings: result.warnings || [] };
}

/**
 * Apply one seat configuration to many fleet members, in two phases: every
 * target is validated first and nothing is written if any is refused; then
 * each is applied in turn and reported. A member whose apply fails, by
 * result or by throwing, is recorded as that member's failure and the rest
 * are still applied, so the response and the `fleet.bulk_config` activity row
 * always say exactly which members changed and which did not.
 * @param {string} groupId
 * @param {object} body
 * @param {object} body.config - Any of {@link BULK_CONFIG_FIELDS}, at least one.
 * @param {number[]} [body.memberIds] - Targets; every current member when omitted.
 * @param {object} opts
 * @param {string} opts.actor
 * @param {object} [deps] - Also `validateSeatUpdate(project, updates)` and `applySeatUpdate(project, updates)`.
 * @returns {Promise<object>}
 */
async function bulkConfig(groupId, body, { actor } = {}, deps) {
  const { store: s } = _deps(deps);
  const validateSeat = (deps && deps.validateSeatUpdate) || defaultValidateSeatUpdate;
  const applySeat = (deps && deps.applySeatUpdate) || defaultApplySeatUpdate;
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b) return { ok: false, code: 'INVALID_REQUEST', errors: ['body must be an object'] };
  const unknownTop = Object.keys(b).filter((k) => k !== 'config' && k !== 'memberIds');
  if (unknownTop.length) return { ok: false, code: 'INVALID_REQUEST', errors: [`unknown field(s): ${unknownTop.join(', ')}`] };
  const config = b.config;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, code: 'INVALID_REQUEST', errors: ['config must be an object'] };
  }
  const keys = Object.keys(config);
  const unknown = keys.filter((k) => !BULK_CONFIG_FIELDS.includes(k));
  if (unknown.length || keys.length === 0) {
    return { ok: false, code: 'INVALID_REQUEST', errors: [`config must name at least one of ${BULK_CONFIG_FIELDS.join(', ')}${unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''}`] };
  }
  if (!s.projectGroups.get(groupId)) return { ok: false, code: 'FLEET_NOT_FOUND' };
  const members = s.projectGroups.listMembers(groupId);
  let targets = members;
  if (b.memberIds !== undefined) {
    if (!Array.isArray(b.memberIds) || !b.memberIds.length || !b.memberIds.every(_isId) || new Set(b.memberIds).size !== b.memberIds.length) {
      return { ok: false, code: 'INVALID_REQUEST', errors: ['memberIds must be a non-empty list of distinct project ids'] };
    }
    const memberSet = new Set(members);
    const outsiders = b.memberIds.filter((id) => !memberSet.has(id));
    if (outsiders.length) return { ok: false, code: 'INVALID_REQUEST', errors: [`not members of this fleet: ${outsiders.join(', ')}`] };
    targets = b.memberIds;
  }
  if (!targets.length) return { ok: false, code: 'NO_MEMBERS', errors: ['the fleet has no members to configure'] };

  const seats = targets.map((id) => s.projects.get(id));
  const failures = [];
  seats.forEach((project, i) => {
    if (!project) { failures.push({ projectId: targets[i], error: 'project not found' }); return; }
    const error = validateSeat(project, config);
    if (error) failures.push({ projectId: project.id, name: project.name, error });
  });
  if (failures.length) {
    s.activity.log({ eventType: 'fleet.bulk_config', detail: { groupId, actor, config, targets, outcome: 'rejected', failures } });
    return { ok: false, code: 'BULK_CONFIG_REJECTED', errors: failures.map((f) => `${f.name || f.projectId}: ${f.error}`), failures };
  }

  const results = [];
  for (const project of seats) {
    // Sequential: each update rewrites that member's engine config on disk,
    // and the report has to say exactly which ones landed. A throw from one
    // member must not escape past the members already changed.
    let r;
    try {
      // eslint-disable-next-line no-await-in-loop
      r = await applySeat(project, config);
    } catch (err) {
      r = { ok: false, errors: [`apply failed: ${err && err.message ? err.message : String(err)}`], warnings: [] };
    }
    const ok = Boolean(r && r.ok === true);
    results.push({
      projectId: project.id,
      name: project.name,
      ok,
      errors: (r && Array.isArray(r.errors)) ? r.errors : (ok ? [] : ['apply returned no result']),
      warnings: (r && Array.isArray(r.warnings)) ? r.warnings : []
    });
  }
  const failed = results.filter((r) => !r.ok);
  s.activity.log({
    eventType: 'fleet.bulk_config',
    detail: {
      groupId, actor, config, targets, outcome: failed.length ? 'partial' : 'applied',
      applied: results.filter((r) => r.ok).map((r) => r.projectId),
      failed: failed.map((r) => ({ projectId: r.projectId, errors: r.errors }))
    }
  });
  if (failed.length) return { ok: false, code: 'PARTIAL_APPLY', results };
  return { ok: true, code: 'APPLIED', results };
}

module.exports = {
  defaultLiveness,
  defaultSettings,
  readSettings,
  updateSettings,
  resolveSuccession,
  resolveChatDelegate,
  readChatDelegate,
  advanceBaton,
  bulkConfig
};
