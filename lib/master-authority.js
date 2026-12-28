'use strict';

/**
 * Project Master's scoped API token and fleet-mutation authority contract
 * (#966), and the exact lifecycle-action set its lifecycle authority toggle
 * (#2132) covers.
 *
 * Successor to #755: that issue gave the Master a file-write access-level
 * tier (`read-only`/`suggest`/`write`, `lib/master.js#MASTER_ACCESS_LEVELS`),
 * enforced structurally on Claude by a local `PreToolUse` guard. That
 * mechanism bounds file writes under the Master's own home; it has no
 * reach into TangleClaw's own API, so it cannot be the boundary for
 * fleet-mutation authority on any engine. This module is that boundary:
 * a scoped bearer token (`tc_master_` prefix, mirroring
 * `lib/service-token.js`'s AUTH-4 pattern exactly — generation, storage,
 * constant-time verification) PLUS the capability allowlist it may ever
 * cover.
 *
 * Deliberately narrow (#2132 acceptance criterion 6): this gate covers
 * exactly the session-lifecycle action set below — register/provision,
 * launch/relaunch/rebind, stop/kill, clear/wrap/drain/retire, and a
 * session's own lease issue/release — never "every mutating endpoint"
 * generically. `tc bridge` writes are explicitly out of scope
 * (`lib/master.js#MASTER_BRIDGE_EXCEPTION` already names that exemption in
 * prose; this gate's own allowlist simply never lists a bridge action, so
 * the exemption holds by omission, not by a second rule that could drift
 * from the first); they stay governed by the existing bridge credential and
 * bridge-enabled rules.
 *
 * **Ruling A491-W1B-R2 (unifying #2132's binary toggle with #966's 3-tier
 * `accessLevel` on one canonical axis):** there is exactly ONE stored
 * value, `config.master.accessLevel` (`lib/master.js#MASTER_ACCESS_LEVELS`,
 * already `#755`'s own field) — never a second, independently-stored
 * toggle that could disagree with it. `toggleState` is DERIVED from it,
 * deterministically (`toggleStateFor`): `'write'` → `'read-write'`;
 * `'read-only'` and `'suggest'` both → `'read-only'` (`'suggest'` is the
 * per-tool-call file-edit confirmation tier — it never grants standing
 * fleet-lifecycle mutation). An Operator transition may name either the
 * 3-tier `accessLevel` or the binary `toggleState`; `applyOperatorAuthorityChange`
 * accepts both and refuses if they disagree, rather than silently picking
 * one.
 *
 * This module exposes helpers only — no HTTP route. Wiring a fleet-mutation
 * route and the `PATCH /api/config` fields that set these values is
 * `server.js`/`lib/routes/*` work, out of this dispatch's file envelope by
 * design (a later wave, W2-A). Every helper here that changes state
 * (`applyOperatorAuthorityChange`, `applyOperatorFleetProvisioningChange`,
 * `replaceApiToken`) TRUSTS the caller about who is asking,
 * the same way `lib/control-state.js` documents its own trust boundary:
 * resolving a request to a verified Operator principal is the HTTP layer's
 * job. Call it only after that verification — never from a path a
 * non-Operator caller, including Project Master itself, can reach
 * (#2132 acceptance criterion 2).
 *
 * @module lib/master-authority
 */

const crypto = require('node:crypto');
const store = require('./store');
const configWrite = require('./config-write');
const { createLogger } = require('./logger');
const {
  MASTER_ACCESS_LEVELS, masterSettings, ORCHESTRATOR_ROLE_TERMINOLOGY, _logMasterRuleAccessLevelContradictions,
  ADMIN_FLEET_LEAD_LABEL
} = require('./master');

const log = createLogger('master-authority');

/**
 * Prefix on every generated token — distinct from `lib/service-token.js`'s
 * `tcsk_` (the general fleet M2M token) so the two credentials are never
 * confusable in a log or a config diff, and a reader can tell at a glance
 * which boundary a leaked token would have crossed.
 * @type {string}
 */
const TOKEN_PREFIX = 'tc_master_';

/**
 * The exact action set the lifecycle authority gate covers (#2132
 * acceptance criterion 6, `rule-185-project-master-draft.md` §3's table).
 * Closed on purpose: `isLifecycleAction` is the only way code elsewhere
 * should ask "is this one of the gated actions," so the set can only grow
 * by editing it here, visibly, rather than by a caller assuming its own
 * action belongs.
 * @type {ReadonlyArray<string>}
 */
const LIFECYCLE_ACTIONS = Object.freeze([
  'register', 'provision',
  'launch', 'relaunch', 'rebind',
  'stop', 'kill',
  'clear', 'wrap', 'drain', 'retire',
  'lease-issue', 'lease-release'
]);

/**
 * Whether `action` is one of the exact actions the lifecycle authority gate
 * covers. A caller outside `LIFECYCLE_ACTIONS` is never gated by this
 * module — it is simply not this gate's business, by design (criterion 6).
 * @param {*} action
 * @returns {boolean}
 */
function isLifecycleAction(action) {
  return LIFECYCLE_ACTIONS.includes(action);
}

/**
 * The exact, additive action set Admin-PM's fleet-provisioning capability
 * (#3697) may ever cover — a SEPARATE allowlist from {@link LIFECYCLE_ACTIONS},
 * never merged into it: #2132's own module header calls that gate
 * "deliberately narrow... never 'every mutating endpoint' generically," and
 * widening it to cover projects/groups/relocation would break that
 * guarantee for every existing caller of `isLifecycleAction`. This gate is
 * narrower still than a blanket `write` grant (#3697's own "NOT Blanket
 * Operator Mode") — each action here is one specific, additive, auditable
 * route a Hard Exclusion does not cover.
 *
 * `workspace-relocate` covers only PLANNING a relocation (read-only, #2626's
 * `planWorkspaceMigration` touches no disk) — EXECUTING one is the one
 * action #3697's own comment asks to keep Operator-confirm-only even under
 * this grant, so no route ever evaluates `workspace-relocate-execute`
 * through this gate; it is deliberately absent from this list.
 *
 * `#3738` (Part 2 of `#3697`) adds six more, each additive the same way:
 * `group-create`, `group-update`, `group-member-add`, `group-member-remove`
 * and `shared-doc-create`/`group-sync` cover Groups & Shared Docs mutation;
 * `session-rule-propose` lets it create a `kind !== 'master'` session rule,
 * always landing `status: 'proposed'`, `createdBy` never `'operator'` — the
 * Operator keeps sole 1-click activation, same as any other non-operator
 * proposal. `control-assignment-create` lets it open the INITIAL
 * `/api/control/assignments` for a subordinate fleet seat with zero prior
 * history — never the generic, Operator-only `control.create()`
 * (Ruling A506-W2A-ARCH-R1 keeps that one "completely untouched"); Architect
 * Ruling `A6818-G0-R9` narrowly authorizes a SECOND, separate primitive for
 * this one case instead (`lib/control-state.js#createForMasterFleetProvisionedAssignment`),
 * with `'master'` never added to `PRINCIPAL_RE` and never storable in any
 * authority matrix.
 * @type {ReadonlyArray<string>}
 */
const FLEET_PROVISIONING_ACTIONS = Object.freeze([
  'project-create', 'project-import', 'project-patch-safe', 'project-archive', 'project-unregister',
  'workspace-relocate',
  'group-create', 'group-update', 'group-member-add', 'group-member-remove',
  'shared-doc-create', 'group-sync', 'session-rule-propose', 'control-assignment-create',
  'fleet-seat-add'
]);

