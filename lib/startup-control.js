'use strict';

/**
 * startupControl: whether an engine can be handed its startup instruction
 * through its own native, persistent, interactive channel, and get back a
 * receipt that it accepted and applied it (#1825).
 *
 * The capability is declared in the engine profile (`capabilities.startupControl`)
 * but it is never granted by the profile alone. A profile NAMES an adapter; the
 * adapter is code registered in `ADAPTERS` below. An operator who edits a
 * profile can therefore describe a channel, but cannot conjure one: a named
 * adapter that is not registered resolves to `unsupported`, the same answer as
 * declaring nothing. That is the `engine-errors.js` PARSERS rule ("a profile
 * JSON selects a parser, it never supplies one") applied to a stronger
 * capability, because an adapter here SUBMITS a turn to a model.
 *
 * Everything engine-specific (sockets, protocol, version probing) lives behind
 * an adapter. The generic store, API and UI see only the resolution this module
 * returns, so no engine's contract leaks into them.
 */

const { createLogger } = require('./logger');
const { runBlocking, runAwaiting } = require('./launch-waits');

const log = createLogger('startup-control');

/**
 * Registered adapters, keyed by the name a profile's `adapter` field uses.
 *
 * An adapter is an object implementing the contract documented in
 * `docs/engine-guide.md` ("startupControl"); nothing may be registered here
 * without one. `codex` drives Codex's app-server (#1825).
 *
 * @type {Object<string, object>}
 */
const ADAPTERS = Object.freeze({
  codex: require('./startup-control-codex')
});

/**
 * The fields a `startupControl` block may declare, and what each must be.
 *
 * - `adapter`: the registered adapter that implements the channel.
 * - `channel`, `readiness`, `receipt`, `blockers`: short descriptions of what
 *   the engine offers for each of the four acceptance cases. They are shown to
 *   people and never parsed; the adapter owns the behavior.
 * - `verifiedVersions`: the engine CLI versions this channel was verified on. An
 *   adapter reports an installed version outside this list as unsupported
 *   rather than guessing, because a native protocol can change between
 *   releases.
 * - `remoteTrustPrompt` (optional): `{ absentOn: [...] }`, the exact versions
 *   on which it was MEASURED that the engine draws no folder-trust dialog on
 *   the native launch path and reaches a usable composer without a trust
 *   entry (#2186). A different claim from `verifiedVersions`, which attests
 *   protocol compatibility; every entry must also be in that list. An empty
 *   list is valid and means the measurement has been made for no version.
 * - `verifiedRange` (optional): `{ min, max, excluding? }`, an inclusive
 *   `MAJOR.MINOR.PATCH` span over which the SAME protocol surface
 *   `verifiedVersions` attests was independently confirmed by a live
 *   capability probe (an `initialize` / `config/read` handshake against the
 *   installed server, not a guess from version ordering — #3583). It widens
 *   `resolve()`'s version gate without replacing the hand-verified exact
 *   list: `min` must itself be one of `verifiedVersions`, so the range
 *   always anchors to a version that was fully verified with its own
 *   documented nuance, and every OTHER version-gated claim
 *   (`remoteTrustPrompt` among them) stays exact-list only unless it is
 *   independently re-measured. `excluding` (optional, default none) names
 *   versions numerically inside `[min, max]` that this claim does NOT cover
 *   despite the span — a version with its OWN documented reason to withhold
 *   the SAME claim elsewhere (the legacy isolation flag's own exact-list
 *   evidence covers a version this field has no probe of its own for; a
 *   version a DIFFERENT capability's evidence specifically declined to list
 *   for ITS OWN reason). Silently sweeping such a version in on the range's
 *   strength alone would be inferring compatibility from ordering for the
 *   exact case this field exists to avoid; naming it here instead makes the
 *   carve-out a fact the schema enforces, not a convention a reader must
 *   remember.
 * - `compatibilityProbe` (optional): opts this profile into an adapter-owned,
 *   digest-bound compatibility receipt for versions outside the static fast
 *   path. The schema version is part of the receipt key, so changing the
 *   protocol claim invalidates every earlier receipt rather than silently
 *   widening it.
 *
 * @type {Object<string, {required: boolean, check: (value: *) => boolean, expects: string}>}
 */
