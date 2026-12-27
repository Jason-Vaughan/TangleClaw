'use strict';

/**
 * Fleet Coordinator / Decider self-service provisioning (#2937).
 *
 * A project the Operator has marked `fleetCoordinator: true` (and granted an
 * active `project-manager` coordinator role) may provision its own
 * `<Prefix>-*` sibling fleet without a repeated per-project Operator
 * approval: clone a sibling checkout from its own git remote, register it,
 * configure it, seed its starting startup rules, bind its initial
 * `control_assignments` governance, and — only once that bind succeeds —
 * add it to the coordinator's own `<Prefix>-Shared` group (#3595).
 *
 * Three pieces of the originally proposed design were escalated to the
 * Architect rather than built as first proposed, after verifying the real
 * code against the issue's "How" section — all resolved, rulings below:
 *
 *   - Binding `control_assignments` to the new children. Originally refused
 *     outright (Ruling A506-W2A-ARCH-R1, receipt A506-W2A-ARCH-R1):
 *     `lib/control-state.js#create` unconditionally refuses any caller whose
 *     resolved principal is not the operator
 *     (`_unauthorized('only the operator creates assignments')`), with no
 *     override parameter, BECAUSE creating an assignment can also supersede a
 *     stopped one in the same transaction (#1861) — and this module never
 *     satisfies that check by impersonating the operator principal, the same
 *     self-referential-authorization shape a prior feature (PR #2820) had to
 *     remove self-answering over. #3595 (Arc Gate 0 Co-Sign
 *     `A-V6812-G0-LA-R1`) supersedes THAT ruling, narrowly and only for this
 *     one case: `create()` itself remains completely untouched and
 *     Operator-only; a second, separate primitive,
 *     `controlState.createForSelfProvisionedSibling`, admits the coordinator's
 *     own principal, but ONLY for a target with zero `control_assignments`
 *     history of any kind — it can never supersede or resume an existing
 *     assignment, which is the one thing `create()`'s own supersede-on-create
 *     behavior exists to do and which this path must never do. See that
 *     function's own doc comment for the full precondition set. A member
 *     whose bind fails (or whose `<Prefix>-Shared` group is gone by the time
 *     of the bind) is reported as a clean, resumable failure, never as a silent
 *     success with no governance behind it — the provisioning marker
 *     (`_writeProvisioningMarker`/`_isIncompleteAttach`) is not removed until
 *     the bind itself has also succeeded, exactly like every other seeding
 *     step this module already treats that way.
 *   - Inheriting the coordinator's shared fleet project group (#3595, same
 *     Arc Gate 0 Co-Sign). Preflights ONLY one group the coordinator is
 *     ALREADY a member of: `<Prefix>-Shared`, or the one the call names by its
 *     exact name or id (#4363) — never copies every group the
 *     coordinator belongs to, and refuses (rather than guessing or silently
 *     skipping) when that group is missing or ambiguous. It is looked
 *     up before the first member, so a call without it creates nothing
 *     (#4266), and again at each bind, because it can go in between. Uses the
 *     existing `store.projectGroups.addMember` primitive unchanged; nothing
 *     new is added to `lib/store.js`.
 *   - Authoring "TEAM COMMON CORE + ROLE OVERLAY" startup-rule CONTENT
 *     (Ruling A506-W2A-ARCH-R2, receipt A506-W2A-ARCH-R2). No such reusable
 *     team-specific template exists anywhere in this repo (verified by
 *     search) — this module never invents one, and #3595 does not change
 *     that: it still only ever seeds the caller's own explicit
 *     `commonRules`/`teamCommonCore` payload and the ratified onboarding
 *     trust floor, never any of the coordinator's own ACTIVE rules — those
 *     can carry PM-only authority a sibling must never inherit by osmosis.
 *     The caller may supply its own team-wide rule content
 *     (`commonRules`/`teamCommonCore`, top-level) and per-member content
 *     (`rules`/`roleOverlay`); both accept a string or an array of strings,
 *     seeded with `createdBy: 'system'`. As the built-in floor every
 *     provisioned child gets regardless, {@link provisionFleet} reuses the
 *     already Architect-ratified onboarding trust rule
 *     (`lib/project-onboarding-rules.js`, Ruling A491-W1C-PR2776-R2/R3,
 *     #2125) rather than inventing new governance prose, deduplicated by its
 *     own tag via `hasTrustRule` so a re-run stays idempotent.
 *
 * The grant that turns `fleetCoordinator` on is intentionally NOT this
 * module's concern either: it lives behind the Operator-gated
 * `POST /api/tc/fleet/coordinator` route (`lib/routes/tc.js`), the only
 * writer of that flag. This module only ever READS it, as the precondition
 * {@link verifyCoordinatorAuthority} checks — the project exercising the
 * delegated capability can never also be the one granting it to itself.
 *
 * {@link convertFleet} (#3742) is the one backend for turning a project into
 * a fleet, or adding seats to one, for both the signed-in Operator and a
 * Fleet Coordinator. It plans every seat before creating any, and the two
 * callers stay two paths: a coordinator's seats go through
 * {@link _provisionOne} with every invariant above, and the Operator's are
 * ordinary projects with no control assignment, since only the Operator's own
 * control route creates one of those in the Operator's name. Renaming the
 * source and granting coordinator authority are not done here; each keeps its
 * own route.
 *
 * @module lib/fleet-provisioner
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const store = require('./store');
const fleetSuccession = require('./fleet-succession');
const projects = require('./projects');
const onboardingRules = require('./project-onboarding-rules');
const controlState = require('./control-state');
const controlGate = require('./control-gate');

const execFileAsync = promisify(execFile);

/**
 * The HTTP status of every code a {@link FleetProvisionerError} can carry, for
 * every route that answers one. A 4xx is a refusal the caller or the Operator
 * can clear; a 5xx is something that failed. A new code needs a row here.
 */
const REFUSAL_STATUS = Object.freeze({
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  NOT_FLEET_COORDINATOR: 403,
  NO_COORDINATOR_ROLE: 403,
  NOT_BATON_HOLDER: 403,
  OUT_OF_NAMESPACE: 403,
  SOURCE_NOT_OWN: 403,
  CALLER_UNRESOLVED: 403,
  ADMIN_GRANT_WITHDRAWN: 403,
  BAD_PM_NAME: 409,
  BATON_UNRESOLVED: 409,
  NAME_COLLISION: 409,
  DEST_DIR_EXISTS: 409,
  BRANCH_EXISTS: 409,
  SHARED_GROUP_UNRESOLVED: 409,
  CONTROL_BIND_FAILED: 409,
  NO_ORIGIN: 422,
  SOURCE_NOT_REPO: 422,
  SOURCE_HAS_NO_COMMIT: 422,
  CONTROL_HELD: 423,
  CONTROL_STOPPED: 423,
  ATTACH_FAILED: 500,
  CREATE_FAILED: 500,
  CHECKOUT_FAILED: 502,
  CONTROL_STATE_UNAVAILABLE: 503
});

/**
 * The HTTP status a route answers for a failure's code.
 * @param {string} code - From a {@link FleetProvisionerError}, or from any other error a seat failed with.
 * @returns {number} 500 for a code {@link REFUSAL_STATUS} does not list.
 */
function refusalStatus(code) {
  return Object.hasOwn(REFUSAL_STATUS, code) ? REFUSAL_STATUS[code] : 500;
}

