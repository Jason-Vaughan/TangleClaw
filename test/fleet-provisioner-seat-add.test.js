'use strict';

// Admin-PM adds seats to an existing fleet, `fleet-seat-add` (#4364): over the
// real route, with a real store, real repositories and real checkouts. Which
// caller the convert route takes otherwise, and what it does for them, is in
// `test/fleet-provisioner.test.js`.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { initRepo } = require('./_temp-repo');
const { bindProject, sendAs } = require('./_shared-docs-callers');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const controlGate = require('../lib/control-gate');
const controlState = require('../lib/control-state');
const fleetSuccession = require('../lib/fleet-succession');
const fp = require('../lib/fleet-provisioner');
const { createServer } = require('../server');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'tc-test', GIT_AUTHOR_EMAIL: 'tc-test@example.invalid',
  GIT_COMMITTER_NAME: 'tc-test', GIT_COMMITTER_EMAIL: 'tc-test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', HOME: undefined
};
const URL = '/api/v6/fleets/convert';
const LAUNCH = 'admin-launch';
const realLaunch = master.liveMasterLaunchId;

let tmpDir;
let projectsDir;
let server;
let pm;
let group;

/** A git repository with one commit. */
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  initRepo(dir, ['-b', 'main'], { env: GIT_ENV });
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { env: GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'seed'], { env: GIT_ENV, stdio: 'pipe' });
}

/**
 * A `<Fleet>-PM` with its own checkout and origin, both the setting and the
 * role of a Fleet Coordinator, one other project and a `<Fleet>-Shared` group.
 * @param {string} fleet
 * @returns {{pm: object, group: object}}
 */
function makeFleet(fleet) {
  const dir = path.join(tmpDir, `${fleet}-PM`);
  makeRepo(dir);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', path.join(tmpDir, 'upstream')], { env: GIT_ENV, stdio: 'pipe' });
  const lead = store.projects.create({ name: `${fleet}-PM`, path: dir });
  setCoordinator(lead, true);
  store.coordinatorRoles.grant({ roleId: `role_${lead.id}`, projectId: lead.id, role: 'project-manager', note: null, now: new Date().toISOString() });
  store.projects.create({ name: `${fleet}-First`, path: path.join(tmpDir, `${fleet}-First`) });
  const shared = store.projectGroups.create({ name: `${fleet}-Shared` });
  store.projectGroups.addMember(shared.id, lead.id);
  return { pm: lead, group: shared };
}

/** Turn a project's Fleet Coordinator setting on or off. */
function setCoordinator(project, on) {
  store.projectConfig.save(project.path, { ...store.projectConfig.load(project.path), fleetCoordinator: on });
}

/** Put a project's lane in `state`, opening its assignment first if it has none. */
function setLane(project, state) {
  if (!store.control.getOpenForProject(project.id)) {
    store.control.insertAssignment({
      assignment_id: `asg_test_${project.id}`, project_id: project.id, issue_ref: null,
      authority_json: JSON.stringify({ hold: [], stop: [], lifecycle: [], releaseDelegations: {} }),
      bound_session_id: null, bound_launch_id: null, state: 'active', state_generation: 1, created_by_kind: 'operator'
    });
  }
  store.getDb().prepare('UPDATE control_assignments SET state = ? WHERE project_id = ?').run(state, project.id);
}

/**
 * Change the `master` part of the config.
 * @param {(config: object) => void} change
 */
function changeMaster(change) {
  const config = store.config.load();
  config.master = { ...config.master };
  change(config);
  store.config.save(config);
}

/** The Operator's switch, under a version of the permissions list. */
function setGrant(enabled, permissionsVersion = masterAuthority.FLEET_PROVISIONING_PERMISSIONS_VERSION) {
  changeMaster((config) => masterAuthority.applyOperatorFleetProvisioningChange(config,
    enabled ? { enabled, permissionsVersion, actor: 'test-operator' } : { enabled, actor: 'test-operator' }));
}