/**
 * The version of the permissions list the Operator consents to when switching
 * the fleet-provisioning grant ON (#4364, Architect ruling A-690-AF-B). The
 * settings page shows the list, sends the version it showed, and the server
 * stores it beside the grant. An action added in a LATER version is refused
 * (`FLEET_PROVISIONING_CONSENT_OUTDATED`) until the Operator switches the
 * grant off and on again under the new text, so consent never silently
 * widens. Raise this number, and give the new action that number in
 * {@link FLEET_PROVISIONING_ACTION_SINCE}, whenever the list grows.
 * @type {number}
 */
const FLEET_PROVISIONING_PERMISSIONS_VERSION = 2;

/**
 * The permissions-list version each action was added in. Written out, never
 * derived from {@link FLEET_PROVISIONING_ACTIONS}: an action appended to that
 * list without an entry here is covered by no consent, which is the safe
 * side. Version 1 is the first fourteen; version 2 added seats for a fleet.
 * @type {Readonly<Record<string, number>>}
 */
const FLEET_PROVISIONING_ACTION_SINCE = Object.freeze({
  'project-create': 1, 'project-import': 1, 'project-patch-safe': 1, 'project-archive': 1, 'project-unregister': 1,
  'workspace-relocate': 1,
  'group-create': 1, 'group-update': 1, 'group-member-add': 1, 'group-member-remove': 1,
  'shared-doc-create': 1, 'group-sync': 1, 'session-rule-propose': 1, 'control-assignment-create': 1,
  'fleet-seat-add': 2
});

/**
 * The phrase by which each action is named in every text the Operator
 * consents to: the hint under the switch, the confirmation, and Admin-PM's
 * identity (#4364, A-690-AF-C R4). One test holds the three texts to this
 * map, so an action can never be in the list without being in the words.
 * @type {Readonly<Record<string, string>>}
 */
const FLEET_PROVISIONING_ACTION_PHRASES = Object.freeze({
  'project-create': 'create, import, archive and unregister projects',
  'project-import': 'create, import, archive and unregister projects',
  'project-archive': 'create, import, archive and unregister projects',
  'project-unregister': 'create, import, archive and unregister projects',
  'project-patch-safe': 'engine, Medusa, Medusa wake, tags, default launch mode and launch-mode picker',
  'workspace-relocate': 'plan the move of a project\'s folder',
  'group-create': 'create groups',
  'group-update': 'change a group\'s name, description and shared folder',
  'group-member-add': 'add or remove members',
  'group-member-remove': 'add or remove members',
  'shared-doc-create': 'register shared documents',
  'group-sync': 'sync a group\'s shared folder',
  'session-rule-propose': 'propose rules',
  'control-assignment-create': 'open a new seat\'s first assignment',
  'fleet-seat-add': 'add seats to a fleet that has a Fleet Coordinator'
});

/**
 * The permissions-list version the Operator's stored consent covers: the
 * number stored when the grant was switched on, or 1 when none was stored or
 * it is unreadable (the ruling: missing means today's fourteen actions only).
 * @param {object} config - Global config
 * @returns {number}
 */
function consentedPermissionsVersion(config) {
  const raw = (config && typeof config.master === 'object' && config.master) || {};
  const v = raw.fleetProvisioningPermissionsVersion;
  return Number.isInteger(v) && v >= 1 ? v : 1;
}

/**
 * Whether a consent at `consented` covers `action`: the version the action
 * was added in is at most the consented one. An action with no entry is
 * covered by nothing.
 * @param {string} action
 * @param {number} consented - From {@link consentedPermissionsVersion}
 * @param {Readonly<Record<string, number>>} [since] - The action-to-version
 *   table; the shipped one unless a test hands in a later list.
 * @returns {boolean}
 */
function consentCoversAction(action, consented, since = FLEET_PROVISIONING_ACTION_SINCE) {
  const addedIn = since[action];
  return Number.isInteger(addedIn) && Number.isInteger(consented) && addedIn <= consented;
}

/**
 * Whether `action` is one of the exact actions the fleet-provisioning gate
 * covers. See {@link FLEET_PROVISIONING_ACTIONS}'s own header for why this
 * is a distinct allowlist from {@link isLifecycleAction}.
 * @param {*} action
 * @returns {boolean}
 */
function isFleetProvisioningAction(action) {
  return FLEET_PROVISIONING_ACTIONS.includes(action);
}

/**
 * The deterministic mapping Ruling A491-W1B-R2 fixes between the 3-tier
 * `accessLevel` and the binary lifecycle `toggleState`. `'write'` is the
 * only tier that grants standing fleet-lifecycle mutation; `'suggest'`
 * reads as `'read-only'` here on purpose — it is the per-tool-call
 * file-edit confirmation tier, never a standing fleet-mutation grant.
 * @param {string} accessLevel - One of `MASTER_ACCESS_LEVELS`.
 * @returns {'read-only'|'read-write'}
 */
function toggleStateFor(accessLevel) {
  return accessLevel === 'write' ? 'read-write' : 'read-only';
}

/**
 * Read the canonical lifecycle-authority state — the single source of
 * truth `checkLifecycleAuthority`/`evaluateLifecycleCall` evaluate fresh on
 * every call. Never throws: an absent, unreadable, malformed or ambiguous
 * `config.master.accessLevel` resolves to `'read-only'` (via
 * `masterSettings`, `lib/master.js`'s own existing fail-closed default),
 * which this function's `toggleStateFor` then reads as `'read-only'` too —
 * satisfying #2132 acceptance criterion 5 by construction, with no special
 * case needed here for "ambiguous state."
 *
 * **`toggleState` additionally requires a COMPLETE recorded transition**
 * (PRR-B BLOCKING C1/C5, round 2): `accessLevel === 'write'` alone is not
 * sufficient, and neither is `lifecycleGeneration` alone — round 1's fix
 * checked only the generation, which a config carrying `accessLevel:
 * 'write', lifecycleGeneration: 1` with no `lifecycleUpdatedAt`/
 * `lifecycleUpdatedBy` could still pass, despite there being no actual
 * evidence of who made the change or when. The pre-#966 `PATCH
 * /api/config` (`lib/routes/config.js`) can already set
 * `config.master.accessLevel = 'write'` directly, with no
 * `lifecycleGeneration` write at all — bypassing `applyOperatorAuthorityChange`
 * entirely, which is this module's only audited, generation-tracked path.
 * Treating a partial record as a legitimate grant would let a caller reach
 * `read-write` with no complete Operator transition ever recorded — the
 * "no toggle to flip, verify, or audit" gap #2132 exists to close. So
 * `toggleState` reads `'read-write'` only when ALL THREE of
 * `lifecycleGeneration` (a positive integer), `lifecycleUpdatedAt` and
 * `lifecycleUpdatedBy` (non-blank strings) are present together; any one
 * missing or malformed reads the WHOLE record as never transitioned
 * (`generation: 0`, `updatedAt`/`updatedBy`: `null`) rather than trusting
 * the fields that do look valid in isolation.
 * @param {object|null} config - A FRESHLY loaded config
 *   (`store.config.load()`). Atomicity (#2132 acceptance criterion 3) is
 *   the caller's responsibility: call this immediately before deciding,
 *   never against a config loaded earlier in the request or cached across
 *   requests.
 * @returns {{accessLevel: string, toggleState: 'read-only'|'read-write', generation: number, updatedAt: string|null, updatedBy: string|null, fleetProvisioningEnabled: boolean}}
 */