class FleetProvisionerError extends Error {
  /**
   * @param {string} code - A key of {@link REFUSAL_STATUS}: a stable machine-readable reason.
   * @param {string} message - Human-readable detail.
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * The prefix a PM project's own name implies for its fleet, e.g.
 * `"Ariadne-PM"` -> `"Ariadne"`. The PM project's name MUST end with `-PM`
 * (case-sensitive, matching the existing fleet naming convention this
 * server's own panes use) — a project not named that way cannot derive a
 * fleet namespace at all, so {@link verifyCoordinatorAuthority} refuses it
 * rather than guess one.
 * @param {string} pmProjectName - The calling project's own `name`.
 * @returns {string|null} The prefix, or null if the name does not end `-PM`.
 */
function derivePrefix(pmProjectName) {
  if (typeof pmProjectName !== 'string' || !pmProjectName.endsWith('-PM')) return null;
  const prefix = pmProjectName.slice(0, -'-PM'.length);
  return prefix.length > 0 ? prefix : null;
}

/**
 * Whether `name` sits inside `prefix`'s fleet namespace: `<prefix>-<rest>`,
 * `<rest>` non-empty. Strict prefix-plus-hyphen match — `prefix` alone (no
 * trailing segment) and a different project that merely starts with the same
 * letters but no separating hyphen (e.g. `"Ariadnex"` against `"Ariadne"`)
 * both fail this, which is the point: "strictly matching the `<Prefix>-*`
 * namespace" (#2937 acceptance criteria) means no partial-string match.
 * @param {string} name - Candidate project name.
 * @param {string} prefix - The fleet's own prefix (from {@link derivePrefix}).
 * @returns {boolean}
 */
// PRR-A R-Gate HOLD `d02ed20a` on PR #2952: `startsWith` alone let
// `"${prefix}-../../../tmp/outside"` pass as "in namespace" — a
// `path.join(projectsDir, name)` of that string resolves OUTSIDE
// `projectsDir` entirely, and `_checkoutSeat` ran on it before
// `attachProject`'s own name validation ever got a chance to refuse it.
// No dots, slashes or backslashes at all: these are synthetic role-suffix
// names this module itself builds requests around, never free-text a
// human needs spaces or punctuation in, so excluding `.` entirely (not
// just `..`) closes the class rather than one member of it. Stricter than
// `store.js#PROJECT_NAME_REGEX` (which allows spaces) on purpose — that
// regex exists for human-chosen project names, this one for role suffixes.
const FLEET_MEMBER_NAME_RE = /^[A-Za-z0-9_-]+$/;

function isInFleetNamespace(name, prefix) {
  return typeof name === 'string' && FLEET_MEMBER_NAME_RE.test(name)
    && name.startsWith(`${prefix}-`) && name.length > prefix.length + 1;
}

/**
 * The second, independent check `_provisionOne` runs before any clone: that
 * `name` resolves to a DIRECT CHILD of `projectsDir`, never a traversal out
 * of it. Deliberately separate from {@link isInFleetNamespace} — a regex is
 * a claim about the STRING; this is a claim about the PATH it resolves to,
 * and the second is the one that actually matters to the filesystem. Defense
 * in depth: with `FLEET_MEMBER_NAME_RE` in place this should never trip, but
 * a future loosening of that regex must not silently regain the hole this
 * closes.
 * @param {string} name - Already passed {@link isInFleetNamespace}.
 * @param {string} projectsDir - Resolved `projectsDir`.
 * @returns {boolean}
 */
function _resolvesInsideProjectsDir(name, projectsDir) {
  const resolvedDir = path.resolve(projectsDir);
  const resolvedTarget = path.resolve(projectsDir, name);
  return path.dirname(resolvedTarget) === resolvedDir;
}

/**
 * The precondition every delegated fleet action requires: the caller's own
 * project (identified by a server-verified id, never a client-supplied
 * claim — the launch-binding guard already verifies it for every mutating
 * route before a handler runs) has `fleetCoordinator: true` on disk AND an
 * active `project-manager` coordinator role in the DB. Both reads are
 * server-owned state; neither is ever taken from the request body. The
 * second check is the real defense-in-depth (Ruling A506-W2A-ARCH-R3): even
 * a direct on-disk edit of `project.json` cannot alone satisfy this
 * precondition, because `coordinator_roles` is a DB table only the
 * Operator-gated `POST /api/tc/fleet/coordinator` route ever writes.
 * @param {number} callerProjectId - The verified caller project id.
 * @returns {{project: object, prefix: string}} The caller project and its
 *   derived fleet prefix.
 * @throws {FleetProvisionerError} NOT_FOUND, NOT_FLEET_COORDINATOR,
 *   NO_COORDINATOR_ROLE, or BAD_PM_NAME.
 */
function verifyCoordinatorAuthority(callerProjectId) {
  const project = store.projects.get(callerProjectId);
  if (!project) throw new FleetProvisionerError('NOT_FOUND', `no project with id ${callerProjectId}`);
  const config = store.projectConfig.load(project.path);
  if (config.fleetCoordinator !== true) {
    throw new FleetProvisionerError('NOT_FLEET_COORDINATOR',
      `project "${project.name}" is not a Fleet Coordinator — an Operator must enable it first `
      + '(POST /api/tc/fleet/coordinator)');
  }
  const role = store.coordinatorRoles.getActiveForProject(callerProjectId);
  if (!role || role.role !== 'project-manager') {
    throw new FleetProvisionerError('NO_COORDINATOR_ROLE',
      `project "${project.name}" has no active project-manager coordinator role`);
  }
  const prefix = derivePrefix(project.name);
  if (!prefix) {
    throw new FleetProvisionerError('BAD_PM_NAME',
      `project "${project.name}" does not end "-PM" — cannot derive a fleet namespace`);
  }
  return { project, prefix };
}

/**
 * The Fleet Decider check (#3460): where a fleet the caller belongs to has a
 * decider succession chain, only the active baton holder may exercise the
 * delegated provisioning authority for it.
 *
 * A fleet is skipped only when it has no governance row. Any fleet with one
 * is governed, however its chain has decayed since: a missing baton (the
 * holder's project deleted, its column NULL while the backups remain) or an
 * effective chain with no decider left on the roster (every decider removed
 * from the roster, or every decider project deleted) is never read as
 * "ungoverned", because that reading would let any coordinator in the fleet
 * provision. So for every governed fleet the caller is a member of:
 *   0. an effective chain with no decider still on the roster refuses with
 *      BATON_UNRESOLVED until an operator names one;
 *   1. the baton is advanced under the fleet's own failover policy
 *      (`lib/fleet-succession.js#advanceBaton`), which under auto passes a
 *      missing, offline or rotating holder's baton to the first live member
 *      of the chain, as one compare-and-swap write with its
 *      `fleet.baton_moved` audit row;
 *   2. a baton still unheld after that (a manual fleet, or no live member to
 *      take it) refuses with BATON_UNRESOLVED until an operator repairs the
 *      settings, rather than admitting anyone;
 *   3. otherwise the caller must hold it, or NOT_BATON_HOLDER.
 * Every recognition and refusal is written to the activity log. A caller in
 * no governed fleet is unaffected.
 * @param {number} callerProjectId
 * @param {object} [deps] - Passed to `lib/fleet-succession.js` (store, liveness).
 * @returns {{recognized: {groupId: string, revision: number}[]}} The fleets the caller holds the baton for.
 * @throws {FleetProvisionerError} NOT_BATON_HOLDER, or BATON_UNRESOLVED when a
 *   governed fleet has no holder after advancing, or its advance lost a
 *   concurrent write.
 */
function verifyBatonHolder(callerProjectId, deps, { move = true } = {}) {
  const s = (deps && deps.store) || store;
  const recognized = [];
  const refuse = (group, code, message, detail) => {
    s.activity.log({
      projectId: callerProjectId,
      eventType: 'fleet.baton_refused',
      detail: { groupId: group.id, callerProjectId, code, ...detail }
    });
    throw new FleetProvisionerError(code, message);
  };
  for (const group of s.projectGroups.getByProject(callerProjectId)) {
    if (!s.fleetGovernance.get(group.id)) continue;
    const read = fleetSuccession.readSettings(group.id, deps);
    if (!read.ok) {
      refuse(group, 'BATON_UNRESOLVED', `fleet "${group.name}" governance could not be read (${read.code})`, { reason: read.code });
    }
    if (read.effectiveChain.length === 0) {
      // Governed, but no configured decider is still on the roster: every one
      // left it, or their projects were deleted (SET NULL empties the
      // configured chain too). Nobody may hold the baton, so nobody may act.
      refuse(group, 'BATON_UNRESOLVED',
        `fleet "${group.name}" has decider governance but no decider still on its roster; `
        + 'an operator must name one (PATCH /api/v6/fleets/:groupId/settings)',
        { reason: 'no-decider-on-roster', configuredChain: read.chain, stale: read.stale, revision: read.settings.revision });
    }
    const { batonHolderId } = read.settings;
    const advanced = move
      ? fleetSuccession.advanceBaton(group.id, { actor: 'system:fleet-provisioner' }, deps)
      : { ok: true, holderId: read.effectiveChain.includes(batonHolderId) ? batonHolderId : null, reason: 'no holder on the roster', settings: read.settings };
    if (!advanced.ok) {
      refuse(group, 'BATON_UNRESOLVED', `fleet "${group.name}" baton could not be resolved (${advanced.code}); retry`,
        { reason: advanced.code });
    }
    if (advanced.holderId === null) {
      refuse(group, 'BATON_UNRESOLVED',
        `fleet "${group.name}" has a decider chain but no baton holder (${advanced.reason || advanced.settings.failoverPolicy}); `
        + 'an operator must set one (PATCH /api/v6/fleets/:groupId/settings)',
        { reason: advanced.reason, failoverPolicy: advanced.settings.failoverPolicy, revision: advanced.settings.revision });
    }
    if (advanced.holderId !== callerProjectId) {
      refuse(group, 'NOT_BATON_HOLDER',
        `fleet "${group.name}" has an active decider baton held by project ${advanced.holderId}, not ${callerProjectId}`,
        { holderId: advanced.holderId, revision: advanced.settings.revision });
    }
    recognized.push({ groupId: group.id, revision: advanced.settings.revision });
  }
  for (const r of move ? recognized : []) {
    s.activity.log({ projectId: callerProjectId, eventType: 'fleet.baton_recognized', detail: { ...r, callerProjectId } });
  }
  return { recognized };
}

/**
 * Whether an existing project named `name` may be reused as a provisioning
 * target rather than refused as a collision: the acceptance criteria's own
 * carve-out — "or projects where `control_assignments` already names
 * `project:<pmProjectId>` in `lifecycle`" (#2937) — makes re-running
 * provisioning on an already-bound sibling idempotent, while still refusing
 * an unrelated pre-existing project of the same name.
 * @param {object} existing - The existing project row (`store.projects.get`-shaped).
 * @param {number} pmProjectId - The calling PM's own project id.
 * @returns {boolean}
 */
function _mayReuseExisting(existing, pmProjectId) {
  const assignment = store.control.getOpenForProject(existing.id);
  if (!assignment) return false;
  let authority;
  try {
    authority = JSON.parse(assignment.authority_json);
  } catch {
    return false;
  }
  const principal = `project:${pmProjectId}`;
  return Array.isArray(authority && authority.lifecycle) && authority.lifecycle.includes(principal);
}

/** How long one seat's checkout may take before it is stopped. */
const CHECKOUT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Settings every checkout runs with: no hook of the source repository or of
 * the machine's git template runs during it, no file-system monitor is
 * started, and an `ext::` remote (which names a command to run) is refused
 * whatever the user's own git config allows.
 * @type {readonly string[]}
 */
const GIT_SAFE_CONFIG = Object.freeze([
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never'
]);

/**
 * The environment a provisioning git command runs in: this process's own,
 * without the variables that would point git at another repository, and never
 * waiting for a credential nobody is there to type.
 * @returns {object}
 */
function _gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  return env;
}

/**
 * What git said about a failure, fit to put in a response: its stderr only
 * (never the command line, which holds the remote URL), with any credentials
 * in a URL removed, and bounded.
 * @param {Error & {stderr?: (string|Buffer), killed?: boolean}} err
 * @returns {string}
 */
function _gitFailure(err) {
  if (err.killed) return `git was stopped after ${CHECKOUT_TIMEOUT_MS / 1000} seconds`;
  const text = String(err.stderr || '').trim() || `git failed (${err.code || 'no exit code'})`;
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1').slice(0, 500);
}

/**
 * Create one seat's checkout at `destPath`: a clone of `originUrl`, or a git
 * worktree of the source repository on a new branch named after the seat.
 *
 * The destination is claimed first with a non-recursive `mkdir`, so two
 * requests for one name cannot both proceed, and a directory that is already
 * there (#3322: a leftover partial clone, or an operator's own folder of the
 * same name, which this module cannot tell apart) is refused by name and never
 * touched. A worktree's branch is claimed the same way, by a ref update that
 * only ever creates ({@link _claimBranch}). After a failure only the empty
 * directory this call claimed is removed, never contents. The branch is never
 * deleted, even though this call made it: git has no single step that deletes
 * a branch only if it has not moved AND no worktree holds it, so any delete
 * could lose somebody's commits. The error names it instead.
 *
 * Git runs without a shell, off the event loop, with every value as its own
 * argument.
 * @param {{mode?: string, originUrl: (string|null), path: string, head?: string}} source - `path` is the source
 *   checkout; `head` the commit a worktree starts from.
 * @param {string} destPath - Absolute destination path (must not exist).
 * @returns {Promise<void>}
 * @throws {FleetProvisionerError} DEST_DIR_EXISTS, BRANCH_EXISTS or CHECKOUT_FAILED.
 */