/** Admin-PM's four headers, with the authority number as it is now. */
function adminHeaders() {
  const config = store.config.load();
  return {
    'x-tangleclaw-role': 'master',
    'x-tangleclaw-launch-id': LAUNCH,
    'x-tangleclaw-authority-generation': String(masterAuthority.getAuthorityState(config).generation),
    Authorization: `Bearer ${config.master.apiToken}`
  };
}

const request = (extra = {}) => ({ sourceProjectId: pm.id, provision: 'clone', roles: [{ role: 'Builder' }], ...extra });
const ask = (extra, headers = adminHeaders()) => sendAs(server, 'POST', URL, request(extra), headers);
const byName = (name) => store.projects.getByNameCaseInsensitive(name);
const events = (type) => store.activity.query({ eventType: type, limit: 100 });
const twoSeats = { roles: [{ role: 'Builder', count: 2 }] };

/** Everything a call can create, to compare before and after a refusal. */
function everythingMade() {
  return {
    folders: fs.readdirSync(projectsDir).sort(),
    projects: store.projects.list().map((p) => p.name).sort(),
    rules: store.sessionRules.list({}).length,
    members: store.projectGroups.list().map((g) => [g.name, store.projectGroups.listMembers(g.id).length]),
    assignments: store.control.listOpen().map((row) => [row.project_id, row.authority_json])
  };
}

/**
 * Run `act` at the moment the project of that name is registered: its
 * checkout is done, and neither its assignment nor its group is there.
 */
async function whileMaking(name, act, run) {
  const create = store.projects.create;
  store.projects.create = (row) => {
    const made = create(row);
    if (row.name === name) act();
    return made;
  };
  try {
    return await run();
  } finally {
    store.projects.create = create;
  }
}

/** Refused with this status and code, and nothing was made. */
async function refusedWhole(run, status, code, text) {
  const before = everythingMade();
  const out = await run();
  assert.deepEqual([out.status, out.data.code], [status, code], JSON.stringify(out.data));
  if (text) assert.match(out.data.error, text);
  assert.deepEqual(everythingMade(), before);
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-seat-'));
  projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir);
  makeRepo(path.join(tmpDir, 'upstream'));
  store._setBasePath(path.join(tmpDir, 'home'));
  store.init();
  store.config.save({ ...store.config.load(), projectsDir });
  controlGate._resetForTests();
  ({ pm, group } = makeFleet('Ariadne'));
  master.liveMasterLaunchId = () => ({ launchId: LAUNCH, answered: true, cause: null });
  changeMaster((config) => {
    config.master.accessLevel = 'write';
    config.master.apiTokenEnabled = true;
    masterAuthority.ensureApiTokenWhenEnabled(config);
  });
  setGrant(true);
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  master.liveMasterLaunchId = realLaunch;
  controlGate._resetForTests();
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('a seat Admin-PM adds', () => {
  for (const provision of ['clone', 'worktree']) {
    it(`${provision}: is what the coordinator's own seat is, except that its rules are proposals`, async () => {
      const roles = [{ role: 'Builder', count: 1, description: 'Builds things.' }];
      const mine = await ask({ provision, roles, seatNames: { 'Ariadne-Builder': 'Ariadne-F' } });
      assert.equal(mine.status, 201, JSON.stringify(mine.data));
      const own = await sendAs(server, 'POST', URL, { provision, roles, seatNames: { 'Ariadne-Builder': 'Ariadne-G' } }, bindProject(pm).headers);
      assert.equal(own.status, 201, JSON.stringify(own.data));

      const [seat] = mine.data.seats;
      const [other] = own.data.seats;
      assert.deepEqual([seat.name, seat.created, seat.governed, seat.rulesProposed, seat.rulesSeeded], ['Ariadne-F', true, true, 1, undefined]);
      assert.deepEqual(mine.data.groups, [{ id: group.id, name: 'Ariadne-Shared' }]);
      assert.deepEqual(store.projectGroups.getByProject(seat.projectId).map((g) => g.id), [group.id]);

      const row = store.control.getOpenForProject(seat.projectId);
      const theirs = store.control.getOpenForProject(other.projectId);
      // The seat's own id is in it; apart from that the two are the same.
      assert.equal(row.authority_json, theirs.authority_json.replaceAll(`"project:${other.projectId}"`, `"project:${seat.projectId}"`));
      assert.ok(!row.authority_json.includes('master'), 'none for Admin-PM');
      assert.equal(row.created_by_kind, 'master-fleet-provisioned');
      const config = (id) => {
        const { defaultLaunchMode, acceptFolderTrust, fleetCoordinator } = store.projectConfig.load(store.projects.get(id).path);
        return { defaultLaunchMode, acceptFolderTrust, fleetCoordinator };
      };
      assert.deepEqual(config(seat.projectId), config(other.projectId));

      const rules = (id, status) => store.sessionRules.list({ projectId: id, status }).map((r) => r.content);
      assert.deepEqual(rules(seat.projectId, 'proposed').filter((r) => r.startsWith('ROLE OVERLAY')).length, 1);
      assert.deepEqual(rules(seat.projectId, 'active'), rules(other.projectId, 'active').filter((r) => !r.startsWith('ROLE OVERLAY')), 'only the built-in floor is active');
      assert.equal(fs.existsSync(path.join(store.projects.get(seat.projectId).path, '.tangleclaw', '.fleet-provisioner-marker.json')), false);
    });
  }

  it('is recorded once, with who, for which fleet, the group and the seats', async () => {
    const out = await ask(twoSeats);
    const recorded = events('master.fleet-provisioning-mutation');
    assert.equal(recorded.length, 1);
    const { detail } = recorded[0];
    assert.deepEqual(detail, {
      action: 'fleet-seat-add', actor: 'master', authorityGeneration: masterAuthority.getAuthorityState(store.config.load()).generation,
      projectId: pm.id, fleetName: 'Ariadne', group: { id: group.id, name: 'Ariadne-Shared' },
      seats: out.data.seats.map((s) => ({ projectId: s.projectId, name: s.name })), failed: []
    });
    assert.equal(events('fleet.converted')[0].detail.by, 'master');
  });

  it('joins the group the call names, one of the coordinator\'s', async () => {
    const core = store.projectGroups.create({ name: 'Ariadne-Core' });
    await refusedWhole(() => ask({ sharedGroup: 'Ariadne-Core' }), 409, 'SHARED_GROUP_UNRESOLVED');
    store.projectGroups.addMember(core.id, pm.id);
    const out = await ask({ sharedGroup: 'Ariadne-Core' });
    assert.deepEqual(store.projectGroups.getByProject(out.data.seats[0].projectId).map((g) => g.id), [core.id]);
  });
});

