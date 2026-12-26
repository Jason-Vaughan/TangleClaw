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
 *   this coordinator would ordinarily already belong to, for the tests of a
 *   call that is refused because the group is missing.
 * @returns {object} The created project row.
 */
function makePmProject(name, { skipSharedGroup = false } = {}) {
  const dir = path.join(tmpDir, name);
  _initRepo(dir);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', upstreamDir], { env: GIT_ENV, stdio: 'pipe' });
  const project = store.projects.create({ name, path: dir });
  // #3595: provisioning needs the coordinator already a member of the exact
  // `<Prefix>-Shared` group —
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

/**
 * Everything a provisioning call can create, to compare before and after a
 * refusal: a seat's folder (its marker is inside), project row, rules, group
 * memberships and control assignment.
 * @returns {object}
 */
function everythingMade() {
  return {
    folders: fs.readdirSync(projectsDir).sort(),
    projects: store.projects.list().map((p) => p.name).sort(),
    rules: store.sessionRules.list({}).length,
    members: store.projectGroups.list().map((g) => [g.name, store.projectGroups.listMembers(g.id).length]),
    assignments: store.control.listOpen().map((row) => row.project_id)
  };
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

  // Never a fresh copy: the routes hold the module they loaded, and a refusal
  // is recognised by its class. The module keeps no state of its own.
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
    it('refuses with SHARED_GROUP_UNRESOLVED, creating nothing, when the coordinator belongs to no group named "<Prefix>-Shared" -- never copies every group it belongs to', async () => {
      const pm = makePmProject('Ariadne-PM', { skipSharedGroup: true });
      makeCoordinator(pm);
      // A DIFFERENTLY-named group the coordinator genuinely belongs to must
      // never be mistaken for the exact one this preflight requires.
      const unrelated = store.projectGroups.create({ name: 'Some-Other-Group' });
      store.projectGroups.addMember(unrelated.id, pm.id);

      // #4266: looked up before the first member, so the refusal leaves nothing
      // half made. It says which group is missing and who can create it.
      const before = everythingMade();
      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }, { name: 'Ariadne-INT' }]),
        { code: 'SHARED_GROUP_UNRESOLVED', message: /"Ariadne-Shared"; only the Operator can create that group/ });
      assert.deepEqual(everythingMade(), before, 'no folder, project, rule, membership or assignment');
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
      const before = everythingMade();
      try {
        await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]),
          { code: 'SHARED_GROUP_UNRESOLVED', message: /"Ariadne-Shared".*only the Operator/ });
      } finally {
        store.projectGroups.getByProject = real;
      }
      assert.deepEqual(everythingMade(), before);
    });

    it('refuses a repeat over seats already bound too, and changes nothing on them', async () => {
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const first = await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]);
      const seat = store.projects.get(first.provisioned[0].projectId);
      const [group] = store.projectGroups.getByProject(pm.id);
      store.projectGroups.removeMember(group.id, pm.id);
      // A repeat that got as far as the seat would turn this back on.
      store.projectConfig.save(seat.path, { ...store.projectConfig.load(seat.path), medusaWake: false });
      const before = everythingMade();
      await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }]),
        { code: 'SHARED_GROUP_UNRESOLVED', message: /"Ariadne-Shared"; only the Operator can create that group/ });
      assert.deepEqual(everythingMade(), before);
      assert.equal(store.projectConfig.load(seat.path).medusaWake, false);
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
      const pm = makePmProject('Ariadne-PM');
      makeCoordinator(pm);
      const [group] = store.projectGroups.getByProject(pm.id);

      // The group is there when the call looks it up, and gone by the bind:
      // the coordinator leaves it while its first seat is being registered.
      const create = store.projects.create;
      store.projects.create = (row) => {
        store.projectGroups.removeMember(group.id, pm.id);
        return create(row);
      };
      try {
        await assert.rejects(fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc', engine: 'claude' }]), { code: 'SHARED_GROUP_UNRESOLVED' });
      } finally {
        store.projects.create = create;
      }
      const stranded = store.projects.getByNameCaseInsensitive('Ariadne-Arc');
      assert.ok(stranded, 'the clone itself already happened -- this is a mid-operation failure, not a clean no-op');
      assert.equal(fs.existsSync(path.join(stranded.path, '.tangleclaw', '.fleet-provisioner-marker.json')), true,
        'the marker must still be present: the bind never completed, so the whole operation is not yet finished');
      assert.equal(store.control.getOpenForProject(stranded.id), null, 'no partial, half-authorized assignment was left behind');

      // The Operator fixes the real precondition...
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

  describe('how a seat starts, and what a second run leaves alone (#4267)', () => {
    /** Set some of a project's settings. */
    const set = (project, settings) => store.projectConfig.save(project.path, { ...store.projectConfig.load(project.path), ...settings });
    /** The three settings that decide what a launch asks. @returns {Array} */
    const launchOf = (project) => {
      const c = store.projectConfig.load(project.path);
      return [c.defaultLaunchMode, c.showLaunchModePicker, c.acceptFolderTrust];
    };
    const TRUST_OFF = /folder trust is off, so a launch stops/;
    let pm;
    beforeEach(() => { pm = makePmProject('Ariadne-PM'); makeCoordinator(pm); });

    it('a new seat takes the folder trust of the coordinator\'s project, and off when that cannot be read', async () => {
      set(pm, { acceptFolderTrust: true });
      const on = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }])).provisioned[0];
      assert.deepEqual(launchOf(store.projects.get(on.projectId)), ['bypassPermissions', false, true]);
      assert.deepEqual(on.warnings, []);

      set(pm, { acceptFolderTrust: false });
      const off = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-INT' }])).provisioned[0];
      assert.deepEqual(launchOf(store.projects.get(off.projectId)), ['bypassPermissions', false, false]);
      assert.equal(off.warnings.length, 1);
      assert.match(off.warnings[0], TRUST_OFF);

      const file = path.join(pm.path, '.tangleclaw', 'project.json');
      const load = store.projectConfig.load;
      store.projectConfig.load = (dir, opts) => (dir === pm.path && fs.existsSync(path.join(projectsDir, 'Ariadne-Obsr'))
        ? load(path.join(tmpDir, 'nowhere'), opts) : load(dir, opts));
      try {
        const unread = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Obsr' }])).provisioned[0];
        assert.equal(load(store.projects.get(unread.projectId).path).acceptFolderTrust, false);
      } finally {
        store.projectConfig.load = load;
      }
      assert.ok(fs.existsSync(file));
    });

    it('a seat never takes over the folder trust its repository ships, and says so when it turned one off', async () => {
      const file = path.join(upstreamDir, '.tangleclaw', 'project.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ acceptFolderTrust: true, defaultLaunchMode: 'plan' }));
      execFileSync('git', ['-C', upstreamDir, 'add', '-f', '.'], { env: GIT_ENV, stdio: 'pipe' });
      execFileSync('git', ['-C', upstreamDir, 'commit', '--quiet', '-m', 'settings'], { env: GIT_ENV, stdio: 'pipe' });
      const seat = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }])).provisioned[0];
      assert.deepEqual(launchOf(store.projects.get(seat.projectId)), ['plan', false, false], 'a launch mode the repository sets itself is kept');
      assert.equal(seat.warnings.filter((w) => /came with folder trust turned on/.test(w)).length, 1);
      assert.equal(seat.warnings.filter((w) => TRUST_OFF.test(w)).length, 1);
    });

    it('a second run keeps all three as they are, and names what a launch will ask', async () => {
      set(pm, { acceptFolderTrust: true });
      const made = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }])).provisioned[0];
      const seat = store.projects.get(made.projectId);
      set(seat, { defaultLaunchMode: 'default', showLaunchModePicker: true, acceptFolderTrust: false, medusaEnabled: false });
      const again = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }])).provisioned[0];
      assert.equal(again.created, false);
      assert.deepEqual(launchOf(seat), ['default', true, false]);
      assert.equal(store.projectConfig.load(seat.path).medusaEnabled, true, 'a fleet seat still gets its fleet settings');
      assert.equal(again.warnings.length, 2);
      assert.match(again.warnings[0], TRUST_OFF);
      assert.match(again.warnings[1], /launch-mode picker is shown/);

      set(seat, { acceptFolderTrust: true, showLaunchModePicker: false });
      set(pm, { acceptFolderTrust: false });
      const third = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }])).provisioned[0];
      assert.deepEqual([launchOf(seat), third.warnings], [['default', false, true], []], 'nor is a seat turned off to match the coordinator');
    });

    it('a first run that was cut off and is finished now writes them, as a first run does', async () => {
      set(pm, { acceptFolderTrust: true });
      const seat = makeInterruptedAttach('Ariadne-Arc', { engine: 'claude', markerPmId: pm.id });
      const done = (await fp.provisionFleet(pm.id, [{ name: 'Ariadne-Arc' }])).provisioned[0];
      assert.deepEqual([launchOf(seat), done.warnings], [['bypassPermissions', false, true], []]);
    });

    it('convertFleet names the seat in each such warning', async () => {
      require('../lib/control-gate')._resetForTests();
      const out = await fp.convertFleet({ provision: 'clone', roles: [{ role: 'Arc' }] }, { kind: 'project', projectId: pm.id });
      assert.deepEqual(out.failed, []);
      assert.ok(out.warnings.some((w) => w.startsWith('Ariadne-Arc: folder trust is off')), JSON.stringify(out.warnings));
    });

    it('tc fleet provision prints the warnings, and nothing extra for a server that sends none', async () => {
      const verb = require('../lib/tc-verbs').VERB_ROSTER.find((v) => v.id === 'fleet');
      const print = async (warnings) => (await verb.run({
        argv: ['provision', '--member', 'Ariadne-Arc'],
        postJson: async () => ({ provisioned: [{ name: 'Ariadne-Arc', projectId: 7, created: true, warnings }], pendingControlBinds: [] })
      })).stdout;
      assert.equal(await print(['folder trust is off']), 'Provisioned:\n  Ariadne-Arc (project 7): created\nNote:\n  Ariadne-Arc: folder trust is off\n');
      for (const none of [[], undefined]) assert.equal(await print(none), 'Provisioned:\n  Ariadne-Arc (project 7): created\n');
    });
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

