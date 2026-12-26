'use strict';

// `tc fleet provision --shared-group` (#4363): which group a coordinator's new
// seats join, and what is asked again before each of them. Same store, real
// repositories and real clones as `test/fleet-provisioner.test.js`.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { initRepo } = require('./_temp-repo');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const controlGate = require('../lib/control-gate');
const fp = require('../lib/fleet-provisioner');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'tc-test', GIT_AUTHOR_EMAIL: 'tc-test@example.invalid',
  GIT_COMMITTER_NAME: 'tc-test', GIT_COMMITTER_EMAIL: 'tc-test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', HOME: undefined
};

let tmpDir;
let projectsDir;
let pm;
let coreGroup;

/**
 * A git repository with one commit.
 * @param {string} dir
 * @returns {void}
 */
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  initRepo(dir, ['-b', 'main'], { env: GIT_ENV });
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { env: GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'seed'], { env: GIT_ENV, stdio: 'pipe' });
}

/**
 * A group, with the coordinator in it unless told otherwise.
 * @param {string} name
 * @param {boolean} [joined]
 * @returns {object} The group.
 */
function makeGroup(name, joined = true) {
  const group = store.projectGroups.create({ name });
  if (joined) store.projectGroups.addMember(group.id, pm.id);
  return group;
}

/** Everything a call can create, to compare before and after a refusal. */
function everythingMade() {
  return {
    folders: fs.readdirSync(projectsDir).sort(),
    projects: store.projects.list().map((p) => p.name).sort(),
    members: store.projectGroups.list().map((g) => [g.name, store.projectGroups.listMembers(g.id).length]),
    assignments: store.control.listOpen().map((row) => row.project_id)
  };
}

/**
 * Run `act` at the moment the seat of that name is registered: its folder is
 * made, and neither its assignment nor its group is.
 * @param {string} name
 * @param {() => void} act
 * @param {() => Promise<*>} run
 * @returns {Promise<*>} What `run` gave.
 */
async function whileMaking(name, act, run) {
  const create = store.projects.create;
  store.projects.create = (row) => {
    if (row.name === name) act();
    return create(row);
  };
  try {
    return await run();
  } finally {
    store.projects.create = create;
  }
}

/** Give the coordinator an open control assignment in `state`. */
function setLane(state) {
  if (!store.control.getOpenForProject(pm.id)) {
    store.control.insertAssignment({
      assignment_id: 'asg_test_pm', project_id: pm.id, issue_ref: null,
      authority_json: JSON.stringify({ hold: [], stop: [], lifecycle: [], releaseDelegations: {} }),
      bound_session_id: null, bound_launch_id: null, state: 'active', state_generation: 1, created_by_kind: 'operator'
    });
  }
  store.getDb().prepare('UPDATE control_assignments SET state = ? WHERE project_id = ?').run(state, pm.id);
}

const seat = (role) => ({ name: `Ariadne-${role}`, engine: 'claude' });
const groupsOf = (projectId) => store.projectGroups.getByProject(projectId).map((g) => g.name).sort();

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-group-'));
  projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir);
  makeRepo(path.join(tmpDir, 'upstream'));
  store._setBasePath(tmpDir);
  store.init();
  store.config.save({ ...store.config.load(), projectsDir });
  controlGate._resetForTests();

  const dir = path.join(tmpDir, 'Ariadne-PM');
  makeRepo(dir);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', path.join(tmpDir, 'upstream')], { env: GIT_ENV, stdio: 'pipe' });
  pm = store.projects.create({ name: 'Ariadne-PM', path: dir });
  store.projectConfig.save(dir, { ...store.projectConfig.load(dir), fleetCoordinator: true });
  store.coordinatorRoles.grant({ roleId: 'role_pm', projectId: pm.id, role: 'project-manager', note: null, now: new Date().toISOString() });
  coreGroup = makeGroup('Ariadne-Core');
});