describe('who may add one', () => {
  it('the grant, the token, the number and the list it was given under all count', async () => {
    const good = adminHeaders();
    const number = 'x-tangleclaw-authority-generation';
    const { [number]: _none, ...noNumber } = good;
    await refusedWhole(() => ask({}, noNumber), 400, 'AUTHORITY_GENERATION_REQUIRED');
    await refusedWhole(() => ask({}, { ...good, [number]: String(Number(good[number]) - 1) }), 409, 'AUTHORITY_GENERATION_STALE');
    await refusedWhole(() => ask({}, { ...good, Authorization: 'Bearer wrong' }), 401, 'INVALID_MASTER_API_TOKEN');

    setGrant(false);
    await refusedWhole(() => ask(), 403, 'FLEET_PROVISIONING_DISABLED');
    setGrant(true, 1);
    await refusedWhole(() => ask(), 403, 'FLEET_PROVISIONING_CONSENT_OUTDATED', /off and on again/);
    setGrant(true);
    assert.equal((await ask()).status, 201);
  });

  it('nobody else gets in by saying so', async () => {
    const { headers } = bindProject(byName('Ariadne-First'));
    await refusedWhole(() => ask({}, headers), 403, 'NOT_FLEET_COORDINATOR');
    await refusedWhole(() => ask({}, { ...adminHeaders(), 'x-tangleclaw-launch-id': 'an-older-launch' }), 403, 'LAUNCH_BINDING_INVALID');
    await refusedWhole(() => sendAs(server, 'POST', URL, request()), 403, 'LAUNCH_BINDING_REQUIRED');
    await refusedWhole(() => ask({ kind: 'master' }), 400, 'BAD_REQUEST', /does not take: kind/);
  });
});