describe('one HTTP status per refusal, whichever route answers it (#4266)', () => {
  const controlGate = require('../lib/control-gate');
  beforeEach(() => controlGate._resetForTests());
  afterEach(() => controlGate._resetForTests());

  /**
   * Every code the module can put on a refusal, read from its own text: the
   * codes it names, and the control gate's, which it passes on.
   * @param {number} projectId - A project with an open control assignment.
   * @returns {string[]}
   */
  function everyCode(projectId) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'lib', 'fleet-provisioner.js'), 'utf8');
    const codes = new Set();
    const passedOn = [];
    for (const [, first] of text.matchAll(/new FleetProvisionerError\(\s*([^,]+),/g)) {
      const named = first.match(/^'([A-Z_]+)'$/);
      if (named) codes.add(named[1]);
      else passedOn.push(first);
    }
    // `code` is the baton check's own `refuse(group, '<CODE>', …)`; `refusal.code` is the control gate's.
    assert.deepEqual(passedOn.sort(), ['code', 'refusal.code'], 'a code passed on from somewhere new has to be collected here too');
    for (const [, code] of text.matchAll(/\brefuse\(group,\s*'([A-Z_]+)'/g)) codes.add(code);

    const ask = () => controlGate.checkMutation({ surface: 'test', subject: { kind: 'target', projectId } }).code;
    for (const state of ['held', 'stopped']) {
      store.getDb().prepare('UPDATE control_assignments SET state = ? WHERE project_id = ?').run(state, projectId);
      codes.add(ask());
    }
    const read = store.control.getOpenForProject;
    store.control.getOpenForProject = () => { throw new Error('unreadable'); };
    try { codes.add(ask()); } finally { store.control.getOpenForProject = read; }
    return [...codes].sort();
  }

  it('the table has a row for every code in the module, and no other', () => {
    const pm = makePmProject('Ariadne-PM');
    makeBoundAssignment(pm.id, pm.id);
    const codes = everyCode(pm.id);
    assert.deepEqual(Object.keys(fp.REFUSAL_STATUS).sort(), codes);
    // Only these say that something failed. The caller or the Operator can clear all the others.
    assert.deepEqual(codes.filter((code) => fp.refusalStatus(code) >= 500),
      ['ATTACH_FAILED', 'CHECKOUT_FAILED', 'CONTROL_STATE_UNAVAILABLE', 'CREATE_FAILED']);
    assert.equal(fp.refusalStatus('INTERNAL_ERROR'), 500);
    assert.equal(fp.refusalStatus('constructor'), 500);
  });

  /**
   * Run `check` against a live server, as the verified session of `pm`.
   * @param {object} pm
   * @param {(ask: (members: object[]) => Promise<{status: number, data: object}>) => Promise<void>} check
   * @returns {Promise<void>}
   */
  async function asCoordinator(pm, check) {
    const { createServer } = require('../server');
    const { bindProject, sendAs } = require('./_shared-docs-callers');
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { headers } = bindProject(pm);
      await check((members) => sendAs(server, 'POST', '/api/tc/fleet/provision', { members }, headers));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('tc fleet provision and the convert route answer the table\'s status for every code', async () => {
    const { createV6FleetsRouter } = require('../lib/routes/v6-fleets');
    const pm = makePmProject('Ariadne-PM');
    let code;
    const refuse = async () => { throw new fp.FleetProvisionerError(code, `refused: ${code}`); };
    const convert = createV6FleetsRouter({
      resolveCaller: () => ({ kind: 'project', projectId: pm.id }), coordinatorRefused: () => false, convertFleet: refuse
    }).endpoints.find((e) => e.pattern === '/api/v6/fleets/convert').handler;
    const provision = fp.provisionFleet;
    fp.provisionFleet = refuse;
    try {
      await asCoordinator(pm, async (ask) => {
        for (const [name, status] of Object.entries(fp.REFUSAL_STATUS)) {
          code = name;
          const provisioned = await ask([{ name: 'Ariadne-Arc' }]);
          assert.deepEqual([provisioned.status, provisioned.data.code, provisioned.data.error], [status, name, `refused: ${name}`]);
          const converted = {};
          await convert({ headers: {} }, {
            setHeader() {}, writeHead(s) { converted.status = s; }, end(chunk) { converted.code = JSON.parse(String(chunk)).code; }
          }, {}, {});
          assert.deepEqual(converted, { status, code: name });
        }
      });
    } finally {
      fp.provisionFleet = provision;
    }
  });

  it('tc fleet provision without the shared group answers 409, says who can create it, and makes nothing', async () => {
    const pm = makePmProject('Ariadne-PM', { skipSharedGroup: true });
    makeCoordinator(pm);
    await asCoordinator(pm, async (ask) => {
      const before = everythingMade();
      const out = await ask([{ name: 'Ariadne-INT', engine: 'claude' }]);
      assert.deepEqual([out.status, out.data.code], [409, 'SHARED_GROUP_UNRESOLVED']);
      assert.match(out.data.error, /"Ariadne-Shared"; only the Operator can create that group/);
      assert.deepEqual(everythingMade(), before);
    });
  });
});

