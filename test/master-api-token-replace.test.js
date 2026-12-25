'use strict';

/*
 * Replacing the Project Master's API token (#3978), through the real server on
 * a scratch store.
 *
 * It is the remedy for a token somebody may have seen, so what has to hold is:
 * only the operator can do it; the old token stops working with the answer and
 * does not come back; no token leaves in the answer, the log or a record; and
 * the operator learns that a running Master has to be restarted.
 *
 * Nothing here starts a process. The server's questions to tmux are answered by
 * stubs, which also keeps a Project Master that is really running on this
 * machine out of it.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/store');
const logger = require('../lib/logger');
const tmux = require('../lib/tmux');
const master = require('../lib/master');
const engineModels = require('../lib/engine-models');
const hostInventory = require('../lib/host-inventory');
const masterAuthority = require('../lib/master-authority');
const sharedDocsAccess = require('../lib/shared-docs-access');
const { createServer } = require('../server');
const { operatorHeaders, bindProject, signInOperator } = require('./_shared-docs-callers');

const URL_PATH = '/api/master/api-token/rotate';
const LAUNCH_ID = 'master-launch-3978';

describe('POST /api/master/api-token/rotate (#3978)', () => {
  const { sessionCreatedAt, probeSession, readSessionEnv } = tmux;
  const { checkSelectionAsync } = engineModels;
  const { execSync } = hostInventory._internal;
  const NO_SESSION = { createdAt: null, answered: true, cause: null };
  let home;
  let server;
  let project;
  let sessionStart;

  /**
   * One JSON request on a connection of its own: a kept-alive one can be closed
   * by the server while a busy host holds the test up.
   */
  const send = (method, urlPath, body, headers) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const req = http.request({
      hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, agent: false,
      headers: {
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, raw, data: raw ? JSON.parse(raw) : null });
      });
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : payload);
  });

  const configFile = () => fs.readFileSync(store.config.file(), 'utf8');
  const storedToken = () => store.config.load().master.apiToken;

  /** The dashboard of an install with no login: same origin, with the page token it was issued. */
  async function dashboard() {
    const headers = operatorHeaders(server);
    const me = await send('GET', '/api/auth/me', undefined, headers);
    return { ...headers, 'x-tc-open-token': me.data.openInstallToken };
  }

  /** The Project Master's own request headers, with the given token. */
  const asMaster = (token) => ({
    'x-tangleclaw-role': 'master',
    'x-tangleclaw-launch-id': LAUNCH_ID,
    [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(store.config.load().master.lifecycleGeneration),
    Authorization: `Bearer ${token}`
  });

  /** What a real route that asks for the Master's token answers to this one. */
  let groups = 0;
  const useToken = (token) => {
    groups += 1;
    return send('POST', '/api/groups', { name: `group-${groups}` }, asMaster(token));
  };

  before(async () => {
    logger.setConsoleStream({ write: () => true });
    hostInventory._internal.execSync = () => { throw new Error('no overlay network here'); };
    tmux.probeSession = () => ({ live: false, answered: true, cause: null });
    tmux.sessionCreatedAt = () => sessionStart;
    // The launch id a running Master is recognised by; no other session has one.
    tmux.readSessionEnv = (name) => ({
      value: name === master.MASTER_TMUX_SESSION ? LAUNCH_ID : null, answered: true, cause: null
    });
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-token-'));
    store._setBasePath(home);
    store.init();
    const dir = path.join(home, 'alpha');
    fs.mkdirSync(dir);
    project = store.projects.create({ name: 'alpha', path: dir, engine: 'claude' });
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
    Object.assign(tmux, { sessionCreatedAt, probeSession, readSessionEnv });
    hostInventory._internal.execSync = execSync;
    logger.setConsoleStream(null);
  });

  beforeEach(() => {
    sessionStart = NO_SESSION;
    // A Master the operator gave write access and the right to create groups, so
    // that its token opens a real route.
    const config = store.config.load();
    config.master = {};
    masterAuthority.applyOperatorAuthorityChange(config, { accessLevel: 'write', actor: 'test' });
    masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'test' });
    config.master.apiTokenEnabled = true;
    masterAuthority.ensureApiTokenWhenEnabled(config);
    store.config.save(config);
  });

  afterEach(() => {
    engineModels.checkSelectionAsync = checkSelectionAsync;
    logger.setConsoleStream({ write: () => true });
  });

  /** Send as `headers`, expect a refusal, and hold that nothing at all was changed by it. */
  async function refuses(headers, status, code) {
    const old = storedToken();
    const saved = configFile();
    const res = await send('POST', URL_PATH, {}, headers);
    assert.deepEqual([res.status, res.data.code], [status, code], res.raw);
    assert.equal(configFile(), saved, 'a refused request must not write the config');
    assert.equal((await useToken(old)).status, 201, 'and the token still works');
  }

  describe('who may replace it', () => {
    describe('on an install with no login', () => {
      it('the operator\'s dashboard may', async () => {
        const res = await send('POST', URL_PATH, {}, await dashboard());
        assert.equal(res.status, 200, res.raw);
        assert.equal(res.data.replaced, true);
      });

      it('a local program that says nothing about itself may not', () => refuses({}, 403, 'LAUNCH_BINDING_REQUIRED'));

      it('a page of another site may not', async () => refuses(
        { ...await dashboard(), Origin: 'https://elsewhere.example', 'Sec-Fetch-Site': 'cross-site' }, 403, 'CROSS_SITE_FORBIDDEN'));

      it('the dashboard may not without the token its page was issued', () => refuses(
        operatorHeaders(server), 403, 'OPEN_INSTALL_TOKEN_INVALID'));

      it('a project session may not, and cannot by dressing up as the dashboard', async () => {
        const { headers } = bindProject(project);
        await refuses(headers, 403, 'OPERATOR_ONLY');
        await refuses({ ...await dashboard(), ...headers }, 403, 'OPERATOR_ONLY');
      });

      it('the Project Master may not, with its own valid token, and cannot by dressing up either', async () => {
        const own = asMaster(storedToken());
        await refuses(own, 403, 'OPERATOR_ONLY');
        await refuses({ ...await dashboard(), ...own }, 403, 'OPERATOR_ONLY');
      });
    });

    describe('on an install with a login', () => {
      let operator;

      beforeEach(async () => {
        store.config.save({ ...store.config.load(), authEnabled: true });
        operator = await signInOperator(server);
      });

      afterEach(() => { store.config.save({ ...store.config.load(), authEnabled: false }); });

      it('a signed-in operator may', async () => {
        const res = await send('POST', URL_PATH, {}, operator);
        assert.equal(res.status, 200, res.raw);
      });

      it('a browser that is not signed in may not', () => refuses(operatorHeaders(server), 401, 'UNAUTHENTICATED'));

      it('a signed-in browser may not without its anti-forgery token', async () => {
        const { Cookie } = operator;
        await refuses({ ...operatorHeaders(server), Cookie }, 403, 'CSRF_TOKEN_INVALID');
      });

      it('neither may a local program, a project session or the Project Master', async () => {
        await refuses({}, 403, 'LAUNCH_BINDING_REQUIRED');
        await refuses(bindProject(project).headers, 403, 'OPERATOR_ONLY');
        await refuses(asMaster(storedToken()), 403, 'OPERATOR_ONLY');
      });
    });
  });

  describe('what becomes of the tokens', () => {
    it('the old one is refused from the answer on, and the new one is accepted', async () => {
      const old = storedToken();
      assert.equal((await useToken(old)).status, 201, 'the old one worked until now');

      assert.equal((await send('POST', URL_PATH, {}, await dashboard())).status, 200);

      const refused = await useToken(old);
      assert.deepEqual([refused.status, refused.data.code], [401, 'INVALID_MASTER_API_TOKEN']);
      assert.equal((await useToken(storedToken())).status, 201);
    });

    it('nothing else about the Project Master changes', async () => {
      const prior = store.config.load();
      await send('POST', URL_PATH, {}, await dashboard());
      const next = store.config.load();
      assert.notEqual(next.master.apiToken, prior.master.apiToken);
      for (const field of ['apiToken', 'apiTokenReplacedAt', 'apiTokenReplacements']) {
        delete prior.master[field];
        delete next.master[field];
      }
      assert.deepEqual(next, prior);
    });

    it('a settings save that was already under way does not bring the old one back', async () => {
      // The save has read the config and is waiting for the engine's models when
      // the token is replaced. It then writes the whole config it read.
      const old = storedToken();
      let entered;
      let release;
      const waiting = new Promise((resolve) => { entered = resolve; });
      const held = new Promise((resolve) => { release = resolve; });
      engineModels.checkSelectionAsync = async () => { entered(); await held; return { ok: true }; };

      const operator = await dashboard();
      const save = send('PATCH', '/api/config', { defaultModel: 'a-model' }, operator);
      await waiting;
      assert.equal((await send('POST', URL_PATH, {}, operator)).status, 200);
      const replacement = storedToken();
      release();
      assert.equal((await save).status, 200);

      assert.equal(store.config.load().defaultModel, 'a-model', 'the save did write');
      assert.equal(storedToken(), replacement);
      assert.equal((await useToken(old)).status, 401, 'and the old token is still refused');
    });

    it('one that is stored but switched off is replaced too, so switching it on does not revive the old one', async () => {
      const old = storedToken();
      const config = store.config.load();
      config.master.apiTokenEnabled = false;
      store.config.save(config);

      assert.equal((await send('POST', URL_PATH, {}, await dashboard())).status, 200);

      const later = store.config.load();
      assert.equal(later.master.apiTokenEnabled, false, 'replacing does not switch it on');
      later.master.apiTokenEnabled = true;
      masterAuthority.ensureApiTokenWhenEnabled(later);
      store.config.save(later);
      assert.equal((await useToken(old)).status, 401);
    });

    it('with none to replace it says so and creates none', async () => {
      const config = store.config.load();
      delete config.master.apiToken;
      config.master.apiTokenEnabled = false;
      store.config.save(config);
      const saved = configFile();

      const res = await send('POST', URL_PATH, {}, await dashboard());

      assert.deepEqual([res.status, res.data.code], [409, 'MASTER_API_TOKEN_NOT_SET'], res.raw);
      assert.equal(configFile(), saved);
    });
  });

  describe('no token leaves', () => {
    it('neither token is in the answer, the log, a record, or what the settings and the status report', async () => {
      const old = storedToken();
      let logged = '';
      logger.setConsoleStream({ write: (chunk) => { logged += chunk; return true; } });
      const operator = await dashboard();

      const res = await send('POST', URL_PATH, {}, operator);

      assert.equal(res.status, 200, res.raw);
      assert.match(logged, /Project Master API token replaced/, 'the replacement is logged');
      const rows = store.getDb().prepare('SELECT * FROM activity_log ORDER BY id').all();
      const row = rows.find((r) => JSON.stringify(r).includes('operator-api-token-replacement'));
      assert.ok(row, 'and recorded');
      const settings = await send('GET', '/api/config', undefined, operator);
      assert.equal(settings.data.master.apiTokenConfigured, true);

      const places = {
        'the answer': res.raw + JSON.stringify(res.headers),
        'the log': logged,
        'the records': JSON.stringify(rows),
        'the settings': settings.raw,
        'the status': JSON.stringify(master.readMasterTokenState(store.config.load()))
      };
      for (const [place, text] of Object.entries(places)) {
        assert.equal(text.includes(old), false, `the old token is in ${place}`);
        assert.equal(text.includes(storedToken()), false, `the new token is in ${place}`);
        assert.equal(text.includes(masterAuthority.TOKEN_PREFIX), false, `part of a token is in ${place}`);
      }
    });

    it('is recorded only after it was saved, so the record never claims what did not happen', async () => {
      const count = () => store.getDb().prepare('SELECT COUNT(*) AS n FROM activity_log').get().n;
      const operator = await dashboard();
      const recorded = count();
      const save = store.config.save;
      store.config.save = () => { throw new Error('disk full'); };
      try {
        assert.equal((await send('POST', URL_PATH, {}, operator)).status, 500);
      } finally {
        store.config.save = save;
      }
      assert.equal(count(), recorded);
    });
  });

  describe('whether the running Master has to be restarted', () => {
    const secondsAgo = (n) => Math.floor(Date.now() / 1000) - n;

    it('the answer says yes, no, or that nobody could tell', async () => {
      const operator = await dashboard();
      const answer = async (start) => {
        sessionStart = start;
        return (await send('POST', URL_PATH, {}, operator)).data.restartNeeded;
      };
      assert.equal(await answer({ createdAt: secondsAgo(3600), answered: true, cause: null }), true, 'one is running');
      assert.equal(await answer(NO_SESSION), false, 'none is running');
      assert.equal(await answer({ createdAt: null, answered: false, cause: 'read-timed-out' }), null, 'tmux did not answer');
    });

    it('later settings saves do not make the server forget it, nor does taking write access away and giving it back', async () => {
      sessionStart = { createdAt: secondsAgo(3600), answered: true, cause: null };
      const operator = await dashboard();
      await send('POST', URL_PATH, {}, operator);
      const { apiToken, apiTokenReplacedAt } = store.config.load().master;
      // The level reaches the Master's own folder too, which is not this file's to test.
      const { applyMasterAccessLevel } = master;
      master.applyMasterAccessLevel = () => ({ applied: false, home });
      let logged = '';
      logger.setConsoleStream({ write: (chunk) => { logged += chunk; return true; } });
      try {
        for (const change of [{ autoStart: true }, { accessLevel: 'read-only' }, { accessLevel: 'write' }]) {
          const res = await send('PATCH', '/api/config', { master: change }, operator);
          assert.equal(res.status, 200, res.raw);
        }
      } finally {
        master.applyMasterAccessLevel = applyMasterAccessLevel;
      }
      assert.equal(storedToken(), apiToken);
      assert.deepEqual(master.readMasterTokenState(store.config.load()),
        { apiTokenReplaceable: true, apiTokenReplacedAt, apiTokenStale: true });
      assert.doesNotMatch(logged, /was not put back/, 'none of them is an old copy, so none may be taken for one');
    });
  });
});
