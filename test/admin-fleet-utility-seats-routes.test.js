'use strict';

/*
 * The HTTP wiring for the Admin Fleet utility-seat routes added to
 * `lib/routes/sessions.js` (#3443, #3467): `GET /api/master/utility-seats`
 * (read-only, no operator gate, matching `/api/master/status`'s own
 * precedent) and the three operator-gated mutations. A real server + a real
 * temp sqlite store (medium tier, not small: a real socket listen and a real
 * sqlite db) — but `lib/admin-utility-seats.js`'s own heavy logic
 * (provisioning, model/effort resolution, launch) is already proven against
 * injected fakes in `test/admin-fleet-utility-seats.test.js`; what this file
 * proves is that the ROUTE correctly gates and correctly forwards to that
 * module, never a second copy of its logic, and never a real tmux launch.
 */

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const adminUtilitySeats = require('../lib/admin-utility-seats');
const serverModule = require('../server');
const { createServer } = serverModule;
const { operatorHeaders } = require('./_shared-docs-callers');

function request(server, method, urlPath, body, callerHeaders = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const bodyStr = body != null ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...callerHeaders };
    if (bodyStr != null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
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
    if (bodyStr != null) req.write(bodyStr);
    req.end();
  });
}

function operatorRequest(server, method, urlPath, body) {
  return request(server, method, urlPath, body, operatorHeaders(server));
}

describe('Admin Fleet utility-seat routes (#3443, #3467)', () => {
  let tmpDir;
  let server;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admin-seats-routes-'));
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

  describe('GET /api/master/utility-seats', () => {
    it('is readable with no operator proof and reports all four seats, unprovisioned', async () => {
      const res = await request(server, 'GET', '/api/master/utility-seats');
      assert.equal(res.status, 200);
      assert.equal(res.body.seats.length, 4);
      assert.deepEqual(res.body.seats.map((s) => s.key), adminUtilitySeats.ADMIN_UTILITY_SEAT_DEFS.map((s) => s.key));
      assert.ok(res.body.seats.every((s) => s.provisioned === false && s.active === false));
    });

    it('never provisions anything just by being read', async () => {
      await request(server, 'GET', '/api/master/utility-seats');
      await request(server, 'GET', '/api/master/utility-seats');
      const existing = store.projects.getByName('Admin-Claude');
      assert.equal(existing, null);
    });
  });

  describe('POST /api/master/utility-seats/ensure', () => {
    it('is refused without operator proof, never reaching the module', async () => {
      let called = false;
      const saved = adminUtilitySeats.ensureAllUtilitySeats;
      adminUtilitySeats.ensureAllUtilitySeats = () => { called = true; return saved(); };
      try {
        const res = await request(server, 'POST', '/api/master/utility-seats/ensure', {});
        assert.equal(res.status, 403);
        assert.equal(called, false);
      } finally {
        adminUtilitySeats.ensureAllUtilitySeats = saved;
      }
    });

    it('forwards to lib/admin-utility-seats.js#ensureAllUtilitySeats and returns exactly its result, for an operator', async () => {
      const saved = adminUtilitySeats.ensureAllUtilitySeats;
      const canned = { 'admin-claude': { ok: true, session: { id: 1 } } };
      let calls = 0;
      adminUtilitySeats.ensureAllUtilitySeats = () => { calls += 1; return canned; };
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/utility-seats/ensure', {});
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.seats, canned);
        assert.equal(calls, 1);
      } finally {
        adminUtilitySeats.ensureAllUtilitySeats = saved;
      }
    });
  });

  describe('POST /api/master/utility-seats/monitor/start and /stop', () => {
    afterEach(() => {
      adminUtilitySeats.stopUtilitySeatMonitor();
    });

    it('both are refused without operator proof', async () => {
      const startRes = await request(server, 'POST', '/api/master/utility-seats/monitor/start', {});
      const stopRes = await request(server, 'POST', '/api/master/utility-seats/monitor/stop', {});
      assert.equal(startRes.status, 403);
      assert.equal(stopRes.status, 403);
    });

    it('an operator can arm and disarm the monitor, reusing the server\'s own activity observer', async () => {
      const saved = adminUtilitySeats.startUtilitySeatMonitor;
      let observedOpts = null;
      adminUtilitySeats.startUtilitySeatMonitor = (opts) => { observedOpts = opts; };
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/utility-seats/monitor/start', {});
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.ok(observedOpts && typeof observedOpts.observer.get === 'function', 'must pass a real observer-shaped object');
      } finally {
        adminUtilitySeats.startUtilitySeatMonitor = saved;
      }
      const stopRes = await operatorRequest(server, 'POST', '/api/master/utility-seats/monitor/stop', {});
      assert.equal(stopRes.status, 200);
      assert.equal(stopRes.body.ok, true);
    });
  });
});