function getAuthorityState(config) {
  const accessLevel = masterSettings(config).accessLevel;
  const raw = (config && typeof config.master === 'object' && config.master) || {};
  const hasRecordedTransition = Number.isInteger(raw.lifecycleGeneration) && raw.lifecycleGeneration >= 1
    && typeof raw.lifecycleUpdatedAt === 'string' && raw.lifecycleUpdatedAt.trim() !== ''
    && typeof raw.lifecycleUpdatedBy === 'string' && raw.lifecycleUpdatedBy.trim() !== '';
  return {
    accessLevel,
    toggleState: (accessLevel === 'write' && hasRecordedTransition) ? 'read-write' : 'read-only',
    generation: hasRecordedTransition ? raw.lifecycleGeneration : 0,
    updatedAt: hasRecordedTransition ? raw.lifecycleUpdatedAt : null,
    updatedBy: hasRecordedTransition ? raw.lifecycleUpdatedBy : null,
    // #2127 — additive; see lib/master.js#ORCHESTRATOR_ROLE_TERMINOLOGY.
    roleTerminology: ORCHESTRATOR_ROLE_TERMINOLOGY,
    // #3697 — the additive fleet-provisioning capability, exact-type checked
    // (not truthiness) the same way every other flag in this module is:
    // only a literal `true` ever enables it. Bound to the SAME `generation`
    // above, never a second counter — toggling it still advances the one
    // shared `lifecycleGeneration`, so a caller holding a stale generation
    // for EITHER capability is refused the same way (#3697's own "Instant
    // revocation via existing authority-generation bump").
    fleetProvisioningEnabled: raw.fleetProvisioningEnabled === true,
    // #4364 / A-690-AF-B: the permissions-list version the Operator switched
    // the grant on under (null when none was sent or stored), and the current
    // version of the list. Missing reads as 1 wherever consent is judged.
    fleetProvisioningPermissionsVersion: Number.isInteger(raw.fleetProvisioningPermissionsVersion) && raw.fleetProvisioningPermissionsVersion >= 1
      ? raw.fleetProvisioningPermissionsVersion : null,
    fleetProvisioningPermissionsCurrent: FLEET_PROVISIONING_PERMISSIONS_VERSION
  };
}

/**
 * Whether the Operator may switch the fleet-provisioning grant ON right now
 * (#4364, Architect plan A-690-AF part A, point 3). Switching it on needs
 * access level `write` and an API token in force: the grant is exercised
 * only through calls {@link validateApiToken} admits, so a grant switched on
 * without a token would read as "on" and refuse every call. Switching OFF
 * never needs this check.
 *
 * A pure read: writes nothing, logs nothing. The route answers 409 with the
 * code and the reason when `ok` is false, and the status route hands the
 * same two to the page, so the switch shows itself as unavailable instead
 * of trying.
 *
 * @param {object} config - Global config (store.config.load())
 * @returns {{ok: boolean, code: string|null, reason: string|null}}
 */
function fleetProvisioningEnableCheck(config) {
  const level = masterSettings(config).accessLevel;
  if (level !== 'write') {
    return {
      ok: false,
      code: 'FLEET_PROVISIONING_NEEDS_WRITE',
      reason: `${ADMIN_FLEET_LEAD_LABEL}'s access level is ${level}; "May set up projects and fleets" `
        + 'can be switched on only at write.'
    };
  }
  const master = (config && typeof config.master === 'object' && config.master) || {};
  if (master.apiTokenEnabled !== true || typeof master.apiToken !== 'string' || master.apiToken.length === 0) {
    return {
      ok: false,
      code: 'FLEET_PROVISIONING_NEEDS_TOKEN',
      reason: `${ADMIN_FLEET_LEAD_LABEL} has no API token in force; "May set up projects and fleets" needs one, `
        + 'because every call under it is proven with the token.'
    };
  }
  return { ok: true, code: null, reason: null };
}

/**
 * Apply an OPERATOR-authorized lifecycle-authority transition: advances the
 * generation, records who and when, and writes the one audit receipt for
 * this change (#2132 acceptance criteria 2 and 4). The caller — the HTTP
 * layer, not this module — must have already verified the request really
 * is the authenticated Operator; this function trusts that verification
 * completely and enforces nothing about identity itself (see the module
 * header). It is the ONLY function in this module that may move
 * `accessLevel`/the generation forward; nothing else here writes to
 * `config.master` at all.
 *
 * Accepts either the 3-tier `accessLevel` or the binary `toggleState` (not
 * both disagreeing) per Ruling A491-W1B-R2 — a caller that already knows
 * which it has need not translate it first, but a caller supplying BOTH is
 * refused rather than silently resolved one way, since that shape is
 * itself the sign of a confused caller.
 *
 * @param {object} config - Mutated in place; the caller persists it
 *   afterward (`store.config.save(config)`) — this function does not save.
 * @param {object} change
 * @param {string} [change.accessLevel] - One of `MASTER_ACCESS_LEVELS`.
 * @param {'read-only'|'read-write'} [change.toggleState]
 * @param {string} change.actor - Who authorized this (an operator
 *   identity string); recorded as `updatedBy`. Required — an authority
 *   change with no recorded "who" is exactly the gap this issue closes.
 * @param {boolean} [change.apiTokenEnabled] - #2950: when the transition
 *   lands on `'write'` (the one tier `toggleStateFor` derives to
 *   `'read-write'` — `accessLevel` has no `'read-write'` value of its own,
 *   whatever a dispatch's prose says), `config.master.apiTokenEnabled` is
 *   set `true` so {@link ensureApiTokenWhenEnabled} mints a token
 *   immediately, UNLESS this is explicitly `false`. Ignored on any other
 *   transition — this never forces the flag off on a downgrade, since
 *   nothing asked for that and an Operator may have turned it on deliberately.
 * @returns {{accessLevel: string, toggleState: string, generation: number, updatedAt: string, updatedBy: string}}
 *   The new canonical state.
 * @throws {Error} `AUTHORITY_BAD_REQUEST` on a malformed or self-contradictory change.
 */
