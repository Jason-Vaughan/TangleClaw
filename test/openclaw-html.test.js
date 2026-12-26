'use strict';

/*
 * #1534 — OpenClaw 2026.9's Control UI references its bundle by root-absolute
 * path, so behind TangleClaw's proxy prefix the entry script 404s at our root and
 * the UI never mounts. The fixtures are the real index pages captured from a
 * 2026.9.4 gateway (absolute paths) and a 2026.6.11 gateway (relative paths).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');
const html = require('../lib/openclaw-html');
const authGate = require('../lib/auth-gate');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const NEW = fixture('openclaw-control-ui-2026.9.4.html');
const OLD = fixture('openclaw-control-ui-2026.6.11.html');
const PREFIX = '/openclaw-direct/03e71f59-458e-43e1-9c8c-3dbb98d16c8b';

/**
 * Every root-absolute src/href value in a page.
 * @param {string} page
 * @returns {string[]}
 */
function rootAbsolute(page) {
  return [...page.matchAll(/\s(?:src|href)=["'](\/(?!\/)[^"']*)["']/gi)].map((m) => m[1]);
}

describe('rewriteControlUiHtml (#1534)', () => {
  it('moves every root-absolute reference in a 2026.9.4 page under the prefix', () => {
    const before = rootAbsolute(NEW);
    assert.ok(before.length > 0, 'the fixture must actually carry absolute references');
    const out = html.rewriteControlUiHtml(NEW, PREFIX);
    for (const ref of rootAbsolute(out)) {
      assert.ok(ref.startsWith(`${PREFIX}/`), `${ref} must sit under the proxy prefix`);
    }
    assert.ok(out.includes(`src="${PREFIX}/assets/index-xdI_JV3r.js"`), 'the entry script is the one that must load');
  });

  it('sets the empty base-path attribute to the prefix', () => {
    const out = html.rewriteControlUiHtml(NEW, PREFIX);
    assert.match(NEW, /data-openclaw-control-ui-base-path=""/);
    assert.ok(out.includes(`data-openclaw-control-ui-base-path="${PREFIX}"`));
    assert.equal(out.match(/data-openclaw-control-ui-base-path=/g).length, 1, 'set once, not added a second time');
  });

  it('leaves a relative-path page (2026.6.11) byte-identical', () => {
    assert.equal(rootAbsolute(OLD).length, 0, 'the older build uses relative paths');
    assert.equal(html.rewriteControlUiHtml(OLD, PREFIX), OLD);
  });

  it('leaves protocol-relative, absolute and relative URLs alone', () => {
    const page = '<html><head><link href="//cdn.example/x.css"><a href="https://docs.openclaw.ai/web">d</a>'
      + '<script src="./assets/a.js"></script><img src="img/b.png"></head></html>';
    assert.equal(html.rewriteControlUiHtml(page, PREFIX), page);
  });

  it('handles single quotes and mixed-case attribute names', () => {
    const out = html.rewriteControlUiHtml(`<html><script SRC='/assets/a.js'></script></html>`, PREFIX);
    assert.ok(out.includes(`SRC='${PREFIX}/assets/a.js'`));
  });

  it('adds the base-path attribute to a rewritten page that lacks it', () => {
    const out = html.rewriteControlUiHtml('<html lang="en"><script src="/assets/a.js"></script></html>', PREFIX);
    assert.ok(out.startsWith(`<html data-openclaw-control-ui-base-path="${PREFIX}" lang="en">`));
  });

  it('leaves a page untouched when the gateway declares its own base path', () => {
    const page = '<html data-openclaw-control-ui-base-path="/claw"><script src="/claw/assets/a.js"></script></html>';
    assert.equal(html.rewriteControlUiHtml(page, PREFIX), page);
  });

  it('only rewrites attributes inside tags, not look-alike text', () => {
    const page = '<html><!-- src="/x" --><script>const t = \' href="/y"\';</script><img src="/z.png"></html>';
    const out = html.rewriteControlUiHtml(page, PREFIX);
    assert.ok(out.includes('<!-- src="/x" -->'), 'a comment is not a tag');
    assert.ok(out.includes(`<img src="${PREFIX}/z.png">`));
  });

  it('escapes the prefix wherever it is written, and is safe with $ in it', () => {
    const out = html.rewriteControlUiHtml('<html data-openclaw-control-ui-base-path=""><script src="/a.js"></script></html>',
      '/openclaw/a"b$&c');
    assert.ok(out.includes('data-openclaw-control-ui-base-path="/openclaw/a&quot;b$&amp;c"'));
    assert.ok(out.includes('src="/openclaw/a&quot;b$&amp;c/a.js"'));
  });

  it('tolerates a trailing slash on the prefix', () => {
    const out = html.rewriteControlUiHtml('<html><script src="/a.js"></script></html>', `${PREFIX}/`);
    assert.ok(out.includes(`src="${PREFIX}/a.js"`));
  });
});