describe('what the call may say (C1)', () => {
  it('refuses the Operator\'s fields, a path, an address or an authority, and more than 8 seats over all roles', async () => {
    for (const extra of [
      { groupMode: 'inherit' }, { keepSourceGroups: true }, { path: tmpDir }, { originUrl: 'https://example.invalid/x.git' },
      { authority: { hold: ['master'] } }, { provision: 'empty' }, { provision: undefined }, { sourceProjectId: undefined }, { sourceProjectId: String(pm.id) },
      { roles: [{ role: 'Builder', path: tmpDir }] }, { roles: [{ role: 'A', count: 4 }, { role: 'B', count: 5 }] }
    ]) await refusedWhole(() => ask(extra), 400, 'BAD_REQUEST');
  });

  it('the project named must be a Fleet Coordinator, with a fleet, and the fleet its own', async () => {
    await refusedWhole(() => ask({ fleetName: 'Other' }), 403, 'OUT_OF_NAMESPACE');
    await refusedWhole(() => ask({ sourceProjectId: byName('Ariadne-First').id }), 403, 'NOT_FLEET_COORDINATOR');
    await refusedWhole(() => ask({ sourceProjectId: 99999 }), 404, 'NOT_FOUND');
    setCoordinator(pm, false);
    await refusedWhole(() => ask(), 403, 'NOT_FLEET_COORDINATOR');
    setCoordinator(pm, true);
    store.projects.delete(byName('Ariadne-First').id);
    await refusedWhole(() => ask(twoSeats), 400, 'BAD_REQUEST', /not a fleet yet/);
  });

  it('a name outside the fleet, and one that belongs to a fleet with a longer prefix, are refused (C3)', async () => {
    await refusedWhole(() => ask({ seatNames: { 'Ariadne-Builder': 'Other-X' } }), 403, 'OUT_OF_NAMESPACE');
    const web = makeFleet('Ariadne-Web');
    for (const name of ['Ariadne-Web-F', 'Ariadne-web-F']) {
      await refusedWhole(() => ask({ seatNames: { 'Ariadne-Builder': name } }), 403, 'OUT_OF_NAMESPACE', /fleet of "Ariadne-Web-PM"/);
    }
    await refusedWhole(() => ask({ roles: [{ role: 'Web-Builder' }] }), 403, 'OUT_OF_NAMESPACE');
    const own = await ask({ sourceProjectId: web.pm.id, roles: [{ role: 'F' }] });
    assert.deepEqual(own.data.seats.map((s) => s.name), ['Ariadne-Web-F']);

    // A project that only has such a name leads no fleet.
    store.projects.create({ name: 'Ariadne-Doc-PM', path: path.join(tmpDir, 'Ariadne-Doc-PM') });
    assert.equal((await ask({ roles: [{ role: 'Doc-Writer' }] })).status, 201);
  });

  it('projects of the fleet with the longer prefix do not make this one a fleet', async () => {
    makeFleet('Ariadne-Web');
    store.projects.delete(byName('Ariadne-First').id);
    await refusedWhole(() => ask(), 400, 'BAD_REQUEST', /not a fleet yet/);
  });

  it('a seat that is finished is not written to, whoever made it', async () => {
    await ask({ roles: [{ role: 'F' }] });
    await refusedWhole(() => ask({ roles: [{ role: 'F', description: 'Another job.' }] }), 409, 'NAME_COLLISION');
    assert.equal((await sendAs(server, 'POST', URL, { provision: 'clone', roles: [{ role: 'G' }] }, bindProject(pm).headers)).status, 201);
    await refusedWhole(() => ask({ roles: [{ role: 'G' }] }), 409, 'NAME_COLLISION');
    await refusedWhole(() => ask({ roles: [{ role: 'New' }, { role: 'G' }] }), 409, 'NAME_COLLISION');
  });
});

