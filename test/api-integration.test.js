'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// ── Test Helpers ──

const store = require('../lib/store');
const { createServer } = require('../server');
const { operatorHeaders, operatorOf } = require('./_shared-docs-callers');

let server;
let baseUrl;
let testDir;

/**
 * Make an HTTP request to the test server.
 * @param {string} urlPath
 * @param {object} [opts]
 * @param {Record<string, string>} [opts.headers] - Extra request headers
 * @returns {Promise<{status: number, data: object}>}
 */
function request(urlPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const reqOpts = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
    };

    const bodyStr = opts.body ? JSON.stringify(opts.body) : null;
    if (bodyStr) {
      reqOpts.headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = http.request(reqOpts, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let data = null;
        const contentType = res.headers['content-type'] || '';
        if (contentType.includes('json') && body) {
          try { data = JSON.parse(body); } catch { data = body; }
        } else {
          data = body;
        }
        resolve({ status: res.statusCode, data, headers: res.headers });
      });
    });

    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ── Setup/Teardown ──

before(async () => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-integration-'));

  // Create a projects directory
  const projectsDir = path.join(testDir, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });

  store._setBasePath(path.join(testDir, 'tangleclaw'));
  store.init();
  const config = store.config.load();
  config.projectsDir = projectsDir;
  config.deletePassword = null;
  store.config.save(config);

  server = createServer();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  fs.rmSync(testDir, { recursive: true, force: true });
});

// ── Tests ──

