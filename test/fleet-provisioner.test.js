'use strict';

// Fleet Coordinator / Decider self-service provisioning (#2937). Every test
// runs against its own fresh store, scratch `projectsDir`, and a real local
// git "origin" repo — the same per-test-store convention
// `test/fleet-provisioning.test.js` (#2825, a different module) already
// uses for `lib/fleet-provisioner.js`'s sibling.
//
// One piece the issue's "How" section proposed is still deliberately absent
// from both the module and these tests, after verifying the real code
// rather than the issue text (see `lib/fleet-provisioner.js`'s module doc):
// authoring "TEAM COMMON CORE + ROLE OVERLAY" rule CONTENT — no such
// reusable template exists anywhere in this repo, and this module never
// invents one. Binding `control_assignments` automatically, and inheriting
// the coordinator's `<Prefix>-Shared` group, are both now built (#3595,
// Arc Gate 0 Co-Sign `A-V6812-G0-LA-R1`) and tested below.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { initRepo: _tcInitRepo, cloneRepo: _tcCloneRepo } = require('./_temp-repo');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');

let tmpDir;
let projectsDir;
let upstreamDir;
let fp;

/** A git identity for every throwaway repo this file creates. */
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'tc-test', GIT_AUTHOR_EMAIL: 'tc-test@example.invalid',
  GIT_COMMITTER_NAME: 'tc-test', GIT_COMMITTER_EMAIL: 'tc-test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', HOME: undefined
};

/**
 * A real, non-bare local git repo with one commit — plain `git clone`
 * accepts a filesystem path directly, no `file://` needed.
 * @param {string} dir - Where to create it.
 * @returns {void}
 */
function _initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  // `test/temp-repo.test.js` (#831) requires every `git init`/`clone` in
  // `test/` to go through this helper — a bare call inherits the running
  // machine's global git template dir, which TangleClaw itself rewrites
  // mid-suite.
  _tcInitRepo(dir, ['-b', 'main'], { env: GIT_ENV });
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { env: GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'seed'], { env: GIT_ENV, stdio: 'pipe' });
}

/**
 * A registered PM project backed by a real git checkout whose `origin`
 * points at the shared upstream repo every test's clones come from.
 * @param {string} name - Must end `-PM` for a valid fleet prefix.
 * @returns {object} The created project row.
 */
/**
 * @param {string} name - Must end `-PM` for a valid fleet prefix.
 * @param {object} [opts]
 * @param {boolean} [opts.skipSharedGroup] - Omit the `<Prefix>-Shared` group
 *   this coordinator would ordinarily already belong to, for the tests that
 *   specifically exercise `_bindGroupAndControl`'s own missing-group refusal.
 * @returns {object} The created project row.
 */
function makePmProject(name, { skipSharedGroup = false } = {}) {
  const dir = path.join(tmpDir, name);
  _initRepo(dir);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', upstreamDir], { env: GIT_ENV, stdio: 'pipe' });
  const project = store.projects.create({ name, path: dir });
  // #3595: `_bindGroupAndControl`'s shared-group preflight needs the
  // coordinator already a member of the exact `<Prefix>-Shared` group —
  // every real Fleet Coordinator this module provisions for has one, so
  // every test fixture gets one too, unconditionally (unless the test is
  // specifically about that precondition's own absence).
  const prefix = fp.derivePrefix(name);
  if (prefix && !skipSharedGroup) {
    const group = store.projectGroups.create({ name: `${prefix}-Shared` });
    store.projectGroups.addMember(group.id, project.id);
  }
  return project;
}

/** Make `project` a verified Fleet Coordinator: the flag on disk, the role in the DB. */
function makeCoordinator(project) {
  const config = store.projectConfig.load(project.path);
  store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
  store.coordinatorRoles.grant({
    roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
  });
}

/** An open control_assignment naming `project:<pmId>` in `lifecycle` — test fixture only, never through `lib/control-state.js`'s operator-only `create`. */
function makeBoundAssignment(projectId, pmId) {
  store.control.insertAssignment({
    assignment_id: `asg_test_${projectId}`,
    project_id: projectId,
    issue_ref: null,
    authority_json: JSON.stringify({ hold: [], stop: [], lifecycle: [`project:${pmId}`], releaseDelegations: {} }),
    bound_session_id: null,
    bound_launch_id: null,
    state: 'active',
    state_generation: 1,
    created_by_kind: 'operator'
  });
}

