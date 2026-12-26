'use strict';

/**
 * View-only access over the wire (#3836): the routes that ask, approve and
 * collect, and what a browser holding the cookie can and cannot get. The rule's
 * own cases are `view-session.test.js`'s and the rows' are
 * `store-view-access.test.js`'s; this proves that `server.js` applies them
 * ahead of everything that could let a request through for another reason.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/store');
const authGate = require('../lib/auth-gate');
const logger = require('../lib/logger');
const engineErrors = require('../lib/engine-errors');
const engines = require('../lib/engines');
const { setConsoleStream } = require('../lib/logger');
const tmux = require('../lib/tmux');
const serverInfo = require('../lib/server-info');
const serviceToken = require('../lib/service-token');
const view = require('../lib/view-session');
const { createServer, handleRequest, route, _routePatterns, _recoveryFailures, _setPublicDir } = require('../server');
const { bindProject, signInOperator, sendAs, operatorHeaders, DEFAULT_OPERATOR } = require('./_shared-docs-callers');

const HOUR = 60 * 60 * 1000;
const MARK = 'MARKER-that-must-not-be-seen';
const WRONG_PASSWORD = 'not-the-password-4711';

/** A path for a pattern, with a name in place of each parameter. */
const concrete = (pattern) => pattern.replace(/:[^/]+/g, 'some-name');