describe('injectDeviceIdentityBootstrap (#254 Issue A)', () => {
  it('injects right after <head> when one exists', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head><title>t</title></head><body></body></html>');
    assert.match(out, /<head><script>.*__tangleclawOpenclawDeviceId.*<\/script><title>t<\/title><\/head>/);
  });

  it('falls back to right after <html ...> when there is no <head>', () => {
    const out = html.injectDeviceIdentityBootstrap('<html lang="en"><body>hi</body></html>');
    assert.match(out, /<html lang="en"><script>.*__tangleclawOpenclawDeviceId/);
  });

  it('is a no-op when there is neither <head> nor <html>', () => {
    const text = 'not a page at all';
    assert.equal(html.injectDeviceIdentityBootstrap(text), text);
  });

  it('is idempotent — does not inject a second copy into an already-bootstrapped page', () => {
    const once = html.injectDeviceIdentityBootstrap('<html><head></head></html>');
    const twice = html.injectDeviceIdentityBootstrap(once);
    assert.equal(twice, once);
    assert.equal((once.match(/__tangleclawOpenclawDeviceId/g) || []).length, 1);
  });

  it('is wrapped in try/catch so a browser with storage disabled cannot break the page', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>');
    assert.match(out, /try\{.*catch\(e\)\{\}/);
  });

  it('mints and persists under the exported storage key, exposes the exported global and meta names', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>');
    assert.ok(out.includes(JSON.stringify(html.DEVICE_IDENTITY_STORAGE_KEY)));
    assert.ok(out.includes(JSON.stringify(html.DEVICE_IDENTITY_GLOBAL)));
    assert.ok(out.includes(JSON.stringify(html.DEVICE_IDENTITY_META_NAME)));
  });

  it('non-string input passes through unchanged', () => {
    assert.equal(html.injectDeviceIdentityBootstrap(null), null);
    assert.equal(html.injectDeviceIdentityBootstrap(undefined), undefined);
  });
});

/**
 * Pull the injected bootstrap's inline script body out of the rewritten page.
 * @param {string} out - The page returned by `injectDeviceIdentityBootstrap`.
 * @returns {string} The JS source between `<script>` and `</script>`.
 */
function extractBootstrapScript(out) {
  const m = /<script>([\s\S]*)<\/script>/.exec(out);
  assert.ok(m, 'bootstrap script tag must be present');
  return m[1];
}

/**
 * Execute an injected bootstrap script's source in a mock-DOM `vm` sandbox, the
 * way a browser running this script actually would — a VM context, not a
 * static-source assertion, so this exercises the real control flow (the
 * immediate call, the retry timer, the exposed global) rather than just the
 * string that produces it.
 * @param {string} scriptBody - The JS source between `<script>` and `</script>`.
 * @param {{storage?: Map<string,string>, cookie?: string}} [opts] - `storage` shares one
 *   mock `localStorage` across calls, modeling same-origin persistence; `cookie` sets
 *   `document.cookie` (#254 I-Gate Round 2 — the CSRF header read).
 * @returns {{fetchCalls: Array<{url:string, opts:object}>, timers: Array<{fn:Function, ms:number}>, sandbox: object}}
 */
function runBootstrapScript(scriptBody, opts = {}) {
  const storage = opts.storage || new Map();
  const fetchCalls = [];
  const timers = [];
  const sandbox = {
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v))
    },
    document: {
      head: { appendChild() {} },
      createElement: () => ({}),
      cookie: opts.cookie || ''
    },
    window: {},
    fetch: (url, fetchOpts) => {
      fetchCalls.push({ url, opts: fetchOpts });
      return Promise.resolve({ ok: true });
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }
  };
  sandbox.window.crypto = { randomUUID: () => 'mock-uuid-1234' };
  const context = vm.createContext(sandbox);
  vm.runInContext(scriptBody, context);
  return { fetchCalls, timers, sandbox };
}