const FIELDS = {
  adapter: { required: true, check: _isText, expects: 'a non-empty string naming a registered adapter' },
  channel: { required: true, check: _isText, expects: 'a non-empty string' },
  readiness: { required: true, check: _isText, expects: 'a non-empty string' },
  receipt: { required: true, check: _isText, expects: 'a non-empty string' },
  blockers: { required: true, check: _isText, expects: 'a non-empty string' },
  verifiedVersions: {
    required: true,
    check: (v) => Array.isArray(v) && v.length > 0 && v.every(_isText),
    expects: 'a non-empty array of version strings'
  },
  remoteTrustPrompt: {
    required: false,
    check: (v) => !!v && typeof v === 'object' && !Array.isArray(v)
      && Object.keys(v).length === 1 && Array.isArray(v.absentOn)
      && v.absentOn.every((x) => typeof x === 'string' && /^\d+\.\d+\.\d+$/.test(x))
      && new Set(v.absentOn).size === v.absentOn.length,
    expects: 'an object holding only `absentOn`, an array (possibly empty) of unique exact versions such as "0.156.1"'
  },
  verifiedRange: {
    required: false,
    check: (v) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      const keys = Object.keys(v);
      if (keys.length !== 2 && !(keys.length === 3 && Object.prototype.hasOwnProperty.call(v, 'excluding'))) return false;
      const lo = _parseSemver(v.min);
      const hi = _parseSemver(v.max);
      if (!lo || !hi || _compareSemver(lo, hi) > 0) return false;
      if (!Object.prototype.hasOwnProperty.call(v, 'excluding')) return true;
      if (!Array.isArray(v.excluding) || v.excluding.length === 0) return false;
      if (new Set(v.excluding).size !== v.excluding.length) return false;
      return v.excluding.every((x) => {
        const p = _parseSemver(x);
        return !!p && _compareSemver(p, lo) >= 0 && _compareSemver(p, hi) <= 0 && x !== v.min && x !== v.max;
      });
    },
    expects: 'an object holding `min` and `max` (each an exact MAJOR.MINOR.PATCH version string, with min <= max) and '
      + 'optionally `excluding`, a non-empty array of unique exact versions strictly inside [min, max]'
  },
  compatibilityProbe: {
    required: false,
    check: (v) => !!v && typeof v === 'object' && !Array.isArray(v)
      && Object.keys(v).length === 2
      && Number.isSafeInteger(v.probeSchemaVersion) && v.probeSchemaVersion > 0
      && v.receiptKind === 'digest-bound compatibility receipt',
    expects: 'an object holding a positive integer probeSchemaVersion and receiptKind "digest-bound compatibility receipt"'
  }
};

/**
 * Whether a value is a non-empty string.
 * @param {*} v - Value to test.
 * @returns {boolean}
 */
function _isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * Matches an exact `MAJOR.MINOR.PATCH` version string, canonical form only:
 * `0` alone or a digit string with no leading zero, in each position. A
 * looser `\d+` would accept `0.157.01` as a parseable version numerically
 * equal to `0.157.1` — which would pass any numeric range check identically
 * to the canonical string, while a `verifiedRange.excluding` entry (an exact
 * string) would never match it, letting an excluded version back in under
 * an alias spelling nothing upstream would ever produce on purpose (#3583,
 * PRR-B HOLD). Rejecting the non-canonical form outright, rather than only
 * guarding the exclusion check, is what makes this fail closed for every
 * caller of `_parseSemver`, not just the one this incident happened to hit.
 * `_parseSemver` itself also rejects any component too large for
 * `Number.isSafeInteger`, so a well-formed-looking but absurdly long digit
 * string cannot silently compare as a smaller, imprecise value.
 */
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Parse a strict, canonical `MAJOR.MINOR.PATCH` string — no leading zeros,
 * and each component a safe integer (rejects a digit string so long that
 * `Number()` can no longer represent it exactly, which would make the
 * numeric comparisons below silently imprecise rather than wrong in an
 * obvious way).
 * @param {*} v - Candidate version string.
 * @returns {[number, number, number]|null} The three parts, or null when `v` is not that exact canonical shape.
 */
function _parseSemver(v) {
  const m = typeof v === 'string' ? SEMVER_RE.exec(v) : null;
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
  return parts.every(Number.isSafeInteger) ? parts : null;
}

/**
 * Compare two parsed semver triples.
 * @param {[number, number, number]} a - First.
 * @param {[number, number, number]} b - Second.
 * @returns {number} Negative if `a` < `b`, positive if `a` > `b`, 0 if equal.
 */
function _compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Whether `version` falls within a declared `{min, max, excluding?}` range,
 * inclusive at both ends and never inside `excluding`. Never infers
 * compatibility from version ordering alone when the range itself is
 * missing or malformed — a range must be a well-formed `verifiedRange`
 * block (checked by {@link FIELDS}.verifiedRange, so a malformed one never
 * reaches here from a validated profile), and `version` must be an exact
 * `MAJOR.MINOR.PATCH` string. `excluding` is checked by exact string match,
 * on purpose: a carve-out names one specific version, not a sub-range.
 * @param {string|null} version - The version to test.
 * @param {{min: string, max: string, excluding?: string[]}|null|undefined} range - The declared range, or none.
 * @returns {boolean}
 */
