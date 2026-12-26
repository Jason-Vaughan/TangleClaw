'use strict';

/*
 * The outer edge of every request (#4228): an address or a page that cannot be
 * read is answered at once, before any login check, and without saying why.
 * Driven over raw sockets, because an HTTP client would repair or refuse these
 * addresses itself. A request that gets no answer runs into the time limit of the
 * block it stands in.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setConsoleStream } = require('../lib/logger');
const store = require('../lib/store');
const authGate = require('../lib/auth-gate');
const authSession = require('../lib/auth-session');
const ptyActivity = require('../lib/pty-activity');
const boundary = require('../lib/request-boundary');
const { createServer, route } = require('../server');

require('./_tmux-guard').installTmuxGuard();

/** Text that must never turn up in an answer or in the log. */
const MARK = 'zq7-only-in-the-request';

/** How long the whole block over the wire may take. A request without an answer would never end. */
const WIRE_LIMIT_MS = 30000;

/** An answer too long to leave in one go: cutting its connection right after `end` would lose the rest. */
const WHOLE_BYTES = 16 * 1024 * 1024;

/**
 * A stand-in for a request: all that reading an address looks at.
 * @param {string} url
 * @param {string} [host]
 * @returns {object}
 */
function asked(url, host = 'localhost:3102') {
  return { url, headers: { host } };
}

describe('reading the address of a request', () => {
  /**
   * The part that could not be read, or null when all of it could.
   * @param {string} url
   * @param {string} [host]
   * @returns {string|null}
   */
  function unreadable(url, host) {
    try {
      boundary.readTarget(asked(url, host));
      return null;
    } catch (err) {
      assert.ok(err instanceof boundary.UnreadableTargetError, err.stack);
      return err.part;
    }
  }

  it('names the part that cannot be read', () => {
    for (const [url, part] of [
      ['//', 'address'], ['//x/y', 'address'], ['/\\x/y', 'address'], ['/\t/x/y', 'address'], ['/.//x', 'address'],
      ['//localhost:3102/x', 'address'], ['http://', 'address'], ['http://h//a', 'address'],
      ['/a%zz', 'path'], ['/%E9', 'path'], ['/api/x/%', 'path'], ['/openclaw/%zz/a', 'path'],
      ['/openclaw-direct/%zz', 'path'], ['/a?x=%zz', 'query'], ['/a?100%', 'query']
    ]) assert.equal(unreadable(url), part, url);
    for (const host of ['a b', '[::1', 'h:99999', '%zz']) assert.equal(unreadable('/a', host), 'host', host);
  });

  it('reads what is only unusual', () => {
    for (const url of ['/', '/a%20b?x=%C3%A9', '/api%2Fhealth', '/x/../login', '/a//b', '*', 'http://h/a', '/a#%zz']) {
      assert.equal(unreadable(url), null, url);
    }
    assert.equal(boundary.readTarget({ url: '/a?b=c', headers: {} }).pathname, '/a', 'without a Host');
  });

  it('leaves to a proxied program what only that program reads', () => {
    for (const url of ['/terminal/%zz?a=%', '/terminal?a=%', '/openclaw/p/%zz?a=100%', '/openclaw-direct/c/%zz?a=100%']) {
      assert.equal(unreadable(url), null, url);
    }
    for (const url of ['/terminals/%zz', '/openclaw-view/%zz', '/openclaw/?a=%']) assert.notEqual(unreadable(url), null, url);
  });
});