describe('Landing Page API Integration', () => {

  describe('Static file serving', () => {
    it('should serve index.html at /', async () => {
      const res = await request('/');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('text/html'));
      assert.ok(typeof res.data === 'string');
      assert.ok(res.data.includes('TangleClaw'));
    });

    it('should serve style.css', async () => {
      const res = await request('/style.css');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('text/css'));
    });

    it('should serve landing.js', async () => {
      const res = await request('/landing.js');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('javascript'));
    });

    it('should serve ui.js', async () => {
      const res = await request('/ui.js');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('javascript'));
    });

    it('should serve history-drawer.js (CC-5)', async () => {
      const res = await request('/history-drawer.js');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('javascript'));
    });

    it('should serve manifest.json', async () => {
      const res = await request('/manifest.json');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('json'));
    });

    it('should serve sw.js', async () => {
      const res = await request('/sw.js');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('javascript'));
    });

    it('should serve index.html for SPA fallback routes', async () => {
      const res = await request('/session/test-project');
      assert.equal(res.status, 200);
      assert.ok(res.headers['content-type'].includes('text/html'));
    });
  });

  describe('GET /api/version', () => {
    it('should return version string', async () => {
      const res = await request('/api/version');
      assert.equal(res.status, 200);
      assert.ok(typeof res.data.version === 'string');
      assert.ok(res.data.version.length > 0);
    });
  });

  describe('idle connections (#4041)', () => {
    it('stay open for five minutes, and every answer says so', async () => {
      const res = await request('/api/version');
      assert.equal(res.headers['keep-alive'], 'timeout=300');
    });
  });

  describe('GET /api/config', () => {
    it('should return config with expected shape', async () => {
      const res = await request('/api/config');
      assert.equal(res.status, 200);
      assert.ok(typeof res.data === 'object');
      assert.ok('serverPort' in res.data);
      assert.ok('ttydPort' in res.data);
      assert.ok('projectsDir' in res.data);
      assert.ok('deleteProtected' in res.data);
      assert.ok(typeof res.data.deleteProtected === 'boolean');
      // deletePassword must not be present
      assert.equal(res.data.deletePassword, undefined);
    });
  });

  describe('GET /api/system', () => {
    it('should return system stats with expected shape', async () => {
      const res = await request('/api/system');
      assert.equal(res.status, 200);
      assert.ok(typeof res.data.cpu === 'object');
      assert.ok(typeof res.data.memory === 'object');
      assert.ok(typeof res.data.disk === 'object');
      assert.ok(typeof res.data.uptime === 'number');
      // CPU fields
      assert.ok('cores' in res.data.cpu);
      assert.ok('usage' in res.data.cpu);
      // Memory fields
      assert.ok('total' in res.data.memory);
      assert.ok('percent' in res.data.memory);
      // Disk fields
      assert.ok('total' in res.data.disk);
      assert.ok('percent' in res.data.disk);
    });
  });

  describe('GET /api/engines', () => {
    it('should return engines array with expected shape', async () => {
      const res = await request('/api/engines');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.engines));
      assert.ok(res.data.engines.length > 0, 'should have at least one engine');

      const engine = res.data.engines[0];
      assert.ok(typeof engine.id === 'string');
      assert.ok(typeof engine.name === 'string');
      assert.ok(typeof engine.available === 'boolean');
      assert.ok(typeof engine.interactionModel === 'string');
    });
  });

  
  describe('GET /api/projects', () => {
    it('should return projects array (may be empty)', async () => {
      const res = await request('/api/projects');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.projects));
    });
  });

  describe('POST /api/projects — create + verify shape', () => {
    it('should create a project and return expected fields', async () => {
      const res = await request('/api/projects', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: {
          name: 'integration-test-proj',
          engine: 'claude',
          tags: ['test']
        }
      });
      assert.equal(res.status, 201);
      assert.ok(typeof res.data.id === 'number');
      assert.equal(res.data.name, 'integration-test-proj');
      assert.ok(typeof res.data.path === 'string');
      assert.ok(typeof res.data.createdAt === 'string');
    });

    it('should list the created project with enriched fields', async () => {
      const res = await request('/api/projects');
      assert.equal(res.status, 200);
      const project = res.data.projects.find(p => p.name === 'integration-test-proj');
      assert.ok(project, 'created project should appear in list');
      assert.ok(typeof project.id === 'number');
      assert.ok(typeof project.name === 'string');
      // Engine and methodology should be enriched objects or null
      if (project.engine) {
        assert.ok(typeof project.engine === 'object');
        assert.ok('id' in project.engine);
        assert.ok('name' in project.engine);
      }
      if (project.methodology) {
        assert.ok(typeof project.methodology === 'object');
        assert.ok('id' in project.methodology);
      }
      // Tags
      assert.ok(Array.isArray(project.tags));
    });

    it('should get single project by name', async () => {
      const res = await request('/api/projects/integration-test-proj');
      assert.equal(res.status, 200);
      assert.equal(res.data.name, 'integration-test-proj');
    });

    it('should return 409 for duplicate project name', async () => {
      const res = await request('/api/projects', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'integration-test-proj', engine: 'claude' }
      });
      assert.equal(res.status, 409);
      assert.ok(res.data.code === 'CONFLICT');
    });

    it('should return 400 for invalid project name', async () => {
      const res = await request('/api/projects', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'has/slashes', engine: 'claude' }
      });
      assert.equal(res.status, 400);
    });
  });

  describe('POST /api/projects — response includes errors/warnings', () => {
    it('should return 201 with warnings array on partial success', async () => {
      // Create a project with valid methodology — should succeed
      const res = await request('/api/projects', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'meth-warn-test', engine: 'claude' }
      });
      assert.equal(res.status, 201);
      assert.equal(res.data.name, 'meth-warn-test');
      // warnings may or may not be present — key thing is the shape is valid
      if (res.data.warnings) {
        assert.ok(Array.isArray(res.data.warnings));
      }

      // Cleanup
      await request('/api/projects/meth-warn-test', {
        method: 'DELETE', body: { deleteFiles: true }, headers: operatorHeaders(server)
      });
    });
  });

  describe('PATCH /api/projects/:name', () => {
    it('should update project tags', async () => {
      const res = await request('/api/projects/integration-test-proj', {
        method: 'PATCH',
        headers: operatorHeaders(server),
        body: { tags: ['updated', 'test'] }
      });
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.tags));
      assert.ok(res.data.tags.includes('updated'));
    });
  });

  describe('DELETE /api/projects/:name', () => {
    it('should delete a project', async () => {
      // Deleting a project is the operator's (#1746).
      const res = await request('/api/projects/integration-test-proj', {
        method: 'DELETE',
        body: { deleteFiles: false },
        headers: operatorHeaders(server)
      });
      assert.equal(res.status, 200);
      assert.ok(res.data.ok);
      assert.equal(res.data.name, 'integration-test-proj');
    });

    it('should return 404 for deleted project', async () => {
      const res = await request('/api/projects/integration-test-proj');
      assert.equal(res.status, 404);
    });
  });

  describe('GET /api/health', () => {
    it('should return health status with expected shape', async () => {
      const res = await request('/api/health');
      assert.ok([200, 503].includes(res.status));
      assert.ok(typeof res.data.status === 'string');
      assert.ok(typeof res.data.version === 'string');
      assert.ok(typeof res.data.uptime === 'number');
      assert.ok(typeof res.data.services === 'object');
      assert.ok('database' in res.data.services);
      assert.ok('ttyd' in res.data.services);
      assert.ok('tmux' in res.data.services);
    });
  });

  describe('GET /api/activity', () => {
    it('should return activity entries array', async () => {
      const res = await request('/api/activity');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.entries));
    });
  });

  describe('GET /api/projects — registered field', () => {
    it('projects should include registered field', async () => {
      // Create a project first
      await request('/api/projects', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'reg-field-test', engine: 'claude' }
      });

      const res = await request('/api/projects');
      assert.equal(res.status, 200);
      const project = res.data.projects.find(p => p.name === 'reg-field-test');
      assert.ok(project);
      assert.equal(project.registered, true);

      // Cleanup
      await request('/api/projects/reg-field-test', {
        method: 'DELETE', body: { deleteFiles: true }, headers: operatorHeaders(server)
      });
    });

    it('unregistered filesystem dirs appear with registered: false', async () => {
      // Create a directory directly in the projects folder
      const config = store.config.load();
      const projectsDir = path.resolve(config.projectsDir);
      const unregDir = path.join(projectsDir, 'unreg-api-test');
      fs.mkdirSync(unregDir, { recursive: true });
      // Architect Ruling A506-W3C-SCOPE-R4 (#2948): listAllProjects now caches
      // the unregistered-directory scan, so a directory created after an
      // earlier call in this file would otherwise be served a scan from
      // before it existed.
      require('../lib/projects')._resetFactsCache();

      const res = await request('/api/projects');
      assert.equal(res.status, 200);
      const unreg = res.data.projects.find(p => p.name === 'unreg-api-test');
      assert.ok(unreg, 'unregistered dir should appear in project list');
      assert.equal(unreg.registered, false);

      // Cleanup
      fs.rmSync(unregDir, { recursive: true, force: true });
    });
  });

  describe('POST /api/projects/attach', () => {
    it('should attach an existing directory', async () => {
      const config = store.config.load();
      const projectsDir = path.resolve(config.projectsDir);
      const attachDir = path.join(projectsDir, 'attach-api-test');
      fs.mkdirSync(attachDir, { recursive: true });

      const res = await request('/api/projects/attach', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'attach-api-test' }
      });
      assert.equal(res.status, 201);
      assert.equal(res.data.name, 'attach-api-test');
      assert.equal(res.data.registered, true);

      // Cleanup
      await request('/api/projects/attach-api-test', {
        method: 'DELETE', body: { deleteFiles: true }, headers: operatorHeaders(server)
      });
    });

    it('should return 409 for already registered project', async () => {
      await request('/api/projects', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'already-reg', engine: 'claude' }
      });

      const res = await request('/api/projects/attach', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'already-reg' }
      });
      assert.equal(res.status, 409);

      // Cleanup
      await request('/api/projects/already-reg', {
        method: 'DELETE', body: { deleteFiles: true }, headers: operatorHeaders(server)
      });
    });

    it('should return 400 for non-existent directory', async () => {
      const res = await request('/api/projects/attach', {
        method: 'POST',
        headers: operatorHeaders(server),
        body: { name: 'does-not-exist-xyz' }
      });
      assert.equal(res.status, 400);
    });
  });

  describe('Error shapes', () => {
    it('should return standard error shape for 404', async () => {
      const res = await request('/api/projects/nonexistent-project');
      assert.equal(res.status, 404);
      assert.ok(typeof res.data.error === 'string');
      assert.equal(res.data.code, 'NOT_FOUND');
    });

    it('should return 404 for unknown API routes', async () => {
      const res = await request('/api/nonexistent');
      assert.equal(res.status, 404);
      assert.ok(typeof res.data.error === 'string');
      assert.ok(typeof res.data.code === 'string');
    });
  });

  describe('Groups + Shared Docs API response shapes', () => {
    let testGroupId;
    let testDocId;
    let testProjectId;
    let operator;
    let loginWas;

    // Adding a project to a group grants it the group's documents, which needs
    // the operator signed in (#2378): this suite turns the login on, and puts
    // it back as it was for the suites after it.
    before(() => {
      const config = store.config.load();
      loginWas = { authEnabled: config.authEnabled, basicAuthUser: config.basicAuthUser, basicAuthHash: config.basicAuthHash };
      store.config.save({ ...config, authEnabled: true, basicAuthUser: null, basicAuthHash: null });
      operator = operatorOf(server);
    });

    after(() => {
      store.config.save({ ...store.config.load(), ...loginWas });
    });

    /**
     * The operator's request: these routes refuse a caller with no binding.
     * @param {string} urlPath
     * @param {object} [opts]
     * @returns {Promise<{status: number, data: object}>}
     */
    const asOperator = async (urlPath, opts = {}) => request(urlPath, { ...opts, headers: await operator() });

    it('GET /api/groups should return groups array', async () => {
      const res = await asOperator('/api/groups');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.groups));
    });

    it('POST /api/groups should create a group with expected shape', async () => {
      const res = await asOperator('/api/groups', {
        method: 'POST',
        body: { name: 'integ-test-group', description: 'Integration test group' }
      });
      assert.equal(res.status, 201);
      assert.ok(typeof res.data.id === 'string');
      assert.equal(res.data.name, 'integ-test-group');
      assert.equal(res.data.description, 'Integration test group');
      assert.ok(typeof res.data.createdAt === 'string');
      testGroupId = res.data.id;
    });

    it('GET /api/groups/:id should return group with members and docs arrays', async () => {
      const res = await asOperator(`/api/groups/${testGroupId}`);
      assert.equal(res.status, 200);
      assert.equal(res.data.id, testGroupId);
      assert.equal(res.data.name, 'integ-test-group');
      assert.ok(Array.isArray(res.data.members));
      assert.ok(Array.isArray(res.data.docs));
    });

    it('POST /api/groups/:id/members should add a project member', async () => {
      // Create a project to add as member
      const projRes = await asOperator('/api/projects', {
        method: 'POST',
        body: { name: 'group-member-test', engine: 'claude' }
      });
      testProjectId = projRes.data.id;

      const res = await asOperator(`/api/groups/${testGroupId}/members`, {
        method: 'POST',
        body: { projectId: testProjectId }
      });
      assert.equal(res.status, 200);
      assert.ok(res.data.ok);
    });

    it('GET /api/groups/:id/members should return members with project names', async () => {
      const res = await asOperator(`/api/groups/${testGroupId}/members`);
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.members));
      assert.ok(res.data.members.length >= 1);
      const member = res.data.members[0];
      assert.ok(typeof member.id === 'number');
      assert.ok(typeof member.name === 'string');
    });

    it('POST /api/shared-docs should create a doc with expected shape', async () => {
      const res = await asOperator('/api/shared-docs', {
        method: 'POST',
        body: {
          groupId: testGroupId,
          name: 'Test Deploy Guide',
          filePath: '/tmp/test-deploy-guide.md',
          injectIntoConfig: true,
          injectMode: 'reference',
          description: 'A test document'
        }
      });
      assert.equal(res.status, 201);
      assert.ok(typeof res.data.id === 'string');
      assert.equal(res.data.name, 'Test Deploy Guide');
      assert.equal(res.data.filePath, '/tmp/test-deploy-guide.md');
      assert.equal(res.data.injectIntoConfig, true);
      assert.equal(res.data.injectMode, 'reference');
      testDocId = res.data.id;
    });

    it('GET /api/shared-docs should list docs, filterable by groupId', async () => {
      const res = await asOperator(`/api/shared-docs?groupId=${testGroupId}`);
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.docs));
      assert.ok(res.data.docs.length >= 1);
      const doc = res.data.docs[0];
      assert.ok(typeof doc.id === 'string');
      assert.ok(typeof doc.name === 'string');
      assert.ok(typeof doc.filePath === 'string');
      assert.ok(typeof doc.injectIntoConfig === 'boolean');
      assert.ok(['reference', 'inline'].includes(doc.injectMode));
    });

    it('GET /api/shared-docs/:id should include lock status', async () => {
      const res = await asOperator(`/api/shared-docs/${testDocId}`);
      assert.equal(res.status, 200);
      assert.equal(res.data.id, testDocId);
      // lock should be null when no lock acquired
      assert.equal(res.data.lock, null);
    });

    it('project enrichment should include groups array', async () => {
      // Group membership is shown whole to the operator (#1739).
      const res = await asOperator('/api/projects/group-member-test');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.groups));
      assert.ok(res.data.groups.length >= 1);
      const g = res.data.groups[0];
      assert.equal(g.name, 'integ-test-group');
      assert.ok(typeof g.docCount === 'number');
    });

    it('DELETE /api/groups/:id should cascade delete', async () => {
      const res = await asOperator(`/api/groups/${testGroupId}`, { method: 'DELETE' });
      assert.equal(res.status, 200);
      assert.ok(res.data.ok);

      // Docs should be gone
      const docRes = await asOperator(`/api/shared-docs/${testDocId}`);
      assert.equal(docRes.status, 404);

      // Cleanup project
      await asOperator('/api/projects/group-member-test', {
        method: 'DELETE', body: { deleteFiles: true }
      });
    });
  });

  describe('GET /api/update-status', () => {
    it('should return update status with expected shape', async () => {
      const res = await request('/api/update-status');
      assert.equal(res.status, 200);
      assert.equal(typeof res.data.updateAvailable, 'boolean');
      assert.ok('currentVersion' in res.data);
      assert.ok('latestVersion' in res.data);
      assert.ok('checkedAt' in res.data);
      // #716: a cold or failed cache must be distinguishable from a measured
      // "you are current", or the dashboard renders all three identically.
      assert.ok('checkOk' in res.data);
    });
  });

  describe('POST /api/update/check (#716)', () => {
    // Assertions here deliberately hold whether or not the remote is reachable:
    // a failed measurement is a legitimate outcome, and a test that needed
    // GitHub to answer would be a flake rather than a contract.
    it('answers with the same status shape the GET serves', async () => {
      const res = await request('/api/update/check', { method: 'POST', body: { manual: true }, headers: operatorHeaders(server) });
      assert.equal(res.status, 200);
      assert.equal(typeof res.data.updateAvailable, 'boolean');
      assert.equal(typeof res.data.checkOk, 'boolean');
      assert.ok(res.data.checkedAt, 'a check always stamps when it happened');
      // Same shape as the GET, so no consumer has to branch on which it called.
      const cached = await request('/api/update-status');
      assert.deepEqual(Object.keys(res.data).sort(), Object.keys(cached.data).sort());
    });

    it('throttles a repeat request instead of measuring again', async () => {
      // The property that makes this safe to call on every page load and tab
      // refocus. Without it, a reload loop is a git ls-remote loop against
      // origin. `checkedAt` not moving IS the evidence no new measurement ran —
      // it is stamped per attempt, so a re-measure would advance it.
      const first = await request('/api/update/check', { method: 'POST', body: { manual: true }, headers: operatorHeaders(server) });
      const second = await request('/api/update/check', { method: 'POST', body: {}, headers: operatorHeaders(server) });
      assert.equal(second.status, 200);
      assert.equal(second.data.checkedAt, first.data.checkedAt,
        'an automatic check moments after a manual one must serve the cache');
    });

    // #4041: whatever goes wrong between this server and the remote, the page
    // gets an answer that says the check failed, and never an error status.
    describe('#4041: when the remote gives no answer', () => {
      const updateChecker = require('../lib/update-checker');
      const real = { ...updateChecker._internal };
      let binDir;

      before(() => { binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-update-check-')); });
      after(() => {
        Object.assign(updateChecker._internal, real);
        updateChecker._reset();
        fs.rmSync(binDir, { recursive: true, force: true });
      });

      for (const [what, script] of [
        ['never answers', 'exec sleep 60'],
        ['drops the connection', "echo 'fatal: unable to access: Recv failure: Connection reset by peer' >&2; exit 128"]
      ]) {
        it(`answers 200 with checkOk: false when it ${what}`, async () => {
          fs.writeFileSync(path.join(binDir, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
          const options = updateChecker._lsRemoteOptions();
          updateChecker._internal.lsRemote = (cb) => updateChecker._queryRemoteTags(cb, {
            ...options, timeoutMs: 500, env: { ...options.env, PATH: `${binDir}${path.delimiter}${options.env.PATH}` }
          });
          updateChecker._reset(); // an earlier check would answer for ten seconds
          const res = await request('/api/update/check', { method: 'POST', body: { manual: true }, headers: operatorHeaders(server) });
          assert.equal(res.status, 200);
          assert.equal(res.data.checkOk, false);
          assert.equal(res.data.updateAvailable, false);
          assert.ok(res.data.checkedAt);
        });
      }
    });
  });
});
