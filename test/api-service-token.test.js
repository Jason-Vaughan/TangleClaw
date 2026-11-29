'use strict';

// AUTH-4 — the M2M service-token gate over a REAL HTTP request: the dispatch
// gate on the PortHub + shared-docs surfaces, config redaction of the raw token,
// auto-generation on enable, scope (a non-gated route stays open), and
// reversibility (disable re-opens). The pure gate logic is covered in
// test/service-token.test.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { createServer } = require('../server');
const { bindProject, operatorHeaders, signInOperator } = require('./_shared-docs-callers');

/** HTTP request; returns { status, data }. */
function request(server, method, urlPath, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path: urlPath,
      method,
      headers: { 'Content-Type': 'application/json', ...extraHeaders }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(raw); } catch { data = raw; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const bearer = (t) => ({ Authorization: `Bearer ${t}` });

// Turning the gate on or off and rotating the token are the operator's settings
// page acting, so those writes are sent as that browser sends them: a write that
// names no caller is refused before its handler (#2233).

describe('AUTH-4 — service-token gate over HTTP', () => {
  let tmpDir;
  let server;
  let boundProject;
  let ownDocId;
  /** A fresh launch binding for the scratch project, as its pane would send it. */
  const boundCaller = () => bindProject(boundProject);

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-svc-token-'));
    store._setBasePath(tmpDir);
    store.init();
    const projectDir = path.join(tmpDir, 'bound-project');
    fs.mkdirSync(projectDir);
    boundProject = store.projects.create({ name: 'bound-project', path: projectDir, engine: 'claude' });
    const own = store.projectGroups.create({ name: 'own-group' });
    store.projectGroups.addMember(own.id, boundProject.id);
    ownDocId = store.sharedDocs.create({ groupId: own.id, name: 'OWN', filePath: path.join(tmpDir, 'own.md') }).id;
    const other = store.projectGroups.create({ name: 'other-group' });
    store.sharedDocs.create({ groupId: other.id, name: 'OTHER', filePath: path.join(tmpDir, 'other.md') });
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('default-off: PortHub is reachable with no token', async () => {
    const { status } = await request(server, 'GET', '/api/ports');
    assert.equal(status, 200);
  });

  it('enabling via PATCH auto-generates a token and redacts it', async () => {
    const { status, data } = await request(server, 'PATCH', '/api/config', { serviceTokenEnabled: true }, operatorHeaders(server));
    assert.equal(status, 200);
    assert.equal(data.config.serviceTokenEnabled, true);
    assert.equal(data.config.serviceTokenConfigured, true);
    assert.equal(data.config.serviceToken, undefined, 'raw token must never leave via the config API');
    // The token was actually generated and persisted.
    assert.match(store.config.load().serviceToken, /^tcsk_/);
  });

  it('GET /api/config redacts the raw token', async () => {
    const { data } = await request(server, 'GET', '/api/config');
    assert.equal(data.serviceTokenConfigured, true);
    assert.equal(data.serviceToken, undefined);
  });

  it('gated PortHub: 401 without a token', async () => {
    const { status, data } = await request(server, 'GET', '/api/ports');
    assert.equal(status, 401);
    assert.equal(data.code, 'UNAUTHORIZED');
  });

  it('gated PortHub: 401 with a wrong token', async () => {
    const { status, data } = await request(server, 'GET', '/api/ports', null, bearer('tcsk_wrong'));
    assert.equal(status, 401);
    assert.equal(data.code, 'INVALID_SERVICE_TOKEN');
  });

  it('gated PortHub: 200 with the correct token', async () => {
    const token = store.config.load().serviceToken;
    const { status } = await request(server, 'GET', '/api/ports', null, bearer(token));
    assert.equal(status, 200);
  });

  it('gated shared-docs: 401 without a token, 200 with it', async () => {
    // The shared-docs routes also require a project binding, so the caller is
    // a bound project: the token gate runs first and still refuses it bare.
    const { headers } = boundCaller();
    const noTok = await request(server, 'GET', '/api/shared-docs', null, headers);
    assert.equal(noTok.status, 401);
    const token = store.config.load().serviceToken;
    const withTok = await request(server, 'GET', '/api/shared-docs', null, { ...headers, ...bearer(token) });
    assert.equal(withTok.status, 200);
    // The token admits the caller; the binding still scopes what it sees.
    assert.deepEqual(withTok.data.docs.map((d) => d.id), [ownDocId]);
  });

  it('gated shared-docs writes: a bound project still needs the token, and with it writes its own group', async () => {
    const { headers, sessionId } = boundCaller();
    const lockBody = { sessionId, projectName: boundProject.name };
    const noTok = await request(server, 'POST', `/api/shared-docs/${ownDocId}/lock`, lockBody, headers);
    assert.equal(noTok.status, 401);
    assert.equal(store.documentLocks.check(ownDocId), null, 'the refused lock was not taken');
    const token = store.config.load().serviceToken;
    const withTok = await request(server, 'POST', `/api/shared-docs/${ownDocId}/lock`, lockBody, { ...headers, ...bearer(token) });
    assert.equal(withTok.status, 200);
    const unlock = await request(server, 'DELETE', `/api/shared-docs/${ownDocId}/lock`, null, { ...headers, ...bearer(token) });
    assert.equal(unlock.status, 200);
  });

  it('a valid token does not bind a project: shared-docs still needs the launch binding', async () => {
    const token = store.config.load().serviceToken;
    const { status, data } = await request(server, 'GET', '/api/shared-docs', null, bearer(token));
    assert.equal(status, 403);
    assert.equal(data.code, 'SHARED_DOCS_BINDING_REQUIRED');
  });

  it('scope: a non-gated route (/api/groups) stays open with the gate on', async () => {
    // Open to the token gate, that is: no bearer is asked for. The route still
    // answers only a bound caller.
    const { status } = await request(server, 'GET', '/api/groups', null, boundCaller().headers);
    assert.equal(status, 200);
  });

  it('reversible: disabling re-opens PortHub with no token', async () => {
    const off = await request(server, 'PATCH', '/api/config', { serviceTokenEnabled: false }, operatorHeaders(server));
    assert.equal(off.status, 200);
    const { status } = await request(server, 'GET', '/api/ports');
    assert.equal(status, 200);
  });

  it('rejects a non-boolean serviceTokenEnabled', async () => {
    const { status, data } = await request(server, 'PATCH', '/api/config', { serviceTokenEnabled: 'yes' }, operatorHeaders(server));
    assert.equal(status, 400);
    assert.equal(data.code, 'BAD_REQUEST');
  });
});

// #3366: with NO login configured at all (a fresh scratch store, the login
// gate left "open"), `operatorHeaders`' same-origin browser shape is enough
// to be classified as the operator for an ORDINARY route — but these two
// routes additionally demand a REAL signed-in session (`signedInOperator`),
// which a same-origin shape alone never carries. This is the one scenario
// where `_requireSignedInOperator`'s own 403 is reachable at all: once the
// gate is actually enabled (the describe block below), an unauthenticated
// request is refused earlier, by the generic auth middleware, with its own
// different 401 — covered by that block's own "no sign-in at all" tests.
describe('AUTH-4b — service-token routes demand a real sign-in even while the login gate is open (#3366)', () => {
  let tmpDir;
  let server;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-svc-token-open-gate-'));
    store._setBasePath(tmpDir);
    store.init();
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reveal: 403, same-origin shape alone is not a signed-in session', async () => {
    const { status, data } = await request(server, 'GET', '/api/service-token', null, operatorHeaders(server));
    assert.equal(status, 403);
    assert.equal(data.code, 'LOGIN_GATE_REQUIRED');
  });

  it('rotate: 403, same-origin shape alone is not a signed-in session', async () => {
    const { status, data } = await request(server, 'POST', '/api/service-token/rotate', {}, operatorHeaders(server));
    assert.equal(status, 403);
    assert.equal(data.code, 'LOGIN_GATE_REQUIRED');
  });
});

