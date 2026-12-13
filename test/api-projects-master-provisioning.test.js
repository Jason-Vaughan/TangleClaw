'use strict';

/**
 * #3697: Admin-PM's additive, scoped fleet-provisioning grant — Project
 * create/import/archive/non-destructive-unregister and a safe-field PATCH,
 * plus the operator-only `/api/master/fleet-provisioning` toggle and the
 * workspace-relocation plan/execute split (plan is additive; execute stays
 * Operator-only even under the grant). Integration-level, against the real
 * HTTP routes in `server.js` — `test/session-lifecycle-authz.test.js`'s own
 * `master.liveMasterLaunchId` stubbing pattern is reused here for the same
 * reason: simulating a live Master caller needs no real tmux.
 *
 * @module test/api-projects-master-provisioning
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
const { createServer } = require('../server');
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

/** Same pattern as `test/session-lifecycle-authz.test.js#masterHeaders`. */
function masterHeaders(launchId) {
  return { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': launchId };
}

describe('Admin-PM fleet-provisioning grant (#3697)', () => {
  let tmpDir;
  let server;
  let projectsDir;
  // POST /api/master/fleet-provisioning and .../workspace-relocation/execute
  // go through the strict `_requireOperatorWriteExcludingLaunchBinding`
  // proof, not the loose dashboard-client check the project routes use: on
  // this OPEN install (no login configured) that means same-origin headers
  // PLUS the dashboard's own open-install anti-forgery token, minted per
  // `GET /api/auth/me` — same pattern as `test/master.test.js`'s own
  // `operatorWriteHeaders` setup for `/api/master/authority`.
  let operatorWriteHeaders;
  const realLiveMasterLaunchId = master.liveMasterLaunchId;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-provisioning-'));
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

    operatorWriteHeaders = operatorHeaders(server);
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, operatorWriteHeaders);
    if (me.data && me.data.openInstallToken) {
      operatorWriteHeaders = { ...operatorWriteHeaders, 'x-tc-open-token': me.data.openInstallToken };
    }
  });

  after(async () => {
    master.liveMasterLaunchId = realLiveMasterLaunchId;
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

  /** Enable fleet-provisioning, mint a token, and return {config, headers}. */
  function provisioningMaster(launchId) {
    master.liveMasterLaunchId = () => ({ launchId, answered: true, cause: null });
    const config = store.config.load();
    masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'test-operator' });
    config.master.apiTokenEnabled = true;
    masterAuthority.ensureApiTokenWhenEnabled(config);
    store.config.save(config);
    return { config, headers: { ...masterHeaders(launchId), Authorization: `Bearer ${config.master.apiToken}` } };
  }

  describe('POST /api/master/fleet-provisioning — operator-only toggle', () => {
    it('GET reports disabled by default', async () => {
      const res = await operatorRequest(server, 'GET', '/api/master/fleet-provisioning');
      assert.equal(res.status, 200);
      assert.equal(res.body.fleetProvisioningEnabled, false);
    });

    it('the operator may enable it', async () => {
      const res = await request(server, 'POST', '/api/master/fleet-provisioning', { enabled: true }, operatorWriteHeaders);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.fleetProvisioningEnabled, true);
    });

    it('the Master cannot grant itself the capability (#2132 criterion 2, same trust boundary)', async () => {
      master.liveMasterLaunchId = () => ({ launchId: 'm-self-grant', answered: true, cause: null });
      const res = await request(server, 'POST', '/api/master/fleet-provisioning', { enabled: true }, masterHeaders('m-self-grant'));
      assert.notEqual(res.status, 200);
    });

    it('400 on a malformed body', async () => {
      const res = await request(server, 'POST', '/api/master/fleet-provisioning', {}, operatorWriteHeaders);
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'BAD_REQUEST');
    });
  });

  describe('POST /api/projects — create', () => {
    it('the operator may create', async () => {
      const res = await operatorRequest(server, 'POST', '/api/projects', { name: 'op-created' });
      assert.equal(res.status, 201);
    });

    it('a Master with the grant enabled may create', async () => {
      const { headers } = provisioningMaster('m-create-1');
      const res = await request(server, 'POST', '/api/projects', { name: 'master-created' }, headers);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.name, 'master-created');
    });

    it('a Master WITHOUT the grant is refused with a specific, non-generic reason', async () => {
      master.liveMasterLaunchId = () => ({ launchId: 'm-create-2', answered: true, cause: null });
      const config = store.config.load();
      config.master = { apiTokenEnabled: true };
      masterAuthority.ensureApiTokenWhenEnabled(config);
      store.config.save(config);
      const res = await request(server, 'POST', '/api/projects', { name: 'should-not-exist' },
        { ...masterHeaders('m-create-2'), Authorization: `Bearer ${config.master.apiToken}` });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'FLEET_PROVISIONING_DISABLED');
    });

    it('a Master with a wrong token is refused (401)', async () => {
      master.liveMasterLaunchId = () => ({ launchId: 'm-create-3', answered: true, cause: null });
      const config = store.config.load();
      masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'x' });
      config.master.apiTokenEnabled = true;
      masterAuthority.ensureApiTokenWhenEnabled(config);
      store.config.save(config);
      const res = await request(server, 'POST', '/api/projects', { name: 'should-not-exist-2' },
        { ...masterHeaders('m-create-3'), Authorization: 'Bearer wrong' });
      assert.equal(res.status, 401);
      assert.equal(res.body.code, 'INVALID_MASTER_API_TOKEN');
    });
  });

  describe('POST /api/projects/:name/archive and DELETE (non-destructive only)', () => {
    it('a Master with the grant may archive and unregister, but never a destructive delete', async () => {
      await operatorRequest(server, 'POST', '/api/projects', { name: 'for-master-archive' });
      const { headers } = provisioningMaster('m-archive-1');

      const archiveRes = await request(server, 'POST', '/api/projects/for-master-archive/archive', undefined, headers);
      assert.equal(archiveRes.status, 200, JSON.stringify(archiveRes.body));

      const unregisterRes = await request(server, 'DELETE', '/api/projects/for-master-archive', {}, headers);
      assert.equal(unregisterRes.status, 200, JSON.stringify(unregisterRes.body));

      // A SECOND project, to prove the destructive path is refused even
      // though the non-destructive one above succeeded under the same grant.
      await operatorRequest(server, 'POST', '/api/projects', { name: 'for-master-destroy' });
      const destroyRes = await request(server, 'DELETE', '/api/projects/for-master-destroy', { deleteFiles: true }, headers);
      assert.notEqual(destroyRes.status, 200, 'a destructive delete must never succeed under the fleet-provisioning grant alone');
    });
  });

  describe('PATCH /api/projects/:name — safe-field allowlist only', () => {
    it('a Master with the grant may PATCH an allowlisted field (medusaEnabled)', async () => {
      await operatorRequest(server, 'POST', '/api/projects', { name: 'for-master-patch' });
      const { headers } = provisioningMaster('m-patch-1');
      const res = await request(server, 'PATCH', '/api/projects/for-master-patch', { medusaEnabled: true }, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.medusaEnabled, true);
    });

    it('a Master is refused for a field outside the safe allowlist (name)', async () => {
      await operatorRequest(server, 'POST', '/api/projects', { name: 'for-master-patch-2' });
      const { headers } = provisioningMaster('m-patch-2');
      const res = await request(server, 'PATCH', '/api/projects/for-master-patch-2', { name: 'renamed' }, headers);
      assert.notEqual(res.status, 200);
    });

    it('a Master is refused for launchSequence.recoveryMode even alongside a safe field', async () => {
      await operatorRequest(server, 'POST', '/api/projects', { name: 'for-master-patch-3' });
      const { headers } = provisioningMaster('m-patch-3');
      const res = await request(server, 'PATCH', '/api/projects/for-master-patch-3',
        { engine: 'claude', launchSequence: { recoveryMode: 'advisory' } }, headers);
      assert.notEqual(res.status, 200);
    });
  });

  describe('workspace relocation — plan is additive, execute stays Operator-only', () => {
    it('a Master with the grant may PLAN a relocation (read-only)', async () => {
      const { headers } = provisioningMaster('m-relocate-1');
      const res = await request(server, 'POST', '/api/master/workspace-relocation/plan', {}, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.dryRun, true);
    });

    it('the operator may plan too', async () => {
      const res = await operatorRequest(server, 'POST', '/api/master/workspace-relocation/plan', {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });

    it('a Master is REFUSED executing a relocation, even with the grant enabled (Hard Exclusion)', async () => {
      const { headers } = provisioningMaster('m-relocate-2');
      const plan = await request(server, 'POST', '/api/master/workspace-relocation/plan', {}, headers);
      const res = await request(server, 'POST', '/api/master/workspace-relocation/execute', { plan: plan.body }, headers);
      assert.notEqual(res.status, 200, 'execute must never succeed for a Master-only caller');
    });
  });
});
