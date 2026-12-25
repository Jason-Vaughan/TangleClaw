'use strict';

/*
 * The browser helper's part of view-only access (#3836): what it sends, where
 * it keeps the secret, and that neither the secret nor the cookie gets out.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const viewAccess = require('../scripts/qa-view-access');
const helper = require('../scripts/qa-browser-helper');

const TOKEN = 'c'.repeat(64);
const COOKIE = `tc_view=${TOKEN}; Path=/; HttpOnly; SameSite=Strict; Secure`;

describe('the browser helper\'s view-only access (#3836)', () => {
  let tmpDir; let env; let calls; let answers;
  const hostTmpdir = process.env.TMPDIR;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qa-view-access-'));
    process.env.TMPDIR = tmpDir;
    env = { TANGLECLAW_API: 'http://localhost:3999/', TANGLECLAW_PROJECT_ID: '4', TANGLECLAW_LAUNCH_ID: 'launch' };
    calls = [];
    answers = {
      '/api/view-access': { status: 201, body: { ok: true, requestId: 9, lapsesAt: 0 } },
      '/api/view-access/collect': { status: 200, body: { ok: true, expiresAt: 0 }, cookie: COOKIE },
      '/api/view-access/close': { status: 200, body: { ok: true, closed: true } },
      '/json/version': { status: 200, body: { webSocketDebuggerUrl: 'ws://browser' } }
    };
  });

  afterEach(() => {
    if (hostTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = hostTmpdir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A `fetch` that answers from {@link answers} and keeps what was sent. */
  const fetchImpl = async (url, options = {}) => {
    const { origin, pathname } = new URL(url);
    calls.push({ url, origin, pathname, headers: options.headers, body: options.body ? JSON.parse(options.body) : null });
    const answer = answers[pathname];
    return {
      ok: answer.status < 400, status: answer.status, json: async () => answer.body,
      headers: { get: (name) => (name === 'set-cookie' ? answer.cookie || null : null) }
    };
  };

  /**
   * A CDP connection that keeps what it was told.
   * @returns {{connect: Function, sent: Array, closed: () => number}}
   */
  function browser() {
    const sent = [];
    let closed = 0;
    return {
      sent, closed: () => closed,
      connect: async (url) => ({ url, send: async (method, params) => { sent.push([method, params]); }, close: () => { closed += 1; } })
    };
  }

  const secretFile = () => viewAccess.secretPath({ base: 'http://localhost:3999', projectId: '4' }, env);

  it('asks with a digest, and keeps the secret where only this user can read it', async () => {
    assert.deepEqual(await viewAccess.requestView('check the page', { env, fetchImpl }),
      { requestId: 9, lapsesAt: '1970-01-01T00:00:00.000Z' });
    const [asked] = calls;
    assert.equal(asked.headers['x-tangleclaw-project-id'], '4');
    assert.equal(asked.headers['x-tangleclaw-launch-id'], 'launch');
    const secret = fs.readFileSync(secretFile(), 'utf8');
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(secretFile()).mode & 0o777, 0o600);
    assert.deepEqual(asked.body, { reason: 'check the page', secretHash: crypto.createHash('sha256').update(secret).digest('hex') });
    assert.ok(!JSON.stringify(calls).includes(secret));
    assert.deepEqual(fs.readdirSync(tmpDir), [path.basename(secretFile())], 'nothing half-written is left');
  });

  it('keeps the secret of a running approval when a new request is refused', async () => {
    await viewAccess.requestView('first', { env, fetchImpl });
    const before = fs.readFileSync(secretFile(), 'utf8');
    answers['/api/view-access'] = { status: 409, body: { error: 'no login', code: 'LOGIN_NOT_ENFORCED' } };
    await assert.rejects(viewAccess.requestView('second', { env, fetchImpl }), { code: 'LOGIN_NOT_ENFORCED', message: 'no login' });
    assert.equal(fs.readFileSync(secretFile(), 'utf8'), before);
  });

  it('puts the cookie into the browser as the server made it, for one host and without an end date', async () => {
    await viewAccess.requestView('x', { env, fetchImpl });
    const { connect, sent, closed } = browser();
    const result = await viewAccess.collectView(9222, 'https://example.test:8443/session/x', { env, fetchImpl, connect });
    assert.deepEqual(result, { expiresAt: '1970-01-01T00:00:00.000Z', origin: 'https://example.test:8443' });
    assert.deepEqual(sent, [['Storage.setCookies', { cookies: [{
      name: 'tc_view', value: TOKEN, url: 'https://example.test:8443', path: '/', httpOnly: true, secure: true, sameSite: 'Strict'
    }] }]]);
    assert.equal(closed(), 1);
    const collected = calls.find((c) => c.pathname.endsWith('/collect'));
    assert.equal(collected.origin, 'http://localhost:3999', 'the secret goes to this install, whatever address is opened');
    const secret = fs.readFileSync(secretFile(), 'utf8');
    assert.deepEqual(collected.body, { secret });
    assert.ok(!calls.some((c) => c.url.includes(secret)), 'no address holds the secret');
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  });

  it('collects nothing when there is no browser to put it in, or nothing was asked for', async () => {
    await assert.rejects(viewAccess.collectView(9222, null, { env, fetchImpl, ...browser() }), { code: 'QA_VIEW_NOT_REQUESTED' });
    await viewAccess.requestView('x', { env, fetchImpl });
    await assert.rejects(viewAccess.collectView(9222, null, { env, fetchImpl, connect: async () => { throw new Error('gone'); } }), /gone/);
    assert.ok(!calls.some((c) => c.pathname.endsWith('/collect')));
  });

  it('keeps the secret while the operator has not answered, and drops it when the approval is over', async () => {
    await viewAccess.requestView('x', { env, fetchImpl });
    const collect = () => viewAccess.collectView(9222, null, { env, fetchImpl, ...browser() });
    answers['/api/view-access/collect'] = { status: 409, body: { error: 'not yet', code: 'VIEW_ACCESS_WAITING' } };
    await assert.rejects(collect(), { code: 'VIEW_ACCESS_WAITING' });
    assert.ok(fs.existsSync(secretFile()));
    answers['/api/view-access/collect'] = { status: 404, body: { error: 'over', code: 'VIEW_ACCESS_NONE' } };
    await assert.rejects(collect(), { code: 'VIEW_ACCESS_NONE' });
    assert.ok(!fs.existsSync(secretFile()));
  });

  it('works only in a session\'s own pane', async () => {
    for (const missing of Object.keys(env)) {
      await assert.rejects(viewAccess.requestView('x', { env: { ...env, [missing]: '' }, fetchImpl }), { code: 'QA_VIEW_NO_LAUNCH' });
    }
    assert.deepEqual(calls, []);
  });

  it('ends its session, and asks nobody when it never had one', async () => {
    assert.equal(await viewAccess.endView({ env, fetchImpl }), false);
    assert.equal(await viewAccess.endView({ env: {}, fetchImpl }), false);
    assert.deepEqual(calls, []);
    await viewAccess.requestView('x', { env, fetchImpl });
    assert.equal(await viewAccess.endView({ env, fetchImpl }), true);
    assert.equal(calls.at(-1).pathname, '/api/view-access/close');
  });

  it('says what the page answered, instead of blaming the viewport, when the server refused it (#4197)', async () => {
    /**
     * Open a page for a mobile check, in a browser whose page reports this.
     * @param {object} page - What the viewport check reads back
     * @returns {Promise<object>}
     */
    const open = (page) => helper.openTarget(9222, 'https://host:8443/', { mobile: true }, {
      path: path.join(tmpDir, 'state.json'),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: 'T1', webSocketDebuggerUrl: 'ws://page' }) }),
      wsFactory: () => {
        const on = { open: [], message: [], close: [], error: [] };
        const tell = (message) => queueMicrotask(() => on.message.forEach((fn) => fn({ data: JSON.stringify(message) })));
        queueMicrotask(() => on.open.forEach((fn) => fn()));
        return {
          addEventListener: (type, fn) => on[type].push(fn),
          send: (raw) => {
            const { id, method } = JSON.parse(raw);
            tell({ id, result: method === 'Runtime.evaluate' ? { result: { value: JSON.stringify(page) } } : {} });
            if (method === 'Page.navigate') tell({ method: 'Page.loadEventFired', params: {} });
          },
          close() {}
        };
      }
    });
    const plain = { w: 980, h: 2121, dpr: 2, touch: true, mq: false };
    await assert.rejects(open({ ...plain, status: 401, text: 'This view-only session has ended.' }), {
      code: 'QA_BROWSER_HELPER_PAGE_REFUSED',
      message: 'The page was not shown. The server answered HTTP 401: "This view-only session has ended."'
    });
    for (const status of [200, 0, undefined]) {
      await assert.rejects(open({ ...plain, status, text: 'x' }), { code: 'QA_BROWSER_HELPER_EMULATION_MISMATCH' }, String(status));
    }
    await open({ w: 375, h: 812, dpr: 2, touch: true, mq: true, status: 401, text: 'the login page, which has a viewport' });
  });

  it('keeps projects and installs apart', () => {
    const at = (base, projectId) => viewAccess.secretPath({ base, projectId }, {});
    assert.equal(new Set([at('http://a', '1'), at('http://a', '2'), at('http://b', '1')]).size, 3);
  });

  describe('on the command line', () => {
    const saved = {};
    const NAMES = ['TANGLECLAW_API', 'TANGLECLAW_PROJECT_ID', 'TANGLECLAW_LAUNCH_ID', 'QA_BROWSER_HELPER_STATE'];
    let realFetch;

    beforeEach(() => {
      for (const name of NAMES) saved[name] = process.env[name];
      Object.assign(process.env, env, { QA_BROWSER_HELPER_STATE: path.join(tmpDir, 'state.json') });
      realFetch = global.fetch;
      global.fetch = fetchImpl;
    });

    afterEach(() => {
      global.fetch = realFetch;
      for (const name of NAMES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    });

    /**
     * Run a command and collect what it printed.
     * @param {string[]} argv
     * @returns {Promise<{code: number, text: string}>}
     */
    async function run(argv) {
      let text = '';
      const stream = { write: (chunk) => { text += chunk; } };
      const code = await helper.main(argv, { stdout: stream, stderr: stream });
      return { code, text };
    }

    it('asks, tells where to approve, and never prints the secret', async () => {
      const { code, text } = await run(['request-view', '--reason', 'check the page']);
      assert.equal(code, 0, text);
      assert.match(text, /"requestId":9/);
      assert.match(text, /View-only access/);
      assert.ok(!text.includes(fs.readFileSync(secretFile(), 'utf8')));
      assert.equal((await run(['request-view'])).code, 2);
      assert.equal((await run(['request-view', '--reason'])).code, 2);
    });

    it('ends the session with cleanup, and does not fail the cleanup when the server is away', async () => {
      assert.equal((await run(['cleanup'])).code, 0);
      assert.deepEqual(calls, [], 'no session, no call');
      await run(['request-view', '--reason', 'x']);
      const ended = await run(['cleanup']);
      assert.equal(ended.code, 0);
      assert.match(ended.text, /The view-only session was ended/);
      global.fetch = async () => { throw new Error('refused'); };
      const away = await run(['cleanup']);
      assert.equal(away.code, 0);
      assert.match(away.text, /Could not end the view-only session: refused/);
    });
  });
});