describe('view-only access over the wire (#3836)', () => {
  let tmpDir; let prevBase; let server; let operator; let alpha; let beta; let asAlpha; let asBeta; let machineToken;
  const originals = { resolveGateState: authGate.resolveGateState, probeSession: tmux.probeSession };

  before(async () => {
    prevBase = store._getBasePath();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-view-access-'));
    store.close();
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    machineToken = serviceToken.generateToken();
    store.config.save({
      ...store.config.load(), authEnabled: true, basicAuthUser: null, basicAuthHash: null, serviceToken: machineToken
    });
    alpha = store.projects.create({ name: 'alpha', path: path.join(tmpDir, `alpha-${MARK}`), engine: 'claude' });
    beta = store.projects.create({ name: 'beta', path: path.join(tmpDir, 'beta'), engine: 'claude' });
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    store.getDb().prepare('DELETE FROM view_access').run();
    for (const project of [alpha, beta]) {
      const active = store.sessions.getActive(project.id);
      if (active) store.sessions.kill(active.id, 'test');
    }
    asAlpha = bindProject(alpha);
    asBeta = bindProject(beta);
    _recoveryFailures.reset();
    operator = await signInOperator(server);
    tmux.probeSession = () => ({ live: true, answered: true, cause: null });
  });

  afterEach(() => {
    Object.assign(tmux, { probeSession: originals.probeSession });
    authGate.resolveGateState = originals.resolveGateState;
  });

  /**
   * Ask for access as a project's session.
   * @param {object} [from] - From `bindProject`
   * @returns {Promise<{id: number, secret: string}>}
   */
  async function ask(from = asAlpha) {
    const secret = crypto.randomBytes(32).toString('hex');
    const res = await sendAs(server, 'POST', '/api/view-access', {
      reason: 'check the page', secretHash: crypto.createHash('sha256').update(secret).digest('hex')
    }, from.headers);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return { id: res.data.requestId, secret };
  }

  const approve = (id, body = {}, headers = operator) => sendAs(server, 'POST', `/api/view-access/${id}/approve`,
    { password: DEFAULT_OPERATOR.password, ...body }, headers);
  const collect = (secret, from = asAlpha) => sendAs(server, 'POST', '/api/view-access/collect', { secret }, from.headers);

  /**
   * Every line logged while something runs, at every level.
   * @param {() => Promise<void>} run
   * @returns {Promise<string[]>}
   */
  async function logged(run) {
    const lines = [];
    const level = logger.getLevel();
    logger.setLevel('debug');
    logger.setConsoleStream({ write: (line) => { lines.push(String(line)); return true; } });
    try {
      await run();
    } finally {
      logger.setConsoleStream(null);
      logger.setLevel(level);
    }
    return lines;
  }

  /**
   * A live view session, through the routes.
   * @returns {Promise<{id: number, secret: string, cookie: string}>}
   */
  async function viewing() {
    const asked = await ask();
    assert.equal((await approve(asked.id)).status, 200);
    const got = await collect(asked.secret);
    assert.equal(got.status, 200, JSON.stringify(got.data));
    return { ...asked, cookie: got.headers['set-cookie'][0].split(';')[0] };
  }

  /**
   * The cookie of a session that has run out.
   * @returns {string}
   */
  function expiredCookie() {
    const past = Date.now() - 2 * HOUR;
    const secret = 'e'.repeat(64);
    const caller = { projectId: beta.id, sessionId: asBeta.sessionId };
    const { id } = store.viewAccess.request({
      ...caller, reason: 'old', secretHash: crypto.createHash('sha256').update(secret).digest('hex')
    }, past);
    const row = store.getDb().prepare('SELECT s.id, s.user_id FROM auth_sessions s ORDER BY s.id DESC LIMIT 1').get();
    assert.equal(store.viewAccess.approve(id, { id: row.id, userId: row.user_id }, 720, past).status, 'approved');
    return `tc_view=${store.viewAccess.collect(secret, caller, past).token}`;
  }

  const look = (cookie, urlPath, { method = 'GET', headers = {}, body } = {}) => sendAs(server, method, urlPath, body,
    { ...operatorHeaders(server), ...headers, Cookie: headers.Cookie ? `${headers.Cookie}; ${cookie}` : cookie });

  /**
   * Ask for a WebSocket and return the status line.
   * @param {string} urlPath
   * @param {string} cookie
   * @returns {Promise<string>}
   */
  function upgrade(urlPath, cookie) {
    return new Promise((resolve, reject) => {
      const { port } = server.address();
      let answer = '';
      const socket = net.connect(port, '127.0.0.1', () => socket.write(
        `GET ${urlPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nUpgrade: websocket\r\n`
        + 'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
        + `Cookie: ${cookie}\r\n\r\n`));
      socket.on('data', (chunk) => { answer += chunk; });
      socket.on('close', () => resolve(answer.split('\r\n')[0]));
      socket.on('error', reject);
    });
  }

  describe('asking, approving and collecting', () => {
    it('hands the session that asked a cookie, once the operator approved with their password', async () => {
      const { id, secret } = await ask();
      assert.equal((await collect(secret)).data.code, 'VIEW_ACCESS_WAITING');
      const listed = await sendAs(server, 'GET', '/api/view-access', undefined, operator);
      assert.deepEqual(listed.data.requests.map((r) => [r.id, r.project, r.reason, r.state]), [[id, 'alpha', 'check the page', 'waiting']]);
      assert.deepEqual(listed.data.minutes, view.APPROVAL_MINUTES);

      assert.equal((await approve(id)).status, 200);
      const got = await collect(secret);
      assert.equal(got.status, 200);
      assert.match(got.headers['set-cookie'][0], /^tc_view=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict(; Secure)?$/);
      assert.equal(got.headers['cache-control'], 'no-store');
      assert.deepEqual(Object.keys(got.data).sort(), ['expiresAt', 'ok'], 'the token is in the cookie and nowhere else');
    });

    it('marks the cookie Secure where browsers come in over https', async () => {
      const { secret, id } = await ask();
      await approve(id);
      const config = store.config.load();
      try {
        store.config.save({ ...config, ingressMode: 'caddy' });
        authGate.resolveGateState = () => authGate.GATE_STATES.ARMED;
        assert.match((await collect(secret)).headers['set-cookie'][0], /; Secure$/);
      } finally {
        store.config.save(config);
      }
    });

    it('approves only for the signed-in operator, and only with the password', async () => {
      const { id } = await ask();
      const wrong = await approve(id, { password: 'not-the-password' });
      assert.equal(wrong.status, 403);
      assert.equal(wrong.data.code, 'REAUTH_FAILED');
      assert.equal((await approve(id, { password: '' })).status, 400);
      for (const minutes of [0, 4, 721, 60.5, '60', null]) {
        assert.equal((await approve(id, { minutes })).status, 400, String(minutes));
      }
      for (const headers of [asAlpha.headers, operatorHeaders(server), {}]) {
        const refused = await approve(id, {}, headers);
        assert.ok([401, 403].includes(refused.status), String(refused.status));
      }
      assert.equal(store.viewAccess.listOpen()[0].state, 'waiting');
    });

    it('logs two warnings for an approval with a wrong password: the failed check, then the action and the request', async () => {
      const { id } = await ask();
      const lines = await logged(async () => {
        const wrong = await approve(id, { password: WRONG_PASSWORD });
        assert.deepEqual([wrong.status, wrong.data],
          [403, { error: 'That password did not match. Nothing was approved.', code: 'REAUTH_FAILED' }]);
      });
      // Every password check writes the first; only the second says what it was for.
      const { username } = DEFAULT_OPERATOR;
      assert.deepEqual(lines.filter((line) => line.includes('[WARN]')).map((line) => line.replace(/^\[[^\]]+\] /, '')), [
        `[WARN] [store] User verify failed username=${username} reason=bad password\n`,
        `[WARN] [view-access] Refused to approve view-only access: the password did not match username=${username} requestId=${id}\n`
      ]);

      const approved = await logged(async () => assert.equal((await approve(id)).status, 200));
      assert.deepEqual(approved.filter((line) => line.includes('[WARN]')), []);
    });

    it('keeps the password out of the log, and an id that is not a number out of this line', async () => {
      const { id } = await ask();
      const lines = await logged(async () => {
        assert.equal((await approve(id, { password: WRONG_PASSWORD })).status, 403);
        assert.equal((await approve(`${MARK}%0Asecond-line`, { password: WRONG_PASSWORD })).status, 403);
      });
      const own = lines.filter((line) => line.includes('Refused to approve'));
      assert.deepEqual(own.map((line) => line.split(' requestId=')[1]), [`${id}\n`, 'null\n']);
      assert.ok(own.every((line) => !line.includes(MARK)), own.join(''));
      assert.deepEqual(lines.filter((line) => line.includes(WRONG_PASSWORD)), []);
    });

    it('lets only a project\'s current session ask and collect', async () => {
      const { id, secret } = await ask();
      await approve(id);
      const body = { reason: 'x', secretHash: 'a'.repeat(64) };
      for (const headers of [operator, operatorHeaders(server), {}]) {
        assert.ok([401, 403].includes((await sendAs(server, 'POST', '/api/view-access', body, headers)).status));
        assert.ok([401, 403].includes((await sendAs(server, 'POST', '/api/view-access/collect', { secret }, headers)).status));
        assert.ok([401, 403].includes((await sendAs(server, 'POST', '/api/view-access/close', {}, headers)).status));
      }
      assert.equal((await collect(secret, asBeta)).status, 404, 'another project has nothing to collect');
      store.sessions.kill(asAlpha.sessionId, 'test');
      assert.ok([401, 403].includes((await collect(secret)).status), 'an ended launch is nobody');
      asAlpha = bindProject(alpha);
      assert.equal((await collect(secret)).status, 200, 'the next launch of the project is');
    });

    it('refuses a request without a reason or a digest', async () => {
      const send = (body) => sendAs(server, 'POST', '/api/view-access', body, asAlpha.headers);
      for (const reason of [undefined, '', 'x'.repeat(201)]) {
        assert.equal((await send({ reason, secretHash: 'a'.repeat(64) })).status, 400);
      }
      for (const secretHash of [undefined, 'short', 'A'.repeat(64)]) {
        assert.equal((await send({ reason: 'x', secretHash })).status, 400);
      }
      assert.deepEqual(store.viewAccess.listOpen(), []);
    });

    it('refuses a second request with the same secret, and keeps the first (#4196)', async () => {
      const { id, secret } = await ask();
      const again = { reason: 'again', secretHash: crypto.createHash('sha256').update(secret).digest('hex') };
      for (const from of [asAlpha, asBeta]) {
        const res = await sendAs(server, 'POST', '/api/view-access', again, from.headers);
        assert.equal(res.status, 409, JSON.stringify(res.data));
        assert.equal(res.data.code, 'VIEW_ACCESS_REPEATED');
      }
      assert.deepEqual(store.viewAccess.listOpen().map((r) => [r.id, r.reason]), [[id, 'check the page']]);
      assert.equal((await approve(id)).status, 200);
      assert.equal((await collect(secret)).status, 200, 'the first request still works');
    });

    it('takes no request where no login is in force', async () => {
      authGate.resolveGateState = () => authGate.GATE_STATES.OPEN;
      const res = await sendAs(server, 'POST', '/api/view-access', { reason: 'x', secretHash: 'a'.repeat(64) }, asAlpha.headers);
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'LOGIN_NOT_ENFORCED');
    });

    it('ends with the very next request when it is closed, revoked, or the operator signs out everywhere', async () => {
      const works = async (cookie) => (await look(cookie, '/api/version')).status;
      const closed = await viewing();
      assert.equal(await works(closed.cookie), 200);
      assert.equal((await sendAs(server, 'POST', '/api/view-access/close', {}, asBeta.headers)).data.closed, false);
      assert.equal(await works(closed.cookie), 200, 'another project closes nothing of it');
      assert.equal((await sendAs(server, 'POST', '/api/view-access/close', {}, asAlpha.headers)).data.closed, true);
      assert.equal(await works(closed.cookie), 401);

      const revoked = await viewing();
      assert.equal((await sendAs(server, 'POST', `/api/view-access/${revoked.id}/revoke`, {}, asAlpha.headers)).status, 403);
      assert.equal((await sendAs(server, 'POST', `/api/view-access/${revoked.id}/revoke`, {}, operator)).status, 200);
      assert.equal(await works(revoked.cookie), 401);
      assert.equal((await collect(revoked.secret)).status, 404);

      const signedOut = await viewing();
      assert.equal((await sendAs(server, 'POST', '/api/auth/logout-everywhere', {}, operator)).status, 200);
      assert.equal(await works(signedOut.cookie), 401);
    });

    it('says on the login page how a browser with an ended session gets back to it (#4196)', async () => {
      const { cookie } = await viewing();
      await sendAs(server, 'POST', '/api/view-access/close', {}, asAlpha.headers);
      const res = await look(cookie, '/login');
      assert.equal(res.status, 401);
      assert.match(res.data, /delete the cookie "tc_view" for this address/);
      assert.equal(res.headers['set-cookie'], undefined, 'the server never takes the cookie away: without it a browser may count as the operator');
      const without = await sendAs(server, 'GET', '/login', undefined, operatorHeaders(server));
      assert.match(without.data, /<form/, 'and that is the way back');
    });
  });

  describe('what a request with the cookie is', () => {
    const EXEMPT = ['/api/v6/webhooks/github', '/api/v6/tanglelens/qa/abcdefgh/submit'];

    for (const state of Object.values(authGate.GATE_STATES)) {
      it(`is a view request and nothing else while the login is "${state}"`, async () => {
        const live = await viewing();
        const cookies = {
          live: live.cookie, expired: expiredCookie(), empty: 'tc_view=', unknown: `tc_view=${'b'.repeat(64)}`,
          repeated: `${live.cookie}; tc_view=`
        };
        authGate.resolveGateState = () => state;
        const allowed = state === authGate.GATE_STATES.ARMED ? ['live'] : [];
        for (const [kind, cookie] of Object.entries(cookies)) {
          for (const beside of [{}, operator]) {
            const label = `${kind}${beside === operator ? ' beside a login' : ''}`;
            const known = allowed.includes(kind);
            const read = await look(cookie, '/api/config', { headers: beside });
            assert.equal(read.status, known ? 200 : 401, `${label}: ${JSON.stringify(read.data)}`);
            if (!known) assert.equal(read.data.code, 'VIEW_SESSION_INVALID', label);
            assert.equal((await look(cookie, '/', { headers: beside })).status, known ? 200 : 401, label);
            assert.equal((await look(cookie, '/shared-controls.css', { headers: beside })).status, known ? 200 : 401, label);
            const write = await look(cookie, '/api/config', { method: 'PATCH', body: { theme: 'light' }, headers: beside });
            assert.equal(write.status, known ? 403 : 401, label);
            for (const exempt of EXEMPT) {
              const res = await sendAs(server, 'POST', exempt, {}, { Cookie: beside.Cookie ? `${beside.Cookie}; ${cookie}` : cookie });
              assert.equal(res.status, known ? 403 : 401, `${label} on ${exempt}`);
            }
            const both = beside.Cookie ? `${beside.Cookie}; ${cookie}` : cookie;
            for (const socket of ['/terminal/ws', '/openclaw/alpha/ws', '/nothing']) {
              assert.match(await upgrade(socket, both), known ? /^HTTP\/1\.1 403 / : /^HTTP\/1\.1 401 /, `${label} on ${socket}`);
            }
          }
        }
      });
    }

    it('gets nothing more by naming a project, the service token or the command line', async () => {
      const { cookie } = await viewing();
      const headers = {
        ...asAlpha.headers, Authorization: `Bearer ${machineToken}`,
        'x-tangleclaw-cli': '1', 'x-tangleclaw-verb': 'whoami'
      };
      const projects = await look(cookie, '/api/projects', { headers });
      assert.ok(projects.data.projects.every((p) => p.restricted === true), JSON.stringify(projects.data));
      for (const urlPath of ['/api/service-token', '/api/ports', '/api/shared-docs', '/api/view-access']) {
        assert.equal((await look(cookie, urlPath, { headers })).status, 403, urlPath);
      }
    });
  });

  describe('what a view-only session can reach', () => {
    /**
     * Send one request through the real handler without a socket.
     * @param {string} method
     * @param {string} url
     * @param {string} cookie
     * @param {object} [headers] - Changed in place, as the server changes a request's own
     * @returns {Promise<{status: number, body: string, headers: object}>}
     */
    async function ask0(method, url, cookie, headers = {}) {
      const got = { status: 0, body: '', headers: {} };
      const req = {
        method, url, headers: Object.assign(headers, { host: 'localhost:3102', 'sec-fetch-site': 'same-origin', cookie }),
        socket: { remoteAddress: '127.0.0.1' }, on(event, cb) { if (event === 'end') cb(); }
      };
      const res = {
        setHeader() {}, getHeader() {}, writeHead(status, sent) { got.status = status; got.headers = sent; this.statusCode = status; return this; },
        write() {}, end(chunk) { if (chunk) got.body = String(chunk); }
      };
      await handleRequest(req, res);
      return got;
    }

    it('refuses every registered route with every method, except a read of one that is listed', async () => {
      route('GET', '/api/added-by-a-later-change', (_req, res) => { res.writeHead(200); res.end('reached'); });
      const { cookie } = await viewing();
      const gets = _routePatterns().filter((r) => r.method === 'GET')
        .map((r) => ({ pattern: r.pattern, regex: new RegExp(`^${r.pattern.replace(/:[^/]+/g, '[^/]+')}$`) }));
      const patterns = [...new Set(_routePatterns().map((r) => r.pattern))];
      assert.ok(patterns.length > 300, String(patterns.length));
      assert.ok(patterns.includes('/api/added-by-a-later-change'));
      const reached = new Set();
      for (const pattern of patterns) {
        const url = concrete(pattern);
        const first = gets.find((r) => r.regex.test(url));
        for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
          const res = await ask0(method, url, cookie);
          if (method === 'GET' && first && view.API_ROUTES.includes(first.pattern)) {
            reached.add(first.pattern);
            assert.ok([200, 404].includes(res.status), `${method} ${url} answered ${res.status}: ${res.body}`);
          } else {
            assert.equal(res.status, 403, `${method} ${url}`);
            if (url.startsWith('/api/')) assert.equal(JSON.parse(res.body).code, 'VIEW_ONLY', `${method} ${url}`);
          }
        }
      }
      assert.deepEqual([...reached].sort(), [...view.API_ROUTES].sort(), 'each listed route was reached');
    });

    it('has no other identity by the time it is answered', async () => {
      const { cookie } = await viewing();
      const headers = { ...asAlpha.headers, 'x-tangleclaw-cli': '1', authorization: `Bearer ${machineToken}` };
      assert.equal((await ask0('GET', '/api/version', `${operator.Cookie}; ${cookie}`, headers)).status, 200);
      assert.deepEqual(Object.keys(headers).sort(), ['host', 'sec-fetch-site']);
    });

    it('refuses what no route serves: the terminal, another service, the login, a path nobody has', async () => {
      const { cookie } = await viewing();
      for (const urlPath of ['/terminal/', '/terminal/token', '/openclaw/alpha/', '/openclaw-direct/1/', '/login', '/nothing',
        '/q/abcdefgh', '/../server.js', '/%2e%2e/server.js', '/session/alpha/peek']) {
        assert.equal((await ask0('GET', urlPath, cookie)).status, 403, urlPath);
      }
    });

    it('says on both pages that nothing can be changed, and serves the files they need', async () => {
      const { cookie } = await viewing();
      for (const page of ['/', '/session/alpha', '/session/no-such-project']) {
        const res = await look(cookie, page);
        assert.equal(res.status, 200, page);
        assert.match(res.data, /<body[^>]*>\s*<div class="view-only-banner" role="status">View only\./, page);
        assert.equal(res.headers['cache-control'], 'no-store');
      }
      assert.doesNotMatch((await sendAs(server, 'GET', '/', undefined, operator)).data, /view-only-banner/);
      for (const file of ['/landing.js', '/session.js', '/style.css', '/manifest.json']) {
        assert.equal((await look(cookie, file)).status, 200, file);
      }
    });

    it('answers a page or a file it cannot read, instead of leaving the browser waiting (#4209)', async (t) => {
      const { cookie } = await viewing();
      const broken = path.join(tmpDir, `public-${MARK}`);
      const unreadable = path.join(broken, 'style.css');
      fs.mkdirSync(path.join(broken, 'session.html'), { recursive: true });
      fs.writeFileSync(unreadable, 'body {}');
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (file, ...rest) => {
        if (file === unreadable) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
        return read(file, ...rest);
      });
      const lines = [];
      setConsoleStream({ write: (line) => lines.push(line) });
      _setPublicDir(broken);
      try {
        // A page that is missing, a page that is a folder, a file nobody may read.
        for (const [urlPath, code, file] of [
          ['/', 'ENOENT', 'index.html'], ['/session/alpha', 'EISDIR', 'session.html'], ['/style.css', 'EACCES', 'style.css']
        ]) {
          lines.length = 0;
          const got = await ask0('GET', urlPath, cookie);
          assert.equal(got.status, 500, urlPath);
          assert.match(got.body, /could not read one of its files/, urlPath);
          assert.doesNotMatch(got.body, new RegExp(`${MARK}|${code}`), 'where the file is stays in the log');
          assert.deepEqual(got.headers, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          const logged = lines.filter((line) => line.includes(code));
          assert.equal(logged.length, 1, `${urlPath}: ${lines.join('')}`);
          assert.match(logged[0], /\[ERROR\]/);
          assert.ok(logged[0].includes(` code=${code} file=${file} `), `the log names the file (#4228): ${logged[0]}`);
          assert.doesNotMatch(logged[0], /alpha/, 'and not the address');
        }
        assert.equal((await ask0('GET', '/landing.js', cookie)).status, 403, 'a file that is not there is refused, as before');
      } finally {
        _setPublicDir(null);
        setConsoleStream(null);
      }
      assert.equal((await ask0('GET', '/', cookie)).status, 200, 'and the page is back when its file is');
    });

    it('answers a HEAD without a body', async () => {
      const { cookie } = await viewing();
      const res = await look(cookie, '/api/version', { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.equal(res.data, '');
    });

    it('answers 404 for a project that does not exist', async () => {
      const { cookie } = await viewing();
      for (const urlPath of ['/api/projects/nobody', '/api/sessions/nobody/status']) {
        assert.equal((await look(cookie, urlPath)).status, 404, urlPath);
      }
    });
  });

  describe('what it is told', () => {
    let cookie; let remote; let connection;

    /** Every allowed read, for a project with a pane, one on another machine, and one with neither. */
    const READS = view.API_ROUTES.flatMap((pattern) => (
      /:/.test(pattern) ? ['alpha', 'beta', 'remote'].map((name) => pattern.replace(/:[^/]+/, name)) : [pattern]
    ));

    beforeEach(async () => {
      connection = connection || store.openclawConnections.create({
        name: `connection-${MARK}`, host: '192.0.2.20', sshUser: `user-${MARK}`, sshKeyPath: `/keys/${MARK}`, gatewayToken: `token-${MARK}`
      });
      remote = remote || store.projects.create({ name: 'remote', path: path.join(tmpDir, 'remote'), engine: `openclaw:${connection.id}` });
      if (!store.sessions.getActive(remote.id)) {
        store.sessions.start({ projectId: remote.id, engineId: `openclaw:${connection.id}`, sessionMode: 'webui', primePrompt: MARK });
      }
      store.config.save({ ...store.config.load(), projectsDir: `/projects/${MARK}`, quickCommands: [{ label: MARK, command: MARK }] });
      // A session whose pane shows an error, and whose launch is held up.
      store.getDb().prepare('UPDATE sessions SET tmux_session = ?, prime_prompt = ? WHERE id = ?').run(`pane-${MARK}`, MARK, asAlpha.sessionId);
      store.sessions.setLaunchBlocker(asAlpha.sessionId, { code: 'startup-dialog', label: MARK, meaning: MARK });
      engineErrors.observe({ id: asAlpha.sessionId },
        [`{"type":"error","status":429,"error":{"type":"rate_limit","message":"${MARK}"}}`],
        { id: 'codex', errorPatterns: [{ regex: '\\{"type":"error"', parser: 'codex-json' }] });
      ({ cookie } = await viewing());
    });

    afterEach(() => engineErrors.forget(asAlpha.sessionId));

    it('holds the markers this test looks for', () => {
      assert.equal(engineErrors.get(asAlpha.sessionId).message, MARK);
      assert.equal(store.sessions.get(asAlpha.sessionId).launchBlocker.label, MARK);
      assert.equal(store.openclawConnections.get(connection.id).gatewayToken, `token-${MARK}`);
      assert.ok(store.projects.getByName('alpha').path.includes(MARK));
    });

    it('never holds a path, an account name, a token, or a text somebody wrote', async () => {
      const secrets = [MARK, tmpDir, os.homedir(), path.join(__dirname, '..'), connection.id, '192.0.2.20', asAlpha.launchId,
        `"${DEFAULT_OPERATOR.username}"`, machineToken, 'github.com'];
      for (const urlPath of READS) {
        const res = await look(cookie, urlPath);
        assert.equal(res.status, 200, `${urlPath}: ${JSON.stringify(res.data)}`);
        const text = JSON.stringify({ body: res.data, headers: { ...res.headers, date: null } });
        for (const secret of secrets) assert.ok(!text.includes(secret), `${urlPath} holds ${secret}: ${text.slice(0, 2000)}`);
      }
    });

    it('is what a session page needs: running or not, on which engine, in trouble or not', async () => {
      const { data } = await look(cookie, '/api/sessions/alpha/status');
      assert.equal(data.active, true);
      assert.equal(data.engine, 'claude');
      assert.deepEqual(data.lastEngineError, { type: 'rate_limit', status: 429 });
      assert.deepEqual(data.incomplete, ['idle', 'lastOutputAge']);
      const web = (await look(cookie, '/api/sessions/remote/status')).data;
      assert.equal(web.active, true);
      assert.equal(web.engine, 'openclaw');
      assert.equal(web.sessionMode, 'webui');
      assert.ok(!('iframeUrl' in web));
    });

    it('passes on the kind of an engine\'s error only when it is one word', async () => {
      engineErrors.observe({ id: asAlpha.sessionId },
        [`{"type":"error","status":500,"error":{"type":"${MARK} in a sentence","message":"x"}}`],
        { id: 'codex', errorPatterns: [{ regex: '\\{"type":"error"', parser: 'codex-json' }] });
      assert.deepEqual((await look(cookie, '/api/sessions/alpha/status')).data.lastEngineError, { type: null, status: 500 });
    });

    it('says that there is a notice for the operator, and not what it holds', async () => {
      try {
        serverInfo.setLaunchIdentityNotice({ state: 'found', variables: [MARK], removeCommands: [MARK], observedAt: null, message: MARK });
        const { launchIdentityNotice } = (await look(cookie, '/api/server-info')).data;
        assert.equal(launchIdentityNotice.state, 'could-not-check');
        assert.ok(!JSON.stringify(launchIdentityNotice).includes(MARK));
        serverInfo.setLaunchIdentityNotice({ state: 'none', variables: [], removeCommands: [], observedAt: null, message: null });
        assert.equal((await look(cookie, '/api/server-info')).data.launchIdentityNotice.state, 'none');
      } finally {
        serverInfo.setLaunchIdentityNotice(null);
      }
    });

    it('says when tmux did not answer, instead of guessing', async () => {
      tmux.probeSession = () => ({ live: false, answered: false, cause: 'read-timed-out' });
      const status = (await look(cookie, '/api/sessions/alpha/status')).data;
      assert.equal(status.active, null);
      assert.ok(status.incomplete.includes('active'));
      const master = (await look(cookie, '/api/master/status')).data;
      assert.equal(master.exists, null);
      assert.deepEqual(master.incomplete, ['exists']);
    });

    it('is the same whatever the address asks for besides', async () => {
      for (const urlPath of ['/api/engines', '/api/projects', '/api/config']) {
        assert.deepEqual((await look(cookie, `${urlPath}?refresh=1&archived=true&full=1`)).data, (await look(cookie, urlPath)).data, urlPath);
      }
    });

    it('comes from what is already known about the engines', async () => {
      engines.resetDetectionCache();
      const profile = store.engines.get('claude');
      const first = (await look(cookie, '/api/engines?refresh=1')).data;
      assert.equal(first.detectionCertain, false);
      assert.ok(first.engines.length > 0);
      assert.equal(engines.lastKnownAvailability(profile), null, 'nothing was looked for');
      const found = engines.detectEngine(profile).available;
      const then = (await look(cookie, '/api/engines')).data;
      assert.equal(then.engines.find((e) => e.id === 'claude').available, found);
    });

    it('leaves nothing changed, with a pane that runs or is gone, a held-up launch and the command line\'s headers', async () => {
      const db = store.getDb();
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name);
      const snapshot = () => Object.fromEntries(tables.map((name) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())]));
      const config = () => fs.readFileSync(path.join(tmpDir, 'store', 'config.json'), 'utf8');
      const before = snapshot();
      const configBefore = config();
      for (const live of [true, false]) {
        tmux.probeSession = () => ({ live, answered: true, cause: null });
        for (const urlPath of [...READS, '/', '/session/alpha', '/session.js']) {
          const res = await look(cookie, `${urlPath}?refresh=1`, {
            headers: { ...asAlpha.headers, 'x-tangleclaw-cli': '1', 'x-tangleclaw-verb': 'whoami' }
          });
          assert.equal(res.status, 200, urlPath);
        }
      }
      const then = snapshot();
      for (const name of tables) assert.equal(then[name], before[name], `${name} changed`);
      assert.equal(config(), configBefore);
      assert.equal(store.sessions.get(asAlpha.sessionId).status, 'active');
    });
  });
});