function versionInRange(version, range) {
  if (!range || typeof range !== 'object') return false;
  const v = _parseSemver(version);
  const lo = _parseSemver(range.min);
  const hi = _parseSemver(range.max);
  if (!v || !lo || !hi) return false;
  if (Array.isArray(range.excluding)) {
    // Compared parsed-to-parsed, not string-to-string: `excluding` names a
    // canonical version to withhold, and `version` is already known
    // canonical at this point (the parse above would have failed closed on
    // anything else), so a numeric-tuple match is the actual claim being
    // made, not an incidental string match the ledger's own spelling choice.
    for (const excluded of range.excluding) {
      const e = _parseSemver(excluded);
      if (e && _compareSemver(v, e) === 0) return false;
    }
  }
  return _compareSemver(v, lo) >= 0 && _compareSemver(v, hi) <= 0;
}

/**
 * Every problem with a declared `startupControl` block.
 *
 * Follows the `wake` block's rules: unknown fields are refused, and `evidence`
 * must vouch for every declared field and for nothing else, so a value with no
 * provenance cannot read as verified.
 *
 * @param {*} block - The profile's `capabilities.startupControl` value.
 * @returns {string[]} Problems, empty when the block is well-formed.
 */
function blockErrors(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return ['startupControl must be an object'];
  const errors = [];
  const declared = Object.keys(block).filter((k) => k !== 'evidence');

  for (const [field, spec] of Object.entries(FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(block, field)) {
      if (spec.required) errors.push(`startupControl.${field} is required (${spec.expects})`);
      continue;
    }
    if (!spec.check(block[field])) errors.push(`startupControl.${field} must be ${spec.expects}`);
  }
  for (const field of declared) {
    if (!Object.prototype.hasOwnProperty.call(FIELDS, field)) {
      errors.push(`startupControl.${field} is not a field this capability reads`);
    }
  }
  // A version measured for the trust prompt must be one the channel is verified
  // on at all: the two claims are separate, and the second rests on the first.
  if (block.remoteTrustPrompt && FIELDS.remoteTrustPrompt.check(block.remoteTrustPrompt) && Array.isArray(block.verifiedVersions)) {
    for (const version of block.remoteTrustPrompt.absentOn) {
      if (!block.verifiedVersions.includes(version)) {
        errors.push(`startupControl.remoteTrustPrompt.absentOn names ${version}, which is not in verifiedVersions`);
      }
    }
  }
  // A range that floats free of any hand-verified version would be exactly
  // the blind trust in version ordering this field exists to avoid: its floor
  // must be a version `verifiedVersions` already vouches for with full nuance.
  if (block.verifiedRange && FIELDS.verifiedRange.check(block.verifiedRange) && Array.isArray(block.verifiedVersions)) {
    if (!block.verifiedVersions.includes(block.verifiedRange.min)) {
      errors.push(`startupControl.verifiedRange.min (${block.verifiedRange.min}) must be one of verifiedVersions`);
    }
  }

  const evidence = block.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    errors.push('startupControl.evidence is required: every declared field names where it was verified');
    return errors;
  }
  for (const field of declared) {
    const entry = evidence[field];
    if (!entry || typeof entry !== 'object') {
      errors.push(`startupControl.evidence.${field} is missing: a value with no provenance reads as verified`);
      continue;
    }
    if (entry.verifiedOn !== null
      && !(/^\d{4}-\d{2}-\d{2}$/.test(entry.verifiedOn) && !Number.isNaN(Date.parse(entry.verifiedOn)))) {
      errors.push(`startupControl.evidence.${field}.verifiedOn must be an ISO date or null`);
    }
    if (!_isText(entry.source)) errors.push(`startupControl.evidence.${field}.source must name where this was verified`);
  }
  for (const field of Object.keys(evidence)) {
    if (!declared.includes(field)) errors.push(`startupControl.evidence.${field} has no field to vouch for`);
  }
  return errors;
}

/**
 * Resolve what this engine's startupControl capability actually is.
 *
 * **One decision for every reader.** `tc capabilities` and the fire service
 * both ask this function, and any later reader must too, so none can treat an
 * engine as supported while another refuses it.
 *
 * Supported means all three: a well-formed block, a registered adapter, and
 * an installed engine version EITHER listed in `verifiedVersions` OR covered
 * by `verifiedRange` (a semver span the block's own evidence anchors to a
 * verified version and backs with a live capability probe — see `FIELDS`).
 * The version comes from the adapter's `installedVersion()`, which must
 * answer synchronously from a value the adapter probed and cached earlier:
 * this runs on request paths and must never spawn a process. An adapter that
 * cannot say (not probed yet, or the probe failed) makes the engine
 * unsupported, never assumed verified.
 *
 * @param {object|null} profile - An engine profile.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @param {string} [engineId] - Engine id for messages when the profile has none.
 * @returns {{supported: boolean, reasonCode: (string|null), reason: string, adapter: (object|null), block: (object|null)}}
 */