describe('AUTH-4b — service-token management endpoints', () => {
  let tmpDir;
  let server;
  let signedIn;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-svc-token-mgmt-'));
    store._setBasePath(tmpDir);
    store.init();
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    // #3366: both routes below now require a signed-in operator. GET's own
    // gate is only enforced in the handler (see server.js's own comment on
    // that route for why the route-level option alone is a no-op there), so
    // a real sign-in is needed for both, not just the mutating rotate route.
    // The login gate must be turned on first (and no account yet) or
    // `signInOperator` has nothing to create/sign in to.
    const config = store.config.load();
    store.config.save({ ...config, authEnabled: true, basicAuthUser: null, basicAuthHash: null });
    signedIn = await signInOperator(server);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reveal: 401 with no session at all, once the login gate is actually enabled (#3366)', async () => {
    const { status, data } = await request(server, 'GET', '/api/service-token', null, operatorHeaders(server));
    assert.equal(status, 401);
    assert.equal(data.code, 'UNAUTHENTICATED');
  });

  it('rotate: 401 with no session at all, once the login gate is actually enabled (#3366)', async () => {
    const { status, data } = await request(server, 'POST', '/api/service-token/rotate', {}, operatorHeaders(server));
    assert.equal(status, 401);
    assert.equal(data.code, 'UNAUTHENTICATED');
  });

  it('reveal: 404 while the gate is off', async () => {
    const { status, data } = await request(server, 'GET', '/api/service-token', null, signedIn);
    assert.equal(status, 404);
    assert.equal(data.code, 'NO_SERVICE_TOKEN');
  });

  it('rotate: 409 while the gate is off (nothing to rotate)', async () => {
    const { status, data } = await request(server, 'POST', '/api/service-token/rotate', {}, signedIn);
    assert.equal(status, 409);
    assert.equal(data.code, 'SERVICE_TOKEN_DISABLED');
  });

  it('reveal: returns the raw token once the gate is enabled', async () => {
    await request(server, 'PATCH', '/api/config', { serviceTokenEnabled: true }, signedIn);
    const { status, data } = await request(server, 'GET', '/api/service-token', null, signedIn);
    assert.equal(status, 200);
    assert.match(data.token, /^tcsk_/);
    assert.equal(data.token, store.config.load().serviceToken, 'reveal must match the persisted token');
  });

  it('rotate: issues a NEW token, persists it, and invalidates the old one', async () => {
    const before = store.config.load().serviceToken;
    const { status, data } = await request(server, 'POST', '/api/service-token/rotate', {}, signedIn);
    assert.equal(status, 200);
    assert.match(data.token, /^tcsk_/);
    assert.notEqual(data.token, before, 'rotate must produce a different token');
    assert.equal(data.token, store.config.load().serviceToken, 'rotated token must be persisted');

    // The old token now fails the gate; the new one passes.
    const oldTok = await request(server, 'GET', '/api/ports', null, bearer(before));
    assert.equal(oldTok.status, 401);
    const newTok = await request(server, 'GET', '/api/ports', null, bearer(data.token));
    assert.equal(newTok.status, 200);
  });

  it('reveal: 404 again after disabling (no raw token leaks while off)', async () => {
    await request(server, 'PATCH', '/api/config', { serviceTokenEnabled: false }, signedIn);
    const { status } = await request(server, 'GET', '/api/service-token', null, signedIn);
    assert.equal(status, 404);
  });
});