/**
 * Simulate exactly what a real interrupted `_provisionOne` leaves behind:
 * a real `git clone` (so `.git` is real content, not a test shortcut)
 * registered in SQLite (the one step `attachProject` completes before
 * the point this bug describes it being cut off), with no
 * `.tangleclaw/project.json` and no trust rule — because nothing after
 * `store.projects.create()` ever ran — and, unless `markerPmId` is
 * omitted, the same provisioning marker `_writeProvisioningMarker` would
 * have written right after a real `_cloneSibling` succeeded.
 * @param {string} name
 * @param {object} [opts]
 * @param {string} [opts.engine]
 * @param {string} [opts.fromUpstream] - Defaults to the shared upstream.
 * @param {number} [opts.markerPmId] - Omit to simulate no marker at all.
 */
function makeInterruptedAttach(name, { engine, fromUpstream = upstreamDir, markerPmId } = {}) {
  const destPath = path.join(projectsDir, name);
  _tcCloneRepo(fromUpstream, destPath, [], { env: GIT_ENV });
  if (markerPmId !== undefined) {
    const markerDir = path.join(destPath, '.tangleclaw');
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(path.join(markerDir, '.fleet-provisioner-marker.json'),
      JSON.stringify({ pmProjectId: markerPmId, createdAt: new Date().toISOString() }) + '\n');
  }
  return store.projects.create({ name, path: destPath, engine });
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-provisioner-'));
  projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  upstreamDir = path.join(tmpDir, 'upstream');
  _initRepo(upstreamDir);

  store._setBasePath(tmpDir);
  store.init();
  const config = store.config.load();
  config.projectsDir = projectsDir;
  store.config.save(config);

  delete require.cache[require.resolve('../lib/fleet-provisioner')];
  fp = require('../lib/fleet-provisioner');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('derivePrefix', () => {
  it('strips a trailing -PM', () => {
    assert.equal(fp.derivePrefix('Ariadne-PM'), 'Ariadne');
  });
  it('refuses a name not ending -PM', () => {
    assert.equal(fp.derivePrefix('Ariadne'), null);
    assert.equal(fp.derivePrefix('Ariadne-pm'), null); // case-sensitive
    assert.equal(fp.derivePrefix('-PM'), null); // empty prefix
  });
});

describe('isInFleetNamespace', () => {
  it('accepts <prefix>-<rest>', () => {
    assert.equal(fp.isInFleetNamespace('TC-Lane-A', 'TC'), true);
  });
  it('refuses the prefix alone, with no trailing segment', () => {
    assert.equal(fp.isInFleetNamespace('TC-', 'TC'), false);
    assert.equal(fp.isInFleetNamespace('TC', 'TC'), false);
  });
  it('refuses a different project that merely starts with the same letters', () => {
    assert.equal(fp.isInFleetNamespace('TCX-Lane-A', 'TC'), false);
  });
});

describe('verifyCoordinatorAuthority', () => {
  it('refuses an unknown project id', () => {
    assert.throws(() => fp.verifyCoordinatorAuthority(999999), { code: 'NOT_FOUND' });
  });

  it('refuses a project with fleetCoordinator not set', () => {
    const pm = makePmProject('Ariadne-PM');
    assert.throws(() => fp.verifyCoordinatorAuthority(pm.id), { code: 'NOT_FLEET_COORDINATOR' });
  });

  it('refuses fleetCoordinator:true with no active project-manager role', () => {
    const pm = makePmProject('Ariadne-PM');
    const config = store.projectConfig.load(pm.path);
    store.projectConfig.save(pm.path, { ...config, fleetCoordinator: true });
    assert.throws(() => fp.verifyCoordinatorAuthority(pm.id), { code: 'NO_COORDINATOR_ROLE' });
  });

  it('refuses a coordinator-ready project whose name does not end -PM', () => {
    const pm = makePmProject('Ariadne-PM');
    store.projects.update(pm.id, { name: 'Ariadne-Coordinator' });
    const moved = { ...pm, name: 'Ariadne-Coordinator' };
    makeCoordinator(moved);
    assert.throws(() => fp.verifyCoordinatorAuthority(pm.id), { code: 'BAD_PM_NAME' });
  });

  it('succeeds for a real Fleet Coordinator and derives its prefix', () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const result = fp.verifyCoordinatorAuthority(pm.id);
    assert.equal(result.prefix, 'Ariadne');
    assert.equal(result.project.id, pm.id);
  });
});