function resolve(profile, adapters = ADAPTERS, engineId) {
  return _resolveFor(profile, adapters, engineId, INSTALLED);
}

/**
 * Whose version a resolution judges, and where its compatibility receipt is
 * looked up. This one is the installed engine: what the host would start next.
 * @type {{subject: string, adjective: string, version: function(object): *, receipt: function(object, object): *}}
 */
const INSTALLED = Object.freeze({
  subject: '',
  adjective: 'installed ',
  version: (adapter) => (typeof adapter.installedVersion === 'function' ? adapter.installedVersion() : null),
  receipt: (adapter, asked) => (typeof adapter.compatibilityStatus === 'function' ? adapter.compatibilityStatus(asked) : null)
});

/**
 * The installed engine as one launch has just asked it. The adapter's cached
 * version may be another launch's answer by now.
 * @param {{version: (string|null)}} probe - This launch's probe.
 * @param {string|null|undefined} enginePath - The executable it asked.
 * @returns {object} As {@link INSTALLED}.
 */
function _probed(probe, enginePath) {
  return {
    ...INSTALLED,
    version: () => probe.version,
    receipt: (adapter, asked) => INSTALLED.receipt(adapter, { ...asked, enginePath })
  };
}

/**
 * The decision behind {@link resolve} and {@link resolveRunning}: the same
 * profile checks and the same three ways to be admitted, whichever version is
 * being asked about.
 * @param {object|null} profile - An engine profile.
 * @param {Object<string, object>} adapters - Registry.
 * @param {string} [engineId] - Engine id for messages when the profile has none.
 * @param {{subject: string, version: function(object): *, receipt: function(object, object): *}} asked - Whose version.
 * @returns {{supported: boolean, reasonCode: (string|null), reason: string, adapter: (object|null), block: (object|null)}}
 */
function _resolveFor(profile, adapters, engineId, asked) {
  const engine = profile && profile.id ? profile.id : (engineId || 'unknown');
  const declared = profile && profile.capabilities ? profile.capabilities.startupControl : undefined;
  if (declared === undefined) {
    return { supported: false, reasonCode: 'engine_declares_none', reason: `engine ${engine} declares no startupControl channel`, adapter: null, block: null };
  }
  const errors = blockErrors(declared);
  if (errors.length > 0) {
    log.warn('Engine declares a malformed startupControl block; it resolves to unsupported', { engine, errors });
    return { supported: false, reasonCode: 'profile_block_malformed', reason: `engine ${engine} declares a malformed startupControl block`, adapter: null, block: null };
  }
  const adapter = Object.prototype.hasOwnProperty.call(adapters, declared.adapter) ? adapters[declared.adapter] : null;
  if (!adapter) {
    return {
      supported: false,
      reasonCode: 'adapter_not_registered',
      reason: `engine ${engine} names adapter "${declared.adapter}", which this TangleClaw does not implement`,
      adapter: null,
      block: declared
    };
  }
  let version = null;
  try {
    version = asked.version(adapter);
  } catch (err) {
    log.warn('startupControl adapter could not report the engine version', { engine, error: err.message });
    version = null;
  }
  const exactlyVerified = typeof version === 'string' && declared.verifiedVersions.includes(version);
  const inRange = typeof version === 'string' && versionInRange(version, declared.verifiedRange);
  let compatibility = null;
  if (!exactlyVerified && !inRange && declared.compatibilityProbe) {
    try {
      compatibility = asked.receipt(adapter, { engineId: engine, version, declaration: declared.compatibilityProbe });
    } catch (err) {
      log.warn('startupControl adapter could not read its compatibility receipt', { engine, error: err.message });
      compatibility = null;
    }
  }
  if (!exactlyVerified && !inRange && !(compatibility && compatibility.compatible === true)) {
    return {
      supported: false,
      reasonCode: 'version_unverified',
      reason: version
        ? `${asked.subject}engine ${engine} is at version ${version}, which has neither a static verification nor a matching digest-bound compatibility receipt`
        : `${asked.subject}engine ${engine}'s ${asked.adjective || ''}version is unknown, so its startupControl channel cannot be treated as verified`,
      adapter: null,
      block: declared,
      ...(compatibility ? { compatibility } : {})
    };
  }
  const reason = exactlyVerified
    ? `adapter "${declared.adapter}" on verified version ${version}`
    : (inRange
      ? `adapter "${declared.adapter}" on version ${version}, within the verified range ${declared.verifiedRange.min}-${declared.verifiedRange.max}`
      : `adapter "${declared.adapter}" on version ${version}, admitted by a matching digest-bound compatibility receipt`);
  return {
    supported: true, reasonCode: null, reason, adapter, block: declared,
    ...(compatibility && compatibility.receipt ? { compatibilityReceipt: compatibility.receipt } : {})
  };
}