describe('the coordinator\'s baton', () => {
  /** Two deciders, the coordinator first, failing over by itself when the holder is offline. */
  function govern(batonHolderId = pm.id) {
    const second = byName('Ariadne-First');
    store.projectGroups.addMember(group.id, second.id);
    const set = fleetSuccession.updateSettings(group.id, {
      primaryDeciderId: pm.id, backupDeciderIds: [second.id], failoverPolicy: 'auto-when-offline-or-rotating', batonHolderId
    }, { expectedRevision: 0, actor: 'test-operator' });
    assert.ok(set.ok, JSON.stringify(set));
    return second;
  }

  it('is read and never moved: an offline coordinator that holds it is helped and keeps it', async () => {
    const second = govern();
    bindProject(second);
    const before = store.fleetGovernance.get(group.id);
    const out = await ask();
    assert.equal(out.status, 201, JSON.stringify(out.data));
    assert.deepEqual(store.fleetGovernance.get(group.id), before);
    assert.equal(events('fleet.baton_moved').length, 0);
  });

  it('held by another decider, or by nobody on the roster, refuses the call', async () => {
    const second = govern();
    const before = store.fleetGovernance.get(group.id);
    store.fleetGovernance.setBaton(group.id, second.id, { expectedRevision: before.revision, updatedBy: 'test-operator' });
    await refusedWhole(() => ask(), 403, 'NOT_BATON_HOLDER');
    store.projectGroups.removeMember(group.id, second.id);
    await refusedWhole(() => ask(), 409, 'BATON_UNRESOLVED');
  });
});

describe('what ends while seats are made (C2)', () => {
  /** From now on tmux says this about the live Admin-PM session. */
  const adminSession = (launchId, answered = true) => { master.liveMasterLaunchId = () => ({ launchId, answered, cause: answered ? null : 'timeout' }); };
  const sessionEndings = [
    ['Admin-PM\'s session ends', () => adminSession(null), 'ADMIN_GRANT_WITHDRAWN', /LAUNCH_BINDING_INVALID, master-launch-stale/],
    ['another session of Admin-PM takes its place', () => adminSession('a-newer-launch'), 'ADMIN_GRANT_WITHDRAWN', /LAUNCH_BINDING_INVALID, master-launch-stale/],
    ['Admin-PM\'s session cannot be read', () => adminSession(null, false), 'ADMIN_GRANT_WITHDRAWN', /LAUNCH_BINDING_INVALID, master-unverifiable/]
  ];
  const endings = [
    ...sessionEndings,
    ['the switch is turned off', () => setGrant(false), 'ADMIN_GRANT_WITHDRAWN'],
    ['the switch is turned off and on, which makes a new number', () => { setGrant(false); setGrant(true); }, 'ADMIN_GRANT_WITHDRAWN'],
    ['the token is turned off', () => changeMaster((config) => { config.master.apiTokenEnabled = false; }), 'ADMIN_GRANT_WITHDRAWN'],
    ['the coordinator is held', () => setLane(pm, 'held'), 'CONTROL_HELD'],
    ['the coordinator is stopped', () => setLane(pm, 'stopped'), 'CONTROL_STOPPED'],
    ['the coordinator loses its authority', () => setCoordinator(pm, false), 'NOT_FLEET_COORDINATOR'],
    ['the coordinator leaves the group', () => store.projectGroups.removeMember(group.id, pm.id), 'SHARED_GROUP_UNRESOLVED']
  ];
  for (const [what, end, code, why] of endings) {
    it(`${what}: the seat under way gets no assignment and no group, and the next is not begun`, async () => {
      const out = await whileMaking('Ariadne-Builder-b', end, () => ask({ roles: [{ role: 'Builder', count: 3 }] }));
      assert.equal(out.status, 207, JSON.stringify(out.data));
      assert.deepEqual(out.data.seats.map((s) => s.name), ['Ariadne-Builder-a']);
      assert.equal(out.data.failed[0].code, code);
      if (why) assert.match(out.data.failed[0].message, why);
      assert.deepEqual(out.data.failed.map((f) => f.name), ['Ariadne-Builder-b', 'Ariadne-Builder-c']);
      const cut = byName('Ariadne-Builder-b');
      assert.equal(store.control.getOpenForProject(cut.id), null);
      assert.deepEqual(store.projectGroups.getByProject(cut.id), []);
      assert.deepEqual(events('master.fleet-provisioning-mutation')[0].detail.failed.map((f) => f.name), ['Ariadne-Builder-b', 'Ariadne-Builder-c']);
      assert.deepEqual(fs.readdirSync(projectsDir).sort(), ['Ariadne-Builder-a', 'Ariadne-Builder-b']);
    });
  }

  for (const [what, end, code, why] of [...sessionEndings, ['the switch is turned off', () => setGrant(false), 'ADMIN_GRANT_WITHDRAWN']]) {
    it(`${what} between two seats: the finished one stays whole, and the next is not begun`, async () => {
      const join = store.projectGroups.addMember;
      // Joining the group is the last thing done for a seat.
      store.projectGroups.addMember = (...args) => { const joined = join(...args); end(); return joined; };
      let out;
      try { out = await ask(twoSeats); } finally { store.projectGroups.addMember = join; }
      assert.equal(out.status, 207, JSON.stringify(out.data));
      assert.deepEqual(out.data.seats.map((s) => s.name), ['Ariadne-Builder-a']);
      assert.deepEqual(out.data.failed.map((f) => [f.name, f.code]), [['Ariadne-Builder-b', code]]);
      if (why) assert.match(out.data.failed[0].message, why);
      const whole = byName('Ariadne-Builder-a');
      assert.ok(store.control.getOpenForProject(whole.id));
      assert.deepEqual(store.projectGroups.getByProject(whole.id).map((g) => g.id), [group.id]);
      assert.ok(!byName('Ariadne-Builder-b'));
      assert.deepEqual(fs.readdirSync(projectsDir), ['Ariadne-Builder-a'], 'no checkout was begun');
    });
  }

  it('a held coordinator is not helped at all, and a HOLD in another fleet stops nothing', async () => {
    const other = makeFleet('Other');
    setLane(other.pm, 'held');
    assert.equal((await ask({ roles: [{ role: 'F' }] })).status, 201);
    setLane(pm, 'held');
    await refusedWhole(() => ask({ roles: [{ role: 'G' }] }), 423, 'CONTROL_HELD');
  });
});

