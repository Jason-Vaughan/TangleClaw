'use strict';

// lib/project-list-delivery.js (#4072): how GET /api/projects travels. The
// unit under test takes a request-shaped object and a response double, so the
// forms it can take (plain, gzip, 304) are proven here without a socket; the
// route itself is held to the same shapes in test/api-projects.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const delivery = require('../lib/project-list-delivery');

/**
 * A request as the delivery reads it.
 * @param {Record<string, string>} [headers]
 * @param {string} [method]
 * @returns {{method: string, headers: Record<string, string>}}
 */
function req(headers = {}, method = 'GET') {
  return { method, headers };
}

/** @returns {{status: number|null, headers: object|null, body: Buffer|null, writeHead: Function, end: Function}} */
function res() {
  const r = {
    status: null,
    headers: null,
    body: null,
    writeHead(status, headers) { r.status = status; r.headers = headers || {}; },
    end(chunk) { r.body = chunk === undefined ? Buffer.alloc(0) : Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)); }
  };
  return r;
}

/** A list big enough to compress, shaped like the real one: rows sharing one large engine payload. */
function fleet(n = 200) {
  const capabilities = {};
  for (let i = 0; i < 120; i++) capabilities[`supportsFeature${i}`] = i % 3 !== 0;
  const engine = { id: 'claude', name: 'Claude Code', capabilities, launchModes: ['interactive', 'auto', 'plan'], commands: ['/clear', '/compact'] };
  const projects = [];
  for (let i = 0; i < n; i++) {
    projects.push({ id: i + 1, name: `project-${i}`, path: `/x/project-${i}`, engine, tags: [], session: null, git: { branch: 'main', dirty: false } });
  }
  return { projects, scan: { complete: true } };
}

describe('acceptsGzip', () => {
  it('reads the header as a browser or curl sends it', () => {
    assert.equal(delivery.acceptsGzip('gzip, deflate, br'), true);
    assert.equal(delivery.acceptsGzip('br;q=1.0, gzip;q=0.8, *;q=0.1'), true);
    assert.equal(delivery.acceptsGzip('x-gzip'), true);
    assert.equal(delivery.acceptsGzip('*'), true);
    assert.equal(delivery.acceptsGzip('identity, *;q=0.5'), true);
  });
  it('refuses gzip the client ruled out, and no header at all', () => {
    assert.equal(delivery.acceptsGzip('gzip;q=0'), false);
    assert.equal(delivery.acceptsGzip('gzip;q=0, *'), false, 'an explicit gzip q-value beats the wildcard');
    assert.equal(delivery.acceptsGzip('br, deflate'), false);
    assert.equal(delivery.acceptsGzip('identity'), false);
    assert.equal(delivery.acceptsGzip(''), false);
    assert.equal(delivery.acceptsGzip(undefined), false);
  });
});

describe('etagFor / etagMatches', () => {
  it('is weak, stable for the same body and different for a different one', () => {
    const a = delivery.etagFor('{"projects":[1]}');
    assert.match(a, /^W\/"[A-Za-z0-9_-]+"$/);
    assert.equal(a, delivery.etagFor('{"projects":[1]}'));
    assert.notEqual(a, delivery.etagFor('{"projects":[2]}'));
  });
  it('matches by weak comparison, in a list, and on *', () => {
    const tag = delivery.etagFor('body');
    assert.equal(delivery.etagMatches(tag, tag), true);
    assert.equal(delivery.etagMatches(tag.slice(2), tag), true, 'a strong form of the same opaque tag matches weakly');
    assert.equal(delivery.etagMatches(`"other", ${tag}`, tag), true);
    assert.equal(delivery.etagMatches('*', tag), true);
    assert.equal(delivery.etagMatches('"other"', tag), false);
    assert.equal(delivery.etagMatches(undefined, tag), false);
    assert.equal(delivery.etagMatches('', tag), false);
  });
});