/**
 * Resolve the capability for an engine id, reading its profile through
 * `getProfile`. A profile that cannot be read resolves to unsupported with its
 * own reason, so a broken profile file degrades one capability instead of
 * failing the request that asked.
 * @param {string} engineId - Engine id, e.g. `codex` or `openclaw:<id>`.
 * @param {(id: string) => (object|null)} getProfile - Profile lookup.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @returns {{supported: boolean, reasonCode: (string|null), reason: string, adapter: (object|null), block: (object|null)}}
 */
function resolveEngine(engineId, getProfile, adapters = ADAPTERS) {
  return _resolveEngineFor(engineId, getProfile, adapters, INSTALLED);
}

/**
 * {@link resolveEngine} for either subject: read the profile, then decide.
 * @param {string} engineId - Engine id.
 * @param {(id: string) => (object|null)} getProfile - Profile lookup.
 * @param {Object<string, object>} adapters - Registry.
 * @param {object} asked - Whose version; see {@link _resolveFor}.
 * @returns {{supported: boolean, reasonCode: (string|null), reason: string, adapter: (object|null), block: (object|null)}}
 */
function _resolveEngineFor(engineId, getProfile, adapters, asked) {
  let profile;
  try {
    profile = getProfile(engineId);
  } catch (err) {
    log.warn('Engine profile could not be read; startupControl resolves to unsupported', { engine: engineId, error: err.message });
    return {
      supported: false,
      reasonCode: 'engine_profile_unreadable',
      reason: `engine ${engineId}'s profile could not be read`,
      adapter: null,
      block: null
    };
  }
  return _resolveFor(profile, adapters, engineId, asked);
}

/**
 * May a turn be sent to the engine server that is RUNNING for this channel
 * (#4274)? The one question every path that sends a turn asks: a startup fire,
 * a coordinator rotation and its re-entry turn.
 *
 * The version judged is the server's own, never the installed one. The host
 * may have installed another since the launch, and that says nothing about the
 * server a turn would reach: an upgrade must not lock out a healthy session,
 * and must not admit a server that was started on a version nobody verified.
 * What admits a version is unchanged: the exact list, the verified range, or
 * the digest-bound receipt, here the one the launch recorded for the
 * executable it started.
 * @param {object} channel - The open channel row (`engineId`, `adapter`).
 * @param {string|null} version - The version proved (or, before a connection, recorded) for the running server.
 * @param {(id: string) => (object|null)} getProfile - Profile lookup.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @returns {{supported: boolean, reasonCode: (string|null), reason: string, adapter: (object|null), block: (object|null)}}
 */
function resolveRunning(channel, version, getProfile, adapters = ADAPTERS) {
  return _resolveEngineFor(channel.engineId, getProfile, adapters, {
    subject: 'the running session\'s ',
    version: () => version,
    receipt: (adapter, about) => (typeof adapter.recordedCompatibility === 'function' ? adapter.recordedCompatibility({ ...about, channel }) : null)
  });
}

/**
 * Resolve the capability for one session. A session with an open channel is
 * judged by the version its launch recorded for the server it runs on
 * ({@link resolveRunning}); the adapter proves that version again on the
 * connection before it sends anything. A session with no channel, or on an
 * adapter that records no version, keeps the installed-version answer.
 * @param {{id: number, engineId: string}} session - The session.
 * @param {(sessionId: number) => (object|null)} openChannel - The session's open channel row, or null.
 * @param {(id: string) => (object|null)} getProfile - Profile lookup.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @returns {{supported: boolean, reasonCode: (string|null), reason: string, adapter: (object|null), block: (object|null)}}
 */
function resolveSession(session, openChannel, getProfile, adapters = ADAPTERS) {
  let channel = null;
  try {
    channel = openChannel(session.id);
  } catch (err) {
    log.warn('Channel record could not be read; startupControl is judged by the installed version', { session: session.id, error: err.message });
  }
  const adapter = channel && channel.engineId === session.engineId && Object.prototype.hasOwnProperty.call(adapters, channel.adapter)
    ? adapters[channel.adapter] : null;
  if (!adapter || typeof adapter.recordedVersion !== 'function') return resolveEngine(session.engineId, getProfile, adapters);
  return resolveRunning(channel, adapter.recordedVersion(channel), getProfile, adapters);
}

