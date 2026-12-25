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

require('./_tmux-guard').installTmuxGuard();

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

  describe('POST /api/master/utility-seats/:key/ensure (#3443 follow-up, Architect Ruling A683-3477-R1 B2)', () => {
    it('is refused without operator proof, never reaching the module', async () => {
      let called = false;
      const saved = adminUtilitySeats.ensureUtilitySeat;
      adminUtilitySeats.ensureUtilitySeat = (seatDef, deps) => { called = true; return saved(seatDef, deps); };
      try {
        const res = await request(server, 'POST', '/api/master/utility-seats/admin-codex/ensure', {});
        assert.equal(res.status, 403);
        assert.equal(called, false);
      } finally {
        adminUtilitySeats.ensureUtilitySeat = saved;
      }
    });

    it('404s an unknown seat key without calling the module at all', async () => {
      let called = false;
      const saved = adminUtilitySeats.ensureUtilitySeat;
      adminUtilitySeats.ensureUtilitySeat = () => { called = true; };
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/utility-seats/admin-pm/ensure', {});
        assert.equal(res.status, 404);
        assert.equal(res.body.code, 'SEAT_NOT_FOUND');
        assert.equal(called, false, 'admin-pm/admin-advisor are not ADMIN_UTILITY_SEAT_DEFS entries and must never reach ensureUtilitySeat');
      } finally {
        adminUtilitySeats.ensureUtilitySeat = saved;
      }
    });

    it('ensures ONLY the named seat — selected-key isolation', async () => {
      const calledWith = [];
      const saved = adminUtilitySeats.ensureUtilitySeat;
      adminUtilitySeats.ensureUtilitySeat = (seatDef) => { calledWith.push(seatDef.key); return { session: { id: 1 }, error: null }; };
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/utility-seats/admin-grok/ensure', {});
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.project, 'Admin-Grok');
        assert.deepEqual(calledWith, ['admin-grok'], 'must call ensureUtilitySeat for admin-grok alone, never the other three');
      } finally {
        adminUtilitySeats.ensureUtilitySeat = saved;
      }
    });

    it('returns ok:true without navigation-blocking error when the seat was already active (skipped)', async () => {
      const saved = adminUtilitySeats.ensureUtilitySeat;
      adminUtilitySeats.ensureUtilitySeat = () => ({ skipped: true, reason: 'already-active', project: { name: 'Admin-AGY' } });
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/utility-seats/admin-agy/ensure', {});
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.skipped, true);
      } finally {
        adminUtilitySeats.ensureUtilitySeat = saved;
      }
    });

    it('surfaces a launch failure as a non-200 error, carrying the code', async () => {
      const saved = adminUtilitySeats.ensureUtilitySeat;
      adminUtilitySeats.ensureUtilitySeat = () => ({ session: null, error: 'Engine "claude" not available (binary not found)', code: 'ENGINE_UNAVAILABLE' });
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/utility-seats/admin-claude/ensure', {});
        assert.equal(res.status, 500);
        assert.equal(res.body.code, 'ENGINE_UNAVAILABLE');
      } finally {
        adminUtilitySeats.ensureUtilitySeat = saved;
      }
    });

    it('surfaces a provisioning collision as a non-200 error, carrying the code', async () => {
      const saved = adminUtilitySeats.ensureUtilitySeat;
      adminUtilitySeats.ensureUtilitySeat = () => ({ ok: false, code: 'SEAT_IDENTITY_COLLISION', error: 'collision' });
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/utility-seats/admin-codex/ensure', {});
        assert.equal(res.status, 500);
        assert.equal(res.body.code, 'SEAT_IDENTITY_COLLISION');
      } finally {
        adminUtilitySeats.ensureUtilitySeat = saved;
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

/*
 * Boot-order and clean-shutdown proof for the server.js wiring itself
 * (#3443, #3467, Architect Ruling A683-3443-3467-2) — a source-contract
 * test, not a runtime one: `createServer()` does not itself call `.listen()`
 * with the production `onListening` callback (that only happens inside the
 * `require.main === module` block, which no test ever executes — confirmed
 * by direct observation: patching the real `activityObserver.start` before
 * a test's own `createServer()+listen()` is never invoked by it), the exact
 * property Architect Ruling A683-3443-3467-2 asked for ("createServer()/
 * module import in tests never arms a timer") already holds by construction.
 * What a runtime test CANNOT observe, this reads directly from the source
 * `lib/medusa-wake-triggers.test.js`'s own `indexOf`-based boot-order proof
 * already uses for an analogous `server.js` ordering claim.
 */
describe('Admin Fleet utility-seat monitor — server.js boot-order and shutdown wiring, source contract (#3443, #3467)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

  it('arms the seat monitor strictly AFTER activityObserver.start(), inside the real boot block', () => {
    const bootBlockStart = src.indexOf('if (require.main === module) {');
    assert.notEqual(bootBlockStart, -1, 'the real process boot block must exist');
    const observerStart = src.indexOf('activityObserver.start();', bootBlockStart);
    const seatMonitorStart = src.indexOf('adminUtilitySeats.startUtilitySeatMonitor(', bootBlockStart);
    assert.notEqual(observerStart, -1, 'activityObserver.start() must be called in the boot block');
    assert.notEqual(seatMonitorStart, -1, 'adminUtilitySeats.startUtilitySeatMonitor(...) must be called in the boot block');
    assert.ok(observerStart < seatMonitorStart, 'the seat monitor must arm strictly after activityObserver.start()');
  });

  it('arms with the SAME observer instance, never a second one', () => {
    const callSite = src.slice(
      src.indexOf('adminUtilitySeats.startUtilitySeatMonitor('),
      src.indexOf(');', src.indexOf('adminUtilitySeats.startUtilitySeatMonitor('))
    );
    assert.match(callSite, /observer:\s*activityObserver/, 'must pass the module-level activityObserver, not a new instance');
    assert.doesNotMatch(src, /createObserver\(\)[\s\S]*createObserver\(\)/, 'only one activity-observer instance may ever be constructed in server.js');
  });

  it('a startUtilitySeatMonitor failure is caught and logged, never left to crash boot', () => {
    const callIdx = src.indexOf('adminUtilitySeats.startUtilitySeatMonitor(');
    const before = src.slice(Math.max(0, callIdx - 200), callIdx);
    const after = src.slice(callIdx, callIdx + 300);
    assert.match(before, /try\s*{/, 'the call must be inside a try block');
    assert.match(after, /catch\s*\(err\)/, 'the call must be followed by a catch, not left to propagate');
    assert.match(after, /log\.warn\(/, 'a failure must be logged');
  });

  it('disarms the seat monitor strictly BEFORE activityObserver.stop(), in the real shutdown function', () => {
    const shutdownStart = src.indexOf('const shutdown = () => {');
    assert.notEqual(shutdownStart, -1, 'the real shutdown function must exist');
    const seatMonitorStop = src.indexOf('adminUtilitySeats.stopUtilitySeatMonitor();', shutdownStart);
    const observerStop = src.indexOf('activityObserver.stop();', shutdownStart);
    assert.notEqual(seatMonitorStop, -1, 'adminUtilitySeats.stopUtilitySeatMonitor() must be called in shutdown()');
    assert.notEqual(observerStop, -1, 'activityObserver.stop() must be called in shutdown()');
    assert.ok(seatMonitorStop < observerStop, 'the seat monitor must disarm strictly before activityObserver.stop()');
  });

  it("createServer()'s own return path never calls into the monitor-starting boot block (confirms the 'tests never arm a timer' property empirically, not just by reading the source)", async () => {
    let observed = false;
    const savedStart = adminUtilitySeats.startUtilitySeatMonitor;
    adminUtilitySeats.startUtilitySeatMonitor = () => { observed = true; };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admin-seats-no-boot-arm-'));
    store._setBasePath(tmpDir);
    store.init();
    let probeServer;
    try {
      probeServer = createServer();
      await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
      assert.equal(observed, false, 'createServer()+listen() in a test must never reach the real boot block that arms the monitor');
    } finally {
      if (probeServer) await new Promise((resolve) => probeServer.close(resolve));
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      adminUtilitySeats.startUtilitySeatMonitor = savedStart;
    }
  });
});