function applyOperatorAuthorityChange(config, change = {}) {
  const bad = (msg) => {
    const err = new Error(msg);
    err.code = 'AUTHORITY_BAD_REQUEST';
    throw err;
  };
  if (!config || typeof config !== 'object') bad('config is required');
  if (typeof change.actor !== 'string' || change.actor.trim() === '') {
    bad('actor is required to record who authorized this change');
  }

  let targetAccessLevel;
  if (change.accessLevel !== undefined) {
    if (!MASTER_ACCESS_LEVELS.includes(change.accessLevel)) {
      bad(`accessLevel must be one of ${MASTER_ACCESS_LEVELS.join(', ')}`);
    }
    targetAccessLevel = change.accessLevel;
  }
  if (change.toggleState !== undefined) {
    if (change.toggleState !== 'read-only' && change.toggleState !== 'read-write') {
      bad("toggleState must be 'read-only' or 'read-write'");
    }
    if (targetAccessLevel !== undefined) {
      // Compare DERIVED toggle states (`toggleStateFor`), never a raw
      // accessLevel string against a hand-mapped literal (PRR-B WARNING
      // C1): `'suggest'` and `'read-only'` both derive to `'read-only'`, so
      // `{accessLevel: 'suggest', toggleState: 'read-only'}` genuinely
      // agrees and must not be refused as a contradiction.
      if (toggleStateFor(targetAccessLevel) !== change.toggleState) {
        bad(`accessLevel "${targetAccessLevel}" (derives to "${toggleStateFor(targetAccessLevel)}") and toggleState "${change.toggleState}" disagree`);
      }
    } else {
      targetAccessLevel = change.toggleState === 'read-write' ? 'write' : 'read-only';
    }
  }
  if (targetAccessLevel === undefined) bad('accessLevel or toggleState is required');

  if (typeof config.master !== 'object' || config.master === null) config.master = {};

  // Advance from the RAW prior generation, not `getAuthorityState`'s
  // reported one — that function collapses "never set" and "present but
  // corrupted" to the same `0`, which is correct for a READER (both are
  // untrusted) but wrong for this WRITER: silently treating corrupted
  // input as "never set" would let the next generation regress below
  // whatever real value it replaced, breaking the monotonic guarantee
  // `expectedGeneration` checks depend on (PRR-B WARNING C1, round 2). A
  // genuinely absent value (fresh install, or #966's own path never run
  // yet) safely starts at 0; a VALID prior integer — even one the legacy
  // `PATCH /api/config` path left with no `updatedAt`/`updatedBy` — is
  // still a real generation to advance from; only a value that is present
  // but not a valid non-negative integer is actual corruption, and that
  // is refused outright rather than "repaired."
  const rawGeneration = config.master.lifecycleGeneration;
  let priorGeneration;
  if (rawGeneration === undefined) {
    priorGeneration = 0;
  } else if (Number.isInteger(rawGeneration) && rawGeneration >= 0) {
    priorGeneration = rawGeneration;
  } else {
    bad(`lifecycleGeneration is corrupted (${JSON.stringify(rawGeneration)}); refusing to advance a monotonic generation from it — repair it manually before retrying`);
  }
  const generation = priorGeneration + 1;
  const updatedAt = new Date().toISOString();
  config.master.accessLevel = targetAccessLevel;
  config.master.lifecycleGeneration = generation;
  config.master.lifecycleUpdatedAt = updatedAt;
  config.master.lifecycleUpdatedBy = change.actor;

  // #3697's Audit & Revocation section names TWO instant-revocation
  // mechanisms for the fleet-provisioning capability: an authority
  // generation bump, or a downgrade to `read-only`/`suggest`. A generation
  // bump alone (the R2 fix) invalidates only a STALE proof — a Master that
  // simply fetches the NEW current generation after a downgrade would
  // still be admitted, because `fleetProvisioningEnabled` is otherwise
  // untouched by a lifecycle transition. Clearing it here, on every
  // transition that lands on `read-only` or `suggest`, is what actually
  // makes "downgrade" a revocation rather than merely a staleness event.
  // This is the ONLY place `accessLevel` is ever written (verified: no
  // other call site assigns `config.master.accessLevel` directly), so
  // every real path — `POST /api/master/authority` and, through
  // `reconcileMasterAccessConfigPatch`, `PATCH /api/config` — is covered
  // from this one place. Never auto-restored on a later upgrade back to
  // `write`: restoring the dedicated grant is always a separate, explicit
  // `applyOperatorFleetProvisioningChange({enabled: true})` call.
  if (targetAccessLevel === 'read-only' || targetAccessLevel === 'suggest') {
    config.master.fleetProvisioningEnabled = false;
    // The consent version belongs to the grant it was given with (#4364).
    config.master.fleetProvisioningPermissionsVersion = null;
  }

  // #2950: a `write` grant is useless without a token to call lifecycle
  // routes with — mint one in the same motion as the grant itself, rather
  // than leaving every caller of this function (both `POST
  // /api/master/authority` and, through `reconcileMasterAccessConfigPatch`,
  // `PATCH /api/config`) to remember to wire it separately.
  if (targetAccessLevel === 'write' && change.apiTokenEnabled !== false) {
    config.master.apiTokenEnabled = true;
  }
  ensureApiTokenWhenEnabled(config);

  // #3453 — a pure logging side effect, after the transition above has
  // already been decided: whether an EXISTING enabled Hard rule's prose now
  // contradicts the level this change is about to land on. Never changes
  // `targetAccessLevel`, the generation, a token, or `next` below — this
  // module's own authority semantics are exactly what Architect Ruling
  // (#3453) said not to touch.
  // prawduct:allow prawduct/broad-except -- a diagnostic log must never turn an authority change that already succeeded into a failure
  try {
    _logMasterRuleAccessLevelContradictions(store.sessionRules.listActiveForMaster(), targetAccessLevel);
  } catch (err) {
    log.warn('Could not check Master Hard rules for an access-level contradiction', { error: err.message });
  }

  const next = getAuthorityState(config);
  recordAuthorityDecision({ ...next, action: 'operator-authority-change', decision: 'allow', reason: 'operator-transition', timestamp: updatedAt });
  return next;
}

/**
 * Apply an OPERATOR-authorized transition of Admin-PM's additive
 * fleet-provisioning capability (#3697) — the narrow, scoped grant
 * {@link FLEET_PROVISIONING_ACTIONS} lists, never the standing lifecycle
 * authority {@link applyOperatorAuthorityChange} governs, and never blanket
 * operator mode. As with that function, the caller — the HTTP layer — must
 * have already verified the request really is the authenticated Operator;
 * this function trusts that completely and enforces nothing about identity
 * itself.
 *
 * Reuses the SAME monotonic `lifecycleGeneration` advance
 * {@link applyOperatorAuthorityChange} uses, rather than a second counter:
 * #3697 asks for this capability to be "bound to the same authority
 * generation," so toggling it also invalidates any caller holding a stale
 * generation for the lifecycle gate, and vice versa — one shared
 * replay-protection counter for both capabilities, never two that could
 * drift apart.
 *
 * @param {object} config - Mutated in place; the caller persists it
 *   afterward (`store.config.save(config)`) — this function does not save.
 * @param {object} change
 * @param {boolean} change.enabled - The new `fleetProvisioningEnabled` value.
 * @param {string} change.actor - Who authorized this; recorded as
 *   `lifecycleUpdatedBy`, the same audit field the lifecycle transition uses.
 * @returns {{accessLevel: string, toggleState: string, generation: number, updatedAt: string, updatedBy: string, fleetProvisioningEnabled: boolean}}
 *   The new canonical state.
 * @throws {Error} `AUTHORITY_BAD_REQUEST` on a malformed change.
 */