describe('what the log says about a failure', () => {
  it('gives a code and a place, never the message', () => {
    const err = new TypeError(`${MARK}\n    at spoofed (${path.join(__dirname, '..')}/${MARK}.js:1:1)`);
    const facts = boundary.describeFailure(err);
    assert.equal(facts.code, 'TypeError');
    assert.match(facts.place, /^test\/request-boundary\.test\.js:\d+$/);
    assert.doesNotMatch(JSON.stringify(facts), new RegExp(MARK));
  });

  it('names the file below public/ instead of a place', () => {
    const err = Object.assign(new Error('x'), { code: 'EACCES', publicFile: 'style.css' });
    assert.deepEqual(boundary.describeFailure(err), { code: 'EACCES', file: 'style.css' });
  });

  it('copes with anything that can be thrown', () => {
    for (const thrown of [undefined, null, 'text', 7, {}, { code: `${MARK} x`, message: 'm', stack: 'other' }]) {
      assert.deepEqual(boundary.describeFailure(thrown), { code: 'unknown' });
    }
  });

  it('writes one line per kind and minute, with the count since the last one', () => {
    const lines = [];
    let clock = 0;
    const record = boundary.createFailureLog({ warn: (m, f) => lines.push([m, f]) }, () => clock);
    for (let i = 0; i < 5; i += 1) record('warn', 'refused', { part: 'path' });
    record('warn', 'refused', { part: 'host' });
    assert.deepEqual(lines, [['refused', { part: 'path', count: 1 }], ['refused', { part: 'host', count: 1 }]]);
    clock = boundary.LOG_WINDOW_MS - 1;
    record('warn', 'refused', { part: 'path' });
    assert.equal(lines.length, 2, 'still within the minute');
    clock = boundary.LOG_WINDOW_MS;
    record('warn', 'refused', { part: 'path' });
    assert.deepEqual(lines[2], ['refused', { part: 'path', count: 6 }]);
  });

  it('puts the kinds beyond its limit on one line', () => {
    const lines = [];
    const record = boundary.createFailureLog({ error: (m, f) => lines.push(f) }, () => 0);
    for (let i = 0; i < boundary.MAX_LOG_KINDS + 20; i += 1) record('error', 'failed', { place: `x.js:${i}` });
    assert.equal(lines.length, boundary.MAX_LOG_KINDS + 1);
  });
});

