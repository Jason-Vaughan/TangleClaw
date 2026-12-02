'use strict';

/*
 * Route-level coverage for #3455: PATCH /api/projects/:name's NEW admission
 * path for a session with #2824 delegated lifecycle authority over a
 * sibling it does not own itself -- scoped to the safe runtime-config
 * allowlist (engine, model, effort, defaultLaunchMode) only.
 *
 * Important: this is ADDITIVE to lib/shared-docs-access.js#canChangeProject,
 * which already admits a verified Fleet Coordinator (#3335, already
 * shipped) for ANY field on a sibling in its own `<Prefix>-*` namespace,
 * deliberately unrestricted by field -- #3455's own "Problem" section reads
 * as if no coordinator admission exists today, which is stale against
 * #3335 (confirmed empirically: an allowlist-gated branch that falls
 * through to `ownProjectCaller` on a non-match still lets a REAL #3335
 * coordinator through for an out-of-allowlist field, because
 * `ownProjectCaller` -> `canChangeProject` -> `_canCoordinateSibling`
 * admits it independently of any allowlist check). Architect ruling
 * pending on whether #3335's existing grant should also be narrowed; this
 * file tests only the new, non-ambiguous #2824-delegated path, plus a
 * regression proving #3335's existing unrestricted grant is untouched.
 *
 * `rename` and `launchSequence.recoveryMode` stay Operator-only
 * unconditionally regardless of caller kind (checked before any of this
 * admission logic runs at all).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { createServer } = require('../server');
const { bindProject, sendAs, operatorHeaders } = require('./_shared-docs-callers');

/** Make `project` a verified Fleet Coordinator: the flag on disk, the role in the DB. */
function makeCoordinator(project) {
  const config = store.projectConfig.load(project.path);
  store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
  store.coordinatorRoles.grant({
    roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
  });
}

describe('PATCH /api/projects/:name — governed sibling reconfigure (#3455)', () => {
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

  describe('NEW: #2824 delegated lifecycle authority, scoped to the safe allowlist', () => {
    it('admits a delegate for an allowlisted field (engine) on its delegated target', async () => {
      const delegate = makeProject('Delegate-Reconf1');
      const target = makeProject('Target-Reconf1', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex' }, delegateBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.engine, 'codex');
    });

    it('preserves an explicit defaultLaunchMode across a delegate-driven engine change', async () => {
      const delegate = makeProject('Delegate-Reconf2');
      const target = makeProject('Target-Reconf2', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex', defaultLaunchMode: 'bypassPermissions' }, delegateBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.defaultLaunchMode, 'bypassPermissions');
    });

    it('refuses a delegate for a field OUTSIDE the safe allowlist -- the actual #3455 restriction', async () => {
      const delegate = makeProject('Delegate-Reconf3');
      const target = makeProject('Target-Reconf3', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { tags: ['new-tag'] }, delegateBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OTHER_PROJECT');
    });

    it('refuses a delegate for a mixed body (one allowlisted field, one not)', async () => {
      const delegate = makeProject('Delegate-Reconf4');
      const target = makeProject('Target-Reconf4', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex', tags: ['new-tag'] }, delegateBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OTHER_PROJECT');
    });

    it('rename stays Operator-only unconditionally, even for a delegate with lifecycle authority', async () => {
      const delegate = makeProject('Delegate-Reconf5');
      const target = makeProject('Target-Reconf5', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { name: 'Target-Reconf5-Renamed' }, delegateBind.headers);

      assert.equal(res.status, 403);
    });

    it('launchSequence.recoveryMode stays Operator-only unconditionally, even for a delegate with lifecycle authority', async () => {
      const delegate = makeProject('Delegate-Reconf6');
      const target = makeProject('Target-Reconf6', 'claude');
      await grantLifecycleAuthority(target, delegate);
      const delegateBind = bindProject(delegate);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { launchSequence: { recoveryMode: 'auto' } }, delegateBind.headers);

      assert.equal(res.status, 403);
    });

    it('refuses a session with no lifecycle authority grant at all, trying to reconfigure another project', async () => {
      const plain = makeProject('Plain-Reconf7');
      const target = makeProject('Target-Reconf7', 'claude');
      const plainBind = bindProject(plain);

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { engine: 'codex' }, plainBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OTHER_PROJECT');
    });
  });

  describe('REGRESSION: #3335\'s existing unrestricted Fleet Coordinator grant is untouched', () => {
    it('a verified Fleet Coordinator can still PATCH a field outside the #3455 allowlist on a sibling in its namespace', async () => {
      const pm = makeProject('TC-Reconf8-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const target = makeProject('TC-Reconf8-Lane', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
        { tags: ['coordinator-tag'] }, pmBind.headers);

      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.deepEqual(res.data.tags, ['coordinator-tag']);
    });

    it('still refuses a verified Fleet Coordinator for a project OUTSIDE its own fleet namespace', async () => {
      const pm = makeProject('TC-Reconf9-PM');
      makeCoordinator(pm);
      const pmBind = bindProject(pm);
      const outsider = makeProject('Other-Lane-Reconf9', 'claude');

      const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(outsider.name)}`,
        { engine: 'codex' }, pmBind.headers);

      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OTHER_PROJECT');
    });
  });

  it('self-service is unaffected: a project patching its own engine still succeeds, any field', async () => {
    const target = makeProject('Self-Reconf10', 'claude');
    const selfBind = bindProject(target);

    const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
      { tags: ['self-tag'] }, selfBind.headers);

    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(res.data.tags, ['self-tag']);
  });

  it('control: an engine change with no explicit defaultLaunchMode still resets to default (unchanged existing behavior)', async () => {
    const delegate = makeProject('Delegate-Reconf11');
    const target = makeProject('Target-Reconf11', 'claude');
    await grantLifecycleAuthority(target, delegate);
    const delegateBind = bindProject(delegate);

    const res = await sendAs(server, 'PATCH', `/api/projects/${encodeURIComponent(target.name)}`,
      { engine: 'codex' }, delegateBind.headers);

    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.defaultLaunchMode, 'default');
  });
});