describe('provisionFleet', () => {
  it('refuses a non-coordinator caller before touching the filesystem', async () => {
    const pm = makePmProject('Ariadne-PM');
    await assert.rejects(
      fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]),
      { code: 'NOT_FLEET_COORDINATOR' }
    );
    assert.equal(fs.existsSync(path.join(projectsDir, 'Ariadne-Arc')), false);
  });

  it('refuses an empty or oversized members array', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    await assert.rejects(fp.provisionFleet(pm.id, []), { code: 'BAD_REQUEST' });
    await assert.rejects(fp.provisionFleet(pm.id, 'nope'), { code: 'BAD_REQUEST' });
    const nine = Array.from({ length: 9 }, (_, i) => ({ name: `Ariadne-M${i}` }));
    await assert.rejects(fp.provisionFleet(pm.id, nine), { code: 'BAD_REQUEST' });
  });

  it('refuses a member name outside the <prefix>-* namespace', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Zig-Arc' }]), { code: 'OUT_OF_NAMESPACE' });
  });

  it('refuses a path-traversal name before any clone — zero directories created (PRR-A R-Gate HOLD d02ed20a)', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const before = fs.readdirSync(projectsDir);
    for (const bad of [
      'Ariadne-../../../tmp/outside',
      'Ariadne-..',
      'Ariadne-a/b',
      'Ariadne-a\\b',
      'Ariadne- space',
      'Ariadne-.hidden'
    ]) {
      await assert.rejects(fp.provisionFleet(pm.id, [{ name: bad }]), { code: 'OUT_OF_NAMESPACE' }, bad);
    }
    assert.deepEqual(fs.readdirSync(projectsDir), before, 'no directory was created by any rejected name');
    assert.equal(fs.existsSync(path.join(tmpDir, 'tmp', 'outside')), false);
  });

  it('refuses an unrelated pre-existing project of the same name', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const stray = path.join(tmpDir, 'stray-arc');
    fs.mkdirSync(stray, { recursive: true });
    store.projects.create({ name: 'Ariadne-Arc', path: stray });
    await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'NAME_COLLISION' });
  });

  it('refuses a leftover partial-clone directory cleanly, rather than a raw git error (#3322)', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const destPath = path.join(projectsDir, 'Ariadne-Arc');
    fs.mkdirSync(destPath, { recursive: true });
    fs.writeFileSync(path.join(destPath, 'partial.tmp'), 'leftover from an interrupted clone\n');
    await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'DEST_DIR_EXISTS' });
  });

  describe('#3322: resuming a member whose attach was interrupted mid-provision', () => {
    it('reconciles it instead of refusing 409 NAME_COLLISION, and discharges the marker', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const interrupted = makeInterruptedAttach('Ariadne-Arc', { engine: 'claude', markerPmId: pm.id });
      assert.equal(fs.existsSync(path.join(interrupted.path, '.tangleclaw', 'project.json')), false,
        'sanity: the simulated interruption really left no project.json');

      const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);

      assert.equal(result.provisioned[0].created, false);
      assert.equal(result.provisioned[0].projectId, interrupted.id);
      const config = store.projectConfig.load(interrupted.path);
      assert.equal(config.engine, 'claude', 'the finished project.json must carry the engine SQLite already had');
      assert.equal(config.medusaEnabled, true, 'reconciliation still merges this fleet\'s member config');
      const rules = store.sessionRules.listActiveForProject(interrupted.id);
      assert.equal(rules.length, 1, 'the trust-rule floor must be seeded on the resumed member too');
      assert.equal(fs.existsSync(path.join(interrupted.path, '.tangleclaw', '.fleet-provisioner-marker.json')), false,
        'the discharged marker must be removed once the real attach completes');
    });

    // PRR-B R-Gate Round 3 WARNING on PR #3334: simulates a retry resuming a
    // member a PRIOR retry already got as far as _finishInterruptedAttach
    // for (project.json written) before THAT retry was itself interrupted
    // before config/trust-rule/rule seeding ran. project.json existing must
    // not stop this from still being recognized and finished.
    it('resumes a member whose project.json already exists but seeding never completed', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const interrupted = makeInterruptedAttach('Ariadne-Arc', { engine: 'claude', markerPmId: pm.id });
      // What a prior retry's _finishInterruptedAttach would have left behind:
      // project.json written, marker still present (not yet removed — that
      // only happens once seeding also finishes), no trust rule seeded yet.
      store.projectConfig.save(interrupted.path, { ...store.projectConfig.load(interrupted.path), engine: 'claude' });
      assert.equal(fs.existsSync(path.join(interrupted.path, '.tangleclaw', 'project.json')), true,
        'sanity: project.json already exists, unlike the plain interrupted-attach case');
      assert.equal(store.sessionRules.listActiveForProject(interrupted.id).length, 0,
        'sanity: seeding genuinely never ran');

      const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);

      assert.equal(result.provisioned[0].created, false);
      const config = store.projectConfig.load(interrupted.path);
      assert.equal(config.medusaEnabled, true, 'the member config seeding that never ran before must run now');
      assert.equal(store.sessionRules.listActiveForProject(interrupted.id).length, 1,
        'the trust-rule floor that never ran before must be seeded now');
      assert.equal(fs.existsSync(path.join(interrupted.path, '.tangleclaw', '.fleet-provisioner-marker.json')), false,
        'the marker is finally discharged now that the whole operation has actually finished');
    });

    it('does not treat a bare directory with no .git as an interrupted attach', () => {
      const dir = path.join(tmpDir, 'no-git-no-config');
      fs.mkdirSync(dir, { recursive: true });
      const project = store.projects.create({ name: 'Ariadne-Bare', path: dir });
      assert.equal(fp._isIncompleteAttach(project, upstreamDir, 1), false);
    });

    // PRR-B R-Gate Round 1 BLOCKING on PR #3334: shape alone (missing
    // project.json + a real .git clone) is not durable proof of OWNERSHIP —
    // a different coordinator's own interrupted attach, or an unrelated repo
    // that merely looks the same, must still be refused as a collision, not
    // silently adopted into this fleet with this fleet's own config/rules.
    it('refuses (does not reconcile) a same-shaped attach cloned from a DIFFERENT origin', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const foreignUpstream = path.join(tmpDir, 'foreign-upstream');
      _initRepo(foreignUpstream);
      const foreign = makeInterruptedAttach('Ariadne-Arc', { fromUpstream: foreignUpstream, markerPmId: pm.id });
      assert.equal(fs.existsSync(path.join(foreign.path, '.tangleclaw', 'project.json')), false,
        'sanity: same shape as a real interrupted attach — no project.json');

      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'NAME_COLLISION' });
      assert.equal(fs.existsSync(path.join(foreign.path, '.tangleclaw', 'project.json')), false,
        'must not have been silently reconciled/adopted');
    });

    // PRR-B R-Gate Round 2 BLOCKING on PR #3334: an `origin` match alone only
    // proves "the same shared repository", not "THIS PM's own call produced
    // it" — a different coordinator's interrupted checkout of the IDENTICAL
    // repository (same origin) must still refuse, and so must a same-origin
    // clone this module never touched at all (no marker ever written).
    it('refuses a same-origin attach whose marker names a DIFFERENT PM project', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const otherPm = makePmProject('Zig-PM');
      const foreign = makeInterruptedAttach('Ariadne-Arc', { markerPmId: otherPm.id });

      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'NAME_COLLISION' });
      assert.equal(fs.existsSync(path.join(foreign.path, '.tangleclaw', 'project.json')), false,
        'must not have been silently reconciled/adopted into the WRONG fleet');
    });

    it('refuses a same-origin attach with no provisioning marker at all', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const foreign = makeInterruptedAttach('Ariadne-Arc', {});

      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'NAME_COLLISION' });
      assert.equal(fs.existsSync(path.join(foreign.path, '.tangleclaw', 'project.json')), false);
    });
  });

  describe('#3595: shared-group inheritance and automatic control_assignments bind (Arc Gate 0 Co-Sign A-V6812-G0-LA-R1)', () => {
    it('refuses with SHARED_GROUP_UNRESOLVED when the coordinator belongs to no group named "<Prefix>-Shared" -- never copies every group it belongs to', async () => {
      const pm = makePmProject('Ariadne-PM', { skipSharedGroup: true });
      makeCoordinator(pm);
      // A DIFFERENTLY-named group the coordinator genuinely belongs to must
      // never be mistaken for the exact one this preflight requires.
      const unrelated = store.projectGroups.create({ name: 'Some-Other-Group' });
      store.projectGroups.addMember(unrelated.id, pm.id);

      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'SHARED_GROUP_UNRESOLVED' });
      // The clone/attach/seed steps already ran (the preflight is the LAST
      // step, right before the marker is discharged) -- so the member is
      // left mid-operation, not cleanly absent; the retry test below proves
      // that state is safely resumable once the real precondition is fixed.
      const stranded = store.projects.getByNameCaseInsensitive('Ariadne-Arc');
      assert.ok(stranded, 'the clone itself already happened');
      assert.equal(store.control.getOpenForProject(stranded.id), null,
        'no half-authorized assignment was created for a member whose group preflight failed');
    });

    it('refuses with SHARED_GROUP_UNRESOLVED when more than one group shares the exact "<Prefix>-Shared" name', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      // The real schema uniquely constrains a group's name, so two groups
      // can never actually share one -- this proves the defensive
      // ambiguity check itself, by injecting a second, synthetic match the
      // same shape a future relaxation of that constraint could produce.
      const real = store.projectGroups.getByProject;
      store.projectGroups.getByProject = (projectId) => [...real(projectId), { id: 'fake-dup', name: 'Ariadne-Shared' }];
      try {
        await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'SHARED_GROUP_UNRESOLVED' });
      } finally {
        store.projectGroups.getByProject = real;
      }
    });

    it('adds the fresh member to the coordinator\'s exact shared group and binds a real, open control_assignment -- never leaves a provisioned member ungoverned', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);
      const childId = result.provisioned[0].projectId;

      const childGroups = store.projectGroups.getByProject(childId);
      assert.ok(childGroups.some((g) => g.name === 'Ariadne-Shared'));
      // Adding the child must not transfer or claim any OTHER release
      // authority this coordinator might hold elsewhere -- only membership.
      const coordGroups = store.projectGroups.getByProject(pm.id);
      assert.deepEqual(childGroups.map((g) => g.id).sort(), coordGroups.map((g) => g.id).sort(),
        'the child inherits exactly the coordinator\'s own groups, nothing invented and nothing extra');

      const assignment = store.control.getOpenForProject(childId);
      assert.ok(assignment);
      assert.equal(assignment.created_by_kind, 'coordinator-self-provisioned');
    });

    it('a bind that cannot complete refuses the WHOLE member cleanly -- never a provisioned-but-ungoverned result -- and is safely resumable once the precondition is fixed', async () => {
      const pm = makePmProject('Ariadne-PM', { skipSharedGroup: true });
      makeCoordinator(pm);

      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc', engine: 'claude' }]), { code: 'SHARED_GROUP_UNRESOLVED' });
      const stranded = store.projects.getByNameCaseInsensitive('Ariadne-Arc');
      assert.ok(stranded, 'the clone itself already happened -- this is a mid-operation failure, not a clean no-op');
      assert.equal(fs.existsSync(path.join(stranded.path, '.tangleclaw', '.fleet-provisioner-marker.json')), true,
        'the marker must still be present: the bind never completed, so the whole operation is not yet finished');
      assert.equal(store.control.getOpenForProject(stranded.id), null, 'no partial, half-authorized assignment was left behind');

      // The Operator (or an automated follow-up) fixes the real precondition...
      const group = store.projectGroups.create({ name: 'Ariadne-Shared' });
      store.projectGroups.addMember(group.id, pm.id);
      // ...and the SAME provisioning call, retried, resumes cleanly: no
      // re-clone (the marker+origin match is what proves it is the same
      // operation), the bind now succeeds, and the marker is finally gone.
      const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc', engine: 'claude' }]);
      assert.equal(result.provisioned[0].projectId, stranded.id);
      assert.equal(result.provisioned[0].created, false, 'resumed, not re-cloned');
      assert.ok(store.control.getOpenForProject(stranded.id), 'the retry actually bound it this time');
      assert.equal(fs.existsSync(path.join(stranded.path, '.tangleclaw', '.fleet-provisioner-marker.json')), false);
    });

    it('a control-bind refusal (group preflight already passed) leaves ZERO shared-group membership on the target (Round 2 M2)', async () => {
      // The shared-group preflight succeeds here -- the coordinator really
      // does belong to Ariadne-Shared -- so this specifically exercises the
      // ORDER fix: control bind must run and fail BEFORE any group
      // membership is granted, never the reverse.
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const interrupted = makeInterruptedAttach('Ariadne-Arc', { engine: 'claude', markerPmId: pm.id });
      // Simulate a target that somehow already has control_assignments
      // history despite the marker still being present -- the one way to
      // make the control bind itself (not the group preflight) refuse.
      makeBoundAssignment(interrupted.id, pm.id);

      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]), { code: 'CONTROL_BIND_FAILED' });

      const groups = store.projectGroups.getByProject(interrupted.id);
      assert.equal(groups.length, 0, 'no group membership was granted for a bind that never actually succeeded');
      assert.equal(fs.existsSync(path.join(interrupted.path, '.tangleclaw', '.fleet-provisioner-marker.json')), true,
        'still resumable -- the marker was never discharged either');
    });

    it('an ordinary already-bound reuse never re-runs the bind or touches group membership again', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const first = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);
      const childId = first.provisioned[0].projectId;
      const assignmentBefore = store.control.getOpenForProject(childId);

      const second = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);
      assert.equal(second.provisioned[0].created, false);
      const assignmentAfter = store.control.getOpenForProject(childId);
      assert.equal(assignmentAfter.assignment_id, assignmentBefore.assignment_id,
        'reusing an already-bound sibling must never create (or attempt to create) a second assignment');
    });
  });

  it('clones, registers and configures a new sibling from the PM\'s own origin', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);

    const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc', engine: 'claude' }]);

    assert.equal(result.provisioned.length, 1);
    assert.equal(result.provisioned[0].name, 'Ariadne-Arc');
    assert.equal(result.provisioned[0].created, true);
    const childId = result.provisioned[0].projectId;
    // #3595: the bind now actually happens, so there is nothing left pending.
    assert.deepEqual(result.pendingControlBinds, []);
    const assignment = store.control.getOpenForProject(childId);
    assert.ok(assignment, 'the child must have a real, open control_assignments row');
    assert.equal(assignment.created_by_kind, 'coordinator-self-provisioned');
    // #3461: normalizeAuthority auto-adds the target to releaseDelegations
    // for every lifecycle-holding principal (releasing a self-hold is
    // strictly narrower than the lifecycle control it already holds) —
    // never caller-supplied, always this same shape for a bind granting
    // only the coordinator lifecycle.
    assert.deepEqual(JSON.parse(assignment.authority_json), {
      hold: [`project:${pm.id}`], stop: [`project:${pm.id}`], lifecycle: [`project:${pm.id}`],
      releaseDelegations: { [`project:${pm.id}`]: [`project:${childId}`] }
    });
    const groups = store.projectGroups.getByProject(childId);
    assert.ok(groups.some((g) => g.name === 'Ariadne-Shared'), 'the child must inherit the coordinator\'s shared group');

    const child = store.projects.get(childId);
    assert.equal(child.name, 'Ariadne-Arc');
    assert.equal(child.engineId, 'claude');
    assert.ok(fs.existsSync(path.join(child.path, 'README.md')), 'the clone actually brought the upstream content');

    const childConfig = store.projectConfig.load(child.path);
    assert.equal(childConfig.medusaEnabled, true);
    assert.equal(childConfig.medusaWake, true);
    assert.equal(childConfig.defaultLaunchMode, 'bypassPermissions');
    assert.deepEqual(childConfig.workloadNudge, { enabled: true, coordinatorProject: 'Ariadne-PM' });
    // #3322: the engine SQLite records must match what attachProject itself
    // wrote to .tangleclaw/project.json — not the global default engine a
    // detached SQLite-only patch used to leave behind.
    assert.equal(childConfig.engine, 'claude', 'project.json must carry the requested engine, not the default');
    // PRR-B R-Gate Round 3 WARNING: the ordinary, uninterrupted create path
    // used to leave the provisioning marker behind forever (only the
    // recovery path ever removed it) — it must be gone once this whole
    // operation finishes normally too.
    assert.equal(fs.existsSync(path.join(child.path, '.tangleclaw', '.fleet-provisioner-marker.json')), false,
      'the marker must not linger after a normal, uninterrupted provision');
  });

  it('passes a member\'s engine straight into attachProject, so project.json and SQLite agree (#3322)', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const config = store.config.load();
    config.defaultEngine = 'antigravity';
    store.config.save(config);

    const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc', engine: 'claude' }]);
    const child = store.projects.get(result.provisioned[0].projectId);
    assert.equal(child.engineId, 'claude', 'SQLite must record the requested engine');
    const childConfig = store.projectConfig.load(child.path);
    assert.equal(childConfig.engine, 'claude', 'project.json must agree with SQLite, not fall back to the global default');
  });

  it('always seeds the ratified onboarding trust-rule floor on a new child, deduplicated by tag', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const onboardingRules = require('../lib/project-onboarding-rules');
    const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);
    const rules = store.sessionRules.listActiveForProject(result.provisioned[0].projectId);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].content, onboardingRules.TRUST_RULE_TEMPLATE);
    assert.equal(rules[0].createdBy, 'system');

    // Re-running provisionFleet against the same (now-bound, for real as of
    // #3595) child must not duplicate the trust rule.
    await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);
    assert.equal(store.sessionRules.listActiveForProject(result.provisioned[0].projectId).length, 1);
  });

  it('rejects the redundant proposed trust rule attachProject seeds on its own, leaving no duplicate (#3322)', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const onboardingRules = require('../lib/project-onboarding-rules');
    const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);
    const childId = result.provisioned[0].projectId;

    const all = store.sessionRules.list({ projectId: childId });
    const trustRuleRows = all.filter((r) => r.content.includes(onboardingRules.TRUST_RULE_TAG));
    const active = trustRuleRows.filter((r) => r.status === 'active');
    const rejected = trustRuleRows.filter((r) => r.status === 'rejected');
    assert.equal(active.length, 1, 'exactly one active trust-rule copy');
    assert.equal(rejected.length, 1, 'the attachProject-seeded proposal must be rejected, not left pending');
    assert.equal(rejected[0].createdBy, 'ai', 'the rejected row is the one attachProject itself proposed');
  });

  it('seeds caller-supplied common and per-member rule content as active, system-authored rules, alongside the trust floor', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const result = await fp.provisionFleet(
      pm.id,
      [{ name: 'Ariadne-Arc', rules: 'Be the Architect.', roleOverlay: ['Review things.'] }],
      { commonRules: 'Team rule for everyone.' }
    );
    const rules = store.sessionRules.listActiveForProject(result.provisioned[0].projectId);
    const contents = rules.map((r) => r.content);
    assert.ok(contents.includes('Be the Architect.'));
    assert.ok(contents.includes('Review things.'));
    assert.ok(contents.includes('Team rule for everyone.'));
    assert.equal(rules.length, 4, 'trust floor + 3 caller-supplied rules');
    for (const r of rules) {
      assert.equal(r.createdBy, 'system');
      assert.equal(r.status, 'active');
    }
  });

  it('refuses a non-string/non-array rule field', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    await assert.rejects(
      fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc', rules: 42 }]),
      { code: 'BAD_REQUEST' }
    );
    await assert.rejects(
      fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }], { commonRules: [''] }),
      { code: 'BAD_REQUEST' }
    );
  });

  it('reuses an already-bound sibling idempotently, without re-cloning', async () => {
    const pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    const existingDir = path.join(tmpDir, 'already-provisioned');
    fs.mkdirSync(existingDir, { recursive: true });
    const existing = store.projects.create({ name: 'Ariadne-Arc', path: existingDir });
    makeBoundAssignment(existing.id, pm.id);

    const result = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);

    assert.equal(result.provisioned[0].created, false);
    assert.equal(result.provisioned[0].projectId, existing.id);
    assert.equal(fs.existsSync(path.join(existingDir, '.git')), false, 'reuse must never clone over the existing directory');
    const config = store.projectConfig.load(existingDir);
    assert.equal(config.medusaEnabled, true, 'reuse still merges this fleet\'s config');
    // PRR-A R-Gate HOLD `d02ed20a`: an already-bound reuse must not also be
    // reported as still needing a bind.
    assert.deepEqual(result.pendingControlBinds, []);
  });

  it('refuses when the PM\'s own checkout has no origin remote', async () => {
    const dir = path.join(tmpDir, 'Lonely-PM');
    _initRepo(dir);
    const pm = store.projects.create({ name: 'Lonely-PM', path: dir });
    makeCoordinator(pm);
    await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Lonely-Arc' }]), { code: 'NO_ORIGIN' });
  });
});