/**
 * Resolve the capability for a launch, letting the named adapter refresh its
 * cached engine version first. Launches are operator actions that already
 * spawn processes, so a bounded synchronous probe is acceptable here where it
 * never is on a request path; `resolve` itself still never spawns.
 *
 * The probe made here comes back as `probe`, for the launch to hand to the
 * adapter's later steps, so that one launch asks an executable once.
 * @param {string} engineId - Engine id.
 * @param {(id: string) => (object|null)} getProfile - Profile lookup.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @param {{enginePath: (string|null)}} [launch] - The resolved engine executable this launch runs, probed exactly.
 * @returns {{supported: boolean, reasonCode: (string|null), reason: string, adapter: (object|null), block: (object|null), probe: (object|null)}}
 *   `probe` is null when the adapter made none, or can only say a version and not which executable it asked.
 */
function resolveForLaunch(engineId, getProfile, adapters = ADAPTERS, launch = {}) {
  return runBlocking(_resolveSteps(engineId, getProfile, adapters, launch));
}

/**
 * {@link resolveForLaunch} for a launch that does not hold the thread.
 * @param {string} engineId - As for `resolveForLaunch`, like the rest.
 * @param {(id: string) => (object|null)} getProfile
 * @param {Object<string, object>} [adapters=ADAPTERS]
 * @param {{enginePath: (string|null)}} [launch]
 * @returns {object|Promise<object>} What `resolveForLaunch` returns.
 */
function resolveForLaunchAwaiting(engineId, getProfile, adapters = ADAPTERS, launch = {}) {
  return runAwaiting(_resolveSteps(engineId, getProfile, adapters, launch));
}

/**
 * The steps of {@link resolveForLaunch}.
 * @param {string} engineId - As for `resolveForLaunch`, like the rest.
 * @param {(id: string) => (object|null)} getProfile
 * @param {Object<string, object>} adapters
 * @param {{enginePath: (string|null)}} launch
 * @returns {Generator<object, object, *>} Returns what `resolveForLaunch` does.
 */
function* _resolveSteps(engineId, getProfile, adapters, launch) {
  let profile = null;
  try {
    profile = getProfile(engineId);
  } catch {
    profile = null;
  }
  const declared = profile && profile.capabilities ? profile.capabilities.startupControl : undefined;
  const adapter = declared && typeof declared === 'object' && Object.prototype.hasOwnProperty.call(adapters, declared.adapter)
    ? adapters[declared.adapter]
    : null;
  let probe = null;
  if (adapter && (typeof adapter.probeForLaunch === 'function' || typeof adapter.probeVersionSync === 'function')) {
    try {
      const asked = { enginePath: launch.enginePath };
      if (typeof adapter.probeForLaunch === 'function') {
        probe = (yield {
          blocking: () => adapter.probeForLaunch(asked),
          awaiting: adapter.probeForLaunchAwaiting && (() => adapter.probeForLaunchAwaiting(asked))
        }) || null;
      }
      else adapter.probeVersionSync(asked);
    } catch (err) {
      log.warn('startupControl adapter version probe failed at launch', { engine: engineId, error: err.message });
    }
  }
  const about = probe && probe.version !== undefined ? _probed(probe, launch.enginePath) : INSTALLED;
  let resolved = _resolveEngineFor(engineId, getProfile, adapters, about);
  if (!resolved.supported && resolved.reasonCode === 'version_unverified' && adapter
      && declared.compatibilityProbe && typeof adapter.compatibilityForLaunch === 'function'
      && probe && typeof probe.version === 'string') {
    let compatibility;
    const asked = { engineId, enginePath: launch.enginePath, version: probe.version, declaration: declared.compatibilityProbe };
    try {
      compatibility = yield {
        blocking: () => adapter.compatibilityForLaunch(asked),
        awaiting: adapter.compatibilityForLaunchAwaiting && (() => adapter.compatibilityForLaunchAwaiting(asked))
      };
    } catch (err) {
      compatibility = { compatible: false, reasonCode: 'probe_failed', reason: err.message };
    }
    if (compatibility && compatibility.compatible === true) {
      resolved = {
        supported: true, reasonCode: null,
        reason: `adapter "${declared.adapter}" on version ${probe.version}, admitted by a new digest-bound compatibility receipt`,
        adapter, block: declared, compatibilityReceipt: compatibility.receipt
      };
    } else {
      resolved = { ...resolved, compatibility };
    }
  }
  return { ...resolved, probe };
}

