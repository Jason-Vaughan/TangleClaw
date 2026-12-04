'use strict';

// #3463 prerequisite: server.js mounts lib/routes/v6-fleets.js's three fleet
// governance routes (#3460) -- GET and PATCH /api/v6/fleets/:groupId/settings
// and POST /api/v6/fleets/:groupId/bulk-config -- behind the operator proof
// (`_requireOperatorWrite`), and NOT the same router's member routes, which
// carry no operator check of their own. Driven through the REAL request
// handler (server.js#handleRequest) on an install with no login, where the
// operator proof is a same-origin browser request carrying the dashboard's
// open-install page token.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../lib/store');
const gateFallback = require('../lib/gate-fallback');
const openInstallToken = require('../lib/open-install-token');
const { _routePatterns } = require('../lib/routes/_kernel');
const { handleRequest } = require('../server');

const HOST = 'localhost:3102';

describe('fleet governance routes are mounted, operator-only (#3463 prerequisite, #3460)', () => {
  let tempDir;
  let prevBase;
  let projectsDir;
  let counter = 0;

  before(() => {
    prevBase = store._getBasePath();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-gov-mount-'));
    store.close();
    store._setBasePath(tempDir);
    store.init();
    projectsDir = path.join(tempDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    config.setupComplete = true;
    config.authEnabled = false;
    config.ingressMode = 'direct';
    store.config.save(config);
  });

  after(() => {
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    gateFallback.removeMarker(gateFallback.markerPath());
    openInstallToken.reset();
  });

  /**
   * A bound loopback listener, as `net.Server#address` reports one.
   * @returns {{address: Function}}
   */
  const listener = () => ({ address: () => ({ address: '127.0.0.1', port: 3102, family: 'IPv4' }) });

  /**
   * One request through the real handler.
   * @param {string} method - HTTP method.
   * @param {string} url - Request path.
   * @param {object} [opts]
   * @param {object} [opts.body] - JSON body.
   * @param {object} [opts.headers] - Extra headers, lowercase.
   * @param {boolean} [opts.browser] - Whether to look like a same-origin browser request (default true).
   * @returns {Promise<{statusCode: number, body: string, headers: object}>} The response.
   */
  async function send(method, url, opts = {}) {
    const raw = opts.body === undefined ? null : JSON.stringify(opts.body);
    const browser = opts.browser !== false;
    const headers = { host: HOST, ...(browser ? { 'sec-fetch-site': 'same-origin', origin: `http://${HOST}` } : {}) };
    Object.assign(headers, opts.headers || {});
    for (const [k, v] of Object.entries(headers)) if (v === undefined) delete headers[k];
    if (raw !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(raw));
    }
    const req = {
      url,
      method,
      headers,
      socket: { remoteAddress: '127.0.0.1', server: listener() },
      on(event, cb) {
        if (event === 'data' && raw !== null) cb(Buffer.from(raw));
        if (event === 'end') cb();
      }
    };
    // `headersSent`/`writableEnded` behave as a real http.ServerResponse's
    // do: the router's own fallback refusal checks them, so a stand-in that
    // never set them would let a second refusal overwrite the first.
    const res = {
      statusCode: 0,
      body: '',
      headers: {},
      headersSent: false,
      writableEnded: false,
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      writeHead(status, hdrs) {
        if (this.headersSent) throw new Error('writeHead after the headers were sent');
        this.headersSent = true;
        this.statusCode = status;
        for (const [k, v] of Object.entries(hdrs || {})) this.headers[k.toLowerCase()] = v;
      },
      end(chunk) {
        if (this.writableEnded) throw new Error('end after the response ended');
        this.writableEnded = true;
        if (chunk != null) this.body = String(chunk);
      }
    };
    await handleRequest(req, res);
    return res;
  }

  const json = (res) => JSON.parse(res.body);

  /**
   * The dashboard's open-install page token, as `/api/auth/me` issues it.
   * @returns {Promise<string>}
   */
  async function pageToken() {
    const me = json(await send('GET', '/api/auth/me'));
    assert.ok(me.openInstallToken, 'an open install issues its dashboard a token');
    return me.openInstallToken;
  }

  /**
   * A fleet (project group) with `n` member projects.
   * @param {number} n
   * @returns {{groupId: string, ids: number[]}}
   */
  function fleet(n) {
    counter += 1;
    const ids = [];
    for (let i = 0; i < n; i++) {
      const dir = path.join(projectsDir, `seat-${counter}-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      ids.push(store.projects.create({ name: `seat-${counter}-${i}`, path: dir, engine: 'claude' }).id);
    }
    const group = store.projectGroups.create({ name: `fleet-${counter}` });
    for (const id of ids) store.projectGroups.addMember(group.id, id);
    return { groupId: group.id, ids };
  }

  it('registers exactly the three governance routes, and none of the router\'s member routes', () => {
    const patterns = _routePatterns();
    const has = (method, pattern) => patterns.some((p) => p.method === method && p.pattern === pattern);
    assert.ok(has('GET', '/api/v6/fleets/:groupId/settings'));
    assert.ok(has('PATCH', '/api/v6/fleets/:groupId/settings'));
    assert.ok(has('POST', '/api/v6/fleets/:groupId/bulk-config'));
    assert.equal(has('GET', '/api/v6/fleets/:groupId/members'), false);
    assert.equal(has('POST', '/api/v6/fleets/:groupId/members'), false);
    assert.equal(has('DELETE', '/api/v6/fleets/:groupId/members/:legacyProjectId'), false);
  });

  it('serves the operator a fleet\'s settings, and a PATCH under compare-and-swap reaches the store', async () => {
    const { groupId, ids } = fleet(3);
    const token = await pageToken();
    const read = await send('GET', `/api/v6/fleets/${groupId}/settings`, { headers: { 'x-tc-open-token': token } });
    assert.equal(read.statusCode, 200, read.body);
    const before = json(read);
    assert.equal(before.settings.revision, 0);
    assert.equal(before.settings.primaryDeciderId, null);

    const patch = await send('PATCH', `/api/v6/fleets/${groupId}/settings`, {
      headers: { 'x-tc-open-token': token },
      body: { expectedRevision: 0, primaryDeciderId: ids[0], backupDeciderIds: [ids[1], ids[2]], failoverPolicy: 'auto-when-offline-or-rotating', fleetRules: ['Ship small.'] }
    });
    assert.equal(patch.statusCode, 200, patch.body);
    const after = json(await send('GET', `/api/v6/fleets/${groupId}/settings`, { headers: { 'x-tc-open-token': token } }));
    assert.equal(after.settings.revision, 1);
    assert.equal(after.settings.primaryDeciderId, ids[0]);
    assert.deepEqual(after.settings.backupDeciderIds, [ids[1], ids[2]]);
    assert.equal(after.settings.failoverPolicy, 'auto-when-offline-or-rotating');
    assert.deepEqual(after.settings.fleetRules, ['Ship small.']);
    assert.equal(after.settings.updatedBy, 'operator (open-install-unverified)', 'the actor is the operator proof the mount supplied');

    const stale = await send('PATCH', `/api/v6/fleets/${groupId}/settings`, {
      headers: { 'x-tc-open-token': token }, body: { expectedRevision: 0, failoverPolicy: 'manual' }
    });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(json(stale).code, 'REVISION_CONFLICT');
  });

  it('hands bulk-config to the router: an authorized request reaches lib/fleet-succession.js', async () => {
    const { groupId, ids } = fleet(1);
    const token = await pageToken();
    // A config the seat validators refuse proves the request reached them,
    // and writes nothing (validation is all-or-nothing before any apply).
    const refused = await send('POST', `/api/v6/fleets/${groupId}/bulk-config`, {
      headers: { 'x-tc-open-token': token }, body: { config: { engine: 'no-such-engine' }, memberIds: ids }
    });
    assert.equal(refused.statusCode, 422, refused.body);
    assert.equal(json(refused).code, 'BULK_CONFIG_REJECTED');
    const empty = store.projectGroups.create({ name: `empty-${counter}` });
    const none = await send('POST', `/api/v6/fleets/${empty.id}/bulk-config`, {
      headers: { 'x-tc-open-token': token }, body: { config: { effort: 'high' } }
    });
    assert.equal(none.statusCode, 409, none.body);
    assert.equal(json(none).code, 'NO_MEMBERS');
  });

  it('refuses every caller that is not the operator on all three routes, and never with a 404', async () => {
    const { groupId } = fleet(1);
    const token = await pageToken();
    const routes = [
      ['GET', `/api/v6/fleets/${groupId}/settings`, undefined],
      ['PATCH', `/api/v6/fleets/${groupId}/settings`, { expectedRevision: 0, failoverPolicy: 'manual' }],
      ['POST', `/api/v6/fleets/${groupId}/bulk-config`, { config: { effort: 'high' } }]
    ];
    const callers = [
      ['a same-origin page with no token', { headers: {} }, 403, 'OPEN_INSTALL_TOKEN_INVALID'],
      ['a same-origin page with a forged token', { headers: { 'x-tc-open-token': 'not-the-token' } }, 403, 'OPEN_INSTALL_TOKEN_INVALID'],
      // A write is refused by the route table's launch-binding floor before
      // the operator proof runs (the reason these routes are mounted through
      // `route()`); the GET, which that floor does not cover, by the proof.
      ['a local process (no browser headers), even with the token', { browser: false, headers: { 'x-tc-open-token': token } }, 403, (method) => (method === 'GET' ? 'OPERATOR_REQUIRED' : 'LAUNCH_BINDING_REQUIRED')],
      ['a cross-site page with the token', { headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example', 'x-tc-open-token': token } }, 403, null]
    ];
    for (const [method, url, body] of routes) {
      for (const [who, opts, status, code] of callers) {
        const res = await send(method, url, { ...opts, body });
        assert.notEqual(res.statusCode, 404, `${method} ${url} for ${who} must reach the route`);
        assert.equal(res.statusCode, status, `${method} ${url} for ${who}: ${res.body}`);
        const want = typeof code === 'function' ? code(method) : code;
        if (want) assert.equal(json(res).code, want, `${method} ${url} for ${who}`);
      }
    }
    const settings = store.fleetGovernance.get(groupId);
    assert.equal(settings, null, 'no refused PATCH wrote governance');
  });

  it('leaves the unguarded member routes unmounted: a roster write there changes nothing', async () => {
    const { groupId } = fleet(1);
    const dir = path.join(projectsDir, `outsider-${counter}`);
    fs.mkdirSync(dir, { recursive: true });
    const outsider = store.projects.create({ name: `outsider-${counter}`, path: dir, engine: 'claude' }).id;
    const token = await pageToken();
    const add = await send('POST', `/api/v6/fleets/${groupId}/members`, {
      browser: false, body: { legacyProjectId: outsider }
    });
    assert.equal(add.statusCode, 404, add.body);
    const del = await send('DELETE', `/api/v6/fleets/${groupId}/members/${outsider}`, {
      headers: { 'x-tc-open-token': token }, body: { confirmed: true }
    });
    assert.equal(del.statusCode, 404, del.body);
    assert.equal(store.projectGroups.listMembers(groupId).includes(outsider), false);
  });
});
