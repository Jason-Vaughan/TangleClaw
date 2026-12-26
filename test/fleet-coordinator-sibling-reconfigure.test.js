'use strict';

/*
 * Route-level coverage for #3455, Architect Ruling A683-3455-1: PATCH
 * /api/projects/:name's route-LOCAL admission policy for a sibling the
 * caller does not own itself. #3455's own "Problem" section reads as if no
 * coordinator admission exists today -- stale against #3335 (already
 * shipped: `sharedDocsAccess.canChangeProject` already admits a verified
 * Fleet Coordinator for ANY field on a sibling in its own `<Prefix>-*`
 * namespace, deliberately unrestricted by field). The ruling: narrow this
 * ONE route, not `canChangeProject` itself (left untouched for every other
 * route family) -- ANY non-operator, non-self caller here, whether a #3335
 * coordinator or a #2824 delegate, is limited to the safe runtime-config
 * allowlist (engine, model, effort, defaultLaunchMode), atomically: the
 * whole request is refused the moment even one field outside it is
 * present, never partially applied.
 *
 * `rename` and `launchSequence.recoveryMode` stay Operator-only
 * unconditionally regardless of caller kind (checked before any of this
 * admission logic runs at all); a cross-fleet target is refused because
 * neither authority check can ever prove authority over it.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setLevel, setConsoleStream } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { createServer } = require('../server');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const sharedDocsAccess = require('../lib/shared-docs-access');
const { bindProject, sendAs, operatorHeaders } = require('./_shared-docs-callers');

/** Make `project` a verified Fleet Coordinator: the flag on disk, the role in the DB. */
function makeCoordinator(project) {
  const config = store.projectConfig.load(project.path);
  store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
  store.coordinatorRoles.grant({
    roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
  });
}