describe('two callers and one seat (C4)', () => {
  const coordinator = () => sendAs(server, 'POST', URL, { provision: 'clone', roles: [{ role: 'F' }] }, bindProject(pm).headers);
  const command = () => sendAs(server, 'POST', '/api/tc/fleet/provision', { members: [{ name: 'Ariadne-F' }] }, bindProject(pm).headers);
  const admin = () => ask({ roles: [{ role: 'F' }] });

  for (const [what, first, second] of [
    ['Admin-PM first, then the coordinator', admin, coordinator],
    ['the coordinator first, then Admin-PM', coordinator, admin],
    ['Admin-PM first, then the coordinator\'s command', admin, command],
    ['the command first, then Admin-PM', command, admin],
    ['Admin-PM twice', admin, admin]
  ]) {
    it(`${what}: one makes the whole seat, the other gets NAME_COLLISION`, async () => {
      // The second call comes when the seat is registered and not yet governed:
      // that is when it looks like one that was cut off.
      let late;
      const won = await whileMaking('Ariadne-F', () => { late = second(); }, async () => {
        const out = await first();
        return { out, late: await late };
      });
      assert.ok([200, 201].includes(won.out.status), JSON.stringify(won.out.data));
      assert.deepEqual([won.late.status, won.late.data.code], [409, 'NAME_COLLISION'], JSON.stringify(won.late.data));
      const seat = byName('Ariadne-F');
      assert.ok(store.control.getOpenForProject(seat.id));
      assert.deepEqual(store.projectGroups.getByProject(seat.id).map((g) => g.id), [group.id]);
    });
  }

  it('both at the same moment make it once', async () => {
    const outs = await Promise.all([admin(), coordinator()]);
    assert.deepEqual(outs.map((o) => o.status).sort(), [201, 409], JSON.stringify(outs.map((o) => o.data)));
    assert.equal(outs.find((o) => o.status === 409).data.code, 'NAME_COLLISION');
  });

  it('the name is free again when making the seat failed', async () => {
    execFileSync('git', ['-C', pm.path, 'remote', 'set-url', 'origin', path.join(tmpDir, 'nowhere')], { env: GIT_ENV, stdio: 'pipe' });
    assert.equal((await admin()).data.code, 'CHECKOUT_FAILED');
    execFileSync('git', ['-C', pm.path, 'remote', 'set-url', 'origin', path.join(tmpDir, 'upstream')], { env: GIT_ENV, stdio: 'pipe' });
    assert.equal((await admin()).status, 201);
  });
});