describe('sendJson', () => {
  it('sends plain JSON with a Content-Length to a client that does not accept gzip, plus the validator and cache headers', async () => {
    const r = res();
    const out = await delivery.sendJson(req(), r, 200, fleet(3));
    assert.equal(r.status, 200);
    assert.equal(r.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(r.headers['Content-Encoding'], undefined);
    assert.equal(r.headers['Content-Length'], r.body.length);
    assert.equal(r.headers['Cache-Control'], 'private, no-cache');
    assert.equal(r.headers.Vary, 'Accept-Encoding');
    assert.equal(r.headers.ETag, out.etag);
    assert.deepEqual(JSON.parse(r.body.toString('utf8')), fleet(3));
    assert.equal(out.encoding, null);
    assert.equal(out.bytes, out.rawBytes);
  });

  it('gzips a list worth compressing for a client that accepts it, and the bytes decode to the same JSON', async () => {
    const r = res();
    const data = fleet(200);
    const out = await delivery.sendJson(req({ 'accept-encoding': 'gzip, deflate, br' }), r, 200, data);
    assert.equal(r.status, 200);
    assert.equal(r.headers['Content-Encoding'], 'gzip');
    assert.equal(r.headers['Content-Length'], r.body.length);
    assert.equal(out.encoding, 'gzip');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(r.body).toString('utf8')), data);
    // THE CLAIM THAT MATTERS FOR THE PHONE: rows that repeat one engine payload
    // compress to a few percent of the serialised list. 5% is a loose bound on
    // what this fixture reaches, so a regression to an identity encoder, or to
    // compressing only part of the body, fails it.
    assert.ok(out.rawBytes > 200 * 1024, `fixture is ${out.rawBytes} bytes; it must be a realistic fleet`);
    assert.ok(out.bytes < out.rawBytes * 0.05, `${out.bytes} of ${out.rawBytes} bytes went on the wire`);
  });

  it('leaves a small body uncompressed even when gzip is accepted', async () => {
    const r = res();
    const out = await delivery.sendJson(req({ 'accept-encoding': 'gzip' }), r, 200, { projects: [], scan: null });
    assert.equal(r.headers['Content-Encoding'], undefined);
    assert.equal(out.encoding, null);
    assert.ok(out.rawBytes < delivery.GZIP_MIN_BYTES);
  });

  it('answers 304 with no body, and the validator, to a GET that already holds this list; the ETag is the same whichever encoding the full answer took', async () => {
    const first = res();
    const data = fleet(20);
    const plain = await delivery.sendJson(req(), first, 200, data);
    const gz = await delivery.sendJson(req({ 'accept-encoding': 'gzip' }), res(), 200, data);
    assert.equal(plain.etag, gz.etag);

    const r = res();
    const out = await delivery.sendJson(req({ 'if-none-match': plain.etag, 'accept-encoding': 'gzip' }), r, 200, data);
    assert.equal(r.status, 304);
    assert.equal(r.body.length, 0);
    assert.equal(r.headers.ETag, plain.etag);
    assert.equal(r.headers['Cache-Control'], 'private, no-cache');
    assert.equal(r.headers['Content-Type'], undefined, 'a 304 carries no representation');
    assert.equal(r.headers['Content-Encoding'], undefined);
    assert.equal(out.status, 304);
    assert.equal(out.bytes, 0);
  });

  it('sends the whole list when the validator names another list, or the answer is not a 200 GET', async () => {
    const data = fleet(5);
    const stale = delivery.etagFor('something else');
    const r1 = res();
    await delivery.sendJson(req({ 'if-none-match': stale }), r1, 200, data);
    assert.equal(r1.status, 200);
    assert.ok(r1.body.length > 0);

    const tag = delivery.etagFor(JSON.stringify(data));
    const r2 = res();
    await delivery.sendJson(req({ 'if-none-match': tag }, 'POST'), r2, 200, data);
    assert.equal(r2.status, 200, 'a POST is never answered from the caller\'s copy');

    const r3 = res();
    await delivery.sendJson(req({ 'if-none-match': tag }), r3, 207, data);
    assert.equal(r3.status, 207, 'only a 200 becomes a 304');
  });

  it('falls back to the plain body when the compressor fails: the list is the point, the encoding a saving', async () => {
    const r = res();
    const data = fleet(50);
    const out = await delivery.sendJson(req({ 'accept-encoding': 'gzip' }), r, 200, data, { gzip: async () => { throw new Error('zlib exploded'); } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['Content-Encoding'], undefined);
    assert.equal(out.encoding, null);
    assert.deepEqual(JSON.parse(r.body.toString('utf8')), data);
  });
});