async function _checkoutSeat(source, destPath) {
  const options = { cwd: source.path, env: _gitEnv(), timeout: CHECKOUT_TIMEOUT_MS };
  const worktree = source.mode === 'worktree';
  const branch = _seatBranch(path.basename(destPath));
  try {
    fs.mkdirSync(destPath);
  } catch (err) {
    if (err.code !== 'EEXIST') throw new FleetProvisionerError('CHECKOUT_FAILED', `could not create "${destPath}": ${err.message}`);
    throw new FleetProvisionerError('DEST_DIR_EXISTS',
      `"${destPath}" already exists — an earlier provisioning attempt may have left a partial clone there; `
      + 'remove it before retrying');
  }
  const args = worktree
    ? ['worktree', 'add', '--quiet', '--', destPath, branch]
    : ['clone', '--quiet', '--', source.originUrl, destPath];
  let claimed = false;
  try {
    if (worktree) {
      await _claimBranch(branch, source.head, options);
      claimed = true;
    }
    await execFileAsync('git', [...GIT_SAFE_CONFIG, ...args], options);
  } catch (err) {
    try {
      fs.rmdirSync(destPath);
    } catch {
      // Not empty, or already gone: whatever is there is left for a person.
    }
    const left = claimed ? `; the branch "${branch}" it made is still there: delete it, or name the seat differently, before trying again` : '';
    if (err instanceof FleetProvisionerError) throw err;
    throw new FleetProvisionerError('CHECKOUT_FAILED', `could not check out "${path.basename(destPath)}": ${_gitFailure(err)}${left}`);
  }
}

/**
 * The branch a worktree seat is made on: the seat's own name, with `+` for
 * each space. `projects.validateName` allows no `+`, so two different names
 * never share a branch.
 * @param {string} name
 * @returns {string}
 */
function _seatBranch(name) {
  return name.replace(/ /g, '+');
}

/**
 * Create a branch that must not exist yet, in one atomic step: git is told the
 * old value is "none", so of any number of callers exactly one succeeds, and
 * success is the proof that this call made the branch.
 * @param {string} branch
 * @param {string} head - The commit it starts from.
 * @param {object} options - `execFile` options, `cwd` the source checkout.
 * @returns {Promise<void>}
 * @throws {FleetProvisionerError} BRANCH_EXISTS; any other git failure is rethrown as it came.
 */
async function _claimBranch(branch, head, options) {
  try {
    await execFileAsync('git', [...GIT_SAFE_CONFIG, 'update-ref', `refs/heads/${branch}`, head, '0'.repeat(head.length)], options);
  } catch (err) {
    if (!await _branchExists(branch, options)) throw err;
    throw new FleetProvisionerError('BRANCH_EXISTS',
      `the source repository already has a branch named "${branch}"; name the seat differently, or retire that branch`);
  }
}

/**
 * Whether the source repository has a local branch of this name.
 * @param {string} branch
 * @param {object} options - `execFile` options, `cwd` the source checkout.
 * @returns {Promise<boolean>}
 */
async function _branchExists(branch, options) {
  try {
    await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a project's own checkout as the source for its seats. Nothing about it
 * comes from the request: the remote is the checkout's own `origin`, and a
 * worktree starts from the checkout's own HEAD.
 * @param {object} project - The source project's row.
 * @param {string} mode - `clone` or `worktree`.
 * @returns {{mode: string, path: string, originUrl: (string|null), head: (string|null)}}
 * @throws {FleetProvisionerError} SOURCE_NOT_REPO when the project's folder is
 *   not itself the top of a git checkout (git would otherwise answer for
 *   whatever repository encloses it); NO_ORIGIN for a clone with no remote;
 *   SOURCE_HAS_NO_COMMIT for a worktree of an empty repository.
 */
function _readSeatSource(project, mode) {
  const git = (...args) => execFileSync('git', ['-C', project.path, ...args], { stdio: 'pipe', env: _gitEnv() }).toString('utf8').trim();
  let isTop = false;
  try {
    isTop = fs.realpathSync(git('rev-parse', '--show-toplevel')) === fs.realpathSync(project.path);
  } catch {
    // Not a repository, or a folder that is gone: refused just below.
  }
  if (!isTop) {
    throw new FleetProvisionerError('SOURCE_NOT_REPO', `"${project.name}" is not the top of a git checkout, so its seats cannot be a ${mode} of it`);
  }
  let originUrl = null;
  try {
    originUrl = git('remote', 'get-url', 'origin') || null;
  } catch {
    // No origin: fatal for a clone, irrelevant to a worktree.
  }
  if (mode === 'clone' && !originUrl) {
    throw new FleetProvisionerError('NO_ORIGIN', `"${project.name}" has no origin remote to clone; use a worktree, or add one`);
  }
  let head = null;
  try {
    head = git('rev-parse', '--verify', 'HEAD^{commit}');
  } catch {
    // An unborn HEAD: fatal for a worktree, irrelevant to a clone.
  }
  if (mode === 'worktree' && !head) {
    throw new FleetProvisionerError('SOURCE_HAS_NO_COMMIT', `"${project.name}" has no commit yet, so a worktree has nothing to start from`);
  }
  return { mode, path: project.path, originUrl, head };
}

/**
 * This PM project's own `origin` remote URL, read from its live git checkout
 * — never a client-supplied claim, since a provisioning call that could name
 * an arbitrary remote would defeat the whole namespace guardrail.
 * @param {string} pmProjectPath - The PM project's absolute path.
 * @returns {string} The origin URL.
 * @throws {FleetProvisionerError} NO_ORIGIN if the checkout has none.
 */
function _ownOriginUrl(pmProjectPath) {
  let url;
  try {
    url = execFileSync('git', ['-C', pmProjectPath, 'remote', 'get-url', 'origin'], { stdio: 'pipe' })
      .toString('utf8').trim();
  } catch (err) {
    throw new FleetProvisionerError('NO_ORIGIN', `could not read this project's own origin remote: ${err.message}`);
  }
  if (!url) throw new FleetProvisionerError('NO_ORIGIN', "this project's own checkout has no origin remote");
  return url;
}

/**
 * Merge this fleet's shared config into a member's `.tangleclaw/project.json`
 * (#2937), through the existing reader/writer pair
 * (`store.projectConfig.load`/`.save`) rather than a raw `fs` write.
 *
 * Every run writes `medusaEnabled`/`medusaWake` true and points
 * `workloadNudge.coordinatorProject` at the PM: a seat without them is no
 * fleet seat. How a launch behaves is written once, for a seat this run
 * created or finished: a second run keeps the seat's settings, because it
 * cannot tell a value somebody chose from a shipped default (#4267).
 * @param {object} memberProject - The member's project row.
 * @param {object} pmProject - The PM's own project row.
 * @param {boolean} created - Whether this run created the seat, or finished one whose first run was cut off.
 * @returns {void}
 */
function _seedMemberConfig(memberProject, pmProject, created) {
  const current = store.projectConfig.load(memberProject.path);
  const currentNudge = (current.workloadNudge && typeof current.workloadNudge === 'object')
    ? current.workloadNudge : {};
  const next = {
    ...current,
    medusaEnabled: true,
    medusaWake: true,
    workloadNudge: { enabled: true, coordinatorProject: pmProject.name, ...currentNudge }
  };
  if (created) {
    // An unattended seat cannot answer a launch-mode picker or an engine's
    // folder-trust question (#3331 item 2). A launch mode or picker value the
    // repository sets itself, other than the shipped default, is kept.
    if (current.defaultLaunchMode === 'default') next.defaultLaunchMode = 'bypassPermissions';
    if (current.showLaunchModePicker === true) next.showLaunchModePicker = false;
    next.acceptFolderTrust = _folderTrustOn(pmProject.path);
  }
  store.projectConfig.save(memberProject.path, next);
}

/**
 * Whether a project's folder trust is on. Off when its config cannot be read,
 * as a launch reads it.
 * @param {string} projectPath
 * @returns {boolean}
 */
function _folderTrustOn(projectPath) {
  return store.projectConfig.load(projectPath).acceptFolderTrust === true;
}

/**
 * Name the questions a seat's launch would stop at: nobody sits at an
 * unattended seat to answer them.
 * @param {string} projectPath
 * @returns {string[]} One sentence per question; none when a launch asks nothing.
 */
function _launchQuestionWarnings(projectPath) {
  const config = store.projectConfig.load(projectPath);
  const warnings = [];
  if (config.acceptFolderTrust !== true) {
    warnings.push('folder trust is off, so a launch stops if the engine asks whether to trust the folder; the Operator can turn it on in Project Settings');
  }
  if (config.showLaunchModePicker === true) {
    warnings.push('the launch-mode picker is shown, so a launch from the dashboard asks for the mode first');
  }
  return warnings;
}

/**
 * Normalize a caller-supplied rule field to an array of non-empty strings.
 * Accepts a single string or an array of strings; anything else is a
 * BAD_REQUEST rather than a silent drop.
 * @param {*} value - `undefined`, a string, or an array of strings.
 * @param {string} fieldName - For the error message.
 * @returns {string[]}
 * @throws {FleetProvisionerError} BAD_REQUEST.
 */
function _normalizeRuleField(value, fieldName) {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((v) => typeof v === 'string' && v.trim())) {
    throw new FleetProvisionerError('BAD_REQUEST', `${fieldName} must be a string or an array of non-empty strings`);
  }
  return list;
}

/**
 * Seed one `system`-authored active startup rule on a member project, unless
 * one with identical content is already active there (idempotent on replay).
 * @param {number} memberProjectId - The member's project id.
 * @param {string} content - Rule text the caller supplied (never authored here).
 * @param {string} [createdBy] - Who the rule is recorded as authored by.
 * @returns {void}
 */
function _seedMemberRule(memberProjectId, content, createdBy = 'system') {
  const already = store.sessionRules.listActiveForProject(memberProjectId)
    .some((r) => r.content === content);
  if (already) return;
  store.sessionRules.create({
    projectId: memberProjectId,
    content,
    createdBy,
    kind: 'startup',
    owner: 'fleet-provisioner'
  });
}

/**
 * Propose a rule for a seat Admin-PM adds. The Operator activates it. A text
 * the seat has had before, in any state, is not proposed again.
 * @param {number} memberProjectId
 * @param {string} content
 * @returns {void}
 */
function _proposeMemberRule(memberProjectId, content) {
  if (store.sessionRules.list({ projectId: memberProjectId }).some((r) => r.content === content)) return;
  store.sessionRules.create({ projectId: memberProjectId, content, createdBy: 'ai', kind: 'startup', owner: 'fleet-provisioner' });
}

/**
 * The built-in floor every provisioned child gets: the Architect-ratified
 * onboarding trust rule (#2125), reused rather than reinvented (Ruling
 * A506-W2A-ARCH-R2). Deduplicated by its own tag via `hasTrustRule`, so a
 * re-run over an already-seeded child is a no-op.
 * @param {number} memberProjectId - The member's project id.
 * @returns {void}
 */
function _seedTrustRuleFloor(memberProjectId) {
  // `hasTrustRule` treats any non-stale status (including 'proposed') as
  // "present" — correct for ITS caller (don't re-propose over a pending
  // review), wrong for this one: `projects.attachProject` already calls
  // `ensureOnboardingTrustRule` on every new attach, which PROPOSES this
  // same rule ('ai'-authored, status 'proposed') unconditionally. Checking
  // `hasTrustRule` directly here would read that unrelated proposal as
  // "already seeded" and never activate anything. This module wants an
  // ACTIVE floor on a freshly-provisioned child, so it checks active rows
  // specifically — the dedup condition matches `_seedMemberRule`'s own.
  const active = store.sessionRules.listActiveForProject(memberProjectId);
  if (!onboardingRules.hasTrustRule(active).present) {
    const payload = onboardingRules.buildSeedPayload(memberProjectId, { createdBy: 'system' });
    store.sessionRules.create(payload);
  }
  _rejectDuplicateProposedTrustRule(memberProjectId);
}

/**
 * Reject the 'proposed' onboarding trust rule `attachProject`'s own
 * `ensureOnboardingTrustRule` unconditionally seeds on every new attach, now
 * that {@link _seedTrustRuleFloor} (above) has confirmed an active copy is in
 * force — leaving both would seed every fleet-provisioned member with two
 * rows carrying the identical rule (#3322). `setStatus` only allows
 * `proposed -> rejected` (never a straight delete), which is the correct
 * record here: it was reviewed and found redundant, not erased.
 * @param {number} memberProjectId - The member's project id.
 * @returns {void}
 */
function _rejectDuplicateProposedTrustRule(memberProjectId) {
  const proposed = store.sessionRules.list({ projectId: memberProjectId, status: 'proposed' })
    .find((r) => onboardingRules.hasTrustRule([r]).present);
  if (!proposed) return;
  store.sessionRules.setStatus(proposed.id, 'rejected', {
    changedBy: 'system',
    changeReason: 'superseded by the fleet-provisioner active trust-rule floor (#3322)'
  });
}

/**
 * The relative path of the provisioning marker {@link _writeProvisioningMarker}
 * writes and {@link _isIncompleteAttach} reads — a durable, per-OPERATION
 * record of which PM project id's own `_checkoutSeat` call produced this
 * checkout, written into the clone itself before anything else touches it.
 * @type {string}
 */
const PROVISIONING_MARKER_RELPATH = path.join('.tangleclaw', '.fleet-provisioner-marker.json');

/**
 * Write the durable ownership marker into a just-cloned checkout, before
 * `projects.attachProject` runs (PRR-B R-Gate Round 2 BLOCKING on PR #3334):
 * an `origin` URL match alone proves the checkout came from the SAME shared
 * repository, never that THIS specific provisioning call (by THIS PM) is
 * the one that produced it — a different coordinator's own interrupted
 * checkout of the identical repository, or an unrelated/stale clone of it,
 * would pass an origin-only check too. The marker instead records exactly
 * which `pmProjectId` this clone belongs to, at the one moment this module
 * can be certain: right after its own `_checkoutSeat` succeeded.
 * @param {string} destPath - The just-cloned checkout's path.
 * @param {number} pmProjectId - The calling PM's own project id.
 * @returns {void}
 */
function _writeProvisioningMarker(destPath, pmProjectId) {
  const markerPath = path.join(destPath, PROVISIONING_MARKER_RELPATH);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({ pmProjectId, createdAt: new Date().toISOString() }) + '\n');
}

