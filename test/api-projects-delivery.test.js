'use strict';

// GET /api/projects on the wire (#4072): gzip when accepted, a weak ETag, a
// bodiless 304 for a poll that already holds the list, and a public caller's
// own validator. The forms themselves are proven in
// test/project-list-delivery.test.js; this holds the ROUTE to them, on a
// seeded fleet large enough that the saving is the one the phone needed.
// Its own file because test/api-projects.test.js sits at the size cap.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const store = require('../lib/store');
const { createServer } = require('../server');
const { operatorHeaders } = require('./_shared-docs-callers');

describe('GET /api/projects delivery (#4072)', () => {
  let server;
  let port;
  let tmpDir;
  const SEEDED = 25;

  /**
   * A raw request: status, headers and the undecoded body bytes.
   * @param {string} method
   * @param {Record<string, string>} headers
   * @param {object} [body]
   * @returns {Promise<{status: number, headers: object, body: Buffer}>}
   */
  function raw(method, headers, body) {
    return new Promise((resolve, reject) => {
      const bodyStr = body ? JSON.stringify(body) : null;
      const options = { hostname: '127.0.0.1', port, path: '/api/projects', method, headers: { ...headers } };
      if (bodyStr) {
        options.headers['Content-Type'] = 'application/json';
        options.headers['Content-Length'] = Buffer.byteLength(bodyStr);
      }
      const r = http.request(options, (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => resolve({ status: resp.statusCode, headers: resp.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      if (bodyStr) r.write(bodyStr);
      r.end();
    });
  }

  /** @returns {Record<string, string>} Headers that make a request the operator's dashboard */
  const asOperator = () => operatorHeaders(server);

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-projects-delivery-'));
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
    // A fleet, not a sample: the saving this proves comes from rows that
    // repeat one engine payload, so it needs enough of them to be a list.
    for (let i = 0; i < SEEDED; i++) {
      const { status } = await raw('POST', asOperator(), { name: `delivery-fleet-${i}` }); // eslint-disable-line no-await-in-loop
      assert.equal(status, 201);
    }
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sends plain JSON, with a Content-Length and the validator, to a client that does not accept gzip', async () => {
    const r = await raw('GET', asOperator());
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(Number(r.headers['content-length']), r.body.length);
    assert.match(r.headers.etag || '', /^W\/"/);
    assert.equal(r.headers['cache-control'], 'private, no-cache');
    assert.equal(r.headers.vary, 'Accept-Encoding');
    const data = JSON.parse(r.body.toString('utf8'));
    assert.equal(data.projects.filter((p) => p.name.startsWith('delivery-fleet-')).length, SEEDED);
    assert.ok(data.scan, 'the scan block still travels with the list (#885)');
  });

  it('gzips the operator\'s list for a client that accepts it, decoding to the same rows, at a fraction of the bytes', async () => {
    const plain = await raw('GET', asOperator());
    const gz = await raw('GET', { ...asOperator(), 'Accept-Encoding': 'gzip, deflate, br' });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(Number(gz.headers['content-length']), gz.body.length);
    const decoded = JSON.parse(zlib.gunzipSync(gz.body).toString('utf8'));
    const rows = JSON.parse(plain.body.toString('utf8'));
    assert.deepEqual(decoded.projects.map((p) => p.name).sort(), rows.projects.map((p) => p.name).sort());
    assert.deepEqual(Object.keys(decoded.projects[0]).sort(), Object.keys(rows.projects[0]).sort());
    assert.ok(decoded.projects[0].engine && 'capabilities' in decoded.projects[0].engine,
      'the whole row still crosses: nothing a consumer reads was trimmed');
    // THE TRANSFER CAP: the rows repeat the engine payload, so the wire
    // carries a small fraction of the serialised list. A regression that
    // stops compressing, or compresses only part, fails this.
    assert.ok(plain.body.length > 100 * 1024, `the seeded fleet serialises to ${plain.body.length} bytes; it must be a realistic list`);
    assert.ok(gz.body.length < plain.body.length * 0.15, `${gz.body.length} of ${plain.body.length} bytes went on the wire`);
  });

  it('answers a poll that already holds the current list with a bodiless 304, and the whole list once it changed', async () => {
    const first = await raw('GET', { ...asOperator(), 'Accept-Encoding': 'gzip' });
    const etag = first.headers.etag;
    assert.ok(etag);
    const again = await raw('GET', { ...asOperator(), 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    assert.equal(again.headers.etag, etag);
    assert.equal(again.headers['content-encoding'], undefined);
    assert.equal(again.headers['cache-control'], 'private, no-cache');

    const { status } = await raw('POST', asOperator(), { name: 'delivery-fleet-newcomer' });
    assert.equal(status, 201);
    const changed = await raw('GET', { ...asOperator(), 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
    assert.equal(changed.status, 200, 'a new project is a new list');
    assert.notEqual(changed.headers.etag, etag);
    assert.ok(JSON.parse(zlib.gunzipSync(changed.body).toString('utf8')).projects.some((p) => p.name === 'delivery-fleet-newcomer'));
  });

  it('gives a public caller its own validator, never the operator\'s: the two see different rows', async () => {
    const operator = await raw('GET', asOperator());
    const roster = await raw('GET', {});
    assert.equal(roster.status, 200);
    assert.ok(JSON.parse(roster.body.toString('utf8')).projects.every((p) => p.restricted === true));
    assert.notEqual(roster.headers.etag, operator.headers.etag);
    const withOperatorTag = await raw('GET', { 'If-None-Match': operator.headers.etag });
    assert.equal(withOperatorTag.status, 200, 'the operator\'s copy is not the roster the public caller holds');
    const withOwnTag = await raw('GET', { 'If-None-Match': roster.headers.etag });
    assert.equal(withOwnTag.status, 304);
  });
});