afterEach(() => {
  controlGate._resetForTests();
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('the group new seats join', () => {
  it('is the one named, by its name or its id, and only that one', async () => {
    makeGroup('Ariadne-Shared');
    const byName = await fp.provisionFleet(pm.id, [seat('Arc')], { sharedGroup: 'Ariadne-Core' });
    const byId = await fp.provisionFleet(pm.id, [seat('INT')], { sharedGroup: coreGroup.id });
    for (const out of [byName, byId]) {
      assert.deepEqual(out.sharedGroup, { id: coreGroup.id, name: 'Ariadne-Core' });
      assert.deepEqual(groupsOf(out.provisioned[0].projectId), ['Ariadne-Core']);
      assert.ok(store.control.getOpenForProject(out.provisioned[0].projectId), 'governed like every other seat');
    }
  });

  it('is <Prefix>-Shared when none is named, as before', async () => {
    const shared = makeGroup('Ariadne-Shared');
    const out = await fp.provisionFleet(pm.id, [seat('Arc')]);
    assert.deepEqual(out.sharedGroup, { id: shared.id, name: 'Ariadne-Shared' });
    assert.deepEqual(groupsOf(out.provisioned[0].projectId), ['Ariadne-Shared']);
  });

  it('is never chosen for the caller: with one group of another name the call is refused, and the answer names it', async () => {
    const before = everythingMade();
    await assert.rejects(fp.provisionFleet(pm.id, [seat('Arc')]), (err) => {
      assert.equal(err.code, 'SHARED_GROUP_UNRESOLVED');
      assert.match(err.message, /"Ariadne-Shared"; only the Operator can create that group/);
      assert.ok(err.message.includes(`--shared-group: "Ariadne-Core" (${coreGroup.id})`), err.message);
      return true;
    });
    assert.deepEqual(everythingMade(), before);
  });

  it('a group the coordinator is not in reads the same as one that does not exist, by name and by id', async () => {
    const foreign = makeGroup('Secret-Core', false);
    const before = everythingMade();
    const refusal = async (sharedGroup) => {
      let message;
      await assert.rejects(fp.provisionFleet(pm.id, [seat('Arc')], { sharedGroup }), (err) => {
        assert.equal(err.code, 'SHARED_GROUP_UNRESOLVED');
        message = err.message.replace(sharedGroup, '<asked>');
        return true;
      });
      return message;
    };
    const none = await refusal('No-Such-Group');
    assert.equal(await refusal('Secret-Core'), none);
    assert.equal(await refusal(foreign.id), none);
    assert.equal(await refusal('ariadne-core'), none, 'upper and lower case count');
    assert.ok(none.includes('"Ariadne-Core"') && !none.includes('Secret'), none);
    assert.deepEqual(everythingMade(), before);
  });

  it('is not picked when the text stands for two groups, one by its id and one by its name', async () => {
    const twin = makeGroup(coreGroup.id);
    const before = everythingMade();
    await assert.rejects(fp.provisionFleet(pm.id, [seat('Arc')], { sharedGroup: coreGroup.id }), (err) => {
      assert.equal(err.code, 'SHARED_GROUP_UNRESOLVED');
      assert.ok(err.message.includes('more than one group') && err.message.includes(twin.id), err.message);
      return true;
    });
    assert.deepEqual(everythingMade(), before);
  });

  it('says so when the coordinator is in no group, and lists at most 20 of many', async () => {
    for (let i = 0; i < 22; i += 1) makeGroup(`G${String(i).padStart(2, '0')}`);
    await assert.rejects(fp.provisionFleet(pm.id, [seat('Arc')]), (err) => {
      assert.equal(err.message.match(/"[^"]+" \([^)]+\)/g).length, 20);
      assert.match(err.message, / and 3 more$/);
      return true;
    });
    for (const group of store.projectGroups.getByProject(pm.id)) store.projectGroups.removeMember(group.id, pm.id);
    await assert.rejects(fp.provisionFleet(pm.id, [seat('Arc')]), { code: 'SHARED_GROUP_UNRESOLVED', message: /It is in no group at all$/ });
  });

  it('refuses what is no name, and a field it does not know, before anything else', async () => {
    const before = everythingMade();
    for (const sharedGroup of ['', '  ', 7, null, ['Ariadne-Core'], 'x'.repeat(201)]) {
      await assert.rejects(fp.provisionFleet(pm.id, [seat('Arc')], { sharedGroup }), { code: 'BAD_REQUEST', message: /^sharedGroup must be/ });
    }
    await assert.rejects(fp.provisionFleet(pm.id, [seat('Arc')], { sharedgroup: 'Ariadne-Core' }), { code: 'BAD_REQUEST', message: /does not take: sharedgroup/ });
    assert.deepEqual(everythingMade(), before);
  });

  it('stays the same group when it is renamed and another takes its name while a seat is made', async () => {
    const out = await whileMaking('Ariadne-Arc', () => {
      store.projectGroups.update(coreGroup.id, { name: 'Ariadne-Renamed' });
      makeGroup('Ariadne-Core', false);
    }, () => fp.provisionFleet(pm.id, [seat('Arc'), seat('INT')], { sharedGroup: 'Ariadne-Core' }));
    for (const made of out.provisioned) assert.deepEqual(groupsOf(made.projectId), ['Ariadne-Renamed']);
  });

  it('a coordinator that leaves the group meanwhile gets no assignment and no membership for that seat', async () => {
    await assert.rejects(whileMaking('Ariadne-INT', () => store.projectGroups.removeMember(coreGroup.id, pm.id),
      () => fp.provisionFleet(pm.id, [seat('Arc'), seat('INT')], { sharedGroup: 'Ariadne-Core' })),
    { code: 'SHARED_GROUP_UNRESOLVED', message: /no longer a member of the group "Ariadne-Core".*Done before that: Ariadne-Arc$/ });
    const cut = store.projects.getByNameCaseInsensitive('Ariadne-INT');
    assert.equal(store.control.getOpenForProject(cut.id), null);
    assert.deepEqual(groupsOf(cut.id), []);
  });

  it('a seat that is already bound keeps the groups it has', async () => {
    const other = makeGroup('Ariadne-Other');
    const first = await fp.provisionFleet(pm.id, [seat('Arc')], { sharedGroup: 'Ariadne-Core' });
    const again = await fp.provisionFleet(pm.id, [seat('Arc')], { sharedGroup: other.id });
    assert.deepEqual([again.provisioned[0].created, again.provisioned[0].projectId], [false, first.provisioned[0].projectId]);
    assert.deepEqual(groupsOf(first.provisioned[0].projectId), ['Ariadne-Core']);
  });
});

describe('what a coordinator must still be is asked before each seat', () => {
  /**
   * Send one request as the coordinator's verified session.
   * @param {string} url
   * @param {object} body
   * @returns {Promise<{status: number, data: object}>}
   */
  async function ask(url, body) {
    const { createServer } = require('../server');
    const { bindProject, sendAs } = require('./_shared-docs-callers');
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      return await sendAs(server, 'POST', url, body, bindProject(pm).headers);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  for (const [state, code] of [['held', 'CONTROL_HELD'], ['stopped', 'CONTROL_STOPPED']]) {
    it(`a ${state} lane makes nothing, and one ${state} after the first seat makes no second`, async () => {
      const body = { members: [seat('Arc'), seat('INT')], sharedGroup: 'Ariadne-Core' };
      setLane(state);
      const before = everythingMade();
      const refused = await ask('/api/tc/fleet/provision', body);
      assert.deepEqual([refused.status, refused.data.code], [423, code]);
      assert.deepEqual(everythingMade(), before);

      setLane('active');
      const cut = await whileMaking('Ariadne-Arc', () => setLane(state), () => ask('/api/tc/fleet/provision', body));
      assert.deepEqual([cut.status, cut.data.code], [423, code]);
      assert.match(cut.data.error, /Done before that: Ariadne-Arc$/);
      assert.deepEqual(fs.readdirSync(projectsDir), ['Ariadne-Arc']);

      setLane('active');
      const rest = await ask('/api/tc/fleet/provision', body);
      assert.equal(rest.status, 200);
      assert.deepEqual(rest.data.provisioned.map((s) => [s.name, s.created]), [['Ariadne-Arc', false], ['Ariadne-INT', true]]);
      assert.deepEqual(rest.data.sharedGroup, { id: coreGroup.id, name: 'Ariadne-Core' });
    });
  }

  it('a coordinator whose authority is revoked after the first seat makes no second', async () => {
    const revoke = () => store.projectConfig.save(pm.path, { ...store.projectConfig.load(pm.path), fleetCoordinator: false });
    await assert.rejects(whileMaking('Ariadne-Arc', revoke,
      () => fp.provisionFleet(pm.id, [seat('Arc'), seat('INT')], { sharedGroup: 'Ariadne-Core' })), { code: 'NOT_FLEET_COORDINATOR' });
    assert.deepEqual(fs.readdirSync(projectsDir), ['Ariadne-Arc']);
  });

  it('the route refuses a field it does not know', async () => {
    const out = await ask('/api/tc/fleet/provision', { members: [seat('Arc')], group: 'Ariadne-Core' });
    assert.deepEqual([out.status, out.data.code], [400, 'BAD_REQUEST']);
    assert.match(out.data.error, /does not take: group/);
  });

  it('the convert route takes the group from a coordinator, and refuses it from the Operator', async () => {
    const roles = [{ role: 'Arc' }];
    const made = await ask('/api/v6/fleets/convert', { provision: 'clone', roles, sharedGroup: 'Ariadne-Core' });
    assert.equal(made.status, 201);
    assert.deepEqual(made.data.groups, [{ id: coreGroup.id, name: 'Ariadne-Core' }]);
    assert.deepEqual(groupsOf(made.data.seats[0].projectId), ['Ariadne-Core']);
    await assert.rejects(fp.convertFleet({ sourceProjectId: pm.id, fleetName: 'Ariadne', roles: [{ role: 'INT' }], sharedGroup: 'Ariadne-Core' },
      { kind: 'operator', actor: 'someone' }), { code: 'BAD_REQUEST', message: /groupMode/ });
  });
});

describe('tc fleet provision --shared-group', () => {
  const verb = require('../lib/tc-verbs').VERB_ROSTER.find((v) => v.id === 'fleet');
  const provisioned = [{ name: 'Ariadne-Arc', projectId: 7, created: true, warnings: [] }];

  /**
   * Run the command against a stand-in server.
   * @param {string[]} args
   * @param {object} [answer]
   * @returns {Promise<{out: object, sent: object[]}>}
   */
  async function run(args, answer = {}) {
    const sent = [];
    const out = await verb.run({
      argv: ['provision', ...args],
      postJson: async (_url, body) => { sent.push(JSON.parse(JSON.stringify(body))); return { provisioned, pendingControlBinds: [], ...answer }; }
    });
    return { out, sent };
  }

  it('sends the group, wherever it stands, and prints the one the server used', async () => {
    const answer = { sharedGroup: { id: 'g1', name: 'Ariadne Core' } };
    for (const args of [['--shared-group', 'Ariadne Core', '--member', 'Ariadne-Arc'], ['--member', 'Ariadne-Arc', '--shared-group', 'Ariadne Core']]) {
      const { out, sent } = await run(args, answer);
      assert.deepEqual(sent, [{ members: [{ name: 'Ariadne-Arc' }], sharedGroup: 'Ariadne Core' }]);
      assert.deepEqual(out, { code: 0, stdout: 'Provisioned:\n  Ariadne-Arc (project 7): created\nNew seats join the group "Ariadne Core" (g1).\n' });
    }
  });

  it('sends what it always sent when the flag is not there', async () => {
    assert.deepEqual((await run(['--member', 'Ariadne-Arc'])).sent, [{ members: [{ name: 'Ariadne-Arc' }] }]);
  });

  it('fails, naming what stands, when an older server did not use the group', async () => {
    const { out } = await run(['--member', 'Ariadne-Arc', '--shared-group', 'Ariadne-Core']);
    assert.equal(out.code, 1);
    assert.match(out.stdout, /Ariadne-Arc \(project 7\): created/);
    assert.match(out.stderr, /older than --shared-group/);
  });

  it('refuses the flag twice and without a value, sending nothing', async () => {
    for (const args of [['--shared-group', 'A', '--shared-group', 'B'], ['--shared-group'], ['--shared-group', ''], ['--shared-group', '--member', 'Ariadne-Arc']]) {
      const { out, sent } = await run(['--member', 'Ariadne-Arc', ...args]);
      assert.equal(out.code, 1);
      assert.match(out.stderr, /--shared-group .*\nusage: /);
      assert.deepEqual(sent, []);
    }
  });
});