// #4395: a route whose answer stays the same across polls keeps it prepared,
// and sends the same bytes again without serialising or compressing them anew.
describe('prepareJson / sendPrepared', () => {
  /** A compressor that counts its calls and may be told to fail. */
  function countingGzip() {
    const c = { calls: 0, fail: false };
    c.gzip = async (body) => {
      c.calls += 1;
      if (c.fail) throw new Error('zlib exploded');
      return zlib.gzipSync(body);
    };
    return c;
  }

  it('prepares the body once: its size and validator are those sendJson would send', () => {
    const data = fleet(50);
    const prep = delivery.prepareJson(data);
    const body = JSON.stringify(data);
    assert.equal(prep.body, body);
    assert.equal(prep.rawBytes, Buffer.byteLength(body));
    assert.equal(prep.etag, delivery.etagFor(body));
    assert.equal(prep.gzip, null, 'nothing is compressed before a caller asks for it');
  });

  it('sends exactly what sendJson sends, in every form: plain, gzip and 304', async () => {
    const data = fleet(80);
    const etag = delivery.etagFor(JSON.stringify(data));
    for (const headers of [{}, { 'accept-encoding': 'gzip' }, { 'accept-encoding': 'gzip', 'if-none-match': etag }, { 'accept-encoding': 'identity' }]) {
      const viaJson = res();
      const viaPrepared = res();
      const a = await delivery.sendJson(req(headers), viaJson, 200, data); // eslint-disable-line no-await-in-loop
      const b = await delivery.sendPrepared(req(headers), viaPrepared, 200, delivery.prepareJson(data)); // eslint-disable-line no-await-in-loop
      assert.deepEqual(b, a, JSON.stringify(headers));
      assert.equal(viaPrepared.status, viaJson.status);
      assert.deepEqual(viaPrepared.headers, viaJson.headers, JSON.stringify(headers));
      assert.ok(viaPrepared.body.equals(viaJson.body), JSON.stringify(headers));
    }
  });

  it('compresses a kept body once, however many callers it is sent to, including callers at the same moment', async () => {
    const c = countingGzip();
    const prep = delivery.prepareJson(fleet(80));
    const first = res();
    await delivery.sendPrepared(req({ 'accept-encoding': 'gzip' }), first, 200, prep, { gzip: c.gzip });
    const together = [res(), res(), res()];
    await Promise.all(together.map((r) => delivery.sendPrepared(req({ 'accept-encoding': 'gzip' }), r, 200, prep, { gzip: c.gzip })));
    assert.equal(c.calls, 1, 'one compression for four answers');
    for (const r of together) {
      assert.equal(r.headers['Content-Encoding'], 'gzip');
      assert.ok(r.body.equals(first.body), 'the same compressed bytes');
    }
    const plain = res();
    await delivery.sendPrepared(req({}), plain, 200, prep, { gzip: c.gzip });
    assert.equal(plain.body.toString('utf8'), prep.body, 'a client that takes no gzip still gets the plain body');
    assert.equal(c.calls, 1);
  });

  it('forgets a compression that failed: that answer goes out plain, and the next caller tries again', async () => {
    const c = countingGzip();
    c.fail = true;
    const prep = delivery.prepareJson(fleet(50));
    const failed = res();
    const out = await delivery.sendPrepared(req({ 'accept-encoding': 'gzip' }), failed, 200, prep, { gzip: c.gzip });
    assert.equal(out.encoding, null);
    assert.equal(failed.headers['Content-Encoding'], undefined);
    assert.equal(prep.gzip, null, 'the failure is not kept');
    c.fail = false;
    const retried = res();
    const again = await delivery.sendPrepared(req({ 'accept-encoding': 'gzip' }), retried, 200, prep, { gzip: c.gzip });
    assert.equal(again.encoding, 'gzip');
    assert.equal(c.calls, 2);
    assert.deepEqual(JSON.parse(zlib.gunzipSync(retried.body).toString('utf8')), JSON.parse(prep.body));
  });

  it('a compressor that throws at once, not in its promise, is a failure like any other', async () => {
    const prep = delivery.prepareJson(fleet(50));
    const r = res();
    const out = await delivery.sendPrepared(req({ 'accept-encoding': 'gzip' }), r, 200, prep, { gzip: () => { throw new Error('sync'); } });
    assert.equal(out.encoding, null);
    assert.equal(r.body.toString('utf8'), prep.body);
  });

  it('never compresses a small kept body', async () => {
    const c = countingGzip();
    const prep = delivery.prepareJson({ ok: true });
    const r = res();
    await delivery.sendPrepared(req({ 'accept-encoding': 'gzip' }), r, 200, prep, { gzip: c.gzip });
    assert.equal(c.calls, 0);
    assert.equal(r.headers['Content-Encoding'], undefined);
  });
});