describe('_deviceIdentityBootstrapScript execution (#254 Issue A, I-Gate Round 1 #5799591957, Ruling A505-R4.5)', () => {
  const CONN_ID = '03e71f59-458e-43e1-9c8c-3dbb98d16c8b';
  const DIRECT_PREFIX = `/openclaw-direct/${CONN_ID}`;

  it('loading /openclaw-direct/<connId>/ invokes POST .../approve-pending immediately, then once more after the retry delay', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>', DIRECT_PREFIX);
    const { fetchCalls, timers } = runBootstrapScript(extractBootstrapScript(out));

    assert.equal(fetchCalls.length, 1, 'calls once immediately on load');
    assert.equal(fetchCalls[0].url, `/api/openclaw/connections/${CONN_ID}/approve-pending`);
    assert.equal(fetchCalls[0].opts.method, 'POST');
    assert.equal(fetchCalls[0].opts.credentials, 'same-origin');

    assert.equal(timers.length, 1, 'schedules exactly one retry');
    assert.equal(timers[0].ms, html.APPROVE_PENDING_RETRY_DELAY_MS);
    timers[0].fn();
    assert.equal(fetchCalls.length, 2, 'the retry fires the same approval call again');
    assert.equal(fetchCalls[1].url, fetchCalls[0].url);
  });

  it('exposes the approval function on window so a caller can invoke it directly without waiting for the timer', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>', DIRECT_PREFIX);
    const { fetchCalls, sandbox } = runBootstrapScript(extractBootstrapScript(out));
    assert.equal(fetchCalls.length, 1);
    assert.equal(typeof sandbox.window[html.APPROVE_PENDING_GLOBAL], 'function');
    sandbox.window[html.APPROVE_PENDING_GLOBAL]();
    assert.equal(fetchCalls.length, 2, 'the exposed global invokes the same approval call');
  });

  it('a non-/openclaw-direct/ load (no connId) injects no approval call at all', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>', '/openclaw/some-project');
    const { fetchCalls, sandbox } = runBootstrapScript(extractBootstrapScript(out));
    assert.equal(fetchCalls.length, 0, 'no connId, no approval call');
    assert.equal(sandbox.window[html.APPROVE_PENDING_GLOBAL], undefined);
  });

  it('persists the same device identity across two /openclaw-direct/ page loads sharing one localStorage (same-origin)', () => {
    const storage = new Map();
    const firstOut = html.injectDeviceIdentityBootstrap('<html><head></head></html>', DIRECT_PREFIX);
    const first = runBootstrapScript(extractBootstrapScript(firstOut), { storage });
    const firstId = first.sandbox.window[html.DEVICE_IDENTITY_GLOBAL];
    assert.ok(firstId, 'an id must be minted on first load');

    // A different connId is a different proxy prefix but the SAME TangleClaw
    // origin, so it shares the same localStorage here (#254 Issue A).
    const OTHER_CONN_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
    const secondOut = html.injectDeviceIdentityBootstrap('<html><head></head></html>', `/openclaw-direct/${OTHER_CONN_ID}`);
    const second = runBootstrapScript(extractBootstrapScript(secondOut), { storage });

    assert.equal(second.sandbox.window[html.DEVICE_IDENTITY_GLOBAL], firstId,
      'the SAME localStorage-backed id persists across different connIds sharing one origin');
  });

  it('reads the tc_csrf cookie and sends it as X-CSRF-Token on the approval POST (#254 I-Gate Round 2)', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>', DIRECT_PREFIX);
    const { fetchCalls } = runBootstrapScript(extractBootstrapScript(out), {
      cookie: 'other=1; tc_csrf=real-csrf-token; foo=bar'
    });
    assert.equal(fetchCalls.length, 1);
    // The script runs in a separate vm realm, so its {} literal has a
    // different Object.prototype than this file's -- round-trip through
    // JSON first, same normalization test/master-medusa.test.js's norm()
    // uses for the same reason.
    assert.deepEqual(JSON.parse(JSON.stringify(fetchCalls[0].opts.headers)), { 'X-CSRF-Token': 'real-csrf-token' });
  });

  it('decodes a URL-encoded tc_csrf cookie value', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>', DIRECT_PREFIX);
    const encoded = encodeURIComponent('token/with+special=chars');
    const { fetchCalls } = runBootstrapScript(extractBootstrapScript(out), { cookie: `tc_csrf=${encoded}` });
    assert.equal(fetchCalls[0].opts.headers['X-CSRF-Token'], 'token/with+special=chars');
  });

  it('sends no X-CSRF-Token header when there is no tc_csrf cookie at all — same as before this fix', () => {
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>', DIRECT_PREFIX);
    const { fetchCalls } = runBootstrapScript(extractBootstrapScript(out), { cookie: 'other=1' });
    assert.deepEqual(JSON.parse(JSON.stringify(fetchCalls[0].opts.headers)), {});
  });

  it('the X-CSRF-Token this script sends is actually accepted by lib/auth-gate.js#evaluate, not just well-formed', () => {
    // The real failure mode this fix closes: a syntactically plausible header
    // that the real gate still refuses. Run the captured header through the
    // real evaluate() the signed-in front door uses, not an assertion about
    // the header's shape alone.
    const out = html.injectDeviceIdentityBootstrap('<html><head></head></html>', DIRECT_PREFIX);
    const { fetchCalls } = runBootstrapScript(extractBootstrapScript(out), {
      cookie: 'tc_csrf=real-csrf-token'
    });
    const submittedCsrf = fetchCalls[0].opts.headers['X-CSRF-Token'];

    const result = authGate.evaluate({
      method: 'POST',
      rawUrl: fetchCalls[0].url,
      pathname: fetchCalls[0].url,
      gateState: authGate.GATE_STATES.ARMED,
      session: { csrfToken: 'real-csrf-token' },
      submittedCsrf,
      machineClient: false
    });
    assert.deepEqual(result, { action: 'allow' });
  });

  it('WITHOUT this fix the same gate call refuses — proves the fix is load-bearing, not redundant', () => {
    const result = authGate.evaluate({
      method: 'POST',
      rawUrl: `/api/openclaw/connections/${CONN_ID}/approve-pending`,
      pathname: `/api/openclaw/connections/${CONN_ID}/approve-pending`,
      gateState: authGate.GATE_STATES.ARMED,
      session: { csrfToken: 'real-csrf-token' },
      submittedCsrf: null, // what the pre-fix script sent: no header at all
      machineClient: false
    });
    assert.deepEqual(result, { action: 'refuse-csrf' });
  });
});