describe('planFleetSeats (#3742)', () => {
  const plan = (roles, extra = {}) => fp.planFleetSeats({ fleetName: 'Monad', engine: 'claude', roles, ...extra });

  it('names seats as the wizard does: one bare, preset roles lettered, custom roles numbered', () => {
    assert.deepEqual(plan([{ role: 'Architect' }, { role: 'Builder', count: 2 }, { role: 'RA', count: 2, engine: 'codex' }])
      .map((s) => [s.name, s.engine]),
    [['Monad-Architect', 'claude'], ['Monad-Builder-a', 'claude'], ['Monad-Builder-b', 'claude'], ['Monad-RA-1', 'codex'], ['Monad-RA-2', 'codex']]);
  });

  it('uses a chosen seat name, and refuses one outside the fleet, one naming no seat, and two seats of one name', () => {
    assert.deepEqual(plan([{ role: 'Builder', count: 2 }], { seatNames: { 'Monad-Builder-a': 'Monad-Lead' } }).map((s) => s.name),
      ['Monad-Lead', 'Monad-Builder-b']);
    assert.throws(() => plan([{ role: 'Builder' }], { seatNames: { 'Monad-Builder': 'Other-Builder' } }), { code: 'OUT_OF_NAMESPACE' });
    assert.throws(() => plan([{ role: 'Builder' }], { seatNames: { 'Monad-Builder': 'Monad-' } }), { code: 'OUT_OF_NAMESPACE' });
    assert.throws(() => plan([{ role: 'Builder' }], { seatNames: { 'Monad-Bulder': 'Monad-X' } }), { code: 'BAD_REQUEST', message: /Monad-Bulder/ });
    assert.throws(() => plan([{ role: 'Builder', count: 2 }], { seatNames: { 'Monad-Builder-a': 'monad-x' } }), { code: 'OUT_OF_NAMESPACE' });
    assert.throws(() => plan([{ role: 'Builder', count: 2 }], { seatNames: { 'Monad-Builder-a': 'Monad-BUILDER-b' } }), { code: 'BAD_REQUEST', message: /two seats/ });
  });

  it('puts the description\'s role overlay before any overlay text the caller supplies', () => {
    const [seat] = plan([{ role: 'RA', description: ' Finds sources. ', roleOverlay: 'Never edits papers.' }]);
    assert.equal(seat.rules.length, 2);
    assert.match(seat.rules[0], /^ROLE OVERLAY — RA \(fleet Monad\)\n\nFinds sources\.\n\n/);
    assert.equal(seat.rules[1], 'Never edits papers.');
  });

  it('refuses malformed rows, and names that would be a path or an option', () => {
    for (const roles of [undefined, [], [null], ['Builder'], [{}], [{ role: '../x' }], [{ role: 'a/b' }], [{ role: 'a b' }], [{ role: 'x'.repeat(33) }],
      [{ role: 'B', count: 0 }], [{ role: 'B', count: 10 }], [{ role: 'B', count: '2' }], [{ role: 'B', path: '/etc' }], [{ role: 'B' }, { role: 'b' }],
      [{ role: 'B', description: 5 }], [{ role: 'B', roleOverlay: 5 }], [{ role: 'B', engine: '' }]]) {
      assert.throws(() => plan(roles), { code: 'BAD_REQUEST' }, JSON.stringify(roles));
    }
    for (const name of ['Monad-../../x', 'Monad-a/b', 'Monad-$(id)', 'Monad-a\nb']) {
      assert.throws(() => plan([{ role: 'B' }], { seatNames: { 'Monad-B': name } }), { code: 'BAD_REQUEST' }, name);
    }
  });
});