/**
 * Read back {@link _writeProvisioningMarker}'s marker, or `null` if absent,
 * unreadable, or malformed — every caller treats `null` as "no proof",
 * never as "trust it anyway".
 * @param {string} existingPath - The existing project's path.
 * @returns {{pmProjectId: number, createdAt: string}|null}
 */
function _readProvisioningMarker(existingPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(existingPath, PROVISIONING_MARKER_RELPATH), 'utf8'));
    return (parsed && Number.isInteger(parsed.pmProjectId)) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Remove the provisioning marker once the WHOLE operation it was standing
 * in for — reconcile/attach AND every seeding step after it — has actually
 * finished (PRR-B R-Gate Round 3 WARNING on PR #3334): removing it any
 * earlier (e.g. right after `project.json` is written, before config/trust-
 * rule/rule seeding runs) loses the only evidence a retry needs if THAT
 * later step is what gets interrupted instead, and `project.json` existing
 * by then means {@link _isIncompleteAttach} could no longer recognize it —
 * stranding an unbound member retries can neither resume nor reuse. Safe to
 * call even when nothing was ever written this way.
 * @param {string} existingPath - The project's path.
 * @returns {void}
 */
function _removeProvisioningMarker(existingPath) {
  try {
    fs.unlinkSync(path.join(existingPath, PROVISIONING_MARKER_RELPATH));
  } catch {
    // Already gone, or never written this way — nothing to clean up.
  }
}

/**
 * Whether `existing` is this module's OWN half-finished artifact from an
 * earlier `_provisionOne` call interrupted ANYWHERE between `_checkoutSeat`
 * succeeding and the whole operation's own marker removal at the end (#3322;
 * widened per PRR-B R-Gate Round 3 WARNING from "before `project.json` is
 * written" to "before every seeding step after it too" — a crash during
 * config/trust-rule/rule seeding, with `project.json` already written by a
 * PRIOR retry's {@link _finishInterruptedAttach}, must still be recognized
 * as resumable). Never true for a genuinely unrelated pre-existing project
 * of the same name: shape alone (a `.git` directory) is not durable proof of
 * ownership, and neither, on its own, is an `origin` remote match — that
 * proves the checkout came from the SAME shared repository, not that THIS
 * PM's own call produced it; multiple fleets on the same host can clone the
 * identical upstream repo under different coordinators (PRR-B R-Gate Rounds
 * 1 and 2 BLOCKING). The mandatory proof is BOTH: the `origin` match
 * (defense against a forged or copied marker landing on an unrelated
 * checkout) AND {@link _readProvisioningMarker} naming THIS exact
 * `pmProjectId` (defense against a same-origin checkout this PM never
 * cloned) — the marker's presence IS the signal, not `project.json`'s
 * absence, which is why this no longer checks `project.json` at all: it is
 * exactly as likely to already exist (a retry resuming mid-seeding) as not
 * (a retry resuming right after the clone), and either way the marker
 * surviving is what proves there is still unfinished work of THIS PM's own.
 * @param {object} existing - The existing project row.
 * @param {string} originUrl - This PM's own origin remote URL
 *   ({@link _ownOriginUrl}), the exact value a genuine interrupted attach of
 *   THIS fleet would have been cloned from.
 * @param {number} pmProjectId - The calling PM's own project id.
 * @param {string} [worktreeOf] - The source checkout, when the seats are worktrees of it: sharing its
 *   repository is then the proof the `origin` match is for a clone, and it needs no remote.
 * @returns {boolean}
 */
function _isIncompleteAttach(existing, originUrl, pmProjectId, worktreeOf) {
  if (!fs.existsSync(path.join(existing.path, '.git'))) return false;
  const read = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString('utf8').trim();
  const commonDir = (cwd) => fs.realpathSync(path.resolve(cwd, read(cwd, 'rev-parse', '--git-common-dir')));
  try {
    const sameSource = worktreeOf
      ? commonDir(existing.path) === commonDir(worktreeOf)
      : read(existing.path, 'remote', 'get-url', 'origin') === originUrl;
    if (!sameSource) return false;
  } catch {
    return false;
  }
  const marker = _readProvisioningMarker(existing.path);
  return marker !== null && marker.pmProjectId === pmProjectId;
}

/**
 * Finish an attach {@link _isIncompleteAttach} found interrupted: write the
 * missing `.tangleclaw/project.json`, carrying over the engine SQLite already
 * recorded (set at `store.projects.create()` time, before the point this
 * module's own call into `projects.attachProject` was cut off) — so the
 * config/trust-rule seeding that runs right after has a real file to merge
 * onto instead of silently re-reading `DEFAULT_PROJECT_CONFIG` every retry.
 * Idempotent — a retry that resumes here a second time (because THIS step
 * completed before but a later seeding step was what actually got
 * interrupted) just re-applies the same engine, which is already correct.
 * Does NOT touch the provisioning marker: {@link _removeProvisioningMarker}
 * is the caller's job, once every step after this one has also finished.
 * @param {object} existing - The existing, incompletely-attached project row.
 * @returns {void}
 */
function _finishInterruptedAttach(existing) {
  const config = store.projectConfig.load(existing.path);
  config.engine = existing.engineId;
  store.projectConfig.save(existing.path, config);
}

/**
 * The exact `<Prefix>-Shared` group name a fleet's provisioning preflight
 * looks for (#3595 binding invariant 4) — never any other group the
 * coordinator happens to belong to.
 * @param {string} prefix - The fleet's own prefix ({@link derivePrefix}).
 * @returns {string}
 */
function _sharedGroupName(prefix) {
  return `${prefix}-Shared`;
}

/** The longest `sharedGroup` a request may name, and how many of the coordinator's groups a refusal lists. */
const MAX_GROUP_REFERENCE = 200;
const MAX_LISTED_GROUPS = 20;

/**
 * The coordinator's own groups as a refusal lists them. Never another group:
 * a name the coordinator is not in must read the same as one that is not there.
 * @param {{id: string, name: string}[]} groups
 * @returns {string} `"Name" (id), …`
 */
function _listGroups(groups) {
  const listed = groups.slice(0, MAX_LISTED_GROUPS).map((g) => `"${g.name}" (${g.id})`).join(', ');
  return groups.length > MAX_LISTED_GROUPS ? `${listed} and ${groups.length - MAX_LISTED_GROUPS} more` : listed;
}

/**
 * The one group new seats join: the one the caller named, else
 * `<Prefix>-Shared`. Looked for only among the groups the coordinator already
 * belongs to, and never chosen for the caller, also when there is only one
 * (#4363). Read only: it grants no membership and creates nothing.
 * @param {object} pmProject - The calling PM's own project row.
 * @param {string} prefix - The PM's fleet prefix.
 * @param {string} [wanted] - A group's exact name or id.
 * @returns {{id: string, name: string}} The group.
 * @throws {FleetProvisionerError} SHARED_GROUP_UNRESOLVED when it is missing or ambiguous, BAD_REQUEST for a
 *   `wanted` that is no text.
 */
function _resolveSharedGroup(pmProject, prefix, wanted) {
  if (wanted !== undefined && (typeof wanted !== 'string' || !wanted.trim() || wanted.length > MAX_GROUP_REFERENCE)) {
    _bad(`sharedGroup must be a group's name or id, at most ${MAX_GROUP_REFERENCE} characters`);
  }
  const own = store.projectGroups.getByProject(pmProject.id);
  const byName = wanted === undefined ? _sharedGroupName(prefix) : wanted;
  const matches = own.filter((g) => g.name === byName || g.id === wanted);
  if (matches.length === 1) return matches[0];
  let message;
  if (matches.length > 1) {
    message = `"${byName}" stands for more than one group, so none can be picked: name one by its id with --shared-group `
      + `(${_listGroups(matches)}); only the Operator can rename or delete one`;
  } else {
    message = wanted === undefined
      ? `the coordinator is not a member of a group named "${byName}"; only the Operator can create that group and add the coordinator to it`
      : `the coordinator is not a member of a group with the name or id "${wanted}"`;
    message += own.length
      ? `. The groups it is in, to name one with --shared-group: ${_listGroups(own)}`
      : '. It is in no group at all';
  }
  throw new FleetProvisionerError('SHARED_GROUP_UNRESOLVED', message);
}

/**
 * Refuse when the coordinator has left the group its seats are to join. Asked
 * by id, so a group that was renamed since it was looked up is still the one
 * meant, and another that took its name is not.
 * @param {object} pmProject - The calling PM's own project row.
 * @param {{id: string, name: string}} sharedGroup - From {@link _resolveSharedGroup}.
 * @returns {void}
 * @throws {FleetProvisionerError} SHARED_GROUP_UNRESOLVED.
 */
function _assertStillInGroup(pmProject, sharedGroup) {
  if (store.projectGroups.getByProject(pmProject.id).some((g) => g.id === sharedGroup.id)) return;
  throw new FleetProvisionerError('SHARED_GROUP_UNRESOLVED',
    `the coordinator is no longer a member of the group "${sharedGroup.name}" (${sharedGroup.id}); only the Operator can add it again`);
}

/**
 * Bind a freshly-provisioned (or freshly-resumed) member's initial
 * `control_assignments` governance, THEN add it to the coordinator's own
 * shared group, from {@link _resolveSharedGroup} (#3595, Arc Gate 0 Co-Sign `A-V6812-G0-LA-R1`).
 * The ONE narrow case the module doc comment's rulings describe — see
 * {@link controlState.createForSelfProvisionedSibling}'s own doc comment for
 * every precondition that function independently enforces.
 *
 * Order matters (PRR-A/PRR-B/Arc Round 2 finding M2): the group is
 * preflighted (read-only) but not JOINED until after the control bind
 * actually succeeds. Binding real governance first, group access second,
 * means a control-bind refusal — the one failure this function expects —
 * never leaves a member with real group access and nothing backing it.
 *
 * Fails CLOSED on either half, never partially: a group preflight miss
 * refuses before any `control_assignments` row is even attempted, and
 * `createForSelfProvisionedSibling`'s own `ControlError` (e.g. the target
 * already has assignment history) is re-thrown as a `FleetProvisionerError`
 * the caller already knows how to report cleanly — never silently
 * swallowed, never read as "bound anyway", and never followed by a group
 * join it did not earn. The caller ({@link _provisionOne}) does not remove
 * the provisioning marker until THIS function returns successfully, so a
 * failure here leaves the member safely resumable by the same coordinator
 * on retry (binding invariant 6): `addMember` is idempotent, and the
 * control bind's own deterministic idempotency key means a retry either
 * replays its prior success or genuinely retries the one thing that
 * actually failed.
 * @param {object} pmProject - The calling PM's own project row.
 * @param {{id: string, name: string}} sharedGroup - The group it joins.
 * @param {number} memberProjectId - The member being provisioned.
 * @param {{assertStill: () => void}|null} [admin] - Set when Admin-PM adds the seat: the assignment is then opened
 *   in its name, with the authority the coordinator's own seats get.
 * @returns {void}
 * @throws {FleetProvisionerError} SHARED_GROUP_UNRESOLVED, or CONTROL_BIND_FAILED
 *   wrapping whatever `controlState.createForSelfProvisionedSibling` refused.
 */
function _bindGroupAndControl(pmProject, sharedGroup, memberProjectId, admin = null) {
  // Its checkout can take minutes, and what Admin-PM may do can end in that time.
  if (admin) admin.assertStill();

  // Asked again here, because making the seat took a clone and the coordinator
  // can leave the group in that time. Read only, no membership is granted yet:
  // granting it before the control bind can succeed would leave a member with
  // real group access and zero governance behind it if the bind then failed.
  // The group is joined only after the bind below actually succeeds.
  _assertStillInGroup(pmProject, sharedGroup);

  try {
    // A seat that was cut off between its assignment and its group has the
    // first already, possibly from the other caller: then only the group is left.
    if (!controlState.isFirstSeatAssignment(store.control.getOpenForProject(memberProjectId), pmProject.id)) {
      if (admin) {
        controlState.createForMasterFleetProvisionedAssignment({
          targetProjectId: memberProjectId, authority: controlState.seatAuthority(pmProject.id, memberProjectId)
        });
      } else {
        controlState.createForSelfProvisionedSibling(
          { coordinatorProjectId: pmProject.id, targetProjectId: memberProjectId },
          { principal: controlState.projectPrincipal(pmProject.id), operatorProof: null, launchId: null }
        );
      }
    }
  } catch (err) {
    if (err instanceof controlState.ControlError) {
      throw new FleetProvisionerError('CONTROL_BIND_FAILED', err.message);
    }
    throw err;
  }
  // Only now, with real governance already bound, does the member actually
  // join the group — `addMember` is idempotent, so a retry that reaches
  // here again (e.g. after an earlier attempt's marker-discharge step
  // failed) safely re-joins rather than erroring.
  store.projectGroups.addMember(sharedGroup.id, memberProjectId);
}

/** The seats being made at this moment, by lower-cased name. */
const _inTheMaking = new Set();

/**
 * Refuse a seat another request is making right now.
 * @param {string} name
 * @returns {void}
 * @throws {FleetProvisionerError} NAME_COLLISION.
 */
function _assertNotInTheMaking(name) {
  if (_inTheMaking.has(name.toLowerCase())) {
    throw new FleetProvisionerError('NAME_COLLISION', `another request is making "${name}" right now`);
  }
}

/**
 * Make one seat while no other request can make the same one: making it waits
 * for git, and a second request would otherwise take the half-made seat for an
 * interrupted one and finish it alongside (#4364).
 * @param {string} name
 * @param {() => Promise<T>} make
 * @returns {Promise<T>}
 * @throws {FleetProvisionerError} NAME_COLLISION, or what `make` throws.
 * @template T
 */
async function _asTheOnlyOne(name, make) {
  _assertNotInTheMaking(name);
  _inTheMaking.add(name.toLowerCase());
  try {
    return await make();
  } finally {
    _inTheMaking.delete(name.toLowerCase());
  }
}

/**
 * Provision one fleet member: reuse it if it is already a bound sibling,
 * otherwise clone it from the PM's own origin and register it. Seeds the
 * trust-rule floor plus any team-wide and per-member rule content either way
 * (Ruling A506-W2A-ARCH-R2), then — only for a genuinely fresh provisioning,
 * never an ordinary already-bound reuse — adds the member to the
 * coordinator's shared group and binds its initial control assignment
 * (#3595, {@link _bindGroupAndControl}).
 * @param {object} opts
 * @param {object} opts.pmProject - The calling PM's own project row.
 * @param {string} opts.prefix - The PM's fleet prefix.
 * @param {{id: string, name: string}} opts.sharedGroup - The group a fresh seat joins.
 * @param {{assertStill: () => void}|null} [opts.admin] - Set when Admin-PM adds the seat for the coordinator: a seat
 *   that is finished is refused instead of written again, and the rules given are only proposed.
 * @param {{mode: string, path: string, originUrl: (string|null), head?: (string|null)}} opts.source - The PM's
 *   own checkout, from {@link _readSeatSource} or {@link _ownOriginUrl}.
 * @param {string[]} opts.commonRules - Team-wide rule content, every member gets each one.
 * @param {{name: string, engine?: string, rules?: (string|string[])}} opts.member - One
 *   fleet member to provision. `rules`/`roleOverlay` (both accepted, merged)
 *   is this member's own rule content, in addition to `commonRules`.
 *
 * A seat this run creates gets the folder trust of the coordinator's own
 * project, off when that cannot be read. A seat that already exists keeps the
 * settings it has.
 * @returns {Promise<{name: string, projectId: number, created: boolean, warnings: string[]}>}
 * @throws {FleetProvisionerError} OUT_OF_NAMESPACE, NAME_COLLISION, BAD_REQUEST,
 *   SHARED_GROUP_UNRESOLVED, CONTROL_BIND_FAILED, or whatever
 *   `projects.attachProject` reports as its first error.
 */
async function _provisionOne({ pmProject, prefix, sharedGroup, source, commonRules, member, admin = null }) {
  const name = member.name;
  if (!isInFleetNamespace(name, prefix)) {
    throw new FleetProvisionerError('OUT_OF_NAMESPACE',
      `"${name}" is outside the "${prefix}-*" fleet namespace`);
  }
  const memberRules = [
    ..._normalizeRuleField(member.rules, 'member.rules'),
    ..._normalizeRuleField(member.roleOverlay, 'member.roleOverlay')
  ];

  const seedRule = admin ? _proposeMemberRule : _seedMemberRule;

  const existing = store.projects.getByNameCaseInsensitive(name);
  if (existing) {
    const incompleteAttach = _isIncompleteAttach(existing, source.originUrl, pmProject.id,
      source.mode === 'worktree' ? source.path : undefined);
    if (!incompleteAttach && (admin || !_mayReuseExisting(existing, pmProject.id))) {
      throw new FleetProvisionerError('NAME_COLLISION',
        admin ? `a project named "${existing.name}" already exists` : `"${name}" already exists and is not already bound to this Fleet Coordinator`);
    }
    if (incompleteAttach) _finishInterruptedAttach(existing);
    _seedMemberConfig(existing, pmProject, incompleteAttach);
    _seedTrustRuleFloor(existing.id);
    for (const content of [...commonRules, ...memberRules]) seedRule(existing.id, content);
    // #3595: a genuinely fresh provisioning interrupted before this module
    // ever bound anything — bind it now. An ORDINARY already-bound reuse
    // (incompleteAttach false) already has its control assignment from a
    // prior call and must never go through this again.
    if (incompleteAttach) _bindGroupAndControl(pmProject, sharedGroup, existing.id, admin);
    // Only now — every step this operation owns has actually finished,
    // including the #3595 bind above when this was a fresh provisioning —
    // is the marker's job done (PRR-B R-Gate Round 3 WARNING). Unconditional
    // and safe even on the ordinary already-bound-reuse path, which never
    // wrote one.
    _removeProvisioningMarker(existing.path);
    return { name, projectId: existing.id, created: false, warnings: _launchQuestionWarnings(existing.path) };
  }

  const config = store.config.load();
  const projectsDir = projects.resolveProjectsDir(config.projectsDir);
  if (!_resolvesInsideProjectsDir(name, projectsDir)) {
    throw new FleetProvisionerError('OUT_OF_NAMESPACE',
      `"${name}" does not resolve to a direct child of the projects directory`);
  }
  const destPath = path.join(projectsDir, name);
  await _checkoutSeat(source, destPath);
  // Written immediately after a successful clone, before attachProject runs
  // — the earliest point this module can durably record whose provisioning
  // call this checkout belongs to, so a later retry's _isIncompleteAttach
  // check has real per-operation evidence rather than origin-match alone.
  _writeProvisioningMarker(destPath, pmProject.id);

  // #3322: pass the member's engine straight into `attachProject` (its own
  // `options.engine`, supported since #3289) rather than cloning with no
  // engine and patching SQLite's `engine_id` afterward — that left
  // `.tangleclaw/project.json` (written by `attachProject` itself, using
  // whatever engine IT resolved) permanently disagreeing with SQLite for
  // every provisioned member, since nothing ever went back to fix the file.
  const attached = await projects.attachProject(name, { engine: member.engine, acceptFolderTrust: _folderTrustOn(pmProject.path) });
  if (!attached.project) {
    throw new FleetProvisionerError('ATTACH_FAILED', attached.errors[0] || `could not attach "${name}"`);
  }
  _seedMemberConfig(attached.project, pmProject, true);
  _seedTrustRuleFloor(attached.project.id);
  for (const content of [...commonRules, ...memberRules]) seedRule(attached.project.id, content);
  // #3595: a brand-new member always needs its first group membership and
  // control assignment — there is no prior bind for it to already have.
  _bindGroupAndControl(pmProject, sharedGroup, attached.project.id, admin);
  // The marker written above has now done its job for the whole operation,
  // not just the attach step (PRR-B R-Gate Round 3 WARNING) — this was the
  // one successful path that used to leave it behind forever.
  _removeProvisioningMarker(attached.project.path);
  return {
    name, projectId: attached.project.id, created: true,
    warnings: [...attached.errors, ..._launchQuestionWarnings(attached.project.path)]
  };
}

/**
 * Provision a Fleet Coordinator's `<Prefix>-*` sibling fleet (#2937).
 *
 * The coordinator's shared group ({@link _resolveSharedGroup}) is looked up
 * once before the first member. Without it the whole call is refused and
 * nothing is created or changed, also when every member named is already bound
 * (#4266). Everything the coordinator must still be is asked again before each
 * seat ({@link _assertDelegate}).
 * @param {number} callerProjectId - The verified caller project id.
 * @param {{name: string, engine?: string, rules?: (string|string[]), roleOverlay?: (string|string[])}[]} members -
 *   Up to 8 fleet members (the fixed role roster: `Arc`, `PRR-A`, `PRR-B`,
 *   `INT`, `Obsr`, `Lane-A`..`Lane-D` — the caller names which; this module
 *   does not assume all 8 are always requested in one call).
 * @param {object} [options]
 * @param {(string|string[])} [options.commonRules] - Team-wide rule content
 *   every member gets, in addition to its own.
 * @param {(string|string[])} [options.teamCommonCore] - Alias of `commonRules`
 *   (both accepted, merged) — the name the issue's acceptance criteria used.
 * @param {string} [options.sharedGroup] - The exact name or id of the group new seats join, one the coordinator
 *   is in; default `<Prefix>-Shared`. A seat that is already bound keeps its groups.
 * @returns {Promise<{sharedGroup: {id: string, name: string}, provisioned: {name: string, projectId: number, created: boolean, warnings: string[]}[],
 *   pendingControlBinds: object[]}>} A member's `warnings` are facts about a
 *   seat that stands. `pendingControlBinds` is always `[]` as
 *   of #3595 — every member in `provisioned` already has its
 *   `control_assignments` row bound by the time this returns, or the whole
 *   call threw instead of reporting it as provisioned with nothing bound
 *   (see module doc and {@link _bindGroupAndControl}). Kept in the return
 *   shape, always empty, only so `lib/tc-verbs.js`'s unconditional
 *   `data.pendingControlBinds.length` read does not break.
 * @throws {FleetProvisionerError} When it stops after a seat was made, the message names the seats that stand.
 */
async function provisionFleet(callerProjectId, members, options = {}) {
  _onlyKeys(options, PROVISION_KEYS, 'the request');
  if (!Array.isArray(members) || members.length === 0) {
    throw new FleetProvisionerError('BAD_REQUEST', 'members must be a non-empty array');
  }
  if (members.length > 8) {
    throw new FleetProvisionerError('BAD_REQUEST', 'at most 8 members per call');
  }
  const commonRules = [
    ..._normalizeRuleField(options.commonRules, 'commonRules'),
    ..._normalizeRuleField(options.teamCommonCore, 'teamCommonCore')
  ];
  const { project: pmProject, prefix } = verifyCoordinatorAuthority(callerProjectId);
  _assertDelegate(callerProjectId, 'fleet-provision');
  const source = { mode: 'clone', path: pmProject.path, originUrl: _ownOriginUrl(pmProject.path) };
  const sharedGroup = _resolveSharedGroup(pmProject, prefix, options.sharedGroup);

  const provisioned = [];
  for (const member of members) {
    try {
      if (!member || typeof member.name !== 'string' || !member.name) {
        throw new FleetProvisionerError('BAD_REQUEST', 'every member needs a name');
      }
      if (provisioned.length) _assertDelegate(callerProjectId, 'fleet-provision');
      // Sequential, not `Promise.all` — members commonly share the same
      // `projectsDir` and clone from the same origin; serializing keeps two
      // concurrent `git clone` processes from racing over disk I/O for no
      // benefit (a handful of small repos, not a hot path).
      // eslint-disable-next-line no-await-in-loop
      provisioned.push(await _asTheOnlyOne(member.name, () => _provisionOne({ pmProject, prefix, sharedGroup, source, commonRules, member })));
    } catch (err) {
      if (err instanceof FleetProvisionerError && provisioned.length) {
        err.message += `. Done before that: ${provisioned.map((seat) => seat.name).join(', ')}`;
      }
      throw err;
    }
  }

  return {
    sharedGroup: { id: sharedGroup.id, name: sharedGroup.name },
    provisioned,
    // #3595: always empty now — see this field's own doc comment above and
    // `_bindGroupAndControl`. Every entry in `provisioned` already has its
    // control assignment bound; a bind that failed instead threw, so there
    // is never a provisioned-but-still-pending member to list here.
    pendingControlBinds: []
  };
}

/** The roles the dashboard's own wizard offers: their seats are lettered (`-a`), a custom role's numbered (`-1`). */
const PRESET_ROLES = Object.freeze(['Architect', 'Builder', 'PRR', 'Integrator', 'Observer']);
/** How a seat's folder is made. `empty` is an ordinary new project; the other two are opt-in. */
const PROVISION_MODES = Object.freeze(['empty', 'clone', 'worktree']);
/** How the Operator's new seats join shared groups. */
const GROUP_MODES = Object.freeze(['inherit', 'dedicated', 'none']);
/** Seats one request may create: the Operator's, and a coordinator's (the cap `provisionFleet` already holds). */
const MAX_SEATS = Object.freeze({ operator: 16, project: 8, master: 8 });
const MAX_SEATS_PER_ROLE = 9;
const MAX_ROLE_NAME = 32;
const MAX_DESCRIPTION = 2000;
const MAX_OVERLAY = 20000;
const REQUEST_KEYS = Object.freeze(['sourceProjectId', 'fleetName', 'engine', 'roles', 'seatNames', 'provision', 'groupMode', 'keepSourceGroups', 'sharedGroup']);
const PROVISION_KEYS = Object.freeze(['commonRules', 'teamCommonCore', 'sharedGroup']);
const ROLE_KEYS = Object.freeze(['role', 'count', 'engine', 'description', 'roleOverlay']);

/**
 * Refuse a request as malformed.
 * @param {string} message
 * @throws {FleetProvisionerError} BAD_REQUEST, always.
 */
function _bad(message) {
  throw new FleetProvisionerError('BAD_REQUEST', message);
}

/**
 * Refuse any key an object is not documented to take, so a misspelt option is
 * an error and never silently ignored.
 * @param {*} value
 * @param {readonly string[]} allowed
 * @param {string} what
 * @returns {void}
 * @throws {FleetProvisionerError} BAD_REQUEST.
 */
function _onlyKeys(value, allowed, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) _bad(`${what} must be an object`);
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length) _bad(`${what} does not take: ${unknown.join(', ')}`);
}