/**
 * Is a session's engine working right now, as its own protocol reports it?
 * The optional `observeActivity` half of the adapter contract, behind one
 * generic facade, for a caller that must not type into a busy engine and
 * cannot tell from the pane (the Medusa wake, #1628).
 *
 * The answer first says whether the session HAS a channel, because the two
 * cases are handled differently by design: with no channel the caller keeps
 * whatever it did before channels existed; with one, anything short of a
 * proven `idle` or `busy` is `unknown`, and a caller holds on it rather than
 * guessing from somewhere else. An adapter may also answer `held`: its thread
 * is idle, and the engine's own configuration says not to type there. The
 * reason code says which rule, and a caller holds on that too.
 *
 * Before any adapter is asked, the channel must be this session's, of the
 * session's current launch and engine, and the session must be active and of
 * this project. The adapter then answers for its process, version and thread.
 *
 * Only ever an observation, never permission: nothing here checks account or
 * quota, and `idle` does not authorize a fire. Trust is the adapter's to read
 * where its engine has such a thing; an adapter that reads it answers `held`
 * for a folder the engine was told not to trust.
 *
 * @param {object} target - What is being asked about.
 * @param {object} target.session - The live session record (`id`, `projectId`, `engineId`, `status`).
 * @param {object} target.project - The session's project (`id`, `path`).
 * @param {object|null} target.channel - The session's open channel row, or null.
 * @param {object|null} target.sequence - The session's launch sequence row, or null.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @returns {Promise<{channel: 'absent'|'present', state: 'idle'|'busy'|'unknown'|'held', reasonCode: string, version?: string}>}
 *   `version` is the engine version the adapter proved for this channel, when it named one.
 */
async function observeActivity(target, adapters = ADAPTERS) {
  const { session, project, channel, sequence } = target || {};
  if (!channel || channel.state !== 'open') return { channel: 'absent', state: 'unknown', reasonCode: 'no-channel' };
  const present = (state, reasonCode) => ({ channel: 'present', state, reasonCode });
  if (!session || channel.sessionId !== session.id) return present('unknown', 'channel-not-this-session');
  if (session.status !== 'active') return present('unknown', 'session-not-active');
  if (!sequence || sequence.sessionId !== session.id || channel.sequenceId !== sequence.id) return present('unknown', 'channel-other-launch');
  if (channel.engineId !== session.engineId) return present('unknown', 'channel-other-engine');
  if (!project || project.id !== session.projectId) return present('unknown', 'project-mismatch');

  const adapter = Object.prototype.hasOwnProperty.call(adapters, channel.adapter) ? adapters[channel.adapter] : null;
  if (!adapter || typeof adapter.observeActivity !== 'function') return present('unknown', 'adapter-cannot-observe');
  try {
    const seen = await adapter.observeActivity(channel, project);
    if (seen && ['idle', 'busy', 'unknown', 'held'].includes(seen.state)) {
      // The engine version an adapter names is passed on as it gave it: the
      // caller reads the pane by it, and nothing here can vouch for another.
      return { ...present(seen.state, String(seen.reasonCode || seen.state)), ...(typeof seen.version === 'string' && seen.version !== '' ? { version: seen.version } : {}) };
    }
    return present('unknown', 'adapter-answer-malformed');
  } catch (err) {
    log.warn('startupControl activity observation failed', { adapter: channel.adapter, error: err.message });
    return present('unknown', 'adapter-failed');
  }
}

/**
 * Does this engine's profile name a registered adapter that can observe its
 * activity? True means a session of the engine is EXPECTED to be judged by
 * its channel, so a caller should hold, not fall back to the pane, when that
 * session has none (#1628, D2). Deliberately independent of the version
 * probe: an engine whose version is not yet verified is still one whose
 * sessions should have been observed, and the probe answers asynchronously
 * after a boot.
 * @param {string} engineId - Engine id.
 * @param {(id: string) => (object|null)} getProfile - Profile lookup.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @returns {boolean} False for an unreadable profile, an undeclared block or an adapter that cannot observe.
 */
function declaresObserver(engineId, getProfile, adapters = ADAPTERS) {
  let profile;
  try {
    profile = getProfile(engineId);
  } catch {
    return false;
  }
  const declared = profile && profile.capabilities ? profile.capabilities.startupControl : undefined;
  if (!declared || typeof declared !== 'object' || !Object.prototype.hasOwnProperty.call(adapters, declared.adapter)) return false;
  return typeof adapters[declared.adapter].observeActivity === 'function';
}

/**
 * How long a launch's readiness gate may wait. The facade owns the window and
 * hands it to the adapter, so the adapter's wait and the bound put on the
 * adapter's answer are always the same number.
 */
const LAUNCH_READY_WINDOW_MS = 90_000;

/** How long past the launch window an adapter's launch-readiness answer is waited for before it is called unknown. */
const LAUNCH_READY_GRACE_MS = 15_000;

