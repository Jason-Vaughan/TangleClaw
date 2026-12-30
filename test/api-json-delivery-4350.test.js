'use strict';

// Four polled, large JSON reads on the wire (#4350): `GET /api/usage/windows`,
// `GET /api/sessions/:project/peek`, `GET /api/awareness` and `GET /api/ports`
// travel as `GET /api/projects` does since #4072 — gzip when the client
// accepts it, a weak ETag, a bodiless 304 to a poll that already holds the
// answer, and the same plain bytes as before to a client that accepts no
// compression. The forms themselves are proven in
// test/project-list-delivery.test.js; this holds the four ROUTES to them on a
// real server, each with a body large enough to be worth compressing.
// Large, not medium: the awareness answer asks tmux about the Master, a
// spawn the medium guard refuses even when the product catches it.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const store = require('../lib/store');
const porthub = require('../lib/porthub');
const sessions = require('../lib/sessions');
const usageWindows = require('../lib/usage-windows');
const { GZIP_MIN_BYTES } = require('../lib/project-list-delivery');
const { createServer } = require('../server');
const { operatorHeaders } = require('./_shared-docs-callers');

// This file loads lib/usage-windows.js, which can reach a real tmux; the
// guard makes sure no engine session outlives the run (#4008).
require('./_tmux-guard').installTmuxGuard();