describe('a seat that was cut off is finished by either caller', () => {
  const roles = [{ role: 'F', description: 'Builds.' }];
  const coordinator = () => sendAs(server, 'POST', URL, { provision: 'clone', roles }, bindProject(pm).headers);
  const admin = () => ask({ roles });
  /** Cut `run` off before the seat's assignment, or between that and its group. */
  const cutOff = {
    'before its assignment': (run) => whileMaking('Ariadne-F', () => store.projectGroups.removeMember(group.id, pm.id), run)
      .finally(() => store.projectGroups.addMember(group.id, pm.id)),
    'between its assignment and its group': async (run) => {
      const add = store.projectGroups.addMember;
      store.projectGroups.addMember = () => { throw new Error('cut off'); };
      try { return await run(); } finally { store.projectGroups.addMember = add; }
    }
  };
  for (const [when, cut] of Object.entries(cutOff)) {
    for (const [who, first, second] of [['begun by the coordinator, finished by Admin-PM', coordinator, admin], ['begun by Admin-PM, finished by the coordinator', admin, coordinator]]) {
      it(`${when}: ${who}`, async () => {
        assert.notEqual((await cut(first)).status, 201);
        const seat = byName('Ariadne-F');
        assert.deepEqual(store.projectGroups.getByProject(seat.id), []);
        const out = await second();
        assert.equal(out.status, 201, JSON.stringify(out.data));
        assert.deepEqual(out.data.seats.map((s) => [s.projectId, s.created]), [[seat.id, false]]);
        assert.deepEqual(store.projectGroups.getByProject(seat.id).map((g) => g.id), [group.id]);
        assert.deepEqual(JSON.parse(store.control.getOpenForProject(seat.id).authority_json).lifecycle, [`project:${pm.id}`]);
      });
    }
  }

  it('its rules are not proposed twice, also not one the Operator has rejected', async () => {
    const cut = cutOff['before its assignment'];
    await cut(admin);
    const overlays = () => store.sessionRules.list({ projectId: byName('Ariadne-F').id }).filter((r) => r.content.startsWith('ROLE OVERLAY'));
    assert.deepEqual(overlays().map((r) => r.status), ['proposed']);
    store.sessionRules.setStatus(overlays()[0].id, 'rejected');
    assert.equal((await admin()).status, 201);
    assert.deepEqual(overlays().map((r) => r.status), ['rejected']);
  });

  const others = {
    'the Operator opened': (seat) => setLane(seat, 'active'),
    'Admin-PM opened for another coordinator': (seat) => controlState.createForMasterFleetProvisionedAssignment({
      targetProjectId: seat.id, authority: controlState.seatAuthority(byName('Ariadne-First').id, seat.id)
    })
  };
  for (const [what, open] of Object.entries(others)) {
    it(`an assignment ${what} is not taken for the seat's own`, async () => {
      await cutOff['before its assignment'](coordinator);
      open(byName('Ariadne-F'));
      const out = await admin();
      assert.deepEqual([out.status, out.data.code], [409, 'CONTROL_BIND_FAILED']);
      assert.deepEqual(store.projectGroups.getByProject(byName('Ariadne-F').id), []);
    });
  }
});

it('the Operator\'s own call is as before: no number, no baton, rules active', async () => {
  const out = await fp.convertFleet({ sourceProjectId: pm.id, fleetName: 'Ariadne', roles: [{ role: 'F', description: 'Builds.' }] }, { kind: 'operator', actor: 'someone' });
  assert.deepEqual([out.seats[0].governed, out.seats[0].rulesSeeded, out.seats[0].rulesProposed], [false, 1, undefined]);
  assert.deepEqual([events('master.fleet-provisioning-mutation').length, events('fleet.converted')[0].detail.by], [0, 'someone']);
});