describe('POST /api/tc/fleet/coordinator — coordinatorRule validation (PRR-A R-Gate Round 3, PM Round 3 dispatch)', () => {
  // No shared `before`/`after` here: the FILE-level `beforeEach`/`afterEach`
  // swap in a brand new store before every single `it()`, including ones in
  // this nested describe, and a nested `before()` runs once, before any of
  // that — a server (and the signed-in session it produced) created there
  // would end up bound to a store that gets replaced out from under it
  // before the first real test runs. Building the server and signing in
  // fresh inside each test is slower per test but the only ordering that is
  // actually correct here.
  async function _liveSignedInOperator() {
    // This route's `signedInOperator` gate requires a real `req.tcSession`,
    // which the dispatcher only ever resolves when the auth gate does NOT
    // stand down (server.js: `if (!authGate.standsDown(gateState))`) — an
    // open-gate install (this scratch store's default) never resolves one
    // at all, so `operatorHeaders` alone (what this file's other describe
    // blocks use, against routes with a looser gate) is not enough here.
    // `signInOperator` only creates an account when the gate already reads
    // `account-required`; a fresh store starts `open` instead (verified by
    // running it standalone first), so `authEnabled` has to be armed by
    // hand first — the same precondition `test/api-config.test.js`'s own
    // `signInOperator` callers set up before calling it.
    const config = store.config.load();
    config.authEnabled = true;
    store.config.save(config);

    const { createServer } = require('../server');
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { signInOperator } = require('./_shared-docs-callers');
    const headers = await signInOperator(server);
    return { server, headers };
  }

  it('refuses a whitespace-only or non-string coordinatorRule with 400 and makes no mutation at all', async () => {
    const { server, headers } = await _liveSignedInOperator();
    try {
      const { sendAs } = require('./_shared-docs-callers');
      const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-coord-route-'));
      const project = store.projects.create({ name: 'RouteCheck-PM', path: projDir });

      for (const bad of ['   ', '\n\t', 123, {}]) {
        const res = await sendAs(server, 'POST', '/api/tc/fleet/coordinator',
          { projectId: project.id, enabled: true, coordinatorRule: bad }, headers);
        assert.equal(res.status, 400, `coordinatorRule ${JSON.stringify(bad)} must be refused`);

        // No partial mutation: not the config flag, not the role, not a rule row.
        const config = store.projectConfig.load(project.path);
        assert.equal(config.fleetCoordinator, false, 'fleetCoordinator must not have been flipped on (the default, unset value)');
        assert.equal(store.coordinatorRoles.getActiveForProject(project.id), null, 'no role must have been granted');
        assert.deepEqual(store.sessionRules.listActiveForProject(project.id), [], 'no rule must have been created');
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('accepts a real coordinatorRule, trimmed, and completes the grant', async () => {
    const { server, headers } = await _liveSignedInOperator();
    try {
      const { sendAs } = require('./_shared-docs-callers');
      const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-coord-route-ok-'));
      const project = store.projects.create({ name: 'RouteCheckOk-PM', path: projDir });

      const res = await sendAs(server, 'POST', '/api/tc/fleet/coordinator',
        { projectId: project.id, enabled: true, coordinatorRule: '  Be excellent.  ' }, headers);
      assert.equal(res.status, 200);
      const rules = store.sessionRules.listActiveForProject(project.id);
      assert.equal(rules.length, 1);
      assert.equal(rules[0].content, 'Be excellent.', 'stored trimmed, not padded');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