describe('shouldRewrite (#1534)', () => {
  const HTML = { 'content-type': 'text/html; charset=utf-8' };
  it('rewrites only a successful GET of an HTML page', () => {
    assert.equal(html.shouldRewrite('GET', 200, HTML), true);
    assert.equal(html.shouldRewrite('HEAD', 200, HTML), false);
    assert.equal(html.shouldRewrite('GET', 304, HTML), false);
    assert.equal(html.shouldRewrite('GET', 302, HTML), false);
    assert.equal(html.shouldRewrite('GET', 200, { 'content-type': 'application/javascript' }), false);
    assert.equal(html.shouldRewrite('GET', 200, {}), false);
  });
});

/**
 * Relay a body through `relayRewrittenHtml` and collect what the client got.
 * @param {Buffer[]} chunks - Upstream body, in pieces.
 * @param {object} headers - Upstream headers.
 * @returns {Promise<{status: number, headers: object, body: Buffer}>}
 */
function relay(chunks, headers, opts = {}) {
  return new Promise((resolve) => {
    const upstream = new PassThrough();
    const got = [];
    const reasons = [];
    const res = new PassThrough();
    res.headersSent = false;
    res.writeHead = (status, h) => { res.status = status; res.sent = h; res.headersSent = true; };
    res.on('data', (c) => got.push(c));
    const done = () => resolve({ status: res.status, headers: res.sent, body: Buffer.concat(got), reasons, destroyed: res.destroyed });
    res.on('finish', done);
    res.on('close', done);
    html.relayRewrittenHtml(upstream, res, 200, headers, opts.prefix || PREFIX, (r) => reasons.push(r));
    for (const c of chunks) upstream.write(c);
    if (opts.cutOff === 'close') upstream.destroy();
    else if (opts.cutOff) upstream.emit('aborted');
    else upstream.end();
  });
}