function applyOperatorFleetProvisioningChange(config, change = {}) {
  const bad = (msg) => {
    const err = new Error(msg);
    err.code = 'AUTHORITY_BAD_REQUEST';
    throw err;
  };
  if (!config || typeof config !== 'object') bad('config is required');
  if (typeof change.enabled !== 'boolean') bad('enabled must be a boolean');
  if (typeof change.actor !== 'string' || change.actor.trim() === '') {
    bad('actor is required to record who authorized this change');
  }
  // A-690-AF-B: the page sends the version of the permissions list it showed.
  // A number ahead of the current list is a consent to text nobody has seen.
  const versionGiven = change.permissionsVersion !== undefined && change.permissionsVersion !== null;
  if (versionGiven && (!Number.isInteger(change.permissionsVersion) || change.permissionsVersion < 1
    || change.permissionsVersion > FLEET_PROVISIONING_PERMISSIONS_VERSION)) {
    bad(`permissionsVersion must be a whole number from 1 to ${FLEET_PROVISIONING_PERMISSIONS_VERSION}, `
      + 'the version of the permissions list the page showed');
  }

  if (typeof config.master !== 'object' || config.master === null) config.master = {};

  // Same monotonic-advance reasoning as `applyOperatorAuthorityChange`
  // above — advance from the RAW prior generation, refusing outright on
  // genuine corruption rather than silently treating it as "never set."
  const rawGeneration = config.master.lifecycleGeneration;
  let priorGeneration;
  if (rawGeneration === undefined) {
    priorGeneration = 0;
  } else if (Number.isInteger(rawGeneration) && rawGeneration >= 0) {
    priorGeneration = rawGeneration;
  } else {
    bad(`lifecycleGeneration is corrupted (${JSON.stringify(rawGeneration)}); refusing to advance a monotonic generation from it — repair it manually before retrying`);
  }
  const generation = priorGeneration + 1;
  const updatedAt = new Date().toISOString();
  config.master.fleetProvisioningEnabled = change.enabled;
  // Stored only with an ON, and cleared with an OFF, so the next switch-on
  // records the version the Operator read THEN, never an older one.
  config.master.fleetProvisioningPermissionsVersion = change.enabled && versionGiven ? change.permissionsVersion : null;
  config.master.lifecycleGeneration = generation;
  config.master.lifecycleUpdatedAt = updatedAt;
  config.master.lifecycleUpdatedBy = change.actor;

  const next = getAuthorityState(config);
  recordAuthorityDecision({
    ...next, action: 'operator-fleet-provisioning-change', decision: 'allow',
    reason: change.enabled ? 'fleet-provisioning-enabled' : 'fleet-provisioning-disabled', timestamp: updatedAt
  });
  return next;
}

/**
 * Reconcile a config patch that touches `master.accessLevel` so the
 * lifecycle-authority audit fields can never silently fall behind it (#2823
 * Slice 1, Architect Ruling A2823 Completion Addendum).
 *
 * `PATCH /api/config`'s own route (`lib/routes/config.js`) already routes an
 * ORDINARY accessLevel change through {@link applyOperatorAuthorityChange}
 * (#2132, Ruling A491-W2A-R4) -- verified against `origin/main` directly
 * before building this, not assumed from #2823's own report, which
 * reproduces the SAME symptom through a narrower path that fix does not
 * cover: a config whose `master.accessLevel` is ALREADY `'write'` with no
 * `lifecycleGeneration` ever stamped (a legacy install, or one hand-edited
 * directly) stays stuck at `toggleState: 'read-only'` forever, because
 * nothing re-triggers the fix for a value that never "changes" again. This
 * function is the one place that also repairs THAT case, not only a fresh
 * transition.
 *
 * Delegates the actual stamping to {@link applyOperatorAuthorityChange} --
 * the ONE function in this module that may advance the generation (see the
 * module's own header comment) -- rather than re-deriving its carefully
 * specified monotonic generation-advance logic a second time here.
 *
 * **Vetoable scoping choice**: the addendum sketches this function's options
 * as `{actor, now}`. `now` is omitted: the one thing that would consume it
 * is `applyOperatorAuthorityChange`'s own timestamp, which that function
 * hardcodes to the real clock and has no override for, and duplicating its
 * generation-advance logic just to add one would be the exact duplication
 * this function's own delegation exists to avoid. A test asserts the shape
 * of the stamped timestamp (a real ISO string), the same way
 * `test/api-config.test.js` already does for `applyOperatorAuthorityChange`
 * itself, rather than pinning its exact value.
 *
 * Wiring `lib/routes/config.js`'s `PATCH /api/config` directly to this
 * function is explicitly out of this slice (the addendum's own "Slice 2
 * Follow-Up", Milestone #51) -- this is the reconciliation primitive only.
 * @param {object} currentMasterConfig - `config.master` as currently stored.
 * @param {object} patchMasterConfig - The partial patch about to be applied;
 *   may or may not include `accessLevel`.
 * @param {object} [options]
 * @param {string} [options.actor] - Who authorized this. Required only when a
 *   stamp is actually written (the patch changes `accessLevel`, or the merged
 *   result is a legacy-unrepaired `'write'`); omittable when nothing needs
 *   reconciling.
 * @returns {object} The new `config.master` object to persist -- the merged
 *   patch, with the lifecycle-authority fields stamped whenever reconciled.
 * @throws {Error} `AUTHORITY_BAD_REQUEST` for an invalid `accessLevel`, a
 *   corrupted `lifecycleGeneration`, or a missing `actor` when a stamp is required.
 */
function reconcileMasterAccessConfigPatch(currentMasterConfig, patchMasterConfig, options = {}) {
  const current = (currentMasterConfig && typeof currentMasterConfig === 'object') ? currentMasterConfig : {};
  const rawPatch = (patchMasterConfig && typeof patchMasterConfig === 'object') ? patchMasterConfig : {};
  // The lifecycle-authority audit fields are an OUTPUT of this
  // reconciliation, never an INPUT a caller's patch may set directly (I-Gate
  // Round 1, review `5757326704`): a patch-supplied `lifecycleGeneration`
  // merged in BEFORE deciding whether to stamp let a stale or malformed
  // value (e.g. `0`) regress the monotonic generation -- a current record
  // genuinely at generation 5 plus a patch naming `0` advanced from the
  // patched `0` to `1` instead of from the trusted `5` to `6`. Stripped here
  // so `merged`'s audit fields always come from the TRUSTED current record.
  const patch = { ...rawPatch };
  delete patch.lifecycleGeneration;
  delete patch.lifecycleUpdatedAt;
  delete patch.lifecycleUpdatedBy;
  const merged = { ...current, ...patch };

  if (merged.accessLevel !== undefined && !MASTER_ACCESS_LEVELS.includes(merged.accessLevel)) {
    const err = new Error(`accessLevel must be one of ${MASTER_ACCESS_LEVELS.join(', ')}`);
    err.code = 'AUTHORITY_BAD_REQUEST';
    throw err;
  }

  const accessLevelChanged = patch.accessLevel !== undefined && patch.accessLevel !== current.accessLevel;
  // A legacy-unrepaired record: `accessLevel` is `'write'` (whether just
  // patched in or already stored that way), but `getAuthorityState`'s own
  // "all three audit fields or none" rule says no complete transition was
  // ever recorded for it -- never re-derived here, always read through it.
  const mergedState = getAuthorityState({ master: merged });
  const needsStamp = accessLevelChanged || (merged.accessLevel === 'write' && mergedState.toggleState === 'read-only');

  // #2950, Architect A-Gate HOLD `c1af29b8`: a record already CORRECTLY at
  // `write`/`read-write` (both audit-stamped, nothing to repair) still has
  // no token if it predates this feature or was hand-edited — `needsStamp`
  // above does not cover that case at all, because nothing about the
  // AUTHORITY itself is wrong. Checked independently of `needsStamp`, and
  // minted WITHOUT going through `applyOperatorAuthorityChange` — this is a
  // token repair, not an authority transition, so it must not also advance
  // the generation or restamp `lifecycleUpdatedAt`/`By` for a change that
  // never happened.
  const explicitlyDisabled = rawPatch.apiTokenEnabled === false;
  const hasUsableToken = merged.apiTokenEnabled === true
    && typeof merged.apiToken === 'string' && merged.apiToken.length > 0;
  const needsTokenRepair = !needsStamp && merged.accessLevel === 'write' && !explicitlyDisabled && !hasUsableToken;

  if (!needsStamp && !needsTokenRepair) return merged;

  if (needsTokenRepair) {
    merged.apiTokenEnabled = true;
    ensureApiTokenWhenEnabled({ master: merged });
    return merged;
  }

  const config = { master: merged };
  // `apiTokenEnabled` passes through only when THIS patch explicitly named
  // it (`rawPatch`, before the lifecycle-field strip above) — a stored
  // `false` from a prior save must never silently re-veto a fresh grant that
  // doesn't mention it at all.
  applyOperatorAuthorityChange(config, {
    accessLevel: merged.accessLevel,
    actor: options.actor,
    apiTokenEnabled: explicitlyDisabled ? false : undefined
  });
  return config.master;
}

