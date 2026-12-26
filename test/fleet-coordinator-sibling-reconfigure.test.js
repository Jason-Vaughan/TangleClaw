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