/**
 * The startup rule a role's seats are seeded with, from the short description
 * the caller gave. The text matches what the dashboard's wizard writes.
 * @param {string} fleetName
 * @param {string} role
 * @param {string} description
 * @returns {string}
 */
function _roleOverlayRule(fleetName, role, description) {
  return `ROLE OVERLAY — ${role} (fleet ${fleetName})\n\n${description}\n\n`
    + 'A starting point written at Convert to Fleet: the Fleet Coordinator or the Operator may refine or extend it.';
}

/**
 * Work out every seat a request asks for, in order, touching nothing. Names
 * are the wizard's: `<Fleet>-<Role>` for one seat, a letter per seat for
 * several of a preset role, a number per seat for a custom one; `seatNames`
 * replaces a default name with the caller's own.
 * @param {{fleetName: string, engine: string, roles: object[], seatNames?: Object<string, string>}} request
 * @returns {{role: string, name: string, engine: string, rules: string[]}[]}
 * @throws {FleetProvisionerError} BAD_REQUEST, or OUT_OF_NAMESPACE for a name outside `<Fleet>-*`.
 */
function planFleetSeats({ fleetName, engine, roles, seatNames }) {
  if (!Array.isArray(roles) || roles.length === 0) _bad('roles must be a non-empty array');
  const overrides = seatNames === undefined ? {} : seatNames;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) _bad('seatNames must be an object of default name to chosen name');
  const seats = [];
  const roleNames = new Set();
  roles.forEach((row, index) => {
    _onlyKeys(row, ROLE_KEYS, `roles[${index}]`);
    const role = typeof row.role === 'string' ? row.role.trim() : '';
    if (!FLEET_MEMBER_NAME_RE.test(role) || role.length > MAX_ROLE_NAME) {
      _bad(`roles[${index}].role must be 1-${MAX_ROLE_NAME} letters, digits, dashes or underscores`);
    }
    if (roleNames.has(role.toLowerCase())) _bad(`role "${role}" is listed more than once`);
    roleNames.add(role.toLowerCase());
    const count = row.count === undefined ? 1 : row.count;
    if (!Number.isInteger(count) || count < 1 || count > MAX_SEATS_PER_ROLE) _bad(`role "${role}" count must be 1-${MAX_SEATS_PER_ROLE}`);
    if (row.engine !== undefined && (typeof row.engine !== 'string' || !row.engine)) _bad(`role "${role}" engine must be an engine id`);
    const description = row.description === undefined ? '' : row.description;
    if (typeof description !== 'string' || description.length > MAX_DESCRIPTION) _bad(`role "${role}" description must be text of at most ${MAX_DESCRIPTION} characters`);
    const rules = _normalizeRuleField(row.roleOverlay, `role "${role}" roleOverlay`);
    if (rules.some((text) => text.length > MAX_OVERLAY)) _bad(`role "${role}" roleOverlay must be at most ${MAX_OVERLAY} characters`);
    if (description.trim()) rules.unshift(_roleOverlayRule(fleetName, role, description.trim()));
    const preset = PRESET_ROLES.includes(role);
    for (let i = 0; i < count; i++) {
      const suffix = count === 1 ? '' : `-${preset ? String.fromCharCode(97 + i) : i + 1}`;
      seats.push({ role, name: `${fleetName}-${role}${suffix}`, engine: row.engine || engine, rules });
    }
  });
  const defaults = new Set(seats.map((seat) => seat.name));
  const unknown = Object.keys(overrides).filter((key) => !defaults.has(key));
  if (unknown.length) _bad(`seatNames names no seat in this request: ${unknown.join(', ')}`);
  const taken = new Set();
  for (const seat of seats) {
    if (Object.hasOwn(overrides, seat.name)) {
      const chosen = overrides[seat.name];
      if (typeof chosen !== 'string' || !chosen.trim()) _bad(`the name chosen for "${seat.name}" must be text`);
      seat.name = chosen.trim();
    }
    const check = projects.validateName(seat.name);
    if (!check.valid) _bad(`"${seat.name}": ${check.error}`);
    if (!seat.name.startsWith(`${fleetName}-`) || seat.name.length === fleetName.length + 1) {
      throw new FleetProvisionerError('OUT_OF_NAMESPACE', `"${seat.name}" is outside the "${fleetName}-*" fleet namespace`);
    }
    if (taken.has(seat.name.toLowerCase())) _bad(`two seats would be named "${seat.name}"`);
    taken.add(seat.name.toLowerCase());
  }
  return seats;
}