describe('a request that cannot be served, over the wire (#4228)', { timeout: WIRE_LIMIT_MS }, () => {
  let tmpDir;
  let prevBase;
  let server;
  let port;
  const lines = [];
  const accepted = [];
  let minute = Date.now();
  const rejections = [];
  const onRejection = (reason) => rejections.push(String(reason && reason.stack));

  before(async () => {
    prevBase = store._getBasePath();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-request-boundary-'));
    store.close();
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    setConsoleStream({ write: (line) => lines.push(line) });
    process.on('unhandledRejection', onRejection);
    process.on('uncaughtException', onRejection);

    route('GET', '/api/boundary-test/half', async (_req, res) => {
      res.writeHead(200, { 'Content-Length': 100 });
      await new Promise((resolve) => { res.write('half', resolve); });
      throw new Error(MARK);
    });
    route('GET', '/api/boundary-test/whole', (_req, res) => {
      res.writeHead(200, { 'Content-Length': WHOLE_BYTES });
      res.end(Buffer.alloc(WHOLE_BYTES, 'w'));
      throw new Error(MARK);
    });
    route('GET', '/ssot/boundary-test/fails/here', async (_req, res) => {
      res.setHeader('Set-Cookie', 'left=over');
      res.setHeader('Content-Length', '9999');
      throw new Error(MARK);
    });

    server = createServer();
    server.on('connection', (socket) => accepted.push(socket));
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    port = server.address().port;
  });

  after(async () => {
    // Upgraded sockets are no longer the server's to close, and one that a
    // failed test left open would keep this file from ending.
    for (const socket of accepted) socket.destroy();
    await new Promise((resolve) => { server.close(resolve); });
    setConsoleStream(null);
    process.removeListener('unhandledRejection', onRejection);
    process.removeListener('uncaughtException', onRejection);
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => setLogin(false));

  afterEach(() => {
    assert.deepEqual(rejections.splice(0), [], 'no failure may leave the handler');
  });

  /**
   * Turn TangleClaw's own login on, with an account, or off.
   * @param {boolean} on
   * @returns {void}
   */
  function setLogin(on) {
    if (on && store.users.list().length === 0) store.users.create('rosie', 'correct-horse-battery');
    const cfg = store.config.load();
    cfg.authEnabled = on;
    store.config.save(cfg);
  }

  /**
   * One request as raw text, marked as a browser marks it.
   * @param {string} target - Written into the request line as it is
   * @param {object} [opts]
   * @param {string} [opts.method]
   * @param {string} [opts.host]
   * @param {Object<string,string|null>} [opts.headers] - `null` leaves one out
   * @param {string} [opts.body]
   * @returns {string}
   */
  function requestText(target, { method = 'GET', host = 'localhost:3102', headers = {}, body = '' } = {}) {
    const all = { Host: host, 'Sec-Fetch-Site': 'same-origin', ...headers };
    if (body) Object.assign(all, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    const headerLines = Object.entries(all).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}\r\n`);
    return `${method} ${target} HTTP/1.1\r\n${headerLines.join('')}\r\n${body}`;
  }

  /**
   * Send raw text and collect what comes back until the server closes.
   * @param {string} text
   * @returns {Promise<string>}
   */
  function untilClosed(text) {
    return new Promise((resolve) => {
      const chunks = [];
      const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('error', () => {});
      socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
    });
  }

  /**
   * Ask for something on a connection that is to stay open, then for an
   * ordinary file on the same connection.
   * @param {string} target
   * @returns {Promise<string[]>} Every answer that came before it closed
   */
  async function askTwice(target) {
    const raw = await untilClosed(requestText(target, { headers: { Connection: 'keep-alive' } })
      + requestText('/manifest.json', { headers: { Connection: 'close' } }));
    return raw.split(/(?=HTTP\/1\.1 \d{3} )/);
  }

  /**
   * One request and its parsed answer. Asks the server to close afterwards.
   * @param {string} target
   * @param {object} [opts] - As for `requestText`
   * @returns {Promise<{status: number, head: string, body: string}>}
   */
  async function ask(target, opts = {}) {
    const raw = await untilClosed(requestText(target, { ...opts, headers: { Connection: 'close', ...opts.headers } }));
    const at = raw.indexOf('\r\n\r\n');
    return { status: Number(raw.split(' ')[1]), head: raw.slice(0, at), body: raw.slice(at + 4) };
  }

  /**
   * Stop the clock in a minute no other test has used, and empty the log. The
   * server keeps one record of what it logged, so a test that counts lines
   * would otherwise find some of its own held back.
   * @param {import('node:test').TestContext} t
   * @returns {{next: () => void}} Moves the clock on by one minute
   */
  function freshMinute(t) {
    minute += 2 * boundary.LOG_WINDOW_MS;
    lines.length = 0;
    t.mock.method(Date, 'now', () => minute);
    return { next: () => { minute += boundary.LOG_WINDOW_MS; } };
  }

  /**
   * The log lines that say something. Each is checked not to hold the address
   * or the text of the error.
   * @param {string} said
   * @returns {string[]} What follows it on each line
   */
  function logged(said) {
    const own = lines.filter((line) => line.includes(said));
    for (const line of own) assert.doesNotMatch(line, new RegExp(MARK));
    return own.map((line) => line.slice(line.indexOf(said) + said.length).trim());
  }

  /** Every address here cannot be read, whoever asks and whatever it names. */
  const UNREADABLE = [
    ['//', {}], [`//${MARK}/api/health`, {}], [`/\\${MARK}/`, {}], ['http://', {}],
    ['/', { host: `${MARK} b` }], ['/api/health', { host: `[${MARK}` }],
    [`/api/${MARK}/%zz`, {}], ['/api/projects/%zz', {}], [`/ssot/${MARK}/%zz`, {}], ['/ssot/boundary-test/%zz', {}],
    [`/openclaw/%zz${MARK}/x`, {}], [`/openclaw-direct/%zz${MARK}/x`, {}],
    [`/api/health?${MARK}=%zz`, {}], [`/?${MARK}=%zz`, {}], [`/${MARK}%zz`, {}]
  ];

  for (const login of [false, true]) {
    describe(login ? 'with login on, signed out' : 'without login', () => {
      beforeEach(() => setLogin(login));

      for (const [target, opts] of UNREADABLE) {
        it(`answers ${target.replace(MARK, 'x')}${opts.host ? ' under a bad Host' : ''} with 400`, async () => {
          const got = await ask(target, opts);
          assert.equal(got.status, 400);
          assert.doesNotMatch(got.head + got.body, new RegExp(MARK));
          assert.doesNotMatch(got.head, /set-cookie/i);
          if (target === 'http://') return; // Node's own parser may refuse this one first
          assert.match(got.body, /This address cannot be read\./);
          for (const header of [/^Connection: close$/m, /^Cache-Control: no-store$/m, /^X-Content-Type-Options: nosniff$/m]) {
            assert.match(got.head.replace(/\r/g, ''), header);
          }
        });
      }

      it('answers JSON to an API call and plain text to a page', async () => {
        const api = await ask('/api/health?a=%zz');
        assert.match(api.head, /Content-Type: application\/json/);
        assert.deepEqual(JSON.parse(api.body), { error: 'This address cannot be read.', code: 'BAD_REQUEST' });
        assert.match((await ask('/a%zz')).head, /Content-Type: text\/plain/);
      });

      it('then serves an ordinary request', async () => {
        await ask('//');
        assert.equal((await ask('/manifest.json')).status, 200);
        assert.equal((await ask('/')).status, login ? 401 : 200);
      });
    });
  }

  it('refuses before anybody is let in, and does nothing', async () => {
    setLogin(true);
    // Not marked as a browser: that check would ask Tailscale for this host's
    // names, and a test of this tier starts no other program.
    const signIn = {
      method: 'POST', headers: { 'Sec-Fetch-Site': null },
      body: JSON.stringify({ username: 'rosie', password: 'correct-horse-battery' })
    };
    const count = () => store.getDb().prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n;
    const before = count();
    const refused = await ask('/api/auth/login?a=%zz', signIn);
    assert.equal(refused.status, 400);
    assert.doesNotMatch(refused.head, /set-cookie/i);
    assert.equal(count(), before, 'nobody was signed in');
    const taken = await ask('/api/auth/login', signIn);
    assert.equal(taken.status, 200, 'the same request with a readable address signs in');
    assert.equal(count(), before + 1);
  });

  it('refuses ahead of every check that a readable address meets', async () => {
    const crossSite = { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } };
    const viewOnly = { headers: { Cookie: `tc_view=${'a'.repeat(64)}` } };
    assert.equal((await ask('/api/health', crossSite)).status, 403);
    assert.equal((await ask('/api/health?a=%zz', crossSite)).status, 400);
    assert.notEqual((await ask('/api/health', viewOnly)).status, 200);
    assert.equal((await ask('/api/health?a=%zz', viewOnly)).status, 400);
  });

  it('closes a connection that was to be kept open, after the 400', async () => {
    const refused = await askTwice('//');
    assert.equal(refused.length, 1, 'nothing more is served on it');
    assert.match(refused[0], /^HTTP\/1\.1 400 /);
    assert.equal((await askTwice('/manifest.json')).length, 2, 'an ordinary answer keeps it open');
  });

  it('answers a page and a file it cannot read, and names the file only in the log', async (t) => {
    const read = fs.readFileSync;
    const denied = new Set(['index.html', 'session.html', 'style.css']);
    t.mock.method(fs, 'readFileSync', (file, ...rest) => {
      if (denied.has(path.basename(String(file)))) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
      }
      return read(file, ...rest);
    });
    freshMinute(t);
    for (const [target, file] of [['/', 'index.html'], ['/session/alpha', 'session.html'], ['/style.css', 'style.css']]) {
      lines.length = 0;
      const got = await ask(target);
      assert.equal(got.status, 500, target);
      assert.match(got.head, /Content-Type: text\/plain/);
      assert.match(got.body, /^This page cannot be shown/);
      assert.doesNotMatch(got.body, /EACCES|public|\.css|\.html/, target);
      assert.deepEqual(logged('A request failed and was answered with an error'), [`code=EACCES file=${file} count=1`]);
      assert.equal(lines.filter((line) => line.includes('[ERROR]')).length, 1, lines.join(''));
    }
    setLogin(true);
    assert.equal((await ask('/style.css')).status, 401, 'who is not signed in is still asked to sign in first');
    setLogin(false);
    assert.equal((await ask('/not-there.css')).status, 404, 'a missing file is no fault');
    t.mock.restoreAll();
    assert.equal((await ask('/')).status, 200, 'and the page is back when its file is');
  });

  it('gives any other failure a clean 500', async (t) => {
    freshMinute(t);
    const got = await ask('/ssot/boundary-test/fails/here');
    assert.equal(got.status, 500);
    assert.doesNotMatch(got.head, /left=over|9999/, 'nothing of the unfinished answer travels with it');
    assert.doesNotMatch(got.head + got.body, new RegExp(MARK));
    const [line, ...more] = logged('A request failed and was answered with an error');
    assert.match(line, /^code=Error place=test\/request-boundary\.test\.js:\d+ count=1$/, 'the log says where');
    assert.deepEqual(more, []);
    const head = await ask('/ssot/boundary-test/fails/here', { method: 'HEAD' });
    assert.equal(head.status, 500);
    assert.equal(head.body, '');
  });

  it('cuts an answer that broke off, and leaves a finished one alone', async (t) => {
    const clock = freshMinute(t);
    const half = await askTwice('/api/boundary-test/half');
    assert.equal(half.length, 1, 'nothing more is served on its connection');
    assert.match(half[0], /half$/);
    assert.equal(logged('A request failed and was answered with an error').length, 1);
    clock.next();
    const whole = await ask('/api/boundary-test/whole');
    assert.equal(whole.status, 200);
    assert.equal(whole.body.length, WHOLE_BYTES);
    assert.equal(logged('A request failed and was answered with an error').length, 2, 'and is logged all the same');
  });

  it('cuts a question page that broke off after its first line', async (t) => {
    t.mock.method(http.ServerResponse.prototype, 'end', () => { throw new Error(MARK); }, { times: 1 });
    assert.equal(await untilClosed(requestText('/qa/ABCDEF')), '');
    assert.match((await ask('/qa/ABCDEF')).head, /Content-Type: text\/html/, 'the page itself is served');
  });

  it('writes one line a minute for each part that cannot be read, and never the address', async (t) => {
    const clock = freshMinute(t);
    const said = 'Refused a request whose address cannot be read';
    for (let i = 0; i < 3; i += 1) for (const [target, opts] of UNREADABLE) await ask(target, opts);
    // The first line of a kind also counts what earlier tests had refused.
    assert.deepEqual(logged(said).map((facts) => facts.replace(/ count=\d+$/, '')).sort(),
      ['part=address', 'part=host', 'part=path', 'part=query']);
    assert.equal(lines.length, 4, 'and nothing else about them');
    assert.doesNotMatch(lines.join(''), new RegExp(MARK));
    clock.next();
    await ask('/?a=%zz');
    const queries = 3 * UNREADABLE.filter(([target]) => target.includes('?')).length;
    assert.equal(logged(said)[4], `part=query count=${queries}`, 'all since the line before, this one included');
  });

  describe('a WebSocket upgrade', () => {
    let upstream;
    let upstreamSockets;
    let seen;

    beforeEach(async () => {
      upstreamSockets = [];
      seen = [];
      upstream = http.createServer((req, res) => { seen.push(req.url); res.end('from the program behind'); });
      upstream.on('connection', (socket) => upstreamSockets.push(socket));
      await new Promise((resolve) => { upstream.listen(0, '127.0.0.1', resolve); });
      const cfg = store.config.load();
      cfg.ttydPort = upstream.address().port;
      store.config.save(cfg);
    });

    afterEach(async () => {
      upstream.closeAllConnections();
      await new Promise((resolve) => { upstream.close(resolve); });
    });

    /**
     * An upgrade request as raw text.
     * @param {string} target
     * @param {string} [host]
     * @returns {string}
     */
    function upgradeText(target, host) {
      return requestText(target, { host, headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
    }

    it('closes without an answer when its address cannot be read', async (t) => {
      freshMinute(t);
      for (const [target, host] of [
        ['//', undefined], [`//${MARK}/terminal/ws`, undefined], ['/terminal/ws', 'a b'],
        ['/openclaw/%zz/ws', undefined], ['/openclaw-direct/%zz/ws', undefined], ['/a?b=%zz', undefined]
      ]) assert.equal(await untilClosed(upgradeText(target, host)), '', target);
      assert.equal(upstreamSockets.length, 0);
      assert.deepEqual(logged('Closed a WebSocket upgrade whose address cannot be read').sort(),
        ['address', 'host', 'path', 'query'].map((part) => `part=${part} count=1`));
      assert.equal(lines.length, 4, 'and nothing else about them');
    });

    it('closes when a check fails', async (t) => {
      freshMinute(t);
      t.mock.method(authGate, 'evaluateUpgrade', () => { throw new Error(MARK); });
      for (let i = 0; i < 3; i += 1) assert.equal(await untilClosed(upgradeText('/terminal/ws')), '');
      assert.equal(upstreamSockets.length, 0);
      const [line, ...more] = logged('A WebSocket upgrade failed and was closed');
      assert.match(line, /^code=Error place=test\/request-boundary\.test\.js:\d+ count=1$/);
      assert.deepEqual(more, [], 'one line for all three');
    });

    it('closes both ends when it fails after the connection was opened', async (t) => {
      freshMinute(t);
      let toTerminal;
      let fails;
      t.mock.method(ptyActivity, 'trackTerminalConnection', (_client, proxied) => {
        toTerminal = proxied;
        if (fails === 'at once') throw new Error(MARK);
      });
      const later = t.mock.method(authSession, 'stripOwnCookiesFromHeaders', () => { throw new Error(MARK); });
      for (fails of ['at once', 'once connected']) {
        assert.equal(await untilClosed(upgradeText('/terminal/ws')), '', fails);
        if (!toTerminal.destroyed) await new Promise((resolve) => { toTerminal.once('close', resolve); });
      }
      assert.equal(later.mock.callCount(), 1, 'the second one got as far as the terminal');
      assert.equal(logged('A WebSocket upgrade failed and was closed').length, 2, 'one for each place');
    });

    it('closes both ends in the same way on the two OpenClaw addresses', async (t) => {
      const conn = store.openclawConnections.create({
        name: 'boundary-test', host: 'gw.example', sshUser: 'u', sshKeyPath: '/k', localPort: upstream.address().port
      });
      store.projects.create({ name: 'boundary-claw', path: path.join(tmpDir, 'boundary-claw'), engine: `openclaw:${conn.id}` });
      const clock = freshMinute(t);
      const later = t.mock.method(authSession, 'stripOwnCookiesFromHeaders', () => { throw new Error(MARK); });
      for (const [at, target] of [`/openclaw-direct/${conn.id}/ws`, '/openclaw/boundary-claw/ws'].entries()) {
        const farEndClosed = new Promise((resolve) => {
          upstream.once('connection', (socket) => socket.once('close', resolve));
        });
        assert.equal(await untilClosed(upgradeText(target)), '', target);
        await farEndClosed;
        assert.equal(later.mock.callCount(), at + 1, 'it got as far as the gateway');
        assert.equal(logged('A WebSocket upgrade failed and was closed').length, at + 1, target);
        clock.next();
      }
    });

    it('passes on unread what belongs to the program behind a proxy', async () => {
      const got = await ask('/terminal/a%zz?b=100%');
      assert.equal(got.status, 200);
      assert.deepEqual(seen, ['/a%zz?b=100%']);
    });
  });

  describe('an answer from a program behind a proxy that breaks off (#4248)', () => {
    /** The three proxied addresses, what each logs, and what each says while it still can. */
    const PROXIED = [
      { name: 'the terminal', cut: 'ttyd answer cut off', failed: 'ttyd proxy error', text: 'Terminal service unavailable' },
      { name: 'OpenClaw directly', cut: 'OpenClaw gateway answer cut off', failed: 'OpenClaw direct proxy error', text: 'OpenClaw service unavailable' },
      { name: 'OpenClaw by project', cut: 'OpenClaw gateway answer cut off', failed: 'OpenClaw proxy error', text: 'OpenClaw service unavailable' }
    ];
    const PAGE = 'Content-Type: text/html\r\n';
    let behind;
    let answer;
    let far;

    before(async () => {
      behind = net.createServer((socket) => {
        far.push(socket);
        socket.on('error', () => {});
        socket.once('data', () => answer(socket));
      });
      far = [];
      await new Promise((resolve) => { behind.listen(0, '127.0.0.1', resolve); });
      const cfg = store.config.load();
      cfg.ttydPort = behind.address().port;
      store.config.save(cfg);
      const conn = store.openclawConnections.create({
        name: 'cut-off-test', host: 'gw.example', sshUser: 'u', sshKeyPath: '/k', localPort: behind.address().port
      });
      store.projects.create({ name: 'cut-off-claw', path: path.join(tmpDir, 'cut-off-claw'), engine: `openclaw:${conn.id}` });
      for (const [at, address] of ['/terminal/x', `/openclaw-direct/${conn.id}/x`, '/openclaw/cut-off-claw/x'].entries()) PROXIED[at].address = address;
    });

    beforeEach(() => { lines.length = 0; far = []; });

    after(async () => {
      for (const socket of far) socket.destroy();
      await new Promise((resolve) => { behind.close(resolve); });
    });

    it('ends the answer to the browser and says so once', async () => {
      for (const { name, address, cut } of PROXIED) {
        lines.length = 0;
        answer = (socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/css\r\nContent-Length: 99\r\n\r\nhalf');
        const got = await ask(address);
        assert.equal(got.status, 200, name);
        assert.equal(got.body, 'half', name);
        assert.equal(logged(cut).length, 1, name);
        assert.equal(lines.filter((line) => /WARN|ERROR/.test(line)).length, 1, `${name}: ${lines}`);
      }
    });

    it('answers 502 when there is no answer, or none that can be sent on', async () => {
      for (const { name, address, cut, failed, text } of PROXIED) {
        lines.length = 0;
        answer = (socket) => socket.end();
        let got = await ask(address);
        assert.equal(got.status, 502, name);
        assert.deepEqual(JSON.parse(got.body), { error: text, code: 'BAD_GATEWAY' }, name);
        assert.equal(logged(failed).length, 1, name);
        answer = (socket) => socket.end('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n');
        got = await ask(address);
        assert.equal(got.status, 502, name);
        assert.equal(JSON.parse(got.body).code, 'BAD_GATEWAY', name);
        assert.equal(logged(cut).length, 1, name);
      }
    });

    it('ends an OpenClaw page that is too large to rewrite in the same way', async () => {
      const part = Buffer.alloc(3 * 1024 * 1024, 'p');
      for (const { name, address } of PROXIED.slice(1)) {
        lines.length = 0;
        answer = (socket) => { socket.write(`HTTP/1.1 200 OK\r\n${PAGE}Content-Length: ${part.length + 9}\r\n\r\n`); socket.end(part); };
        const got = await ask(address);
        assert.equal(got.status, 200, name);
        assert.ok(got.body.length > 0 && /^p+$/.test(got.body), name);
        const [large, cutOff, ...more] = logged('OpenClaw Control UI page not rewritten');
        assert.match(large, /sent unmodified/, name);
        assert.match(cutOff, /page cut off/, name);
        assert.deepEqual(more, [], name);
      }
    });

    it('lets go of the program behind it when the browser leaves, and blames nobody', async () => {
      const cases = [...PROXIED.map((p) => ({ ...p, type: '' })), ...PROXIED.slice(1).map((p) => ({ ...p, type: PAGE }))];
      for (const { name, address, type } of cases) {
        lines.length = 0;
        const released = new Promise((resolve) => {
          answer = (socket) => {
            socket.once('close', resolve);
            // A page is held back until it is whole, so the browser sees nothing of it.
            socket.write(`HTTP/1.1 200 OK\r\n${type}Content-Length: 99\r\n\r\nhalf`, () => { if (type) browser.destroy(); });
          };
        });
        const browser = net.connect(port, '127.0.0.1', () => browser.write(requestText(address)));
        browser.on('error', () => {});
        browser.once('data', () => browser.destroy());
        await released;
        assert.deepEqual(lines.filter((line) => /WARN|ERROR/.test(line)), [], `${name} ${type}`);
      }
    });
  });
});