/**
 * Generate a new high-entropy Master API token: `tc_master_` + 32 random
 * bytes base64url. Zero-dependency (node `crypto`), mirroring
 * `lib/service-token.js#generateToken` exactly.
 * @returns {string}
 */
function generateToken() {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

/**
 * Enforce the "enabled ⇒ token present" invariant on `config.master`, in
 * place — the Master-authority sibling of
 * `lib/service-token.js#ensureTokenWhenEnabled`. Stored under
 * `config.master.apiToken` (global `config.json`, never under the Master's
 * own home directory): the Master can write files under its home at the
 * `write` access-level tier, so a token stored there would be readable —
 * and rotatable — by the very principal it is meant to bound. Global
 * config is outside every path the Master's own write guard governs, which
 * is what satisfies #966's "token storage/rotation stays outside paths
 * writable by the Master home at the write tier" by construction, not by
 * new logic.
 * @param {object|null} config - Mutated in place when a token is generated.
 *   `config.master` is created if `config.master.apiTokenEnabled` is set on
 *   an object that does not yet have one — callers normally reach this
 *   through `store.config.load()`, which always returns an object.
 * @returns {boolean} `true` when a token was generated, else `false`.
 */
function ensureApiTokenWhenEnabled(config) {
  if (!config || typeof config.master !== 'object' || config.master === null) return false;
  const master = config.master;
  // Exact-type checks, not truthiness (PRR-B WARNING C5): a malformed
  // `apiTokenEnabled` (e.g. the string `'false'`, truthy in JS) must never
  // activate the gate, and anything that is not a genuinely usable token
  // (missing, not a string, or empty) is treated as absent and replaced —
  // never left in place just because it happened to be truthy.
  const hasUsableToken = typeof master.apiToken === 'string' && master.apiToken.length > 0;
  if (master.apiTokenEnabled === true && !hasUsableToken) {
    master.apiToken = generateToken();
    return true;
  }
  return false;
}

/**
 * Whether there is a Master API token to replace (#3978): one is stored, or
 * the token is switched on and missing. One rule for {@link replaceApiToken}
 * and for the status the "Replace token" button is drawn from, so the button
 * never offers what the route would refuse.
 * @param {object|null} config
 * @returns {boolean}
 */
function isApiTokenReplaceable(config) {
  const master = (config && typeof config.master === 'object' && config.master) || {};
  return (typeof master.apiToken === 'string' && master.apiToken.length > 0) || master.apiTokenEnabled === true;
}

/**
 * Put a new Master API token in place of the stored one (#3978): the remedy
 * when the old one may have been seen by somebody it was not meant for.
 *
 * The old token is refused from the moment the caller has saved, because every
 * check compares against the one stored token of a freshly loaded config
 * ({@link validateApiToken}). The running Master keeps the old one in its
 * environment, so its own calls are refused until its session is restarted.
 *
 * Works at every access level, and also while the token is switched off: a
 * stored token is not gone then, and the next write grant would put the same
 * one back in force ({@link ensureApiTokenWhenEnabled} keeps what it finds).
 *
 * Not an authority transition. The level, the generation and the record of who
 * last changed them stay as they are, the line
 * {@link reconcileMasterAccessConfigPatch} draws for a token repair too.
 *
 * `apiTokenReplacements` counts the replacements so that `store.config.save`
 * can recognise a config that was read before the last one and not write the
 * old token back; `apiTokenReplacedAt` is the time, which says whether the
 * running Master started before it.
 *
 * As with the other Operator functions here, the caller must already have
 * verified the operator. It saves the config, and only then writes the audit
 * row ({@link recordApiTokenReplacement}): a save can fail, and the record must
 * not say that a token was replaced while the old one still works.
 *
 * @param {object} config - Its `master` is replaced with a new object, never
 *   written into: for an install that stored none, `store.config.load()` hands
 *   out the shared defaults. The caller saves it.
 * @returns {{replacedAt: string}|null} Never the token. `null` when there is
 *   none to replace ({@link isApiTokenReplaceable}); the config is unchanged then.
 */
function replaceApiToken(config) {
  if (!isApiTokenReplaceable(config)) return null;
  const { master } = config;
  const replacedAt = new Date().toISOString();
  config.master = {
    ...master,
    apiToken: generateToken(),
    apiTokenReplacements: (Number.isInteger(master.apiTokenReplacements) ? master.apiTokenReplacements : 0) + 1,
    apiTokenReplacedAt: replacedAt
  };
  return { replacedAt };
}

/**
 * Write the audit row of a token replacement, once it has been saved. The row
 * has the same shape as every other authority decision and never carries a token.
 * @param {object} config - The config as saved, for the state it was made under.
 * @param {string} replacedAt - From {@link replaceApiToken}.
 * @returns {void}
 */
function recordApiTokenReplacement(config, replacedAt) {
  recordAuthorityDecision({
    ...getAuthorityState(config), action: 'operator-api-token-replacement', decision: 'allow',
    reason: 'token-replaced', timestamp: replacedAt
  });
}

/**
 * Extract a bearer token from request headers. Identical to
 * `lib/service-token.js#_extractBearer`; kept as its own small copy rather
 * than a cross-module call, because the two gates must never be able to
 * drift into accepting each other's header shape by sharing code that
 * later changes for one gate's reason alone.
 * @param {object|null} headers - `req.headers` (keys lower-cased by Node).
 * @returns {string|null}
 */
function _extractBearer(headers) {
  if (!headers) return null;
  const raw = headers.authorization;
  if (typeof raw !== 'string' || !raw.startsWith('Bearer ')) return null;
  const token = raw.slice(7).trim();
  return token.length > 0 ? token : null;
}

/**
 * Constant-time string equality, length-safe.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function _safeEqual(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Validate a request's Master API token. Identity only — whether the
 * presented bearer token IS the Master's own token. Whether the action it
 * is attached to is actually permitted right now is a separate question
 * (the lifecycle authority check), never folded into this one: a reader
 * must be able to tell "wrong credential" apart from "right credential,
 * not currently authorized" from the result alone.
 *
 * Fail-closed, and deliberately the opposite default from
 * `lib/service-token.js#validateRequest`'s "gate off ⇒ allow": that gate
 * protects already-open local traffic, so turning it off restores a prior
 * open surface. This one IS the Master's only way to authenticate itself
 * for fleet mutation — gate off must mean "the Master has no credential,"
 * never "let it through unauthenticated."
 *
 * @param {object|null} headers - `req.headers`.
 * @param {object|null} config - Merged TC config; reads
 *   `config.master.apiTokenEnabled`/`apiToken` only.
 * @returns {{ok: true} | {ok: false, status: number, code: string, message: string}}
 */
function validateApiToken(headers, config) {
  const master = (config && typeof config.master === 'object' && config.master) || {};
  // Exact-type checks, not truthiness (PRR-B WARNING C5): a malformed
  // `apiTokenEnabled` (the string `'false'` is truthy in JS) must never
  // activate the gate, and a malformed `apiToken` (a number, an object)
  // must refuse cleanly here rather than reach `_safeEqual`, whose
  // `Buffer.from` would throw on a non-string — a 500 misconfiguration
  // refusal, never an uncaught exception.
  if (master.apiTokenEnabled !== true) {
    return {
      ok: false,
      status: 403,
      code: 'MASTER_API_TOKEN_DISABLED',
      message: 'Admin-PM API token is not enabled for this install'
    };
  }
  if (typeof master.apiToken !== 'string' || master.apiToken.length === 0) {
    return {
      ok: false,
      status: 500,
      code: 'MASTER_API_TOKEN_MISCONFIGURED',
      message: 'Admin-PM API token is enabled but no token is configured'
    };
  }
  const presented = _extractBearer(headers);
  if (!presented) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Missing or malformed Authorization: Bearer header'
    };
  }
  if (!_safeEqual(presented, master.apiToken)) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_MASTER_API_TOKEN',
      message: 'Invalid Admin-PM API token'
    };
  }
  return { ok: true };
}