describe('relayRewrittenHtml (#1534)', () => {
  const base = { 'content-type': 'text/html; charset=utf-8', etag: 'W/"abc"' };
  const encoders = {
    br: zlib.brotliCompressSync,
    gzip: zlib.gzipSync,
    deflate: zlib.deflateSync
  };

  for (const [encoding, encode] of Object.entries(encoders)) {
    it(`decodes ${encoding}, rewrites, and sends it uncompressed with corrected headers`, async () => {
      const packed = encode(Buffer.from(NEW));
      const r = await relay([packed.subarray(0, 100), packed.subarray(100)],
        { ...base, 'content-encoding': encoding, 'content-length': String(packed.length) });
      const text = r.body.toString('utf8');
      assert.ok(text.includes(`src="${PREFIX}/assets/index-xdI_JV3r.js"`));
      assert.equal(r.headers['content-encoding'], undefined);
      assert.equal(r.headers.etag, undefined, 'the bytes changed, so the old ETag must not be reused');
      assert.equal(r.headers['content-length'], String(r.body.length));
    });
  }

  it('rewrites an uncompressed page too', async () => {
    const r = await relay([Buffer.from(NEW)], { ...base });
    assert.ok(r.body.toString('utf8').includes(`data-openclaw-control-ui-base-path="${PREFIX}"`));
  });

  it('still injects the #254 device-identity bootstrap on an /openclaw-direct/ page with nothing else to rewrite', async () => {
    const packed = zlib.brotliCompressSync(Buffer.from(OLD));
    const headers = { ...base, 'content-encoding': 'br', 'content-length': String(packed.length) };
    const r = await relay([packed], headers);
    const text = r.body.toString('utf8');
    assert.match(text, /__tangleclawOpenclawDeviceId/, 'the bootstrap is injected even with nothing else to rewrite');
    assert.notDeepEqual(r.body, packed, 'the bytes changed, so they cannot still be the original compressed buffer');
    assert.equal(r.headers['content-encoding'], undefined, 'sent uncompressed once the bytes changed');
    assert.equal(r.headers.etag, undefined, 'the old ETag must not be reused once the bytes changed');
  });

  it('passes a page with nothing to rewrite through exactly as sent under a NON-direct prefix (the #254 bootstrap is scoped to /openclaw-direct/ only)', async () => {
    const packed = zlib.brotliCompressSync(Buffer.from(OLD));
    const headers = { ...base, 'content-encoding': 'br', 'content-length': String(packed.length) };
    const r = await relay([packed], headers, { prefix: '/openclaw/some-project' });
    assert.deepEqual(r.body, packed, 'compressed bytes untouched');
    assert.deepEqual(r.headers, headers, 'headers untouched, ETag included');
  });

  it('passes an unknown encoding through untouched', async () => {
    const raw = Buffer.from('opaque');
    const headers = { ...base, 'content-encoding': 'zstd' };
    const r = await relay([raw], headers);
    assert.deepEqual(r.body, raw);
    assert.deepEqual(r.headers, { ...headers, 'content-length': String(raw.length) },
      'untouched apart from the exact length of the whole body it is sent as');
  });

  it('passes a corrupt compressed body through untouched', async () => {
    const raw = Buffer.from('not really brotli');
    const r = await relay([raw], { ...base, 'content-encoding': 'br' });
    assert.deepEqual(r.body, raw);
    assert.equal(r.headers['content-encoding'], 'br');
  });

  it('never sends Content-Length beside Transfer-Encoding', async () => {
    const r = await relay([Buffer.from(NEW)], { ...base, 'transfer-encoding': 'chunked', connection: 'keep-alive', 'keep-alive': 'timeout=5', trailer: 'x-sum' });
    assert.equal(r.headers['transfer-encoding'], undefined);
    assert.equal(r.headers.connection, undefined);
    assert.equal(r.headers['keep-alive'], undefined);
    assert.equal(r.headers.trailer, undefined, 'Node refuses to send it beside a length');
    assert.equal(r.headers['content-length'], String(r.body.length));
  });

  it('refuses to inflate a compressed body past the cap', async () => {
    // A few kilobytes of Brotli that would decode to far more than the cap.
    const bomb = zlib.brotliCompressSync(Buffer.alloc(html.MAX_REWRITE_BYTES * 4, 0x61));
    assert.ok(bomb.length < 64 * 1024, 'the compressed body is small enough to pass the input cap');
    const r = await relay([bomb], { ...base, 'content-encoding': 'br' });
    assert.deepEqual(r.body, bomb, 'sent unmodified rather than decoded');
    assert.match(r.reasons.join(' '), /could not decode a br page/);
  });

  it('reports every fallback so an operator can find it', async () => {
    const r = await relay([Buffer.from('opaque')], { ...base, 'content-encoding': 'zstd' });
    assert.deepEqual(r.reasons, ['could not decode a zstd page; sent unmodified']);
  });

  it('answers 502 when the gateway cuts off before anything was sent', async () => {
    const r = await relay([Buffer.from('<html><script src="/a')], { ...base }, { cutOff: true });
    assert.equal(r.status, 502);
    assert.match(r.body.toString('utf8'), /cut off/);
    assert.match(r.reasons.join(' '), /closed the connection mid-page/);
  });

  it('also answers 502 when the upstream simply closes early', async () => {
    const r = await relay([Buffer.from('<html>')], { ...base }, { cutOff: 'close' });
    assert.equal(r.status, 502);
  });

  it('streams an oversized body through unmodified', async () => {
    const big = Buffer.alloc(html.MAX_REWRITE_BYTES + 1024, 'a');
    const head = Buffer.from('<html><script src="/assets/a.js"></script>');
    const r = await relay([head, big], { ...base });
    assert.equal(r.body.length, head.length + big.length, 'every byte arrives');
    assert.ok(r.body.subarray(0, head.length).equals(head), 'and none of it was rewritten');
    assert.equal(r.headers.etag, base.etag);
    assert.match(r.reasons.join(' '), /over \d+ bytes/);
  });
});