describe('large JSON reads travel compressed, validated and 304-able (#4350)', () => {
  let server;
  let port;
  let tmpDir;
  const PROJECTS = 6;
  const LEASES = 12;
  const LEASE_HOST = 'delivery-host.test';
  const PEEK_LINES = 400;
  const originalPeek = sessions.peek;
  const originalRead = usageWindows.readUsageWindows;
  /** What the mocked usage read answers; a test changes it to prove a changed answer is a new one. */
  let usageAnswer;

  /**
   * A raw request: status, headers and the undecoded body bytes.
   * @param {string} urlPath
   * @param {Record<string, string>} [headers]
   * @returns {Promise<{status: number, headers: object, body: Buffer}>}
   */
  function raw(urlPath, headers) {
    return new Promise((resolve, reject) => {
      const r = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET', headers: { ...(headers || {}) } }, (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => resolve({ status: resp.statusCode, headers: resp.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      r.end();
    });
  }

  /**
   * A POST with a JSON body.
   * @param {string} urlPath
   * @param {Record<string, string>} headers
   * @param {object} body
   * @returns {Promise<{status: number}>}
   */
  function post(urlPath, headers, body) {
    return new Promise((resolve, reject) => {
      const bodyStr = JSON.stringify(body);
      const r = http.request({
        hostname: '127.0.0.1', port, path: urlPath, method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) }
      }, (resp) => { resp.resume(); resp.on('end', () => resolve({ status: resp.statusCode })); });
      r.on('error', reject);
      r.end(bodyStr);
    });
  }

  /** @returns {Record<string, string>} Headers that make a request the operator's dashboard */
  const asOperator = () => operatorHeaders(server);

  /**
   * A usage answer of a realistic size: many models, each with its windows.
   * @param {string} stamp - Something that makes this answer differ from another
   * @returns {object}
   */
  function bigUsage(stamp) {
    const providers = {};
    for (const provider of ['claude', 'codex', 'antigravity']) {
      providers[provider] = { models: {} };
      for (let i = 0; i < 20; i++) {
        providers[provider].models[`${provider}-model-${i}`] = {
          fiveHour: { input: 1000 + i, output: 2000 + i, cacheRead: 3000 + i, cacheWrite: 4000 + i, stamp },
          weekly: { input: 5000 + i, output: 6000 + i, cacheRead: 7000 + i, cacheWrite: 8000 + i },
          monthly: { input: 9000 + i, output: 10000 + i, cacheRead: 11000 + i, cacheWrite: 12000 + i }
        };
      }
    }
    return { complete: true, generatedAt: '2026-12-26T00:00:00.000Z', providers, stamp };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-json-delivery-'));
    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = projectsDir;
    config.deletePassword = null;
    store.config.save(config);
    server = createServer();
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }); });
    for (let i = 0; i < PROJECTS; i++) {
      // No `git init`: a repository is not this test's subject, and this
      // test itself spawns nothing.
      const { status } = await post('/api/projects', asOperator(), { name: `delivery-aware-${i}`, gitInit: false }); // eslint-disable-line no-await-in-loop
      assert.equal(status, 201);
      // A project with no session is left out of the fleet awareness answer
      // (nothing launched, nothing to be aware), so each gets one session,
      // and every other one a receipt that makes it confirmed.
      const project = store.projects.getByName(`delivery-aware-${i}`);
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude' });
      if (i % 2 === 0) store.awarenessReceipts.record({ projectId: project.id, sessionId: session.id, verb: 'whoami', source: 'tc-cli' });
      // Ended at once: a row that reads as live would send the server's own
      // session watchers to a tmux this test never started.
      store.sessions.wrap(session.id, 'seeded for the awareness answer (#4350)');
    }
    // Leases straight into the registry: the route lists them, how they got
    // there is not this test's subject. On another host, so the registry asks
    // this machine nothing about them (this test itself spawns nothing).
    for (let i = 0; i < LEASES; i++) {
      const result = porthub.registerPort(47900 + i, `delivery-aware-${i % PROJECTS}`, `svc-${i}`, { permanent: true, host: LEASE_HOST });
      assert.ok(result && !result.error, `lease ${47900 + i}: ${JSON.stringify(result)}`);
    }
    // A pane's scrollback, not a tmux server: the route hands `sessions.peek`'s
    // answer to the wire, and that is what is under test.
    sessions.peek = (projectName, options) => {
      if (projectName === 'nobody-here') return { error: `No active session for project "${projectName}"` };
      const lines = [];
      for (let i = 0; i < (options && options.full ? PEEK_LINES : (options && options.lines) || 5); i++) {
        lines.push(`line ${i}: the same prompt, the same tool call, the same answer, repeated down the pane`);
      }
      return { lines, tmuxSession: `tc-${projectName}`, alternateScreen: false };
    };
    usageAnswer = bigUsage('first');
    usageWindows.readUsageWindows = async () => usageAnswer;
  });

  after(async () => {
    sessions.peek = originalPeek;
    usageWindows.readUsageWindows = originalRead;
    for (let i = 0; i < LEASES; i++) porthub.releasePort(47900 + i, LEASE_HOST);
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const ROUTES = [
    { name: 'GET /api/usage/windows', path: '/api/usage/windows', headers: () => ({}), pick: (d) => Object.keys(d.providers).length },
    { name: 'GET /api/sessions/:project/peek', path: '/api/sessions/delivery-aware-0/peek?full=true', headers: () => ({}), pick: (d) => d.lines.length },
    { name: 'GET /api/awareness', path: '/api/awareness', headers: asOperator, pick: (d) => d.projects.length },
    { name: 'GET /api/ports', path: '/api/ports', headers: () => ({}), pick: (d) => d.totalLeases }
  ];

  for (const r of ROUTES) {
    describe(r.name, () => {
      it('sends plain JSON with a Content-Length and the three delivery headers to a client that accepts no compression', async () => {
        const plain = await raw(r.path, r.headers());
        assert.equal(plain.status, 200);
        assert.equal(plain.headers['content-encoding'], undefined);
        assert.equal(plain.headers['content-type'], 'application/json; charset=utf-8');
        assert.equal(Number(plain.headers['content-length']), plain.body.length);
        assert.match(plain.headers.etag || '', /^W\/"/);
        assert.equal(plain.headers['cache-control'], 'private, no-cache');
        assert.equal(plain.headers.vary, 'Accept-Encoding');
        const data = JSON.parse(plain.body.toString('utf8'));
        assert.ok(r.pick(data) > 0, 'the seeded body is there');
        assert.ok(plain.body.length >= GZIP_MIN_BYTES, `${plain.body.length} bytes: the seeded answer must be large enough to be worth compressing`);
        // The bytes a non-accepting client reads are the serialised body itself.
        assert.equal(plain.body.toString('utf8'), JSON.stringify(data));
      });

      it('gzips the answer for a client that accepts it, decoding to the same JSON at a fraction of the bytes', async () => {
        const plain = await raw(r.path, r.headers());
        const gz = await raw(r.path, { ...r.headers(), 'Accept-Encoding': 'gzip, deflate, br' });
        assert.equal(gz.status, 200);
        assert.equal(gz.headers['content-encoding'], 'gzip');
        assert.equal(Number(gz.headers['content-length']), gz.body.length);
        assert.equal(gz.headers.vary, 'Accept-Encoding');
        const decoded = JSON.parse(zlib.gunzipSync(gz.body).toString('utf8'));
        const expected = JSON.parse(plain.body.toString('utf8'));
        if ('generatedAt' in expected) { delete decoded.generatedAt; delete expected.generatedAt; }
        assert.deepEqual(decoded, expected);
        assert.ok(gz.body.length < plain.body.length * 0.4, `${gz.body.length} of ${plain.body.length} bytes went on the wire`);
      });

      it('keeps the bytes for a client whose Accept-Encoding names no encoding it could use', async () => {
        const plain = await raw(r.path, r.headers());
        const identity = await raw(r.path, { ...r.headers(), 'Accept-Encoding': 'identity' });
        assert.equal(identity.status, 200);
        assert.equal(identity.headers['content-encoding'], undefined);
        assert.equal(identity.body.length, plain.body.length);
      });
    });
  }

  it('answers a poll that already holds the usage windows with a bodiless 304, and the whole answer once it changed', async () => {
    const first = await raw('/api/usage/windows', { 'Accept-Encoding': 'gzip' });
    const etag = first.headers.etag;
    assert.ok(etag);
    const again = await raw('/api/usage/windows', { 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    assert.equal(again.headers.etag, etag);
    assert.equal(again.headers['content-encoding'], undefined);
    usageAnswer = bigUsage('second');
    const changed = await raw('/api/usage/windows', { 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
    assert.equal(changed.status, 200, 'a changed usage reading is a new answer');
    assert.notEqual(changed.headers.etag, etag);
    assert.equal(JSON.parse(zlib.gunzipSync(changed.body).toString('utf8')).stamp, 'second');
  });

  it('answers a later poll of the same usage pass with a 304 although the hours until the reset moved, and the whole answer for the next pass (#4395)', async () => {
    const windows = { byProviderModel: bigUsage('pass').providers, bySession: {} };
    let hours = 34;
    usageWindows.readUsageWindows = async () => ({
      generatedAt: '2026-12-26T00:00:00.000Z',
      resetSchedule: { nextWeeklyResetAt: '2026-12-31T08:00:00.000Z', hoursUntilWeeklyReset: (hours -= 0.01) },
      byProviderModel: windows.byProviderModel,
      bySession: windows.bySession,
      calibration: {},
      recommendedPolicy: {},
      complete: true
    });
    try {
      const first = await raw('/api/usage/windows', { 'Accept-Encoding': 'gzip' });
      assert.equal(first.status, 200);
      assert.equal(first.headers['content-encoding'], 'gzip');
      const again = await raw('/api/usage/windows', { 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag });
      assert.equal(again.status, 304, 'the same pass is the same answer');
      assert.equal(again.body.length, 0);
      const plain = await raw('/api/usage/windows', {});
      assert.equal(plain.headers.etag, first.headers.etag, 'one validator for both encodings');
      assert.deepEqual(JSON.parse(plain.body.toString('utf8')), JSON.parse(zlib.gunzipSync(first.body).toString('utf8')));
      windows.byProviderModel = bigUsage('next pass').providers;
      const next = await raw('/api/usage/windows', { 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag });
      assert.equal(next.status, 200, 'a new pass is a new answer');
      assert.notEqual(next.headers.etag, first.headers.etag);
    } finally {
      usageWindows.readUsageWindows = async () => usageAnswer;
    }
  });

  it('answers a poll that already holds the pane lines, or the port list, with a bodiless 304', async () => {
    for (const p of ['/api/sessions/delivery-aware-0/peek?full=true', '/api/ports']) {
      const first = await raw(p, { 'Accept-Encoding': 'gzip' }); // eslint-disable-line no-await-in-loop
      const again = await raw(p, { 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag }); // eslint-disable-line no-await-in-loop
      assert.equal(again.status, 304, p);
      assert.equal(again.body.length, 0, p);
    }
  });

  it('gives a fresh awareness answer every time, its validator with it: generatedAt moves, so a replayed tag is never current', async () => {
    const first = await raw('/api/awareness', { ...asOperator(), 'Accept-Encoding': 'gzip' });
    const again = await raw('/api/awareness', { ...asOperator(), 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag });
    assert.equal(again.status, 200);
    assert.ok(again.headers.etag);
    assert.equal(again.headers['content-encoding'], 'gzip');
  });

  it('leaves the refusals as they were: a peek at no session is a plain 404, a bad sprint start a plain 400', async () => {
    const missing = await raw('/api/sessions/nobody-here/peek', { 'Accept-Encoding': 'gzip' });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['content-encoding'], undefined);
    assert.equal(JSON.parse(missing.body.toString('utf8')).code, 'NOT_FOUND');
    const bad = await raw('/api/usage/windows?sprintStartMs=12', { 'Accept-Encoding': 'gzip' });
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body.toString('utf8')).code, 'INVALID_SPRINT_START');
  });
});