/**
 * The one policy write (#4420). Its route verifies the live launch and
 * records the final outcome once, including failures after this check.
 * Neither lifecycle nor provisioning permissions grant this action.
 * @param {object} config - Fresh config
 * @param {{headers: object, expectedGeneration?: number}} call
 * @returns {{allowed: boolean, status: number, code: string|null, generation: number}}
 */
function evaluateMedusaCrossFleetPolicySet(config, { headers, expectedGeneration } = {}) {
  const { generation, toggleState } = getAuthorityState(config);
  const refuse = (status, code) => ({ allowed: false, status, code, generation });
  const token = validateApiToken(headers, config);
  if (!token.ok) return refuse(token.status, token.code);
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
    return refuse(403, 'AUTHORITY_GENERATION_REQUIRED');
  }
  if (expectedGeneration !== generation) return refuse(409, 'AUTHORITY_GENERATION_STALE');
  if (toggleState !== 'read-write') return refuse(403, 'AUTHORITY_READ_ONLY');
  return { allowed: true, status: 200, code: null, generation };
}

/**
 * Record an authority decision — an Operator state change, or an endpoint
 * allow/refuse verdict — against the exact state it was evaluated under
 * (#2132 acceptance criterion 4; shape fixed by Ruling A491-W1B-R2).
 * Never throws: `store.activity.log` swallows its own write failures, and
 * an audit write must never be the reason a lifecycle call itself fails.
 * @param {object} fields
 * @param {string} fields.accessLevel
 * @param {string} fields.toggleState
 * @param {number} fields.generation
 * @param {string} fields.action - The action evaluated, or what the Operator
 *   did: `'operator-authority-change'`, `'operator-fleet-provisioning-change'`
 *   or `'operator-api-token-replacement'`.
 * @param {'allow'|'refuse'} fields.decision
 * @param {string} fields.reason - A short code, not free prose.
 * @param {string} fields.timestamp - ISO 8601.
 * @returns {void}
 */
function recordAuthorityDecision({ accessLevel, toggleState, generation, action, decision, reason, timestamp }) {
  store.activity.log({
    eventType: 'master.lifecycle-authority-decision',
    detail: { accessLevel, toggleState, generation, action, decision, reason, timestamp }
  });
}

/**
 * Evaluate whether a fleet-lifecycle call is authorized, right now — the
 * single entry point Ruling A491-W1B-R2 describes (#2132 acceptance
 * criteria 3, 5 and 6; #966). Composes token identity, generation
 * freshness and the toggle-state + capability allowlist into one verdict,
 * and writes exactly ONE audit receipt per call — never one per sub-check,
 * so a call's audit trail is never more decisions than were actually made.
 *
 * Checked in this order, each one short-circuiting the rest: (1) the
 * action must be one of `LIFECYCLE_ACTIONS` at all — scope comes before
 * identity, since an action outside the allowlist is refused the same way
 * whoever is asking; (2) the Master's bearer token must verify; (3) when
 * the caller supplies `expectedGeneration`, it must match the canonical
 * one exactly — a stale or mismatched generation is refused outright, not
 * rounded to "close enough"; (4) the canonical `toggleState` must be
 * `'read-write'`. Any absent, unreadable, malformed or ambiguous canonical
 * state already reads as `'read-only'` (see `getAuthorityState`), so step
 * (4) alone carries #2132 acceptance criterion 5's fail-closed guarantee —
 * no separate special case is needed for it.
 *
 * @param {object|null} config - A FRESHLY loaded config
 *   (`store.config.load()`), loaded by the CALLER immediately before this
 *   call. This function does not load it itself; the atomicity the ruling
 *   requires depends on the caller never passing a cached or stale config.
 * @param {object} call
 * @param {object|null} [call.headers] - `req.headers`, for the Master
 *   bearer token (`validateApiToken`).
 * @param {string} call.action - The action being attempted.
 * @param {number} [call.expectedGeneration] - The generation the caller
 *   believes current.
 * @returns {{allowed: boolean, status: number, code: string|null, reason: string, accessLevel: string, toggleState: string, generation: number}}
 */
function evaluateLifecycleCall(config, call = {}) {
  const { headers = null, action, expectedGeneration } = call;
  const state = getAuthorityState(config);
  const timestamp = new Date().toISOString();

  const refuse = (status, code, reason) => {
    recordAuthorityDecision({ ...state, action, decision: 'refuse', reason, timestamp });
    return { allowed: false, status, code, reason, ...state };
  };

  if (!isLifecycleAction(action)) {
    return refuse(400, 'AUTHORITY_ACTION_NOT_ALLOWLISTED', 'action-not-allowlisted');
  }

  const tokenCheck = validateApiToken(headers, config);
  if (!tokenCheck.ok) {
    return refuse(tokenCheck.status, tokenCheck.code, tokenCheck.code);
  }

  if (expectedGeneration !== undefined) {
    if (!Number.isInteger(expectedGeneration) || expectedGeneration !== state.generation) {
      return refuse(409, 'AUTHORITY_GENERATION_STALE', 'generation-stale');
    }
  }

  if (state.toggleState !== 'read-write') {
    return refuse(403, 'AUTHORITY_READ_ONLY', 'read-only');
  }

  recordAuthorityDecision({ ...state, action, decision: 'allow', reason: 'ok', timestamp });
  return { allowed: true, status: 200, code: null, reason: 'ok', ...state };
}

/**
 * Evaluate whether an Admin-PM fleet-provisioning call is authorized, right
 * now (#3697) — the additive sibling of {@link evaluateLifecycleCall},
 * identical in shape and checking order, but against
 * {@link FLEET_PROVISIONING_ACTIONS} and `state.fleetProvisioningEnabled`
 * instead of {@link LIFECYCLE_ACTIONS} and `state.toggleState`. The two
 * capabilities are independent: a Master whose standing lifecycle authority
 * is `read-only` can still be separately granted fleet-provisioning, and
 * vice versa — exactly the "NOT Blanket Operator Mode" scoping #3697 asks
 * for, never a caller first needing the wider `write` grant to reach this
 * narrower one.
 *
 * Checked in this order, each short-circuiting the rest: (1) the action
 * must be one of `FLEET_PROVISIONING_ACTIONS`; (2) the Master's bearer
 * token must verify (the SAME token the lifecycle gate checks — one
 * credential, two independently-toggleable capabilities); (3) when the
 * caller supplies `expectedGeneration`, it must match the canonical
 * (shared) one exactly; (4) `fleetProvisioningEnabled` must be `true`.
 * @param {object|null} config - A FRESHLY loaded config
 *   (`store.config.load()`), loaded by the CALLER immediately before this
 *   call — same atomicity requirement as `evaluateLifecycleCall`.
 * @param {object} call
 * @param {object|null} [call.headers] - `req.headers`, for the Master bearer token.
 * @param {string} call.action - The action being attempted.
 * @param {number} [call.expectedGeneration] - The generation the caller believes current.
 * @returns {{allowed: boolean, status: number, code: string|null, reason: string, accessLevel: string, toggleState: string, generation: number, fleetProvisioningEnabled: boolean}}
 */