/**
 * Settle who is asking and for which fleet. A coordinator's source and fleet
 * are its own: the request may repeat them, never choose others.
 * @param {object} request
 * @param {{kind: string, projectId?: number}} caller
 * @returns {{source: object, fleetName: string}}
 * @throws {FleetProvisionerError}
 */
function _resolveConvertTarget(request, caller) {
  const { sourceProjectId, fleetName } = request;
  if (caller.kind === 'project') {
    _assertDelegate(caller.projectId, 'fleet-convert');
    const { project, prefix } = verifyCoordinatorAuthority(caller.projectId);
    if (sourceProjectId !== undefined && sourceProjectId !== project.id) {
      throw new FleetProvisionerError('SOURCE_NOT_OWN', 'a Fleet Coordinator can only add seats from its own project');
    }
    if (fleetName !== undefined && fleetName !== prefix) {
      throw new FleetProvisionerError('OUT_OF_NAMESPACE', `this Fleet Coordinator's fleet is "${prefix}"`);
    }
    return { source: project, fleetName: prefix };
  }
  if (!Number.isSafeInteger(sourceProjectId)) _bad('sourceProjectId must be a project id');
  if (caller.kind === 'master') {
    _assertDelegate(sourceProjectId, 'fleet-seat-add', caller);
    const { project, prefix } = verifyCoordinatorAuthority(sourceProjectId);
    if (fleetName !== undefined && fleetName !== prefix) {
      throw new FleetProvisionerError('OUT_OF_NAMESPACE', `the fleet of "${project.name}" is "${prefix}"`);
    }
    return { source: project, fleetName: prefix };
  }
  const source = store.projects.get(sourceProjectId);
  if (!source) throw new FleetProvisionerError('NOT_FOUND', `no project with id ${sourceProjectId}`);
  const check = projects.validateName(fleetName);
  if (!check.valid || fleetName !== fleetName.trim()) _bad(`fleetName: ${check.error || 'must not start or end with a space'}`);
  return { source, fleetName };
}