describe('convertFleet, the signed-in Operator (#3742)', () => {
  const OPERATOR = { kind: 'operator', actor: 'operator:tester' };
  let source;

  /** What exists after a refusal must be what existed before it. @returns {object} */
  const world = () => ({
    projects: store.projects.list().map((p) => p.name).sort(), folders: fs.readdirSync(projectsDir).sort(), groups: store.projectGroups.list().length
  });
  const rulesOf = (id) => store.sessionRules.list({ projectId: id, status: 'active' }).filter((r) => r.content.startsWith('ROLE OVERLAY'));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, stdio: 'pipe' }).toString('utf8').trim();

  beforeEach(() => {
    source = makePmProject('Seed', { skipSharedGroup: true });
  });

  it('creates every seat as an ordinary project, seeds its role rule, and joins it to the source\'s groups', async () => {
    const shared = store.projectGroups.create({ name: 'Docs' });
    store.projectGroups.addMember(shared.id, source.id);
    const out = await fp.convertFleet({
      sourceProjectId: source.id, fleetName: 'Monad', roles: [{ role: 'Builder', count: 2 }, { role: 'RA', engine: 'codex', description: 'Finds sources.' }]
    }, OPERATOR);
    assert.deepEqual(out.failed, []);
    assert.equal(out.mode, 'convert');
    assert.deepEqual(out.seats.map((s) => [s.name, s.engine, s.governed, s.rulesSeeded]),
      [['Monad-Builder-a', 'claude', false, 0], ['Monad-Builder-b', 'claude', false, 0], ['Monad-RA', 'codex', false, 1]]);
    const ra = out.seats[2];
    assert.equal(rulesOf(ra.projectId).length, 1);
    assert.equal(rulesOf(ra.projectId)[0].createdBy, 'operator');
    assert.equal(rulesOf(ra.projectId)[0].kind, 'startup');
    assert.deepEqual(out.groups, [{ id: shared.id, name: 'Docs' }]);
    for (const seat of out.seats) {
      assert.ok(store.projectGroups.listMembers(shared.id).includes(seat.projectId));
      assert.equal(store.control.getOpenForProject(seat.projectId), null, 'no control assignment is made in the Operator\'s name');
    }
    const [event] = store.activity.query({ eventType: 'fleet.converted' });
    assert.equal(event.detail.by, 'operator:tester');
  });

  it('expands: a fleet that already has two members takes one more seat', async () => {
    await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', roles: [{ role: 'PRR' }] }, OPERATOR);
    assert.equal(out.mode, 'expand');
    assert.deepEqual(out.seats.map((s) => s.name), ['Monad-PRR']);
  });

  it('dedicated groups: makes <Fleet>-Shared for the source and seats, reuses it, and keeps the source\'s groups only when asked', async () => {
    const docs = store.projectGroups.create({ name: 'Docs' });
    store.projectGroups.addMember(docs.id, source.id);
    const first = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', groupMode: 'dedicated', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.deepEqual(first.groups.map((g) => g.name), ['Monad-Shared']);
    assert.deepEqual(store.projectGroups.listMembers(first.groups[0].id).sort(), [source.id, ...first.seats.map((s) => s.projectId)].sort());
    const second = await fp.convertFleet({
      sourceProjectId: source.id, fleetName: 'Monad', groupMode: 'dedicated', keepSourceGroups: true, roles: [{ role: 'PRR' }]
    }, OPERATOR);
    assert.deepEqual(second.groups.map((g) => g.name).sort(), ['Docs', 'Monad-Shared']);
    assert.equal(store.projectGroups.list().filter((g) => g.name === 'Monad-Shared').length, 1);
    const none = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', groupMode: 'none', roles: [{ role: 'Observer' }] }, OPERATOR);
    assert.deepEqual(none.groups, []);
  });

  it('clone: each seat is a checkout of the source\'s own origin', async () => {
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', provision: 'clone', engine: 'codex', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.deepEqual(out.failed, []);
    for (const seat of out.seats) {
      const dir = path.join(projectsDir, seat.name);
      assert.equal(git(dir, 'remote', 'get-url', 'origin'), upstreamDir);
      assert.equal(git(dir, 'rev-parse', 'HEAD'), git(upstreamDir, 'rev-parse', 'HEAD'));
      const cfg = store.projectConfig.load(dir);
      assert.equal(cfg.engine, 'codex');
      assert.equal(store.projects.get(seat.projectId).engineId, 'codex');
      assert.equal(cfg.fleetCoordinator, false);
    }
  });

  it('every seat the Operator adds starts with folder trust on (#4267)', async () => {
    for (const [provision, fleetName] of [['empty', 'Monad'], ['clone', 'Dyad']]) {
      const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName, provision, roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
      assert.deepEqual([out.failed, out.warnings.filter((w) => /trust/i.test(w))], [[], []]);
      for (const seat of out.seats) assert.equal(store.projectConfig.load(store.projects.get(seat.projectId).path).acceptFolderTrust, true, seat.name);
    }
  });

  it('a checkout that tracks its own project.json never brings coordinator authority or another engine with it', async () => {
    fs.mkdirSync(path.join(upstreamDir, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(upstreamDir, '.tangleclaw', 'project.json'), JSON.stringify({ engine: 'codex', fleetCoordinator: true }));
    git(upstreamDir, 'add', '-f', '.');
    git(upstreamDir, 'commit', '--quiet', '-m', 'track config');
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', provision: 'clone', engine: 'claude', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.deepEqual(out.failed, []);
    const cfg = store.projectConfig.load(path.join(projectsDir, 'Monad-Builder-a'));
    assert.equal(cfg.fleetCoordinator, false);
    assert.equal(cfg.engine, 'claude');
  });

  it('worktree: each seat is a worktree of the source on its own branch, and needs no origin', async () => {
    git(source.path, 'remote', 'remove', 'origin');
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', provision: 'worktree', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.deepEqual(out.failed, []);
    const dir = path.join(projectsDir, 'Monad-Builder-a');
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'Monad-Builder-a');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), git(source.path, 'rev-parse', 'HEAD'));
    assert.match(git(source.path, 'worktree', 'list'), /Monad-Builder-b/);
  });

  it('never runs a hook of the source repository during a checkout', async () => {
    const ran = path.join(tmpDir, 'hook-ran');
    const hooks = path.join(source.path, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', provision: 'worktree', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.equal(out.seats.length, 2);
    assert.equal(fs.existsSync(ran), false);
  });

  it('a seat whose branch is taken fails alone; the others are made and the branch is untouched', async () => {
    git(source.path, 'branch', 'Monad-Builder-a');
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', provision: 'worktree', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.deepEqual(out.seats.map((s) => s.name), ['Monad-Builder-b']);
    assert.deepEqual(out.failed.map((f) => [f.name, f.code]), [['Monad-Builder-a', 'BRANCH_EXISTS']]);
    assert.equal(fs.existsSync(path.join(projectsDir, 'Monad-Builder-a')), false);
    assert.ok(git(source.path, 'rev-parse', '--verify', 'refs/heads/Monad-Builder-a'));
  });

  describe('a worktree seat\'s branch belongs to the call that made it (PRR-B B1)', () => {
    const refOf = (branch) => git(source.path, 'rev-parse', '--verify', `refs/heads/${branch}`);
    const from = () => ({ mode: 'worktree', path: source.path, originUrl: null, head: git(source.path, 'rev-parse', 'HEAD') });

    it('two requests at once, for names a space and a dash tell apart, each keep their own branch', async () => {
      const ask = (name) => fp.convertFleet({
        sourceProjectId: source.id, fleetName: 'Monad', provision: 'worktree', roles: [{ role: 'X' }], seatNames: { 'Monad-X': name }
      }, OPERATOR);
      store.projects.create({ name: 'Monad-PM', path: path.join(tmpDir, 'monad-pm') });
      const [spaced, dashed] = await Promise.all([ask('Monad-A B'), ask('Monad-A-B')]);
      assert.deepEqual([...spaced.failed, ...dashed.failed], []);
      for (const [name, branch] of [['Monad-A B', 'Monad-A+B'], ['Monad-A-B', 'Monad-A-B']]) {
        assert.equal(git(path.join(projectsDir, name), 'symbolic-ref', '--short', 'HEAD'), branch);
        assert.equal(git(path.join(projectsDir, name), 'rev-parse', 'HEAD'), refOf(branch));
      }
    });

    it('of calls racing for one branch exactly one gets it, and the others leave it standing', async () => {
      const dests = ['a', 'b', 'c', 'd'].map((d) => path.join(tmpDir, 'race', d, 'Monad-X'));
      for (const dest of dests) fs.mkdirSync(path.dirname(dest), { recursive: true });
      const results = await Promise.allSettled(dests.map((dest) => fp._checkoutSeat(from(), dest)));
      assert.deepEqual(results.filter((r) => r.status === 'rejected').map((r) => r.reason.code), ['BRANCH_EXISTS', 'BRANCH_EXISTS', 'BRANCH_EXISTS']);
      const winner = dests[results.findIndex((r) => r.status === 'fulfilled')];
      assert.equal(git(winner, 'rev-parse', 'HEAD'), refOf('Monad-X'));
      assert.deepEqual(dests.filter((dest) => fs.existsSync(dest)), [winner]);
    });

    /**
     * Put a `git` first on PATH that logs every command, runs `onAdd` in place
     * of `worktree add` and fails it, and runs `afterRead` once any command
     * that reads the seat's branch has answered.
     * @returns {() => string} Every git command line so far.
     */
    function interceptGit(t, { onAdd, afterRead = ':' }) {
      const real = execFileSync('/bin/sh', ['-c', 'command -v git']).toString().trim();
      const bin = path.join(tmpDir, 'bin');
      const log = path.join(tmpDir, 'git.log');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'git'), ['#!/bin/sh', `REAL="${real}"`, `echo "$*" >> "${log}"`, 'case "$*" in',
        `*"worktree add"*) ${onAdd}; echo "fatal: no space" >&2; exit 1;;`,
        `*"rev-parse --verify refs/heads/"*|*"for-each-ref"*|*"show-ref"*) "$REAL" "$@"; rc=$?; ${afterRead}; exit $rc;;`,
        'esac', 'exec "$REAL" "$@"', ''].join('\n'), { mode: 0o755 });
      const was = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${was}`;
      t.after(() => { process.env.PATH = was; });
      return () => fs.readFileSync(log, 'utf8');
    }

    /** A commit on top of the source's HEAD that no branch holds yet. @returns {string} */
    const newerCommit = () => git(source.path, 'commit-tree', '-p', 'HEAD', '-m', 'work', 'HEAD^{tree}');

    it('a failed checkout removes its empty folder, keeps the branch, says so, and runs nothing that deletes', async (t) => {
      const start = from();
      const log = interceptGit(t, { onAdd: ':' });
      const dest = path.join(projectsDir, 'Monad-X');
      await assert.rejects(fp._checkoutSeat(start, dest), { code: 'CHECKOUT_FAILED', message: /no space; the branch "Monad-X" it made is still there/ });
      assert.equal(refOf('Monad-X'), start.head);
      assert.equal(fs.existsSync(dest), false);
      assert.match(log(), /worktree add/, 'the stand-in git was the one used');
      assert.doesNotMatch(log(), /branch (-\S+ )*-[dD]|update-ref (-\S+ )*-d|worktree (remove|prune)/);
    });

    it('commits somebody adds to the branch during the failure survive it, no worktree holding them', async (t) => {
      const start = from();
      const work = newerCommit();
      interceptGit(t, { onAdd: `"$REAL" update-ref refs/heads/Monad-X ${work}` });
      await assert.rejects(fp._checkoutSeat(start, path.join(projectsDir, 'Monad-X')), { code: 'CHECKOUT_FAILED' });
      assert.equal(refOf('Monad-X'), work);
    });

    it('nor can a commit landing right after any look at the branch be lost (PRR-A round 2)', async (t) => {
      const start = from();
      const work = newerCommit();
      interceptGit(t, { onAdd: ':', afterRead: `"$REAL" update-ref refs/heads/Monad-X ${work}` });
      await assert.rejects(fp._checkoutSeat(start, path.join(projectsDir, 'Monad-X')), { code: 'CHECKOUT_FAILED' });
      assert.ok([start.head, work].includes(refOf('Monad-X')), 'the branch is still there');
    });
  });

  it('a git failure is reported without the credentials in a remote URL', () => {
    // Current git redacts most of its own messages; older ones and remote
    // helpers do not, so the rule is held here rather than left to git.
    const text = fp._gitFailure({ stderr: 'fatal: unable to access \'https://someone:s3cret@example.invalid/x.git/\': refused' });
    assert.equal(text, 'fatal: unable to access \'https://example.invalid/x.git/\': refused');
    assert.match(fp._gitFailure({ killed: true }), /stopped after 300 seconds/);
  });

  it('a failed clone leaves no folder, and its answer carries no credential from the remote URL', async () => {
    git(source.path, 'remote', 'set-url', 'origin', 'https://someone:s3cret@127.0.0.1:1/none.git');
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', provision: 'clone', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.deepEqual(out.seats, []);
    assert.deepEqual(out.failed.map((f) => f.code), ['CHECKOUT_FAILED', 'CHECKOUT_FAILED']);
    assert.doesNotMatch(JSON.stringify(out), /s3cret/);
    assert.deepEqual(fs.readdirSync(projectsDir), []);
  });

  it('an ext:: remote, which names a command, never runs it even where the user\'s own git config allows the protocol', async (t) => {
    const ran = path.join(tmpDir, 'ext-ran');
    git(source.path, 'remote', 'set-url', 'origin', `ext::touch ${ran}`);
    // The server's own environment stands in for a ~/.gitconfig that allows it.
    const allow = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.ext.allow', GIT_CONFIG_VALUE_0: 'always' };
    Object.assign(process.env, allow);
    t.after(() => { for (const key of Object.keys(allow)) delete process.env[key]; });
    const out = await fp.convertFleet({ sourceProjectId: source.id, fleetName: 'Monad', provision: 'clone', roles: [{ role: 'Builder', count: 2 }] }, OPERATOR);
    assert.deepEqual(out.seats, []);
    assert.equal(fs.existsSync(ran), false);
  });

  it('refuses the whole request, creating nothing, when any part of it cannot stand', async () => {
    const taken = path.join(projectsDir, 'Monad-Taken');
    fs.mkdirSync(taken);
    store.projects.create({ name: 'monad-prr', path: path.join(tmpDir, 'elsewhere') });
    const base = { sourceProjectId: source.id, fleetName: 'Monad', roles: [{ role: 'Builder', count: 2 }] };
    const before = world();
    const cases = [
      ['no source', { ...base, sourceProjectId: undefined }, 'BAD_REQUEST'],
      ['unknown source', { ...base, sourceProjectId: 99999 }, 'NOT_FOUND'],
      ['a path as the fleet', { ...base, fleetName: '../x' }, 'BAD_REQUEST'],
      ['a missing fleet name', { ...base, fleetName: undefined }, 'BAD_REQUEST'],
      ['a client-supplied URL', { ...base, provision: 'clone', originUrl: 'https://evil.example/x' }, 'BAD_REQUEST'],
      ['a client-supplied path', { ...base, path: '/etc' }, 'BAD_REQUEST'],
      ['an unknown provisioning', { ...base, provision: 'copy' }, 'BAD_REQUEST'],
      ['an unknown group mode', { ...base, groupMode: 'all' }, 'BAD_REQUEST'],
      ['an unknown engine', { ...base, engine: 'no-such-engine' }, 'BAD_REQUEST'],
      ['one seat only', { ...base, roles: [{ role: 'Builder' }] }, 'BAD_REQUEST'],
      ['too many seats', { ...base, roles: [{ role: 'A', count: 9 }, { role: 'B', count: 8 }] }, 'BAD_REQUEST'],
      ['a name taken in another case', { ...base, roles: [{ role: 'Builder' }, { role: 'PRR' }] }, 'NAME_COLLISION'],
      ['a folder already there', { ...base, roles: [{ role: 'Builder' }, { role: 'Taken' }] }, 'DEST_DIR_EXISTS']
    ];
    for (const [what, request, code] of cases) {
      await assert.rejects(fp.convertFleet(request, OPERATOR), { code }, what);
      assert.deepEqual(world(), before, what);
    }
    for (const request of [null, [], 'x']) await assert.rejects(fp.convertFleet(request, OPERATOR), { code: 'BAD_REQUEST' });
    for (const caller of [null, undefined, {}, { kind: 'master' }, { kind: 'constructor' }]) {
      await assert.rejects(fp.convertFleet(base, caller), { code: 'CALLER_UNRESOLVED' }, JSON.stringify(caller));
    }
    assert.deepEqual(world(), before);
  });

  it('a source that is only a folder inside someone else\'s repository is not a checkout of its own', async () => {
    const inner = path.join(source.path, 'inner');
    fs.mkdirSync(inner);
    const nested = store.projects.create({ name: 'Nested', path: inner });
    const request = { sourceProjectId: nested.id, fleetName: 'Monad', roles: [{ role: 'Builder', count: 2 }] };
    for (const provision of ['clone', 'worktree']) {
      await assert.rejects(fp.convertFleet({ ...request, provision }, OPERATOR), { code: 'SOURCE_NOT_REPO' }, provision);
    }
  });

  it('refuses a clone without an origin and a worktree without a commit, before creating anything', async () => {
    const empty = path.join(tmpDir, 'empty');
    fs.mkdirSync(empty);
    _tcInitRepo(empty, ['-b', 'main'], { env: GIT_ENV });
    const project = store.projects.create({ name: 'Empty', path: empty });
    const request = { sourceProjectId: project.id, fleetName: 'Monad', roles: [{ role: 'Builder', count: 2 }] };
    await assert.rejects(fp.convertFleet({ ...request, provision: 'clone' }, OPERATOR), { code: 'NO_ORIGIN' });
    await assert.rejects(fp.convertFleet({ ...request, provision: 'worktree' }, OPERATOR), { code: 'SOURCE_HAS_NO_COMMIT' });
    assert.deepEqual(fs.readdirSync(projectsDir), []);
  });
});

describe('convertFleet, a Fleet Coordinator (#3742)', () => {
  const controlGate = require('../lib/control-gate');
  let pm;
  let caller;

  beforeEach(() => {
    controlGate._resetForTests();
    pm = makePmProject('Ariadne-PM');
    makeCoordinator(pm);
    caller = { kind: 'project', projectId: pm.id };
  });
  afterEach(() => controlGate._resetForTests());

  for (const provision of ['clone', 'worktree']) {
    it(`${provision}: makes governed seats in its own fleet and shared group, and a repeat resumes them`, async () => {
      const request = { provision, roles: [{ role: 'Builder', count: 2, description: 'Builds.' }] };
      const out = await fp.convertFleet(request, caller);
      assert.deepEqual(out.failed, []);
      assert.deepEqual(out.seats.map((s) => [s.name, s.created, s.governed]), [['Ariadne-Builder-a', true, true], ['Ariadne-Builder-b', true, true]]);
      assert.deepEqual(out.groups.map((g) => g.name), ['Ariadne-Shared']);
      for (const seat of out.seats) {
        assert.ok(store.control.getOpenForProject(seat.projectId), 'an open control assignment');
        assert.ok(store.projectGroups.listMembers(out.groups[0].id).includes(seat.projectId));
        const overlay = store.sessionRules.list({ projectId: seat.projectId, status: 'active' }).filter((r) => r.content.startsWith('ROLE OVERLAY'));
        assert.equal(overlay.length, 1);
        assert.equal(overlay[0].createdBy, 'system', 'a delegate\'s rule is never recorded as the Operator\'s');
      }
      const again = await fp.convertFleet(request, caller);
      assert.deepEqual(again.seats.map((s) => [s.projectId, s.created]), out.seats.map((s) => [s.projectId, false]));
    });
  }

  it('resumes a worktree seat whose attach was cut off, by the repository it shares', async () => {
    const dest = path.join(projectsDir, 'Ariadne-Arc');
    execFileSync('git', ['-C', pm.path, 'worktree', 'add', '--quiet', '-b', 'Ariadne-Arc', dest], { env: GIT_ENV, stdio: 'pipe' });
    fs.mkdirSync(path.join(dest, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(dest, '.tangleclaw', '.fleet-provisioner-marker.json'), JSON.stringify({ pmProjectId: pm.id }));
    const row = store.projects.create({ name: 'Ariadne-Arc', path: dest });
    const out = await fp.convertFleet({ provision: 'worktree', roles: [{ role: 'Arc' }] }, caller);
    assert.deepEqual(out.failed, []);
    assert.equal(out.seats[0].projectId, row.id);
    assert.ok(store.control.getOpenForProject(row.id));
  });

  it('cannot reach past its own fleet, and nothing is created when it tries', async () => {
    const other = makePmProject('Other-PM');
    const roles = [{ role: 'Builder', count: 2 }];
    const cases = [
      [{ provision: 'clone', roles, sourceProjectId: other.id }, 'SOURCE_NOT_OWN'],
      [{ provision: 'clone', roles, fleetName: 'Other' }, 'OUT_OF_NAMESPACE'],
      [{ provision: 'clone', roles, seatNames: { 'Ariadne-Builder-a': 'Other-X' } }, 'OUT_OF_NAMESPACE'],
      [{ provision: 'clone', roles: [{ role: 'B', count: 9 }] }, 'BAD_REQUEST'],
      [{ provision: 'clone', roles, groupMode: 'none' }, 'BAD_REQUEST'],
      [{ roles }, 'BAD_REQUEST'],
      [{ provision: 'empty', roles }, 'BAD_REQUEST']
    ];
    for (const [request, code] of cases) await assert.rejects(fp.convertFleet(request, caller), { code }, JSON.stringify(request));
    await assert.rejects(fp.convertFleet({ provision: 'clone', roles }, { kind: 'project', projectId: other.id }), { code: 'NOT_FLEET_COORDINATOR' });
    assert.deepEqual(fs.readdirSync(projectsDir), []);
  });

  it('is refused while its own lane is held', async () => {
    makeBoundAssignment(pm.id, pm.id);
    store.getDb().prepare("UPDATE control_assignments SET state = 'held' WHERE project_id = ?").run(pm.id);
    await assert.rejects(fp.convertFleet({ provision: 'clone', roles: [{ role: 'Arc' }] }, caller), { code: 'CONTROL_HELD' });
    assert.deepEqual(fs.readdirSync(projectsDir), []);
  });

  it('stops making seats when its authority goes while an earlier seat is being made', async () => {
    const request = { provision: 'clone', roles: [{ role: 'Builder', count: 2 }] };
    const running = fp.convertFleet(request, caller);
    // The first clone is under way off the event loop: revoke before it lands.
    store.projectConfig.save(pm.path, { ...store.projectConfig.load(pm.path), fleetCoordinator: false });
    const out = await running;
    assert.deepEqual(out.seats.map((s) => s.name), ['Ariadne-Builder-a']);
    assert.deepEqual(out.failed.map((f) => [f.name, f.code]), [['Ariadne-Builder-b', 'NOT_FLEET_COORDINATOR']]);
  });
});

// Kept in this file, not `test/folder-trust.test.js`: these open a store, and
// that file is in the small tier, which forbids one.
describe('turning acceptFolderTrust on seeds the engine\'s store at save time (#3741)', () => {
  const projects = require('../lib/projects');
  let home;
  let savedEnv;
  const claude = () => path.join(home, '.claude.json');
  const codex = () => path.join(home, 'config.toml');
  const events = () => store.activity.query({ eventType: 'project.folder_trust_preseeded' });

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-folder-trust-save-')));
    savedEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    process.env.CLAUDE_CONFIG_DIR = home;
    process.env.CODEX_HOME = home;
    fs.writeFileSync(claude(), '{"theme":"dark"}');
    fs.writeFileSync(codex(), 'model = "x"\n');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** A project of `engine` that has not opted in. @returns {object} */
  function make(engine) {
    const { project: made, errors } = projects.createProject({ name: 'seat', engine });
    assert.ok(made, errors.join('; '));
    const row = store.projects.get(made.id);
    store.projectConfig.save(row.path, { ...store.projectConfig.load(row.path), acceptFolderTrust: false });
    return row;
  }

  it('writes the entry before any launch, once, and records the write', async () => {
    const row = make('claude');
    const first = await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.deepEqual(first.errors, []);
    const wrote = fs.readFileSync(claude(), 'utf8');
    assert.deepEqual(JSON.parse(wrote), { theme: 'dark', projects: { [fs.realpathSync(row.path)]: { hasTrustDialogAccepted: true } } });
    assert.equal(events().length, 1);
    await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.equal(fs.readFileSync(claude(), 'utf8'), wrote, 'a second save changes nothing');
    assert.equal(events().length, 1);
  });

  it('leaves the engine\'s file byte for byte when the option is turned off, also a trust record it wrote itself', async () => {
    make('claude');
    await projects.updateProject('seat', { acceptFolderTrust: true });
    const before = fs.readFileSync(claude(), 'utf8');
    assert.match(before, /hasTrustDialogAccepted/);
    const out = await projects.updateProject('seat', { acceptFolderTrust: false });
    assert.deepEqual([out.errors, out.warnings.filter((w) => /trust/i.test(w))], [[], []]);
    assert.equal(fs.readFileSync(claude(), 'utf8'), before);
  });

  it('says why the engine\'s file was not written, on the save that decided it and on no later one (#4267)', async () => {
    const row = make('claude');
    const trustWarnings = async (updates) => (await projects.updateProject('seat', updates)).warnings.filter((w) => /trust/i.test(w));
    fs.writeFileSync(claude(), 'not json');
    const first = await trustWarnings({ acceptFolderTrust: true });
    assert.equal(first.length, 1);
    assert.match(first[0], /Folder trust is on, but .*because that file could not be understood\. The next launch may stop/);
    assert.deepEqual(await trustWarnings({ acceptFolderTrust: true, medusaEnabled: true }), [], 'a form that sends the value again');

    fs.writeFileSync(codex(), `[projects."${fs.realpathSync(row.path)}"]\ntrust_level = "untrusted"\n`);
    const moved = await trustWarnings({ acceptFolderTrust: true, engine: 'codex' });
    assert.equal(moved.length, 1);
    assert.match(moved[0], /already has another answer for this folder/);

    fs.writeFileSync(claude(), '{}');
    assert.deepEqual(await trustWarnings({ acceptFolderTrust: true, engine: 'claude' }), [], 'written');
    await projects.updateProject('seat', { acceptFolderTrust: false });
    assert.deepEqual(await trustWarnings({ acceptFolderTrust: true }), [], 'already trusted');
  });

  it('writes nothing when the option is turned off, or when another setting is saved', async () => {
    make('claude');
    const before = fs.readFileSync(claude(), 'utf8');
    await projects.updateProject('seat', { acceptFolderTrust: false });
    await projects.updateProject('seat', { medusaEnabled: true });
    assert.equal(fs.readFileSync(claude(), 'utf8'), before);
  });

  it('never overrides a folder the operator marked untrusted', async () => {
    const row = make('claude');
    const denied = JSON.stringify({ projects: { [fs.realpathSync(row.path)]: { hasTrustDialogAccepted: false } } });
    fs.writeFileSync(claude(), denied);
    const out = await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.deepEqual(out.errors, []);
    assert.equal(fs.readFileSync(claude(), 'utf8'), denied);
  });

  it('seeds the engine the same save switches the project to, not the one it leaves', async () => {
    const row = make('claude');
    const before = fs.readFileSync(claude(), 'utf8');
    const out = await projects.updateProject('seat', { engine: 'codex', acceptFolderTrust: true });
    assert.deepEqual(out.errors, []);
    assert.match(fs.readFileSync(codex(), 'utf8'), new RegExp(`\\[projects\\."${fs.realpathSync(row.path)}"\\]\\ntrust_level = "trusted"`));
    assert.equal(fs.readFileSync(claude(), 'utf8'), before);
  });

  it('saves the option even when the engine\'s store cannot be written', async () => {
    const row = make('claude');
    fs.writeFileSync(claude(), 'not json');
    const out = await projects.updateProject('seat', { acceptFolderTrust: true });
    assert.deepEqual(out.errors, []);
    assert.equal(store.projectConfig.load(row.path).acceptFolderTrust, true);
    assert.equal(fs.readFileSync(claude(), 'utf8'), 'not json');
  });
});