/**
 * May this launch be given its first turn now? The optional `awaitLaunchReady`
 * half of the adapter contract, behind one generic facade, for the automatic
 * bootstrap of a launch that selected its engine's native channel (#2059).
 *
 * The answer keeps two things apart that must never be read as one another:
 *
 * - `unsupported`: the engine's adapter does not have the method at all (or
 *   the profile names no registered adapter). The caller keeps the gate it had
 *   before this existed.
 * - `unknown`: the adapter has the method and could not answer: the profile
 *   could not be read, the call threw, did not come back in time, or came back
 *   malformed. That is a launch whose readiness is not established, and the
 *   caller sends nothing. It is never a reason to fall back to another gate.
 *
 * `ready` and `not-ready` are the adapter's own answer, passed through.
 *
 * Like `declaresObserver`, the adapter is found by the name the profile gives
 * it and not by the version probe: an adapter that exists decides for itself
 * what it can vouch for.
 *
 * @param {object} target - What is being asked about.
 * @param {string} target.engineId - The launch's engine id.
 * @param {(id: string) => (object|null)} target.getProfile - Profile lookup.
 * @param {object|null} target.session - The launched session.
 * @param {object|null} target.project - Its project.
 * @param {number} [target.sequenceId] - The launch.
 * @param {Function} [target.witness] - A pane witness for the session.
 * @param {number} [target.windowMs] - How long the adapter may wait (default `LAUNCH_READY_WINDOW_MS`).
 * @param {number} [target.graceMs] - How long past the window to wait for the adapter's answer.
 * @param {object} [target.adapterDeps] - Seams handed to the adapter.
 * @param {Object<string, object>} [adapters=ADAPTERS] - Registry (a test seam).
 * @returns {Promise<{answer: 'unsupported'} | {answer: 'ready'} | {answer: 'not-ready'|'unknown', unavailable: boolean, unmeasured?: boolean, observation: string, remedy: (string|null), whole: (string|null)}>}
 */
async function awaitLaunchReady(target, adapters = ADAPTERS) {
  const { engineId, getProfile, session, project, sequenceId, witness, windowMs, graceMs, adapterDeps } = target || {};
  const unknown = (observation) => ({ answer: 'unknown', unavailable: true, observation, remedy: null, whole: null });
  let profile;
  try {
    profile = getProfile(engineId);
  } catch (err) {
    log.warn('Engine profile could not be read at the launch gate; readiness is unknown', { engine: engineId, error: err.message });
    return unknown(`engine ${engineId}'s profile could not be read`);
  }
  const declared = profile && profile.capabilities ? profile.capabilities.startupControl : undefined;
  const adapter = declared && typeof declared === 'object' && Object.prototype.hasOwnProperty.call(adapters, declared.adapter)
    ? adapters[declared.adapter]
    : null;
  if (!adapter || typeof adapter.awaitLaunchReady !== 'function') return { answer: 'unsupported' };
  if (!session || !project) return unknown('the launched session or its project could not be read');

  const wait = Number.isInteger(windowMs) ? windowMs : LAUNCH_READY_WINDOW_MS;
  let timer = null;
  try {
    const asked = Promise.resolve().then(() => adapter.awaitLaunchReady({ session, project, sequenceId, witness, windowMs: wait }, adapterDeps));
    // A late rejection after the timeout below has answered must not go unhandled.
    asked.catch(() => {});
    // Always bounded: an adapter that never comes back must not hold a launch's bootstrap open for good.
    const seen = await Promise.race([
      asked,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), wait + (Number.isInteger(graceMs) ? graceMs : LAUNCH_READY_GRACE_MS));
        if (timer.unref) timer.unref();
      })
    ]);
    if (seen && seen.timedOut === true) {
      log.warn('startupControl launch-readiness read did not come back in time', { engine: engineId, windowMs: wait });
      return unknown('the engine adapter did not answer the launch-readiness read in time');
    }
    if (seen && seen.ready === true) return { answer: 'ready' };
    if (seen && seen.ready === false && typeof seen.observation === 'string' && seen.observation !== '') {
      return {
        answer: 'not-ready',
        unavailable: seen.unavailable === true,
        ...(seen.unmeasured === true ? { unmeasured: true } : {}),
        observation: seen.observation,
        remedy: typeof seen.remedy === 'string' && seen.remedy !== '' ? seen.remedy : null,
        whole: typeof seen.whole === 'string' && seen.whole !== '' ? seen.whole : null
      };
    }
    log.warn('startupControl launch-readiness answer could not be understood', { engine: engineId, answered: seen === null ? 'null' : typeof seen });
    return unknown('the engine adapter\'s launch-readiness answer could not be understood');
  // prawduct:allow prawduct/broad-except -- an adapter fault at the launch gate is an unknown readiness, never a throw into the launch
  } catch (err) {
    log.warn('startupControl launch-readiness read failed', { engine: engineId, error: err.message });
    return unknown('the engine adapter failed while reading launch readiness');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  ADAPTERS, FIELDS, blockErrors, resolve, resolveEngine, resolveRunning, resolveSession, resolveForLaunch, resolveForLaunchAwaiting, observeActivity, declaresObserver,
  awaitLaunchReady, LAUNCH_READY_WINDOW_MS, LAUNCH_READY_GRACE_MS, versionInRange
};