/**
 * Everything a coordinator must still be, asked before its request is planned
 * and again before each seat: creating seats takes minutes, and a HOLD, a
 * revoked grant or a baton passed on in that time stops the rest.
 *
 * With `admin` the seats are Admin-PM's to add for that coordinator (#4364):
 * its own session and grant are asked for first, and the baton is only read. The ordinary
 * question passes the baton on when its holder is offline, and helping a fleet
 * whose coordinator is offline must not take the baton from it.
 * @param {number} projectId - The coordinator.
 * @param {string} surface - What is about to happen, for the control log.
 * @param {{refusal: () => (string|null)}|null} [admin] - Admin-PM's admission; `refusal` asks for its live session and its grant again.
 * @returns {void}
 * @throws {FleetProvisionerError}
 */
function _assertDelegate(projectId, surface, admin = null) {
  const withdrawn = admin ? admin.refusal() : null;
  if (withdrawn) {
    throw new FleetProvisionerError('ADMIN_GRANT_WITHDRAWN',
      `Admin-PM's session or its grant to set up projects and fleets no longer covers this call (${withdrawn})`);
  }
  verifyCoordinatorAuthority(projectId);
  verifyBatonHolder(projectId, undefined, { move: !admin });
  const refusal = controlGate.checkMutation({ surface, subject: { kind: 'target', projectId } });
  if (refusal) throw new FleetProvisionerError(refusal.code, refusal.message);
}

/**
 * The Fleet Coordinator a name belongs to instead, when one with a longer
 * prefix exists: `Alpha-Web-Builder` is a seat of `Alpha-Web-PM`, not of
 * `Alpha-PM`. Upper and lower case do not count, as they do not in the check
 * whether a name is taken.
 * @param {string} name
 * @param {string} prefix - The fleet the name is asked for.
 * @returns {object|null} That coordinator's project row.
 */
function _nearerCoordinator(name, prefix) {
  return store.projects.list().find((project) => {
    const other = derivePrefix(project.name);
    if (!other || other.length <= prefix.length || !name.toLowerCase().startsWith(`${other.toLowerCase()}-`)) return false;
    const role = store.coordinatorRoles.getActiveForProject(project.id);
    return (!!role && role.role === 'project-manager') || store.projectConfig.load(project.path).fleetCoordinator === true;
  }) || null;
}

/**
 * Create one seat for the Operator: an ordinary project, or a checkout of the
 * source attached as one, with the settings a newly created project gets.
 * @param {{name: string, engine: string}} seat
 * @param {object|null} source - From {@link _readSeatSource}; null for an empty project.
 * @param {string} projectsDir
 * @returns {Promise<{project: object, warnings: string[]}>}
 * @throws {FleetProvisionerError}
 */
async function _createOperatorSeat(seat, source, projectsDir) {
  if (!source) {
    const made = projects.createProject({ name: seat.name, engine: seat.engine });
    if (!made.project) throw new FleetProvisionerError('CREATE_FAILED', made.errors[0] || `could not create "${seat.name}"`);
    return { project: made.project, warnings: made.errors };
  }
  await _checkoutSeat(source, path.join(projectsDir, seat.name));
  const attached = await projects.attachProject(seat.name, { engine: seat.engine, acceptFolderTrust: true });
  if (!attached.project) throw new FleetProvisionerError('ATTACH_FAILED', attached.errors[0] || `could not attach "${seat.name}"`);
  const row = store.projects.get(attached.project.id);
  // A repository that tracks its own .tangleclaw/project.json brings the
  // source's settings with it. The seat's engine is the one asked for, and
  // coordinator authority is never inherited through a checkout.
  store.projectConfig.save(row.path, {
    ...store.projectConfig.load(row.path),
    engine: row.engineId, fleetCoordinator: false, medusaEnabled: true, medusaWake: true
  });
  return { project: row, warnings: attached.errors };
}

/**
 * Put the Operator's new seats in the shared groups asked for. A step that
 * fails is a named warning: the seats exist and are not undone.
 * @param {{groupMode: string, keepSourceGroups: boolean, fleetName: string, source: object, seatIds: number[]}} args
 * @returns {{groups: {id: string, name: string}[], warnings: string[]}}
 */
function _joinOperatorGroups({ groupMode, keepSourceGroups, fleetName, source, seatIds }) {
  const groups = [];
  const warnings = [];
  const join = (group, ids) => {
    try {
      for (const id of ids) store.projectGroups.addMember(group.id, id);
      groups.push({ id: group.id, name: group.name });
    } catch (err) {
      warnings.push(`joining "${group.name}": ${err.message}`);
    }
  };
  // Read before the dedicated group exists, so it is never one of them.
  const inherited = groupMode === 'inherit' || (groupMode === 'dedicated' && keepSourceGroups)
    ? store.projectGroups.getByProject(source.id) : [];
  const name = _sharedGroupName(fleetName);
  for (const group of inherited) {
    if (groupMode === 'inherit' || group.name !== name) join(group, seatIds);
  }
  if (groupMode === 'dedicated') {
    try {
      const group = store.projectGroups.list().find((g) => g.name === name)
        || store.projectGroups.create({ name, description: `Shared group for the ${fleetName} fleet` });
      join(group, [source.id, ...seatIds]);
    } catch (err) {
      warnings.push(`creating "${name}": ${err.message}`);
    }
  }
  return { groups, warnings };
}