function evaluateFleetProvisioningCall(config, call = {}) {
  const { headers = null, action, expectedGeneration } = call;
  const state = getAuthorityState(config);
  const timestamp = new Date().toISOString();

  const refuse = (status, code, reason) => {
    recordAuthorityDecision({ ...state, action, decision: 'refuse', reason, timestamp });
    return { allowed: false, status, code, reason, ...state };
  };

  if (!isFleetProvisioningAction(action)) {
    return refuse(400, 'AUTHORITY_ACTION_NOT_ALLOWLISTED', 'action-not-allowlisted');
  }

  const tokenCheck = validateApiToken(headers, config);
  if (!tokenCheck.ok) {
    return refuse(tokenCheck.status, tokenCheck.code, tokenCheck.code);
  }

  // Unlike `evaluateLifecycleCall` above, where the generation is an
  // OPTIONAL staleness cross-check on top of a gate (`toggleState`) that is
  // re-read fresh every call regardless, #3697's own contract names the
  // generation as part of the required four-header proof and "instant
  // revocation via existing authority-generation bump" as a named
  // mechanism. Making it optional here would let a Master that simply
  // omits the header keep calling successfully forever, however many
  // times the generation bumps — the omission would never even reach a
  // freshness check, so a bump would revoke nothing for that caller.
  // Required, not optional: missing or malformed (both collapse to
  // `undefined` via `sharedDocsAccess.parseAuthorityGeneration`) fails
  // closed exactly like a stale or future one, just with its own code
  // naming why.
  if (expectedGeneration === undefined) {
    return refuse(400, 'AUTHORITY_GENERATION_REQUIRED', 'generation-required');
  }
  if (!Number.isInteger(expectedGeneration) || expectedGeneration !== state.generation) {
    return refuse(409, 'AUTHORITY_GENERATION_STALE', 'generation-stale');
  }

  if (!state.fleetProvisioningEnabled) {
    return refuse(403, 'FLEET_PROVISIONING_DISABLED', 'fleet-provisioning-disabled');
  }
  // A-690-AF-B: the grant covers the permissions list as it read when the
  // Operator switched it on. An action added since is refused with its own
  // code until the Operator switches it off and on again under the new text.
  if (!consentCoversAction(action, consentedPermissionsVersion(config))) {
    return refuse(403, 'FLEET_PROVISIONING_CONSENT_OUTDATED', 'consent-outdated');
  }

  recordAuthorityDecision({ ...state, action, decision: 'allow', reason: 'ok', timestamp });
  return { allowed: true, status: 200, code: null, reason: 'ok', ...state };
}

/**
 * Route-ready adapter for {@link reconcileMasterAccessConfigPatch} (#2871,
 * #2823 Slice 2 Follow-Up): loads the config this reconciliation needs to
 * read for itself, rather than trusting a caller-supplied snapshot that
 * could already be stale by the time it reconciles. Does NOT save --
 * consistent with every other function in this module (`store.config.save`
 * is always the caller's own last step, never this module's); mounting this
 * onto `PATCH /api/config` is a later slice, `lib/routes/config.js` is not
 * in this envelope.
 * @param {object} masterPatch - The partial `master` patch about to be applied; forwarded verbatim.
 * @param {object} [options] - Forwarded to {@link reconcileMasterAccessConfigPatch} verbatim (`actor`).
 * @returns {object} The full config object, with `master` reconciled -- ready for the caller to `store.config.save`.
 * @throws {Error} As {@link reconcileMasterAccessConfigPatch}.
 */
function applyMasterAccessConfigPatch(masterPatch, options = {}) {
  const current = store.config.load();
  const reconciledMaster = reconcileMasterAccessConfigPatch(current.master || {}, masterPatch, options);
  return { ...current, master: reconciledMaster };
}

/**
 * Where the level a change asks for lies from the stored one.
 * @param {object} config - The config as it is stored now
 * @param {{accessLevel?: *, toggleState?: *}} change - As the request gives it
 * @returns {number} Below 0 when it is lower, above 0 when it is higher, and 0
 *   when it is the same, not named or not a level
 */
function _levelStep(config, change) {
  const byToggle = { 'read-only': 'read-only', 'read-write': 'write' };
  const asked = change.accessLevel === undefined ? byToggle[change.toggleState] : change.accessLevel;
  const rank = MASTER_ACCESS_LEVELS.indexOf(asked);
  return rank === -1 ? 0 : rank - MASTER_ACCESS_LEVELS.indexOf(masterSettings(config).accessLevel);
}

/**
 * How long a change to the `master` settings waits for a settings save in
 * progress (`lib/config-write.js`). A lower access level, or turning
 * `fleetProvisioningEnabled` off, does not wait: it advances the generation, so
 * the save in progress is refused instead. Everything else takes its turn,
 * a level that is only restated included, because that may advance nothing.
 * @param {object} config - The config as it is stored now
 * @param {{accessLevel?: *, toggleState?: *, enabled?: *}} change - As the request gives it
 * @returns {number} Milliseconds
 */
function configWaitMs(config, change) {
  return change.enabled === false || _levelStep(config, change) < 0 ? 0 : configWrite.MAX_WAIT_MS;
}

/**
 * Whether a change that waited for its turn was overtaken: the `master`
 * settings moved to another generation meanwhile, and it would now raise what
 * is stored. It was decided on the older settings, so it must not be applied.
 * A lower or an equal level still may be.
 * @param {object} config - The config as it is stored now, after the wait
 * @param {{accessLevel?: *, toggleState?: *, enabled?: *}} change - As the request gives it
 * @param {object} arrived - The config as it was stored when the request came in
 * @returns {boolean}
 */
function isOvertaken(config, change, arrived) {
  const generation = (c) => (c.master ? c.master.lifecycleGeneration : undefined);
  if (generation(config) === generation(arrived)) return false;
  const turnsOn = change.enabled === true && !getAuthorityState(config).fleetProvisioningEnabled;
  return turnsOn || _levelStep(config, change) > 0;
}

module.exports = {
  configWaitMs,
  isOvertaken,
  TOKEN_PREFIX,
  LIFECYCLE_ACTIONS,
  isLifecycleAction,
  FLEET_PROVISIONING_ACTIONS,
  isFleetProvisioningAction,
  FLEET_PROVISIONING_PERMISSIONS_VERSION,
  FLEET_PROVISIONING_ACTION_SINCE,
  FLEET_PROVISIONING_ACTION_PHRASES,
  consentedPermissionsVersion,
  consentCoversAction,
  toggleStateFor,
  getAuthorityState,
  applyOperatorAuthorityChange,
  applyOperatorFleetProvisioningChange,
  fleetProvisioningEnableCheck,
  reconcileMasterAccessConfigPatch,
  applyMasterAccessConfigPatch,
  generateToken,
  ensureApiTokenWhenEnabled,
  isApiTokenReplaceable,
  replaceApiToken,
  recordApiTokenReplacement,
  validateApiToken,
  evaluateMedusaCrossFleetPolicySet,
  evaluateLifecycleCall,
  evaluateFleetProvisioningCall
};