describe('PATCH /api/projects/:name — governed sibling reconfigure (#3455, Architect Ruling A683-3455-1)', () => {
  let tmpDir;
  let server;
  let projectsDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sibling-reconfigure-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeProject(name, engine) {
    const dir = path.join(projectsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return store.projects.create({ name, path: dir, engine: engine || 'claude' });
  }

  /**
   * Grant `delegateProject` #2824 lifecycle authority over `targetProject`
   * through a real open control assignment, as the operator -- the same
   * fixture test/api-sessions.test.js's own #2824 describe block uses.
   * @returns {Promise<string>} Assignment id
   */
  async function grantLifecycleAuthority(targetProject, delegateProject) {
    const res = await sendAs(server, 'POST', '/api/control/assignments', {
      projectId: targetProject.id, requestId: crypto.randomUUID(), issueRef: '#2824',
      authority: { lifecycle: [`project:${delegateProject.id}`] }
    }, operatorHeaders(server));
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.assignment.assignmentId;
  }

  /**
   * Run `fn`, capturing every INFO-level server log line emitted while it
   * runs, and return the one line containing "Governed sibling reconfigure"
   * — the #3455/#3504 audit trail. Throws if none was emitted.
   * @param {() => Promise<void>} fn
   * @returns {Promise<string>}
   */
  async function captureAuditLogLine(fn) {
    const lines = [];
    setLevel('info');
    setConsoleStream({ write: (line) => lines.push(line) });
    try {
      await fn();
    } finally {
      setConsoleStream(null);
      setLevel('error');
    }
    const match = lines.find((l) => l.includes('Governed sibling reconfigure'));
    assert.ok(match, `no sibling-reconfigure audit line was emitted; captured: ${JSON.stringify(lines)}`);
    return match;
  }

  describe('verified Fleet Coordinator (#3335), narrowed at this route', () => {
    it('admits an allowlisted field (engine) on a sibling in its namespace', async () => {
      const pm = makeProject('TC-Reconf1-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf1-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex' }, pmBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.engine, 'codex');
    });

    it('preserves an explicit defaultLaunchMode across a coordinator-driven engine change', async () => {
      const pm = makeProject('TC-Reconf2-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf2-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex', defaultLaunchMode: 'bypassPermissions' }, pmBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.defaultLaunchMode, 'bypassPermissions');
    });

    it('control: an engine change with no explicit defaultLaunchMode still resets to default (unchanged existing behavior)', async () => {
      const pm = makeProject('TC-Reconf3-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf3-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex' }, pmBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.defaultLaunchMode, 'default');
    });

    it('refuses a field OUTSIDE the safe allowlist, even though #3335 itself would otherwise admit it', async () => {
      const pm = makeProject('TC-Reconf4-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf4-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { tags: ['coordinator-tag'] }, pmBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'FORBIDDEN');
      // Nothing applied: a non-coordinator read of the same project confirms
      // the atomic refusal, not a partial write.
      assert.equal(store.projects.getByName(target.name).tags.length, 0);
    });

    it('refuses a mixed body atomically: one allowlisted field plus one forbidden field is refused in full, not applied partially', async () => {
      const pm = makeProject('TC-Reconf5-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf5-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex', tags: ['coordinator-tag'] }, pmBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'FORBIDDEN');
      const row = store.projects.getByName(target.name);
      assert.equal(row.engineId, 'claude', 'the allowlisted half must not be applied when the body as a whole is refused');
      assert.equal(row.tags.length, 0);
    });

    it('rename stays Operator-only unconditionally, even for a verified Fleet Coordinator', async () => {
      const pm = makeProject('TC-Reconf6-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf6-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { name: 'TC-Reconf6-Lane-Renamed' }, pmBind.headers);

      assert.equal(res.status, 403);
    });

    it('launchSequence.recoveryMode stays Operator-only unconditionally, even for a verified Fleet Coordinator', async () => {
      const pm = makeProject('TC-Reconf7-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf7-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { launchSequence: { recoveryMode: 'auto' } }, pmBind.headers);

      assert.equal(res.status, 403);
    });

    it('cross-fleet: refuses a project OUTSIDE its own fleet namespace, even for an allowlisted field', async () => {
      const pm = makeProject('TC-Reconf8-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const outsider = makeProject('Other-Lane-Reconf8', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(outsider.name)}`,
        { engine: 'codex' }, pmBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OTHER_PROJECT');
    });
  });

  describe('#2824 delegated lifecycle authority, narrowed identically', () => {
    it('admits an allowlisted field (engine) on the delegated target', async () => {
      const delegate = makeProject('Delegate-Reconf9');
      const target = makeProject('Target-Reconf9', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex' }, delegateBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.engine, 'codex');
    });

    it('refuses a field OUTSIDE the safe allowlist', async () => {
      const delegate = makeProject('Delegate-Reconf10');
      const target = makeProject('Target-Reconf10', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { tags: ['new-tag'] }, delegateBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'FORBIDDEN');
      assert.equal(store.projects.getByName(target.name).tags.length, 0);
    });

    it('refuses a mixed body atomically', async () => {
      const delegate = makeProject('Delegate-Reconf11');
      const target = makeProject('Target-Reconf11', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex', tags: ['new-tag'] }, delegateBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'FORBIDDEN');
      assert.equal(store.projects.getByName(target.name).engineId, 'claude');
    });

    it('rename stays Operator-only unconditionally, even for a delegate with lifecycle authority', async () => {
      const delegate = makeProject('Delegate-Reconf12');
      const target = makeProject('Target-Reconf12', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { name: 'Target-Reconf12-Renamed' }, delegateBind.headers);

      assert.equal(res.status, 403);
    });

    it('refuses a session with no lifecycle authority grant at all, trying to reconfigure another project', async () => {
      const plain = makeProject('Plain-Reconf13');
      const target = makeProject('Target-Reconf13', 'claude');
      const plainBind = bindProject(plain);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex' }, plainBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OTHER_PROJECT');
    });
  });

  describe('#3504 — audit trail distinguishes verified actor class and includes effort', () => {
    it('a Fleet-Coordinator-only caller is recorded as verifiedFleetCoordinator=true, verifiedDelegatedLifecycle=false, "by a Fleet Coordinator"', async () => {
      const pm = makeProject('TC-Reconf14-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf14-Lane', 'claude');
      store.projectConfig.save(target.path, { ...store.projectConfig.load(target.path), effort: 'low' });

      const line = await captureAuditLogLine(async () => {
        const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
          { effort: 'high' }, pmBind.headers);
        assert.equal(res.status, 200, JSON.stringify(res.data));
      });

      assert.ok(line.includes('by a Fleet Coordinator'), `message should name the Fleet Coordinator class: ${line}`);
      assert.ok(!line.includes('by a session with delegated lifecycle authority'), `message should not name the delegate class: ${line}`);
      assert.ok(line.includes('verifiedFleetCoordinator=true'), `missing verifiedFleetCoordinator=true: ${line}`);
      assert.ok(line.includes('verifiedDelegatedLifecycle=false'), `missing verifiedDelegatedLifecycle=false: ${line}`);
      assert.ok(line.includes('effort={"from":"low","to":"high"}'), `effort before/after missing or wrong: ${line}`);
    });

    it('a #2824 delegated-lifecycle-only caller is recorded as verifiedFleetCoordinator=false, verifiedDelegatedLifecycle=true, "by a session with delegated lifecycle authority" — never mislabeled as a Fleet Coordinator', async () => {
      const delegate = makeProject('Delegate-Reconf15');
      const target = makeProject('Target-Reconf15', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);
      store.projectConfig.save(target.path, { ...store.projectConfig.load(target.path), effort: 'medium' });

      const line = await captureAuditLogLine(async () => {
        const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
          { effort: 'high' }, delegateBind.headers);
        assert.equal(res.status, 200, JSON.stringify(res.data));
      });

      assert.ok(line.includes('by a session with delegated lifecycle authority'), `message should name the delegate class: ${line}`);
      assert.ok(!line.includes('by a Fleet Coordinator'), `message must not say "by a Fleet Coordinator" for a non-coordinator delegate (#3504's own regression): ${line}`);
      assert.ok(line.includes('verifiedFleetCoordinator=false'), `missing verifiedFleetCoordinator=false: ${line}`);
      assert.ok(line.includes('verifiedDelegatedLifecycle=true'), `missing verifiedDelegatedLifecycle=true: ${line}`);
      assert.ok(line.includes('effort={"from":"medium","to":"high"}'), `effort before/after missing or wrong: ${line}`);
    });

    it('a caller who is BOTH a verified Fleet Coordinator AND a #2824 delegate over the same target is recorded with both flags true', async () => {
      const pm = makeProject('TC-Reconf16-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf16-Lane', 'claude');
      await grantLifecycleAuthority(target, pm);

      const line = await captureAuditLogLine(async () => {
        const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
          { engine: 'codex' }, pmBind.headers);
        assert.equal(res.status, 200, JSON.stringify(res.data));
      });

      assert.ok(line.includes('by a Fleet Coordinator with delegated lifecycle authority'), `message should name both classes: ${line}`);
      assert.ok(line.includes('verifiedFleetCoordinator=true'), `missing verifiedFleetCoordinator=true: ${line}`);
      assert.ok(line.includes('verifiedDelegatedLifecycle=true'), `missing verifiedDelegatedLifecycle=true: ${line}`);
    });
  });

  describe('a governed fleet decides its seats\' engine, model, effort and launch mode (#4264)', () => {
    const STORED = { model: 'claude-opus-5-6', effort: 'high', defaultLaunchMode: 'plan' };
    const CHANGES = {
      engine: ['codex'], model: ['claude-sonnet-5-6', null], effort: ['low', null], defaultLaunchMode: ['acceptEdits', 'default']
    };
    const realLiveMasterLaunchId = master.liveMasterLaunchId;
    let serial = 0;

    after(() => { master.liveMasterLaunchId = realLiveMasterLaunchId; });

    /** Make `project` a seat of a new group; `governed` saves the group's governance row. */
    function joinFleet(project, name, governed) {
      const group = store.projectGroups.create({ name });
      store.projectGroups.addMember(group.id, project.id);
      if (governed) {
        store.fleetGovernance.write(group.id, {
          primaryDeciderId: project.id, backupDeciderIds: [], failoverPolicy: 'manual', batonHolderId: project.id, fleetRules: []
        }, { expectedRevision: 0, updatedBy: 'test' });
      }
      return group;
    }

    /** A Claude seat with a stored model, effort and launch mode, in a group of its own. */
    function makeSeat(governed) {
      serial += 1;
      const seat = makeProject(`Lock${serial}-Lane`);
      store.projectConfig.save(seat.path, { ...store.projectConfig.load(seat.path), ...STORED });
      const group = joinFleet(seat, `lock-fleet-${serial}`, governed);
      return { seat, group };
    }

    const urlOf = (seat) => `/api/projects/${encodeURIComponent(seat.name)}`;
    const storedOf = (seat) => {
      const { engine, model, effort, defaultLaunchMode, tags } = store.projectConfig.load(seat.path);
      return { row: store.projects.getByName(seat.name).engineId, engine, model, effort, defaultLaunchMode, tags };
    };

    it('refuses the operator every change of the four values, whatever else the request carries, and writes nothing', async () => {
      const { seat, group } = makeSeat(true);
      const before = storedOf(seat);
      for (const [field, values] of Object.entries(CHANGES)) {
        for (const value of values) {
          for (const more of [{}, { tags: ['mixed'] }, { name: `${seat.name}-New` }, { acceptFolderTrust: true }]) {
            const body = { ...more, [field]: value };
            const res = await sendAs(server, 'PATCH', urlOf(seat), body, operatorHeaders(server));
            assert.equal(res.status, 409, `${JSON.stringify(body)} answered ${JSON.stringify(res.data)}`);
            assert.equal(res.data.code, 'FLEET_MANAGED');
            assert.deepEqual(res.data.fields, [field]);
            assert.deepEqual(res.data.fleets, [{ id: group.id, name: group.name }]);
            assert.ok(res.data.error.includes(seat.name) && res.data.error.includes(group.name), res.data.error);
          }
        }
      }
      assert.deepEqual(storedOf(seat), before);
      assert.equal(store.projectConfig.load(seat.path).acceptFolderTrust === true, false);
    });

    it('lets the operator save everything else, with the four values sent as they are stored', async () => {
      const { seat } = makeSeat(true);
      for (const body of [{ tags: ['a'] }, { engine: 'claude', ...STORED, tags: ['b'] }, { acceptFolderTrust: true, engine: 'claude' }]) {
        const res = await sendAs(server, 'PATCH', urlOf(seat), body, operatorHeaders(server));
        assert.equal(res.status, 200, `${JSON.stringify(body)} answered ${JSON.stringify(res.data)}`);
      }
      const bare = makeProject('Lock-Bare');
      joinFleet(bare, 'lock-bare', true);
      const res = await sendAs(server, 'PATCH', urlOf(bare),
        { engine: 'claude', model: null, effort: null, defaultLaunchMode: 'default' }, operatorHeaders(server));
      assert.equal(res.status, 200, `nothing stored is the same as null and "default": ${JSON.stringify(res.data)}`);
    });

    it('leaves a seat of a group without a saved governance row to its Project Settings', async () => {
      const { seat } = makeSeat(false);
      for (const [field, [value]] of Object.entries(CHANGES).reverse()) {
        const res = await sendAs(server, 'PATCH', urlOf(seat), { [field]: value }, operatorHeaders(server));
        assert.equal(res.status, 200, `${field} answered ${JSON.stringify(res.data)}`);
      }
      assert.equal(storedOf(seat).row, 'codex');
    });

    it('leaves the seat\'s own session, its Fleet Coordinator, a delegate and the Master to their own grants', async () => {
      const callers = {
        'its own session': async (seat) => bindProject(seat).headers,
        'its Fleet Coordinator': async (seat) => {
          const pm = makeProject(`${seat.name.split('-')[0]}-PM`);
          makeCoordinator(pm);
          return bindProject(pm).headers;
        },
        'a delegate': async (seat) => {
          const delegate = makeProject(`Delegate-of-${seat.name}`);
          await grantLifecycleAuthority(seat, delegate);
          return bindProject(delegate).headers;
        },
        'the Master': async () => {
          master.liveMasterLaunchId = () => ({ launchId: 'm-lock', answered: true, cause: null });
          const config = store.config.load();
          if (config.master && typeof config.master === 'object') config.master = { ...config.master };
          const { generation } = masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'test-operator' });
          config.master.apiTokenEnabled = true;
          masterAuthority.ensureApiTokenWhenEnabled(config);
          store.config.save(config);
          return {
            'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'm-lock', Authorization: `Bearer ${config.master.apiToken}`,
            [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(generation)
          };
        }
      };
      for (const [who, headersFor] of Object.entries(callers)) {
        const { seat } = makeSeat(true);
        const headers = await headersFor(seat);
        const fields = who === 'the Master' ? ['defaultLaunchMode', 'engine'] : ['defaultLaunchMode', 'effort', 'model', 'engine'];
        for (const field of fields) {
          const res = await sendAs(server, 'PATCH', urlOf(seat), { [field]: CHANGES[field][0] }, headers);
          assert.equal(res.status, 200, `${who}, ${field}: ${JSON.stringify(res.data)}`);
        }
        assert.equal(storedOf(seat).row, 'codex', who);
      }
    });

    it('names both fleets of a seat that has two, and ends with the last membership, the values kept', async () => {
      const { seat, group } = makeSeat(true);
      const second = joinFleet(seat, `lock-second-${serial}`, true);
      const shared = joinFleet(seat, `lock-shared-${serial}`, false);
      const change = () => sendAs(server, 'PATCH', urlOf(seat), { effort: 'low' }, operatorHeaders(server));
      const both = await change();
      assert.deepEqual(both.data.fleets.map((f) => f.id).sort(), [group.id, second.id].sort());
      store.projectGroups.removeMember(group.id, seat.id);
      assert.equal((await change()).status, 409);
      store.projectGroups.removeMember(second.id, seat.id);
      assert.deepEqual(store.projectGroups.getByProject(seat.id).map((g) => g.id), [shared.id]);
      assert.equal(storedOf(seat).effort, 'high', 'leaving a fleet changes no value');
      assert.equal((await change()).status, 200);
    });

    it('refuses when the stored values cannot be read, for there is nothing to compare with', async () => {
      const { seat } = makeSeat(true);
      fs.writeFileSync(path.join(seat.path, '.tangleclaw', 'project.json'), '{ broken');
      const res = await sendAs(server, 'PATCH', urlOf(seat), { effort: 'low' }, operatorHeaders(server));
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'PROJECT_CONFIG_UNREADABLE');
    });

    it('tells the pages which groups decide, and which members are archived', async () => {
      const { seat, group } = makeSeat(true);
      const shared = joinFleet(seat, `lock-plain-${serial}`, false);
      const listed = await sendAs(server, 'GET', urlOf(seat), undefined, operatorHeaders(server));
      assert.deepEqual(Object.fromEntries(listed.data.groups.map((g) => [g.id, g.governed])), { [group.id]: true, [shared.id]: false });
      const members = async () => (await sendAs(server, 'GET', `/api/groups/${group.id}/members`, undefined, operatorHeaders(server))).data.members;
      assert.deepEqual((await members()).map((m) => [m.id, m.archived]), [[seat.id, false]]);
      store.projects.archive(seat.id);
      assert.deepEqual((await members()).map((m) => [m.id, m.archived]), [[seat.id, true]]);
    });
  });

  describe('a launch mode whose warning nobody would see is the operator\'s to allow (#4316)', () => {
    const realLiveMasterLaunchId = master.liveMasterLaunchId;
    let seq = 0;
    after(() => { master.liveMasterLaunchId = realLiveMasterLaunchId; });

    /** The sentence each caller gets; the mode and engine are the profile's own labels. */
    const refusal = (name, mode, engine) => `"${name}" would start without the launch mode picker, so nobody would see the `
      + `warning that ${mode} carries on ${engine}. Only the Operator can allow that: in Fleet Settings for a seat of a governed `
      + 'fleet, otherwise in the project\'s settings. Nothing in this request was applied.';

    /** A seat with its picker off unless `config` says otherwise. */
    function makeSeat(prefix, engine, config) {
      const target = makeProject(`${prefix}-Lane`, engine);
      store.projectConfig.save(target.path, { ...store.projectConfig.load(target.path), engine, showLaunchModePicker: false, ...config });
      return target;
    }

    /** Grant the Master its fleet-provisioning calls and answer its headers. */
    function masterHeaders() {
      master.liveMasterLaunchId = () => ({ launchId: 'm-4316', answered: true, cause: null });
      const config = store.config.load();
      config.master = config.master || {};
      const { generation } = masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'test-operator' });
      config.master.apiTokenEnabled = true;
      masterAuthority.ensureApiTokenWhenEnabled(config);
      store.config.save(config);
      return {
        'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'm-4316', Authorization: `Bearer ${config.master.apiToken}`,
        [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(generation)
      };
    }

    const callers = {
      'a Fleet Coordinator': async (prefix) => {
        const pm = makeProject(`${prefix}-PM`);
        makeCoordinator(pm);
        return bindProject(pm).headers;
      },
      'a session with delegated lifecycle authority': async (prefix, target) => {
        const delegate = makeProject(`Delegate-${prefix}`);
        await grantLifecycleAuthority(target, delegate);
        return bindProject(delegate).headers;
      },
      'the Master under its provisioning grant': async () => masterHeaders()
    };

    /** Send `body` and assert that the answer is a refusal that left the seat as it was. */
    async function refused(target, body, headers) {
      const before = JSON.stringify(store.projectConfig.load(target.path));
      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`, body, headers);
      assert.equal(res.status, 403, JSON.stringify(res.data));
      assert.equal(JSON.stringify(store.projectConfig.load(target.path)), before, 'nothing may be written');
      assert.equal(store.projects.getByName(target.name).engineId, target.engineId, 'the engine may not change either');
      return res.data;
    }

    for (const [who, headersFor] of Object.entries(callers)) {
      it(`gives ${who} one answer, with the flag and without it`, async () => {
        const prefix = `TC-Hidden${++seq}`;
        const target = makeSeat(prefix, 'claude');
        const headers = await headersFor(prefix, target);
        for (const flag of [{}, { confirmBypassHidden: true }, { confirmBypassHidden: false }]) {
          const data = await refused(target, { engine: 'codex', defaultLaunchMode: 'bypassPermissions', ...flag }, headers);
          assert.equal(data.code, 'OPERATOR_ONLY');
          assert.equal(data.error, refusal(target.name, 'Bypass', 'Codex'));
          assert.doesNotMatch(data.error, /confirmBypassHidden/);
        }
      });

      it(`answers ${who} from the field list where that sentence would not be true`, async () => {
        const prefix = `TC-Hidden${++seq}`;
        const target = makeSeat(prefix, 'claude');
        const shown = makeSeat(`${prefix}-Shown`, 'claude', { showLaunchModePicker: true });
        const stored = makeSeat(`${prefix}-Stored`, 'claude', { defaultLaunchMode: 'bypassPermissions' });
        const byMaster = who.startsWith('the Master');
        const cases = [
          // The stored mode does carry a warning here, so only the missing mode decides.
          ['no launch mode', stored, byMaster ? { showLaunchModePicker: false } : { model: 'any-model' }],
          ['a mode without a warning', target, { defaultLaunchMode: 'acceptEdits' }],
          ['an unknown mode', target, { defaultLaunchMode: 'no-such-mode' }],
          ['a picker that is shown', shown, { defaultLaunchMode: 'bypassPermissions' }]
        ];
        const headers = new Map();
        for (const [what, seat, body] of cases) {
          if (!headers.has(seat)) headers.set(seat, await headersFor(seat.name.replace(/-Lane$/, ''), seat));
          const data = await refused(seat, { ...body, confirmBypassHidden: true }, headers.get(seat));
          assert.equal(data.code, byMaster ? 'PROJECT_READ_ONLY' : 'FORBIDDEN', what);
          assert.doesNotMatch(data.error, /launch mode picker|no-such-mode|confirmBypassHidden/, what);
        }
      });
    }

    it('gives the same answer to a change of the model alone on a seat already in such a mode', async () => {
      const target = makeSeat('TC-HiddenModel', 'claude', { defaultLaunchMode: 'bypassPermissions' });
      const headers = await callers['a Fleet Coordinator']('TC-HiddenModel');
      const data = await refused(target, { model: 'any-model' }, headers);
      assert.equal(data.code, 'OPERATOR_ONLY');
      assert.equal(data.error, refusal(target.name, 'Bypass', 'Claude Code'));
    });

    it('answers the Master the same when it is the one that turns the picker off', async () => {
      const target = makeSeat('TC-HiddenPicker', 'claude', { defaultLaunchMode: 'bypassPermissions', showLaunchModePicker: true });
      const data = await refused(target, { showLaunchModePicker: false }, masterHeaders());
      assert.equal(data.error, refusal(target.name, 'Bypass', 'Claude Code'));
    });

    it('asks for the Master\'s grant before anything else', async () => {
      const target = makeSeat('TC-HiddenNoGrant', 'claude');
      const headers = masterHeaders();
      const config = store.config.load();
      const { generation } = masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: false, actor: 'test-operator' });
      store.config.save(config);
      const data = await refused(target, { defaultLaunchMode: 'bypassPermissions' },
        { ...headers, [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(generation) });
      assert.equal(data.code, 'FLEET_PROVISIONING_DISABLED');
    });

    it('keeps the plain field refusal when another forbidden field is in the request', async () => {
      const target = makeSeat('TC-HiddenMixed', 'claude');
      const headers = await callers['a Fleet Coordinator']('TC-HiddenMixed');
      const data = await refused(target, { defaultLaunchMode: 'bypassPermissions', confirmBypassHidden: true, tags: ['x'] }, headers);
      assert.equal(data.code, 'FORBIDDEN');
    });

    it('leaves a request that is not well formed, and a config that cannot be read, to the answers they had', async () => {
      const target = makeSeat('TC-HiddenOdd', 'claude');
      const headers = await callers['a Fleet Coordinator']('TC-HiddenOdd');
      const url = `/api/projects/${encodeURIComponent(target.name)}`;
      const odd = await sendAs(server, 'PATCH', url,
        { model: { toString: 1, valueOf: 1 }, defaultLaunchMode: 'bypassPermissions' }, headers);
      assert.equal(odd.status, 400, JSON.stringify(odd.data));
      assert.equal(odd.data.error, 'model must be a non-empty string or null');

      fs.writeFileSync(path.join(target.path, '.tangleclaw', 'project.json'), '{ not json');
      const unread = await sendAs(server, 'PATCH', url, { defaultLaunchMode: 'bypassPermissions' }, headers);
      assert.equal(unread.status, 409, JSON.stringify(unread.data));
      assert.equal(unread.data.code, 'PROJECT_CONFIG_UNREADABLE');
    });

    it('still lets a coordinator set what needs no confirmation', async () => {
      const target = makeSeat('TC-HiddenFine', 'claude');
      const shown = makeSeat('TC-HiddenFine-Shown', 'claude', { showLaunchModePicker: true });
      const headers = await callers['a Fleet Coordinator']('TC-HiddenFine');
      for (const [seat, mode] of [[target, 'acceptEdits'], [shown, 'bypassPermissions']]) {
        const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(seat.name)}`, { defaultLaunchMode: mode }, headers);
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal(res.data.defaultLaunchMode, mode);
      }
    });

    it('leaves the operator and the project\'s own session as they were: told of the flag, and free to send it', async () => {
      const advice = 'hiding the launch-mode picker with default mode "bypassPermissions" removes its warning from the launch flow '
        + '— resend with confirmBypassHidden: true to confirm';
      for (const [name, headersOf] of [['HiddenOperator', () => operatorHeaders(server)], ['HiddenOwn', (t) => bindProject(t).headers]]) {
        const target = makeSeat(name, 'claude');
        const url = `/api/projects/${encodeURIComponent(target.name)}`;
        const headers = headersOf(target);
        const first = await sendAs(server, 'PATCH', url, { defaultLaunchMode: 'bypassPermissions' }, headers);
        assert.equal(first.status, 400, JSON.stringify(first.data));
        assert.equal(first.data.error, advice);
        const second = await sendAs(server, 'PATCH', url, { defaultLaunchMode: 'bypassPermissions', confirmBypassHidden: true }, headers);
        assert.equal(second.status, 200, JSON.stringify(second.data));
        assert.equal(second.data.defaultLaunchMode, 'bypassPermissions');
      }
    });
  });

  describe('unaffected: own-project and operator behavior', () => {
    it('self-service is unaffected: a project patching its own engine still succeeds, any field', async () => {
      const target = makeProject('Self-Reconf14', 'claude');
      const selfBind = bindProject(target);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { tags: ['self-tag'] }, selfBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.deepEqual(res.data.tags, ['self-tag']);
    });

    it('folder trust is the Operator\'s alone: refused on presence for every other caller, on every branch, with nothing applied (#4267)', async () => {
      const pm = makeProject('TC-Trust-PM');
      makeCoordinator(pm);
      const target = makeProject('TC-Trust-Lane', 'claude');
      const delegate = makeProject('Trust-Delegate');
      await grantLifecycleAuthority(target, delegate);
      const url = `/api/projects/${encodeURIComponent(target.name)}`;
      const settings = () => [store.projects.getByName(target.name).engineId, store.projectConfig.load(target.path)];
      const before = settings();
      const callers = { 'its own session': bindProject(target), 'its coordinator': bindProject(pm), 'a delegate': bindProject(delegate), 'a stranger': bindProject(makeProject('Trust-Stranger')) };
      const bodies = [
        { acceptFolderTrust: true }, { acceptFolderTrust: false }, { acceptFolderTrust: null }, { acceptFolderTrust: 'yes' },
        { acceptFolderTrust: true, engine: 'codex' }, { acceptFolderTrust: true, medusaEnabled: true },
        { acceptFolderTrust: true, name: 'TC-Trust-Renamed' }, { acceptFolderTrust: true, name: target.name },
        { acceptFolderTrust: true, launchSequence: { recoveryMode: 'operator' } }
      ];
      for (const [who, bind] of Object.entries(callers)) {
        for (const body of bodies) {
          const res = await sendAs(server, 'PATCH', url, body, bind.headers);
          assert.equal(res.status, 403, `${who}: ${JSON.stringify(body)} answered ${JSON.stringify(res.data)}`);
          assert.equal(res.data.code, 'OPERATOR_ONLY', `${who}: ${JSON.stringify(body)}`);
        }
      }
      assert.deepEqual(settings(), before, 'no part of a refused request is applied');

      const own = await sendAs(server, 'PATCH', url, { medusaEnabled: true }, callers['its own session'].headers);
      assert.equal(own.status, 200, 'its own session still changes its other settings');
      const on = await sendAs(server, 'PATCH', url, { acceptFolderTrust: true }, operatorHeaders(server));
      assert.equal(on.status, 200, JSON.stringify(on.data));
      assert.equal(store.projectConfig.load(target.path).acceptFolderTrust, true);
    });

    it('operator behavior is unaffected: the operator may still PATCH any field on any project', async () => {
      const target = makeProject('Operator-Reconf15', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { tags: ['operator-tag'] }, operatorHeaders(server));

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.deepEqual(res.data.tags, ['operator-tag']);
    });
  });
});
