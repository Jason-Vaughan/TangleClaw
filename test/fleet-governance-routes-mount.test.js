'use strict';

// #3463 prerequisite: server.js mounts lib/routes/v6-fleets.js's three fleet
// governance routes (#3460) -- GET and PATCH /api/v6/fleets/:groupId/settings
// and POST /api/v6/fleets/:groupId/bulk-config -- behind the operator proof
// (`_requireOperatorWrite`), and NOT the same router's member routes, which
// carry no operator check of their own. Driven through the REAL request
// handler (server.js#handleRequest) on an install with no login, where the
// operator proof is a same-origin browser request carrying the dashboard's
// open-install page token. A browser sends no `Origin` on its own GET, so the
// read has its own way to say where it came from (#4134), pinned below with
// everything that must still be refused.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../lib/store');
const gateFallback = require('../lib/gate-fallback');
const openInstallToken = require('../lib/open-install-token');
const { _routePatterns } = require('../lib/routes/_kernel');
const callers = require('../lib/routes/_callers');
const { handleRequest, createServer } = require('../server');
const { createV6FleetsRouter } = require('../lib/routes/v6-fleets');
const { bindProject, sendAs, signInOperator } = require('./_shared-docs-callers');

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
   * @param {string} [opts.from] - The address the connection comes from (default loopback).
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
      socket: { remoteAddress: opts.from || '127.0.0.1', server: listener() },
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

  it('registers exactly the three governance routes and convert, and none of the router\'s member routes', () => {
    const patterns = _routePatterns();
    const has = (method, pattern) => patterns.some((p) => p.method === method && p.pattern === pattern);
    assert.ok(has('GET', '/api/v6/fleets/:groupId/settings'));
    assert.ok(has('PATCH', '/api/v6/fleets/:groupId/settings'));
    assert.ok(has('POST', '/api/v6/fleets/:groupId/bulk-config'));
    assert.ok(has('POST', '/api/v6/fleets/convert'));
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

  describe('a read that carries no Origin, on an install with no login (#4134)', () => {
    /** Another device on the tailnet, so the request is not a local process's. */
    const REMOTE = '100.64.0.9';
    let url;
    let groupId;

    beforeEach(() => {
      ({ groupId } = fleet(1));
      url = `/api/v6/fleets/${groupId}/settings`;
    });

    /**
     * One GET of the fleet's settings with exactly these headers.
     * @param {object} headers - Lowercase; `host` defaults to the served one, `undefined` leaves it out.
     * @param {object} [opts] - `from`, as `send` takes it; `token: false` sends no page token.
     * @returns {Promise<{status: number, code: (string|undefined), body: string}>}
     */
    async function read(headers, opts = {}) {
      const token = opts.token === false ? {} : { 'x-tc-open-token': await pageToken() };
      const res = await send('GET', url, { browser: false, from: opts.from, headers: { ...token, ...headers } });
      return { status: res.statusCode, code: json(res).code, body: res.body };
    }

    it('serves the dashboard\'s own read: a browser says "same-origin" and sends no Origin', async () => {
      const res = await read({ 'sec-fetch-site': 'same-origin' });
      assert.equal(res.status, 200, res.body);
      assert.equal(JSON.parse(res.body).settings.revision, 0);
    });

    it('serves a page on plain HTTP, whose browser sends neither header, by the Referer that names this host', async () => {
      const pages = [
        // By address on the tailnet: not a secure context, so no Sec-Fetch-Site.
        [{ host: '100.64.0.1:3102', referer: 'http://100.64.0.1:3102/' }, REMOTE],
        [{ host: '[fd7a:115c::1]:3102', referer: 'http://[fd7a:115c::1]:3102/v6?tab=fleet' }, REMOTE],
        // Behind Caddy the page is on another port than the one Host names; the
        // Origin check drops the port for the same reason.
        [{ host: HOST, referer: 'https://localhost:8443/', 'x-forwarded-for': REMOTE }, '127.0.0.1']
      ];
      for (const [headers, from] of pages) {
        const res = await read(headers, { from });
        assert.equal(res.status, 200, `${JSON.stringify(headers)}: ${res.body}`);
      }
    });

    it('refuses a browser that says anything but "same-origin", whatever its Referer says', async () => {
      for (const site of ['cross-site', 'same-site', 'none', '', 'same-origin, cross-site']) {
        const res = await read({ 'sec-fetch-site': site, referer: `http://${HOST}/` }, { from: REMOTE });
        assert.deepEqual([res.status, res.code], [403, 'CROSS_SITE_FORBIDDEN'], `"${site}": ${res.body}`);
      }
    });

    it('refuses a request with neither header unless its Referer names this very host', async () => {
      const referers = [
        undefined, '', 'not a url', '/v6', 'about:blank',
        'http://evil.example/',
        'http://evil.example/localhost:3102/',
        'http://evil.example/?from=http://localhost:3102/',
        'http://localhost.evil.example:3102/',
        'http://localhost:3102@evil.example/',
        'http://sub.localhost:3102/',
        'http://127.0.0.1:3102/'
      ];
      for (const referer of referers) {
        const res = await read({ referer }, { from: REMOTE });
        assert.deepEqual([res.status, res.code], [403, 'CROSS_SITE_FORBIDDEN'], `"${referer}": ${res.body}`);
        assert.match(JSON.parse(res.body).error, referer ? /the page that sent it is not on/ : /did not say which page sent it/);
      }
    });

    it('asks a request that does carry an Origin exactly what it asked before', async () => {
      const helpful = { referer: `http://${HOST}/` };
      const own = `http://${HOST}`;
      const cases = [
        [{ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }, 'that Origin is not'],
        [{ origin: 'https://evil.example' }, 'that Origin is not'],
        [{ origin: 'null', 'sec-fetch-site': 'same-origin' }, 'that Origin is not'],
        [{ origin: '', 'sec-fetch-site': 'same-origin' }, 'carried no Origin'],
        [{ origin: own, 'sec-fetch-site': 'same-site' }, 'reported itself as "same-site"']
      ];
      for (const [headers, says] of cases) {
        const res = await read({ ...helpful, ...headers }, { from: REMOTE });
        assert.deepEqual([res.status, res.code], [403, 'CROSS_SITE_FORBIDDEN'], `${JSON.stringify(headers)}: ${res.body}`);
        assert.ok(res.body.replace(/\\"/g, '"').includes(says), res.body);
      }
      assert.equal((await read({ origin: own }, { from: REMOTE })).status, 200);
    });

    it('refuses a host this install does not serve, and a request that names no host', async () => {
      // DNS pointed at this machine makes both kinds of evidence agree with Host.
      for (const evidence of [{ 'sec-fetch-site': 'same-origin' }, { referer: 'http://evil.example:3102/' }]) {
        const res = await read({ host: 'evil.example:3102', ...evidence }, { from: REMOTE });
        assert.deepEqual([res.status, res.code], [403, 'HOST_NOT_ALLOWED'], `${JSON.stringify(evidence)}: ${res.body}`);
      }
      const nameless = await read({ host: undefined, 'sec-fetch-site': 'same-origin' }, { from: REMOTE });
      assert.deepEqual([nameless.status, nameless.code], [403, 'HOST_NOT_ALLOWED'], nameless.body);
      // The comparison reads a missing Host as "localhost"; a Referer must not profit from that.
      const guessed = await read({ host: undefined, referer: 'http://localhost/' }, { from: REMOTE });
      assert.deepEqual([guessed.status, guessed.code], [403, 'CROSS_SITE_FORBIDDEN'], guessed.body);
    });

    it('still asks for the page token', async () => {
      for (const evidence of [{ 'sec-fetch-site': 'same-origin' }, { referer: `http://${HOST}/` }]) {
        const none = await read(evidence, { from: REMOTE, token: false });
        assert.deepEqual([none.status, none.code], [403, 'OPEN_INSTALL_TOKEN_INVALID'], none.body);
        const forged = await read({ ...evidence, 'x-tc-open-token': 'not-the-token' }, { from: REMOTE });
        assert.deepEqual([forged.status, forged.code], [403, 'OPEN_INSTALL_TOKEN_INVALID'], forged.body);
      }
    });

    it('still refuses a local process, with the token and a Referer of its own making', async () => {
      const res = await read({ referer: `http://${HOST}/` });
      assert.deepEqual([res.status, res.code], [403, 'OPERATOR_REQUIRED'], res.body);
    });

    it('gives a write none of this: without an Origin it is refused and changes nothing', async () => {
      const token = { 'x-tc-open-token': await pageToken() };
      const writes = [
        ['PATCH', url, { expectedRevision: 0, failoverPolicy: 'manual' }],
        ['POST', `/api/v6/fleets/${groupId}/bulk-config`, { config: { effort: 'high' } }]
      ];
      for (const [method, target, body] of writes) {
        for (const evidence of [{ 'sec-fetch-site': 'same-origin' }, { referer: `http://${HOST}/` }]) {
          const res = await send(method, target, { browser: false, from: REMOTE, body, headers: { ...token, ...evidence } });
          assert.equal(res.statusCode, 403, `${method} ${JSON.stringify(evidence)}: ${res.body}`);
        }
        const page = await send(method, target, { browser: false, body, headers: { ...token, 'sec-fetch-site': 'same-origin' } });
        assert.equal(json(page).code, 'CROSS_SITE_FORBIDDEN', page.body);
        assert.match(json(page).error, /carried no Origin/);
      }
      assert.equal(store.fleetGovernance.get(groupId), null);
    });

    it('answers every other login state, and every other method, as the write proof does', () => {
      /** What a proof returns and writes for one request. @returns {object} */
      const ask = (proof, req) => {
        const out = { status: null, body: null };
        const res = { setHeader() {}, writeHead(status) { out.status = status; }, end(chunk) { out.body = String(chunk); } };
        out.proof = proof(req, res, {
          logEvent: 'Refused a test read', logContext: {}, fallbackAction: 'read', sameOriginWhat: 'A read',
          unauthenticated: 'Sign in.', machineClient: 'Not a process.', openToken: 'No token.',
          gateUnsupported: (state) => `Not while "${state}".`
        });
        return out;
      };
      const tcSession = { username: 'jo', csrfToken: 'c'.repeat(64) };
      const request = (method, tcGateState, more = {}) => ({
        method, url, tcGateState, tcSession: more.tcSession || null, socket: { remoteAddress: REMOTE },
        headers: { host: HOST, 'sec-fetch-site': 'same-origin', ...more.headers }
      });
      const requests = [
        ...['armed', 'fallback', 'account-required', 'locked', 'unreadable', undefined, 'new-state'].map((s) => request('GET', s)),
        request('GET', 'armed', { tcSession }),
        request('GET', 'armed', { tcSession, headers: { 'x-csrf-token': tcSession.csrfToken } }),
        ...['HEAD', 'PATCH', 'POST', 'DELETE'].map((m) => request(m, 'open', { headers: { 'x-tc-open-token': openInstallToken.mint() } }))
      ];
      for (const req of requests) {
        assert.deepEqual(
          ask(callers._requireOperatorPageRead, req), ask(callers._requireOperatorWrite, req),
          `${req.method} while "${req.tcGateState}"`
        );
      }
    });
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

describe('POST /api/v6/fleets/convert: a signed-in operator or a Fleet Coordinator, nobody else (#3742)', () => {
  const URL = '/api/v6/fleets/convert';
  let home;
  let prevBase;
  let projectsDir;
  let server;
  let source;
  let coordinator;

  /** A registered project with its own folder. @param {string} name @returns {object} */
  function project(name) {
    const dir = path.join(home, 'elsewhere', name);
    fs.mkdirSync(dir, { recursive: true });
    return store.projects.create({ name, path: dir, engine: 'claude' });
  }

  const request = (fleetName) => ({ sourceProjectId: source.id, fleetName, roles: [{ role: 'Builder', count: 2 }] });
  const count = () => store.projects.list().length;

  before(async () => {
    prevBase = store._getBasePath();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-convert-'));
    store.close();
    store._setBasePath(home);
    store.init();
    projectsDir = path.join(home, 'projects');
    fs.mkdirSync(projectsDir);
    store.config.save({ ...store.config.load(), projectsDir, setupComplete: true, authEnabled: false, ingressMode: 'direct' });
    gateFallback.removeMarker(gateFallback.markerPath());
    source = project('Seed');
    coordinator = project('Ariadne-PM');
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('refuses the page token of an install with no login: activating rules needs a sign-in', async () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const page = { 'sec-fetch-site': 'same-origin', origin };
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, page);
    const was = count();
    const res = await sendAs(server, 'POST', URL, request('Open'), { ...page, 'x-tc-open-token': me.data.openInstallToken });
    assert.equal(res.status, 403, JSON.stringify(res.data));
    assert.equal(res.data.code, 'LOGIN_GATE_REQUIRED');
    assert.equal(count(), was);
  });

  it('refuses an unidentified local process, and a project that is no Fleet Coordinator', async () => {
    const was = count();
    const bare = await sendAs(server, 'POST', URL, request('Bare'));
    assert.equal(bare.status, 403);
    assert.equal(bare.data.code, 'LAUNCH_BINDING_REQUIRED');
    const plainSession = await sendAs(server, 'POST', URL, { provision: 'clone', roles: [{ role: 'Arc' }] }, bindProject(source).headers);
    assert.equal(plainSession.status, 403, JSON.stringify(plainSession.data));
    assert.equal(plainSession.data.code, 'NOT_FLEET_COORDINATOR');
    assert.equal(count(), was);
  });

  it('takes a Fleet Coordinator\'s identity from its launch, never from the body', async () => {
    store.projectConfig.save(coordinator.path, { ...store.projectConfig.load(coordinator.path), fleetCoordinator: true });
    store.coordinatorRoles.grant({ roleId: 'role_ariadne', projectId: coordinator.id, role: 'project-manager', note: null, now: new Date().toISOString() });
    const { headers } = bindProject(coordinator);
    const reach = await sendAs(server, 'POST', URL, { ...request('Seed'), provision: 'clone' }, headers);
    assert.equal(reach.status, 403, JSON.stringify(reach.data));
    assert.equal(reach.data.code, 'SOURCE_NOT_OWN');
    // Its own fleet: past the authority checks, to the source's own state.
    const own = await sendAs(server, 'POST', URL, { provision: 'clone', roles: [{ role: 'Arc' }] }, headers);
    assert.equal(own.status, 422, JSON.stringify(own.data));
    assert.equal(own.data.code, 'SOURCE_NOT_REPO');
  });

  it('a signed-in operator converts a project; without the CSRF token the same session is refused', async () => {
    store.config.save({ ...store.config.load(), authEnabled: true, basicAuthUser: null, basicAuthHash: null });
    const session = await signInOperator(server);
    const noCsrf = Object.fromEntries(Object.entries(session).filter(([k]) => !/csrf/i.test(k)));
    const was = count();
    const refused = await sendAs(server, 'POST', URL, request('Monad'), noCsrf);
    assert.equal(refused.status, 403, JSON.stringify(refused.data));
    assert.equal(count(), was);

    const made = await sendAs(server, 'POST', URL, request('Monad'), session);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    assert.equal(made.data.ok, true);
    assert.deepEqual(made.data.seats.map((s) => s.name), ['Monad-Builder-a', 'Monad-Builder-b']);
    const again = await sendAs(server, 'POST', URL, request('Monad'), session);
    assert.equal(again.status, 409);
    assert.equal(again.data.code, 'NAME_COLLISION');
    const [event] = store.activity.query({ eventType: 'fleet.converted' });
    assert.match(event.detail.by, /^operator:/);
  });

  describe('the router on its own', () => {
    /** Call convert on a router built with `deps`. @returns {Promise<{status: number, data: object}>} */
    async function call(deps) {
      const { endpoints } = createV6FleetsRouter(deps);
      const { handler } = endpoints.find((e) => e.pattern === URL);
      const out = {};
      const res = {
        setHeader() {}, writeHead(status) { out.status = status; }, end(chunk) { out.data = JSON.parse(String(chunk)); }
      };
      await handler({ method: 'POST', url: URL, headers: {} }, res, {}, {});
      return out;
    }
    const seat = { name: 'F-A' };
    const failure = { name: 'F-B', role: 'B', code: 'BRANCH_EXISTS', message: 'taken' };
    const allow = (result) => ({
      resolveCaller: () => ({ kind: 'project', projectId: 7 }), coordinatorRefused: () => false, convertFleet: async () => result
    });

    it('refuses everyone when built without a caller check, and the Project Master always', async () => {
      const convertFleet = async () => { throw new Error('must not run'); };
      assert.deepEqual((({ status, data }) => [status, data.code])(await call({ convertFleet })), [500, 'MISSING_DEPENDENCY']);
      for (const access of [null, {}, { kind: 'master' }, { kind: 'invalid' }, { kind: 'project', projectId: null }]) {
        const out = await call({ convertFleet, coordinatorRefused: () => false, resolveCaller: () => access });
        assert.deepEqual([out.status, out.data.code], [403, 'FORBIDDEN'], JSON.stringify(access));
      }
    });

    it('runs nothing once the coordinator\'s rotation epoch has refused it', async () => {
      let ran = false;
      const { endpoints } = createV6FleetsRouter({
        resolveCaller: () => ({ kind: 'project', projectId: 7 }), coordinatorRefused: () => true, convertFleet: async () => { ran = true; }
      });
      await endpoints.find((e) => e.pattern === URL).handler({ headers: {} }, {}, {}, {});
      assert.equal(ran, false);
    });

    it('answers 201 for all, 207 for some, and the first failure\'s status for none', async () => {
      assert.equal((await call(allow({ seats: [seat], failed: [] }))).status, 201);
      const some = await call(allow({ seats: [seat], failed: [failure] }));
      assert.deepEqual([some.status, some.data.ok, some.data.failed.length], [207, false, 1]);
      const none = await call(allow({ seats: [], failed: [failure] }));
      assert.deepEqual([none.status, none.data.code], [409, 'BRANCH_EXISTS']);
    });
  });
});
