'use strict';

/*
 * A settings save that waits for an engine check, and another change that lands
 * while it waits, through the real server on a scratch store. Neither may undo
 * the other.
 *
 * The engine check is a stub each test holds open, so the order of events is
 * fixed and nothing here depends on timing.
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
const caddy = require('../lib/caddy');
const master = require('../lib/master');
const engines = require('../lib/engines');
const advisor = require('../lib/advisor');
const engineModels = require('../lib/engine-models');
const configWrite = require('../lib/config-write');
const hostInventory = require('../lib/host-inventory');
const masterAuthority = require('../lib/master-authority');
const { createServer, _setInstallPriorUse } = require('../server');
const { operatorHeaders } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

describe('changes made while a settings save is being checked', () => {
  const real = {
    probeSession: tmux.probeSession, checkSelectionAsync: engineModels.checkSelectionAsync,
    anyEngineInstalled: engines.anyEngineInstalled, resolveDefaultEngine: engines.resolveDefaultEngine,
    acquire: configWrite.acquire,
    maxWait: configWrite.MAX_WAIT_MS, execSync: hostInventory._internal.execSync,
    detectCaddy: caddy.detectCaddy, classifyIngressState: caddy.classifyIngressState,
    home: process.env.TANGLECLAW_HOME
  };
  let home;
  let server;
  let headers;
  let logged;
  let letGo = () => {};

  /** One JSON request on a connection of its own. */
  const send = (method, urlPath, body) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const req = http.request({
      hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : payload);
  });

  const stored = () => store.config.load();
  const levelFile = () => fs.readFileSync(master.masterAccessLevelPath(master.masterHome()), 'utf8').trim();

  /**
   * Hold the next engine check open.
   * @returns {{reached: Promise<void>, finish: () => void}} `reached` settles
   *   when a save is waiting for the check, `finish` lets it go on
   */
  function holdEngineCheck() {
    let reach;
    let finish;
    const reached = new Promise((resolve) => { reach = resolve; });
    const held = new Promise((resolve) => { finish = resolve; });
    engineModels.checkSelectionAsync = async () => { reach(); await held; return { ok: true }; };
    letGo = finish;
    return { reached, finish };
  }

  /** Settles when the next writer asks for the config lock. */
  function nextAcquire() {
    return new Promise((resolve) => {
      configWrite.acquire = (opts) => {
        configWrite.acquire = real.acquire;
        const answer = real.acquire(opts);
        resolve();
        return answer;
      };
    });
  }

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-config-race-'));
    process.env.TANGLECLAW_HOME = home;
    store._setBasePath(home);
    store.init();
    tmux.probeSession = () => ({ live: false, answered: true, cause: null });
    hostInventory._internal.execSync = () => { throw new Error('no overlay network here'); };
    // The configured engine counts as installed, whatever this machine has.
    engines.resolveDefaultEngine = (config) => config.defaultEngine;
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    headers = operatorHeaders(server);
    headers['x-tc-open-token'] = (await send('GET', '/api/auth/me')).data.openInstallToken;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    tmux.probeSession = real.probeSession;
    hostInventory._internal.execSync = real.execSync;
    engines.resolveDefaultEngine = real.resolveDefaultEngine;
    if (real.home === undefined) delete process.env.TANGLECLAW_HOME; else process.env.TANGLECLAW_HOME = real.home;
    fs.rmSync(home, { recursive: true, force: true });
  });

  // Two changes to the `master` settings, so generation 2. The level file reads the same.
  beforeEach(() => {
    logged = '';
    logger.setConsoleStream({ write: (line) => { logged += line; return true; } });
    const config = stored();
    Object.assign(config, { defaultEngine: 'claude', theme: 'dark', master: { engine: 'claude' }, setupComplete: true });
    masterAuthority.applyOperatorAuthorityChange(config, { accessLevel: 'write', actor: 'test' });
    masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'test' });
    store.config.save(config);
    master.refreshMasterIdentity();
    assert.equal(levelFile(), 'write');
  });

  afterEach(() => {
    letGo(); // a test that failed may have left a save waiting, and the server would never close
    logger.setConsoleStream(null);
    engineModels.checkSelectionAsync = real.checkSelectionAsync;
    engines.anyEngineInstalled = real.anyEngineInstalled;
    configWrite.acquire = real.acquire;
    configWrite.MAX_WAIT_MS = real.maxWait;
    caddy.detectCaddy = real.detectCaddy;
    caddy.classifyIngressState = real.classifyIngressState;
  });

  /** Start a test from another level. */
  function startAt(accessLevel) {
    const config = stored();
    masterAuthority.applyOperatorAuthorityChange(config, { accessLevel, actor: 'test' });
    store.config.save(config);
    master.refreshMasterIdentity();
  }

  const levels = () => [stored().master.accessLevel, levelFile()];

  /** The other change is stored, in the config and in the level file, as if nothing had overlapped it. */
  function assertOtherChangeKept() {
    const authority = masterAuthority.getAuthorityState(stored());
    assert.deepEqual(
      [authority.accessLevel, authority.toggleState, authority.generation, authority.fleetProvisioningEnabled, levelFile()],
      ['read-only', 'read-only', 3, false, 'read-only']);
  }

  it('a master setting changed during a settings save is kept, and so is what was saved', async () => {
    const check = holdEngineCheck();
    const save = send('PATCH', '/api/config', { theme: 'light', master: { model: 'some-model' } });
    await check.reached;
    const asked = nextAcquire();
    const other = send('POST', '/api/master/authority', { accessLevel: 'write' });
    await Promise.race([asked, other]);
    check.finish();
    assert.equal((await save).status, 200);
    assert.equal((await other).status, 200);
    assert.deepEqual([stored().master.accessLevel, stored().master.lifecycleGeneration, levelFile()], ['write', 3, 'write']);
    assert.deepEqual([stored().theme, stored().master.model], ['light', 'some-model']);
  });

  it('the other master setting with a route of its own is kept as well', async () => {
    const check = holdEngineCheck();
    const save = send('PATCH', '/api/config', { defaultModel: 'some-model' });
    await check.reached;
    const asked = nextAcquire();
    const other = send('POST', '/api/master/fleet-provisioning', { enabled: true });
    await Promise.race([asked, other]);
    check.finish();
    assert.deepEqual([(await save).status, (await other).status], [200, 200]);
    assert.deepEqual([stored().master.fleetProvisioningEnabled, stored().master.lifecycleGeneration], [true, 3]);
    assert.equal(stored().defaultModel, 'some-model');
  });

  it('a lower level does not wait for a save that hangs, which saves nothing when it resumes', async () => {
    const check = holdEngineCheck();
    const save = send('PATCH', '/api/config', { theme: 'light', master: { model: 'some-model' } });
    await check.reached;
    assert.equal((await send('POST', '/api/master/authority', { accessLevel: 'read-only' })).status, 200);
    assertOtherChangeKept();
    const saved = fs.readFileSync(store.config.file(), 'utf8');
    check.finish();
    const refused = await save;
    assert.deepEqual([refused.status, refused.data.code], [409, 'CONFIG_CHANGED']);
    assert.match(refused.data.error, /nothing was saved/);
    assert.equal(fs.readFileSync(store.config.file(), 'utf8'), saved);
    assertOtherChangeKept();
  });

  it('nor does it wait when it is set by a settings save, as the dashboard does', async () => {
    const check = holdEngineCheck();
    const hung = send('PATCH', '/api/config', { theme: 'light', master: { model: 'some-model' } });
    await check.reached;
    assert.equal((await send('PATCH', '/api/config', { master: { accessLevel: 'read-only' } })).status, 200);
    assertOtherChangeKept();
    check.finish();
    assert.deepEqual([(await hung).status, stored().theme], [409, 'dark']);
    assertOtherChangeKept();
  });

  it('nor does turning the other master setting off', async () => {
    const check = holdEngineCheck();
    const hung = send('PATCH', '/api/config', { defaultModel: 'some-model' });
    await check.reached;
    assert.equal((await send('POST', '/api/master/fleet-provisioning', { enabled: false })).status, 200);
    check.finish();
    assert.equal((await hung).status, 409);
    assert.deepEqual([stored().master.fleetProvisioningEnabled, stored().master.lifecycleGeneration], [false, 3]);
  });

  for (const [how, raise] of [
    ['its own route', () => send('POST', '/api/master/authority', { accessLevel: 'write' })],
    ['a settings save', () => send('PATCH', '/api/config', { master: { accessLevel: 'write' } })],
    ['a settings save that changes more', () => send('PATCH', '/api/config', { peekMode: 'modal', master: { accessLevel: 'write' } })]
  ]) {
    it(`a higher level that waited, set by ${how}, is refused after a lower one went ahead`, async () => {
      startAt('suggest');
      const check = holdEngineCheck();
      const hung = send('PATCH', '/api/config', { defaultModel: 'some-model' });
      await check.reached;
      const asked = nextAcquire();
      const higher = raise();
      await asked;
      assert.equal((await send('POST', '/api/master/authority', { accessLevel: 'read-only' })).status, 200);
      check.finish();
      assert.equal((await hung).status, 409);
      const refused = await higher;
      assert.deepEqual([refused.status, refused.data.code], [409, 'CONFIG_CHANGED']);
      assert.deepEqual(levels(), ['read-only', 'read-only']);
    });
  }

  it('turning the other master setting on, after waiting, is refused when it was turned off meanwhile', async () => {
    startAt('read-only');
    startAt('write');
    assert.equal(stored().master.fleetProvisioningEnabled, false);
    const check = holdEngineCheck();
    const hung = send('PATCH', '/api/config', { defaultModel: 'some-model' });
    await check.reached;
    const asked = nextAcquire();
    const on = send('POST', '/api/master/fleet-provisioning', { enabled: true });
    await asked;
    assert.equal((await send('POST', '/api/master/fleet-provisioning', { enabled: false })).status, 200);
    check.finish();
    assert.deepEqual([(await hung).status, (await on).status, stored().master.fleetProvisioningEnabled], [409, 409, false]);
  });

  for (const [what, start, body] of [
    ['the same level again', 'read-only', { master: { accessLevel: 'read-only' } }],
    ['a lower level with other settings', 'suggest', { peekMode: 'modal', master: { accessLevel: 'read-only', autoStart: true } }]
  ]) {
    it(`${what} takes its turn after an earlier save of a higher one, and holds`, async () => {
      startAt(start);
      const check = holdEngineCheck();
      const earlier = send('PATCH', '/api/config', { master: { accessLevel: 'write', model: 'some-model' } });
      await check.reached;
      const asked = nextAcquire();
      const later = send('PATCH', '/api/config', body);
      await asked;
      check.finish();
      assert.deepEqual([(await earlier).status, (await later).status], [200, 200]);
      assert.deepEqual(levels(), ['read-only', 'read-only']);
      assert.equal(stored().master.model, 'some-model');
    });
  }

  it('which changes to the master settings wait, and which do not', () => {
    const waits = (accessLevel, change) => masterAuthority.configWaitMs({ master: { accessLevel } }, change) !== 0;
    for (const [level, change, expected] of [
      ['write', { accessLevel: 'suggest' }, false], ['write', { accessLevel: 'read-only' }, false],
      ['write', { toggleState: 'read-only' }, false], ['suggest', { accessLevel: 'read-only' }, false],
      ['read-only', { enabled: false }, false],
      ['write', { accessLevel: 'write' }, true], ['read-only', { accessLevel: 'read-only' }, true],
      ['read-only', { accessLevel: 'write' }, true], ['read-only', { toggleState: 'read-write' }, true],
      ['write', { accessLevel: 'nonsense' }, true], ['write', { enabled: true }, true], ['write', {}, true]
    ]) assert.equal(waits(level, change), expected, `${level} ${JSON.stringify(change)}`);
  });

  it('two settings saves that overlap keep what each of them changed, also when one stops waiting', async () => {
    for (const maxWait of [real.maxWait, 1]) {
      configWrite.MAX_WAIT_MS = maxWait;
      store.config.save({ ...stored(), theme: 'dark', peekMode: 'drawer' });
      const check = holdEngineCheck();
      const slow = send('PATCH', '/api/config', { theme: 'light', defaultModel: 'some-model' });
      await check.reached;
      const asked = nextAcquire();
      const quick = send('PATCH', '/api/config', { peekMode: 'modal' });
      await asked;
      if (maxWait === 1) await quick;
      check.finish();
      assert.deepEqual([(await slow).status, (await quick).status], [200, 200]);
      assert.deepEqual([stored().theme, stored().peekMode, stored().defaultModel], ['light', 'modal', 'some-model']);
    }
  });

  it('a setting removed from the file during a save does not come back', async () => {
    store.config.save({ ...stored(), leftOver: 'x' });
    const check = holdEngineCheck();
    const save = send('PATCH', '/api/config', { defaultModel: 'some-model' });
    await check.reached;
    const { leftOver, ...rest } = stored();
    assert.equal(leftOver, 'x');
    store.config.save(rest);
    check.finish();
    assert.equal((await save).status, 200);
    assert.equal('leftOver' in stored(), false);
  });

  it('a save is refused when a setting it names itself was changed by its own route meanwhile', async () => {
    configWrite.MAX_WAIT_MS = 1;
    const check = holdEngineCheck();
    const save = send('PATCH', '/api/config', { master: { accessLevel: 'write', model: 'some-model' } });
    await check.reached;
    await send('POST', '/api/master/authority', { accessLevel: 'read-only' });
    check.finish();
    assert.equal((await save).status, 409);
    assertOtherChangeKept();
  });

  it('store.config.set during a settings save is kept, unless the save names the same setting', async () => {
    const check = holdEngineCheck();
    const save = send('PATCH', '/api/config', { theme: 'light', master: { model: 'some-model' } });
    await check.reached;
    store.config.set('peekMode', 'modal');
    store.config.set('master.autoStart', true);
    store.config.set('master.accessLevel', 'read-only');
    store.config.set('theme', 'high-contrast');
    check.finish();
    const { status, data } = await save;
    assert.equal(status, 200);
    const now = stored();
    assert.deepEqual([now.peekMode, now.master.autoStart, now.master.accessLevel, now.master.model, now.theme],
      ['modal', true, 'read-only', 'some-model', 'light']);
    assert.deepEqual([data.config.peekMode, data.config.theme], ['modal', 'light'], 'the answer is what was saved');
  });

  it('an unrelated save still records that an older install never chose its network binding', async () => {
    const raw = JSON.parse(fs.readFileSync(store.config.file(), 'utf8'));
    delete raw.bindAllInterfaces;
    fs.writeFileSync(store.config.file(), JSON.stringify(raw));
    _setInstallPriorUse(true);
    try {
      assert.equal((await send('PATCH', '/api/config', { theme: 'light' })).status, 200);
      assert.equal(JSON.parse(fs.readFileSync(store.config.file(), 'utf8')).bindAllInterfaces, null);
    } finally {
      _setInstallPriorUse(undefined);
      store.config.set('bindAllInterfaces', false);
    }
  });

  it('a refused save gives the lock back', async () => {
    assert.equal((await send('PATCH', '/api/config', { theme: 'no-such-theme' })).status, 400);
    assert.equal((await send('PATCH', '/api/config', { theme: 'light' })).status, 200);
    assert.equal((await send('POST', '/api/master/authority', { accessLevel: 'nonsense' })).status, 400);
    assert.equal((await send('POST', '/api/master/authority', { accessLevel: 'read-only' })).status, 200);
  });

  it('saving the Advisor\'s settings does not undo a change made while its model was checked', async () => {
    const check = holdEngineCheck();
    const save = advisor.saveAdvisorSettings({ model: 'some-model' });
    await check.reached;
    assert.equal((await send('POST', '/api/master/authority', { accessLevel: 'read-only' })).status, 200);
    check.finish();
    assert.equal((await save).ok, true);
    assertOtherChangeKept();
    assert.equal(stored().advisor.model, 'some-model');
  });

  it('two saves of the Advisor\'s settings that overlap keep what each of them changed', async () => {
    for (const maxWait of [real.maxWait, 1]) {
      configWrite.MAX_WAIT_MS = maxWait;
      store.config.save({ ...stored(), advisor: {} });
      const check = holdEngineCheck();
      const slow = advisor.saveAdvisorSettings({ model: 'some-model' });
      await check.reached;
      const quick = advisor.saveAdvisorSettings({ autoStart: true });
      if (maxWait === 1) await quick;
      check.finish();
      assert.deepEqual([(await slow).ok, (await quick).ok], [true, true]);
      assert.deepEqual([stored().advisor.model, stored().advisor.autoStart], ['some-model', true]);
    }
  });

  it('finishing setup does not undo a change made while the engines were checked', async () => {
    // No Caddy, so finishing setup changes nothing outside this scratch home.
    caddy.detectCaddy = () => ({ available: false });
    caddy.classifyIngressState = () => ({ state: 'none', safeToWrite: false, user: null });
    store.config.save({ ...stored(), setupComplete: false });
    let other;
    engines.anyEngineInstalled = async () => {
      other = await send('POST', '/api/master/authority', { accessLevel: 'read-only' });
      return true;
    };
    const done = await send('POST', '/api/setup/complete', { projectsDir: home, noLogin: true });
    assert.deepEqual([other.status, done.status], [200, 200], JSON.stringify(done.data));
    assert.equal(stored().setupComplete, true);
    assertOtherChangeKept();
  });

  describe('the level file follows the stored setting', () => {
    const writeLevel = (level) => fs.writeFileSync(master.masterAccessLevelPath(master.masterHome()), `${level}\n`);

    it('an ensure corrects a level file that reads higher, and logs it', () => {
      store.config.set('master.accessLevel', 'read-only');
      logged = '';
      master.refreshMasterIdentity();
      assert.equal(levelFile(), 'read-only');
      assert.match(logged, /did not match the stored setting/);
    });

    it('an ensure says nothing when the file reads the same or lower', () => {
      for (const level of ['write', 'suggest', 'read-only', 'nonsense']) {
        writeLevel(level);
        logged = '';
        master.refreshMasterIdentity();
        assert.equal(levelFile(), 'write');
        assert.doesNotMatch(logged, /did not match/);
      }
    });

    it('an ensure fails when the file does not take the stored level', (t) => {
      store.config.set('master.accessLevel', 'read-only');
      const file = master.masterAccessLevelPath(master.masterHome());
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (target, ...rest) => (target === file ? undefined : write(target, ...rest)));
      assert.throws(() => master.refreshMasterIdentity(), /did not take the stored level "read-only"/);
    });
  });
});