/**
 * Turn a project into a fleet, or add seats to one (#3742).
 *
 * Everything that can be refused is refused before anything is created: the
 * caller's authority, every seat's name, engine and destination, the source
 * repository, and the groups. After that each seat is created in turn, and one
 * that fails is reported in `failed` beside the seats that were made.
 *
 * `caller` is decided by the route, never by the request. `operator` must
 * already have been proved to be a signed-in operator. `project` is a verified
 * launch, and every seat it makes goes through the Fleet Coordinator path
 * ({@link _provisionOne}): its own checkout only, governed by a control
 * assignment, in its shared group. `master` is Admin-PM under the Operator's
 * grant (#4364): it names a Fleet Coordinator as the source and gets, for that
 * fleet, what the coordinator itself would get, except that rules are only
 * proposed and a finished seat is never written to.
 * @param {object} request
 * @param {number} [request.sourceProjectId] - The project converted. Required for the Operator.
 * @param {string} [request.fleetName] - The `<Fleet>` in `<Fleet>-<Role>`. Required for the Operator.
 * @param {string} [request.engine] - Every seat's engine unless its role names one; default the source's.
 * @param {{role: string, count?: number, engine?: string, description?: string, roleOverlay?: (string|string[])}[]} request.roles
 * @param {Object<string, string>} [request.seatNames] - Default seat name to the name wanted instead.
 * @param {string} [request.provision] - One of {@link PROVISION_MODES}; default `empty`. A coordinator must name
 *   `clone` or `worktree`.
 * @param {string} [request.groupMode] - Operator only, one of {@link GROUP_MODES}; default `inherit`.
 * @param {boolean} [request.keepSourceGroups] - Operator only: with `dedicated`, also join the source's groups.
 * @param {string} [request.sharedGroup] - A coordinator's only: the exact name or id of the group its new seats
 *   join, one it is in; default `<Prefix>-Shared`.
 * @param {{kind: 'operator', actor: string}|{kind: 'project', projectId: number}|
 *   {kind: 'master', generation: number, refusal: () => (string|null)}} caller
 * @returns {Promise<{mode: ('convert'|'expand'), fleetName: string, sourceProjectId: number, provision: string,
 *   seats: {role: string, name: string, projectId: number, engine: string, created: boolean, governed: boolean, rulesSeeded: number}[],
 *   failed: {role: string, name: string, code: string, message: string}[], groups: {id: string, name: string}[], warnings: string[]}>}
 * @throws {FleetProvisionerError} When the request is refused whole; nothing was created.
 */
async function convertFleet(request, caller) {
  _onlyKeys(request, REQUEST_KEYS, 'the request');
  if (!caller || !Object.hasOwn(MAX_SEATS, caller.kind) || (caller.kind === 'master' && typeof caller.refusal !== 'function')) throw new FleetProvisionerError('CALLER_UNRESOLVED', 'no authorized caller');
  const delegated = caller.kind !== 'operator';
  const { source, fleetName } = _resolveConvertTarget(request, caller);
  const admin = caller.kind === 'master' ? { assertStill: () => _assertDelegate(source.id, 'fleet-seat-add', caller) } : null;

  const provision = request.provision === undefined ? 'empty' : request.provision;
  if (!PROVISION_MODES.includes(provision)) _bad(`provision must be one of ${PROVISION_MODES.join(', ')}`);
  if (delegated && provision === 'empty') _bad('a Fleet Coordinator\'s seats are checkouts of its own repository: provision must be clone or worktree');
  if (delegated && (request.groupMode !== undefined || request.keepSourceGroups !== undefined)) {
    _bad('groupMode and keepSourceGroups are the Operator\'s: a Fleet Coordinator\'s seats always join its shared group');
  }
  if (!delegated && request.sharedGroup !== undefined) _bad('sharedGroup is a Fleet Coordinator\'s: the Operator\'s request says groupMode');
  const groupMode = request.groupMode === undefined ? 'inherit' : request.groupMode;
  if (!GROUP_MODES.includes(groupMode)) _bad(`groupMode must be one of ${GROUP_MODES.join(', ')}`);
  if (request.keepSourceGroups !== undefined && typeof request.keepSourceGroups !== 'boolean') _bad('keepSourceGroups must be true or false');
  if (request.engine !== undefined && (typeof request.engine !== 'string' || !request.engine)) _bad('engine must be an engine id');

  const seats = planFleetSeats({ fleetName, engine: request.engine || source.engineId, roles: request.roles, seatNames: request.seatNames });
  if (seats.length > MAX_SEATS[caller.kind]) _bad(`at most ${MAX_SEATS[caller.kind]} seats per request`);
  for (const id of new Set(seats.map((seat) => seat.engine))) {
    if (!store.engines.get(id)) _bad(`engine "${id}" not found`);
  }

  const checkout = provision === 'empty' ? null : _readSeatSource(source, provision);
  const projectsDir = projects.resolveProjectsDir(store.config.load().projectsDir);
  for (const seat of seats) {
    if (!_resolvesInsideProjectsDir(seat.name, projectsDir) || (delegated && !isInFleetNamespace(seat.name, fleetName))) {
      throw new FleetProvisionerError('OUT_OF_NAMESPACE', `"${seat.name}" is not a name this fleet can use`);
    }
    const nearer = admin && _nearerCoordinator(seat.name, fleetName);
    if (nearer) {
      throw new FleetProvisionerError('OUT_OF_NAMESPACE', `"${seat.name}" is a name of the fleet of "${nearer.name}"`);
    }
    _assertNotInTheMaking(seat.name);
    const existing = store.projects.getByNameCaseInsensitive(seat.name);
    if (existing) {
      // A coordinator's own seat, finished or interrupted, is resumed; every
      // other project of that name is somebody else's. Admin-PM finishes an
      // interrupted seat, and never writes to one that is in use.
      const own = delegated && ((!admin && _mayReuseExisting(existing, source.id))
        || _isIncompleteAttach(existing, checkout.originUrl, source.id, provision === 'worktree' ? checkout.path : undefined));
      if (!own) throw new FleetProvisionerError('NAME_COLLISION', `a project named "${existing.name}" already exists`);
    } else if (fs.existsSync(path.join(projectsDir, seat.name))) {
      throw new FleetProvisionerError('DEST_DIR_EXISTS', `"${path.join(projectsDir, seat.name)}" already exists`);
    }
  }

  const planned = new Set(seats.map((seat) => seat.name.toLowerCase()));
  const members = store.projects.list().filter((p) => p.name.startsWith(`${fleetName}-`) && !planned.has(p.name.toLowerCase()));
  if (admin && members.filter((p) => !_nearerCoordinator(p.name, fleetName)).length < 2) {
    _bad(`"${fleetName}" is not a fleet yet: it has no project besides "${source.name}", and only the Operator or that project can start one`);
  }
  if (members.length + seats.length < 2) _bad(`a fleet needs 2 or more "${fleetName}-" members: add another seat, or rename the source into the fleet first`);
  const sharedGroup = delegated ? _resolveSharedGroup(source, fleetName, request.sharedGroup) : null;

  const made = [];
  const failed = [];
  const warnings = [];
  for (const seat of seats) {
    // One at a time: seats share a projects directory and a source repository.
    try {
      let projectId;
      let created = true;
      if (delegated) {
        if (admin) admin.assertStill();
        else _assertDelegate(source.id, 'fleet-convert');
        // Before the checkout, so that no seat is begun that could not join.
        _assertStillInGroup(source, sharedGroup);
        // eslint-disable-next-line no-await-in-loop
        const done = await _asTheOnlyOne(seat.name, () => _provisionOne({
          pmProject: source, prefix: fleetName, sharedGroup, source: checkout, commonRules: [], member: seat, admin
        }));
        ({ projectId, created } = done);
        warnings.push(...done.warnings.map((w) => `${seat.name}: ${w}`));
      } else {
        // eslint-disable-next-line no-await-in-loop
        const done = await _asTheOnlyOne(seat.name, () => _createOperatorSeat(seat, checkout, projectsDir));
        projectId = done.project.id;
        warnings.push(...done.warnings.map((w) => `${seat.name}: ${w}`));
        for (const content of seat.rules) _seedMemberRule(projectId, content, 'operator');
      }
      made.push({ role: seat.role, name: seat.name, projectId, engine: store.projects.get(projectId).engineId, created, governed: delegated, [admin ? 'rulesProposed' : 'rulesSeeded']: seat.rules.length });
    // prawduct:allow prawduct/broad-except -- seats already made must be reported whatever stops a later one; the failure is named in the answer
    } catch (err) {
      failed.push({ role: seat.role, name: seat.name, code: err.code || 'INTERNAL_ERROR', message: err.message });
    }
  }

  let groups = sharedGroup && made.length ? [{ id: sharedGroup.id, name: sharedGroup.name }] : [];
  if (!delegated && made.length) {
    const joined = _joinOperatorGroups({
      groupMode, keepSourceGroups: request.keepSourceGroups === true, fleetName, source, seatIds: made.map((seat) => seat.projectId)
    });
    groups = joined.groups;
    warnings.push(...joined.warnings);
  }
  const mode = members.length >= 2 ? 'expand' : 'convert';
  store.activity.log({
    projectId: source.id,
    eventType: 'fleet.converted',
    detail: {
      by: admin ? 'master' : delegated ? `project:${caller.projectId}` : caller.actor, mode, fleetName, provision,
      seats: made.map((seat) => seat.name), failed: failed.map((f) => ({ name: f.name, code: f.code }))
    }
  });
  if (admin && made.length) {
    store.activity.log({
      eventType: 'master.fleet-provisioning-mutation',
      detail: {
        action: 'fleet-seat-add', actor: 'master', authorityGeneration: caller.generation, projectId: source.id, fleetName, group: groups[0],
        seats: made.map((seat) => ({ projectId: seat.projectId, name: seat.name })), failed: failed.map((f) => ({ name: f.name, code: f.code }))
      }
    });
  }
  return { mode, fleetName, sourceProjectId: source.id, provision, seats: made, failed, groups, warnings };
}

module.exports = {
  FleetProvisionerError,
  REFUSAL_STATUS,
  refusalStatus,
  derivePrefix,
  isInFleetNamespace,
  verifyCoordinatorAuthority,
  verifyBatonHolder,
  provisionFleet,
  planFleetSeats,
  convertFleet,
  _gitFailure,
  _checkoutSeat,
  // Exported for tests only.
  _mayReuseExisting,
  _seedMemberConfig,
  _seedMemberRule,
  _isIncompleteAttach
};
