'use strict';

/**
 * #3738 (Part 2 of #3697): Admin-PM's fleet-provisioning grant extended to
 * Groups & Shared Docs (`group-create`, `group-update`, `group-member-add`,
 * `group-member-remove`, `shared-doc-create`, `group-sync`) and Fleet
 * Governance wiring (`session-rule-propose`, `control-assignment-create`).
 * `control-assignment-create` is wired through a SECOND, separate primitive
 * (`control.createForMasterFleetProvisionedAssignment`, Architect Ruling
 * `A6818-G0-R9`), never through the generic, Operator-only `control.create`
 * — `test/control-state.test.js` has that primitive's own unit coverage;
 * the tests here are the HTTP-route-level half (gate failures write
 * nothing, generic create() stays refused for a Master caller too).
 * Integration-level, against the real HTTP routes in `server.js` — the same
 * `master.liveMasterLaunchId` stubbing and `provisioningMaster` harness
 * `test/api-projects-master-provisioning.test.js` uses for Part 1.
 *
 * @module test/master-fleet-provisioning-part2
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const sharedDocsAccess = require('../lib/shared-docs-access');
const { createServer, _sharedDocWatchers, _sharedDocDebounceTimers } = require('../server');
const { operatorHeaders, sendAs } = require('./_shared-docs-callers');

function request(server, method, urlPath, body, callerHeaders = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const bodyStr = body !== undefined ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...callerHeaders };
    if (bodyStr !== null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
    const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

function operatorRequest(server, method, urlPath, body) {
  return request(server, method, urlPath, body, operatorHeaders(server));
}

/** Same pattern as `test/api-projects-master-provisioning.test.js#masterHeaders`. */
function masterHeaders(launchId) {
  return { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': launchId };
}

describe('Admin-PM fleet-provisioning grant, Part 2 — Groups/Shared Docs + control/session-rules (#3738)', () => {
  let tmpDir;
  let server;
  let projectsDir;
  const realLiveMasterLaunchId = master.liveMasterLaunchId;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-provisioning-p2-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = projectsDir;
    config.deletePassword = null;
    store.config.save(config);

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    master.liveMasterLaunchId = realLiveMasterLaunchId;
    // The shared-doc-create and group-sync tests below register real
    // `fs.watch` handles (`server.js#refreshSharedDocWatchers`), which keep
    // the event loop alive past suite completion unless closed here — same
    // pattern `test/api-shareddocs.test.js`'s own `after()` uses.
    for (const { watcher } of _sharedDocWatchers.values()) watcher.close();
    for (const timer of _sharedDocDebounceTimers.values()) clearTimeout(timer);
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    master.liveMasterLaunchId = realLiveMasterLaunchId;
    const config = store.config.load();
    delete config.master;
    store.config.save(config);
  });

  /**
   * Same helper as Part 1's test — enable the grant, mint a token, return
   * current-generation headers AND the exact generation itself (PR #3799 R2
   * PRR correction: a test asserting the admitted generation needs the real
   * value to assert against, not merely that the audited field is a number).
   */
  function provisioningMaster(launchId) {
    master.liveMasterLaunchId = () => ({ launchId, answered: true, cause: null });
    const config = store.config.load();
    if (config.master && typeof config.master === 'object') config.master = { ...config.master };
    const next = masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'test-operator' });
    config.master.apiTokenEnabled = true;
    masterAuthority.ensureApiTokenWhenEnabled(config);
    store.config.save(config);
    return {
      generation: next.generation,
      headers: {
        ...masterHeaders(launchId),
        Authorization: `Bearer ${config.master.apiToken}`,
        [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(next.generation)
      }
    };
  }

  async function createProject(name) {
    const res = await operatorRequest(server, 'POST', '/api/projects', { name });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  /**
   * A LIVE Master with no fleet-provisioning grant enabled and no API token
   * configured — isolates "the grant is missing" from "this isn't really a
   * live Master at all" (an unstubbed `master.liveMasterLaunchId` resolves to
   * `KINDS.INVALID`, not `KINDS.MASTER`, and would be refused generically by
   * every route whether or not this feature existed, proving nothing about it).
   */
  function liveMasterWithNoGrant(launchId) {
    master.liveMasterLaunchId = () => ({ launchId, answered: true, cause: null });
    return masterHeaders(launchId);
  }

  describe('Groups & Shared Docs (#3738 Part 2)', () => {
    it('group-create: Admin-PM may create a group under the grant', async () => {
      const { headers } = provisioningMaster('m-group-create');
      const res = await request(server, 'POST', '/api/groups', { name: 'p2-group-create' }, headers);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.name, 'p2-group-create');
    });

    it('group-create: a live Master is refused when the grant is not enabled', async () => {
      const headers = liveMasterWithNoGrant('m-group-no-grant');
      const res = await request(server, 'POST', '/api/groups', { name: 'p2-group-refused' }, headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'MASTER_API_TOKEN_DISABLED');
    });

    it('group-update: Admin-PM may change a group\'s name/sharedDir under the grant', async () => {
      const created = await operatorRequest(server, 'POST', '/api/groups', { name: 'p2-group-update-target' });
      const { headers } = provisioningMaster('m-group-update');
      const res = await request(server, 'PUT', `/api/groups/${created.body.id}`, { description: 'updated by Admin-PM' }, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.description, 'updated by Admin-PM');
    });

    it('group-create and group-update: the group fields the grant covers are listed, and any other field refuses the whole request (#4364)', async () => {
      const created = await operatorRequest(server, 'POST', '/api/groups', { name: 'p2-group-fields-target' });
      const { headers } = provisioningMaster('m-group-fields');
      const upd = await request(server, 'PUT', `/api/groups/${created.body.id}`, { description: 'listed', color: 'red' }, headers);
      assert.equal(upd.status, 403, JSON.stringify(upd.body));
      assert.equal(upd.body.code, 'FORBIDDEN');
      assert.match(upd.body.error, /name, description, sharedDir/);
      const after = await operatorRequest(server, 'GET', `/api/groups/${created.body.id}`);
      assert.equal(after.body.description, null, 'the listed field did not land either: the whole request was refused');
      const crt = await request(server, 'POST', '/api/groups', { name: 'p2-group-fields-new', color: 'red' }, headers);
      assert.equal(crt.status, 403, JSON.stringify(crt.body));
      const list = await operatorRequest(server, 'GET', '/api/groups');
      assert.equal(list.body.groups.some((g) => g.name === 'p2-group-fields-new'), false, 'nothing was created');
      const ok = await request(server, 'PUT', `/api/groups/${created.body.id}`, { name: 'p2-group-fields-renamed', description: 'listed', sharedDir: null }, headers);
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.description, 'listed');
    });

    it('group-member-add / group-member-remove: Admin-PM may manage membership under the grant', async () => {
      const group = (await operatorRequest(server, 'POST', '/api/groups', { name: 'p2-group-members' })).body;
      const project = await createProject('p2-member-project');
      const { headers } = provisioningMaster('m-group-members');

      const added = await request(server, 'POST', `/api/groups/${group.id}/members`, { projectId: project.id }, headers);
      assert.equal(added.status, 200, JSON.stringify(added.body));

      const members = await operatorRequest(server, 'GET', `/api/groups/${group.id}/members`);
      assert.ok(members.body.members.some((m) => m.id === project.id));

      const removed = await request(server, 'DELETE', `/api/groups/${group.id}/members/${project.id}`, undefined, headers);
      assert.equal(removed.status, 200, JSON.stringify(removed.body));

      const membersAfter = await operatorRequest(server, 'GET', `/api/groups/${group.id}/members`);
      assert.ok(!membersAfter.body.members.some((m) => m.id === project.id));
    });

    it('shared-doc-create: Admin-PM may register a shared document under the grant, into ANY group (canWriteGroup excludes it by design)', async () => {
      const group = (await operatorRequest(server, 'POST', '/api/groups', { name: 'p2-shared-doc-group' })).body;
      const docPath = path.join(tmpDir, 'p2-doc.md');
      fs.writeFileSync(docPath, '# Admin-PM registered this\n');
      const { headers } = provisioningMaster('m-shared-doc-create');
      const res = await request(server, 'POST', '/api/shared-docs',
        { groupId: group.id, name: 'P2_DOC', filePath: docPath }, headers);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.name, 'P2_DOC');
    });

    it('group-sync: Admin-PM may sync a group\'s sharedDir under the grant', async () => {
      const sharedDir = path.join(tmpDir, 'p2-sync-dir');
      fs.mkdirSync(sharedDir, { recursive: true });
      fs.writeFileSync(path.join(sharedDir, 'SYNCED.md'), '# synced\n');
      const group = (await operatorRequest(server, 'POST', '/api/groups', { name: 'p2-sync-group', sharedDir })).body;
      const { headers } = provisioningMaster('m-group-sync');
      const res = await request(server, 'POST', `/api/groups/${group.id}/sync`, undefined, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.ok, true);
    });

    it('records a master.fleet-provisioning-mutation audit entry for group-create', async () => {
      const { headers } = provisioningMaster('m-group-audit');
      const created = await request(server, 'POST', '/api/groups', { name: 'p2-group-audit-unique' }, headers);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      // `created_at` has 1-second resolution, so several audit rows in the
      // same test run can tie on it — search by the group id this call
      // itself just minted rather than trust ordering among ties.
      const entries = store.activity.query({ eventType: 'master.fleet-provisioning-mutation', limit: 50 });
      const match = entries.find((e) => e.detail && e.detail.groupId === created.body.id);
      assert.ok(match, 'no audit entry recorded for this group-create call');
      assert.equal(match.detail.action, 'group-create');
      assert.equal(match.detail.actor, 'master');
    });
  });

  describe('Fleet Governance Wiring (#3738 Part 2)', () => {
    it('control-assignment-create: Admin-PM opens the INITIAL assignment for a subordinate fleet seat with zero history, under the grant', async () => {
      const project = await createProject('p2-control-subordinate');
      const { headers } = provisioningMaster('m-control-create');
      const res = await request(server, 'POST', '/api/control/assignments',
        { projectId: project.id, authority: { lifecycle: ['operator'] } }, headers);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.assignment.projectId, project.id);
      assert.equal(res.body.replayed, false);
    });

    it('control-assignment-create: a live Master is refused when the grant is not enabled, and nothing is written', async () => {
      const project = await createProject('p2-control-no-grant');
      const headers = liveMasterWithNoGrant('m-control-no-grant');
      const res = await request(server, 'POST', '/api/control/assignments', { projectId: project.id }, headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'MASTER_API_TOKEN_DISABLED');
      assert.equal(store.control.getOpenForProject(project.id), null, 'the disabled-grant call must write nothing');
    });

    it('control-assignment-create: a wrong (stale) authority generation is refused, and nothing is written', async () => {
      const project = await createProject('p2-control-stale-gen');
      const { headers } = provisioningMaster('m-control-stale-gen');
      const staleHeaders = { ...headers, [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: '999999' };
      const res = await request(server, 'POST', '/api/control/assignments', { projectId: project.id }, staleHeaders);
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'AUTHORITY_GENERATION_STALE');
      assert.match(res.body.error, /; Admin-PM's fleet-provisioning call was refused \(AUTHORITY_GENERATION_STALE\)$/);
      assert.equal(store.control.getOpenForProject(project.id), null, 'the stale-generation call must write nothing');
    });

    it('control-assignment-create: refuses a target that already has control_assignments history, under the grant, and leaves it untouched', async () => {
      const project = await createProject('p2-control-has-history');
      await operatorRequest(server, 'POST', '/api/control/assignments', { projectId: project.id, requestId: 'p2-existing-history' });
      const { headers } = provisioningMaster('m-control-has-history');
      const res = await request(server, 'POST', '/api/control/assignments', { projectId: project.id }, headers);
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'ASSIGNMENT_HISTORY_EXISTS');
      assert.match(res.body.error, /; Admin-PM's fleet-provisioning bind only applies/);
      const row = store.control.getOpenForProject(project.id);
      assert.ok(row, 'the existing operator-created assignment is untouched');
      assert.equal(row.created_by_kind, 'operator');
    });

    it('session-rule-propose: Admin-PM may propose a (non-master) rule for a managed project under the grant, landing `proposed`/`ai`, with exactly one audit entry', async () => {
      const project = await createProject('p2-session-rule-target');
      const { headers, generation } = provisioningMaster('m-session-rule-propose');
      const res = await request(server, 'POST', '/api/session-rules',
        { content: 'Admin-PM proposed this startup rule.', projectId: project.id }, headers);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.status, 'proposed');
      assert.equal(res.body.createdBy, 'ai');
      // PR #3799 R1 PRR finding: the audit entry must reflect an ACTUAL
      // creation, not mere authorization — exactly one entry, for this
      // exact rule's project, with honest master provenance. R2 PRR
      // correction: assert the EXACT admitted generation this request
      // presented, not merely that the field is a number — a stale or
      // unrelated generation value would still pass a bare `typeof` check.
      const entries = store.activity.query({ eventType: 'master.fleet-provisioning-mutation', limit: 50 })
        .filter((e) => e.detail && e.detail.action === 'session-rule-propose' && e.detail.projectId === project.id);
      assert.equal(entries.length, 1, 'expected exactly one audit entry for this successful proposal');
      assert.equal(entries[0].detail.actor, 'master');
      assert.equal(entries[0].detail.authorityGeneration, generation,
        'the audited generation must be the exact one this request\'s admission used');
    });

    it('session-rule-propose: a route-rejected proposal (empty content) under a valid grant creates neither a rule nor an audit entry', async () => {
      const project = await createProject('p2-session-rule-rejected');
      const { headers } = provisioningMaster('m-session-rule-rejected');
      const before = store.activity.query({ eventType: 'master.fleet-provisioning-mutation', limit: 100 }).length;
      const res = await request(server, 'POST', '/api/session-rules', { content: '   ', projectId: project.id }, headers);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      const after = store.activity.query({ eventType: 'master.fleet-provisioning-mutation', limit: 100 }).length;
      assert.equal(after, before, 'a route-rejected (empty content) proposal must not write an audit entry');
      assert.equal(store.sessionRules.list({ projectId: project.id }).length, 0, 'no rule was created');
    });

    it('session-rule-propose: a store-rejected proposal (nonexistent projectId) under a valid grant creates neither a rule nor an audit entry', async () => {
      const { headers } = provisioningMaster('m-session-rule-invalid-store');
      const before = store.activity.query({ eventType: 'master.fleet-provisioning-mutation', limit: 100 }).length;
      const res = await request(server, 'POST', '/api/session-rules',
        { content: 'valid content, invalid target project', projectId: 999999999 }, headers);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.code, 'INVALID_PROJECT_ID');
      const after = store.activity.query({ eventType: 'master.fleet-provisioning-mutation', limit: 100 }).length;
      assert.equal(after, before, 'a store-rejected (invalid projectId) proposal must not write an audit entry');
    });

    it('session-rule-propose: never a `kind: \'master\'` rule, even under the grant (Hard Exclusion)', async () => {
      const { headers } = provisioningMaster('m-session-rule-master-kind');
      const res = await request(server, 'POST', '/api/session-rules',
        { content: 'Admin-PM should never be able to propose this.', kind: 'master' }, headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'OPERATOR_ONLY');
      assert.match(res.body.error, /\. Admin-PM's fleet-provisioning grant never covers Admin-PM's own rules\.$/);
    });

    it('session-rule-propose: a live Master is refused when the grant is not enabled', async () => {
      const headers = liveMasterWithNoGrant('m-session-rule-no-grant');
      const res = await request(server, 'POST', '/api/session-rules',
        { content: 'no grant', projectId: 1 }, headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'MASTER_API_TOKEN_DISABLED');
    });
  });
});