describe('both OpenClaw proxies hand their response to one helper (#1534)', () => {
  // The direct proxy is a branch of the request dispatcher in server.js; the
  // project proxy lives with the OpenClaw route family in its own module.
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const routes = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'openclaw.js'), 'utf8');
  const src = server + routes;
  it('relayOpenclawResponse is used for both prefixes, and nothing else relays HTML', () => {
    assert.equal((src.match(/openclawHtml\.relayOpenclawResponse\(/g) || []).length, 2);
    assert.match(server, /`\/openclaw-direct\/\$\{parts\[2\]\}`/);
    assert.match(routes, /`\/openclaw\/\$\{encodeURIComponent\(projectName\)\}`/);
    assert.equal((src.match(/relayRewrittenHtml/g) || []).length, 0, 'the lower-level relay is the helper\'s business');
  });
});

describe('the direct proxy serves a 2026.9 page that can start (#1534, end to end)', () => {
  const http = require('node:http');
  const os = require('node:os');
  const { setLevel } = require('../lib/logger');
  const store = require('../lib/store');
  const { handleRequest } = require('../server');
  setLevel('error');

  let gateway;
  let tmpDir;
  let connId;
  const JS = 'import"./chunk.js";';

  const { before, after } = require('node:test');
  before(async () => {
    // A stand-in gateway: the captured 2026.9.4 page, Brotli-compressed the way
    // the real one sends it, plus one asset.
    gateway = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'br', etag: 'W/"x"' });
        res.end(zlib.brotliCompressSync(Buffer.from(NEW)));
      } else if (req.url === '/assets/index-xdI_JV3r.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(JS);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-oc-html-'));
    store._setBasePath(tmpDir);
    store.init();
    connId = store.openclawConnections.create({
      name: 'HtmlE2E', host: '10.0.0.9', sshUser: 'admin', sshKeyPath: '~/.ssh/id_rsa',
      localPort: gateway.address().port
    }).id;
  });

  after(async () => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => gateway.close(r));
  });

  /**
   * GET a path through the real handler and collect the response.
   * @param {string} url
   * @returns {Promise<{status: number, headers: object, body: string}>}
   */
  function get(url) {
    return new Promise((resolve) => {
      const req = new PassThrough();
      req.url = url;
      req.method = 'GET';
      req.headers = { host: 'localhost:3102' };
      const res = new PassThrough();
      const got = [];
      res.writeHead = (status, h) => { res.status = status; res.sent = h || {}; };
      res.setHeader = () => {};
      res.getHeader = () => undefined;
      res.on('data', (c) => got.push(c));
      res.on('finish', () => resolve({ status: res.status, headers: res.sent, body: Buffer.concat(got).toString('utf8') }));
      handleRequest(req, res);
      req.end();
    });
  }

  it('rewrites the page so its entry script resolves under the prefix', async () => {
    const r = await get(`/openclaw-direct/${connId}/`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.ok(r.body.includes(`src="/openclaw-direct/${connId}/assets/index-xdI_JV3r.js"`));
    assert.ok(r.body.includes(`data-openclaw-control-ui-base-path="/openclaw-direct/${connId}"`));
  });

  it('and that rewritten reference is one the proxy actually serves', async () => {
    const r = await get(`/openclaw-direct/${connId}/assets/index-xdI_JV3r.js`);
    assert.equal(r.status, 200);
    assert.equal(r.body, JS, 'non-HTML responses stream through unchanged');
  });
});
