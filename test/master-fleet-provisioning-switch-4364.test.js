'use strict';
/**
 * #4364 (Architect plan A-690-AF, part A): the Operator's switch "May set up
 * projects and fleets" at its route, `POST /api/master/fleet-provisioning`,
 * through the real server on a scratch store with a fenced master home.
 *
 *  - point 3: switching ON needs access level `write` AND an API token in
 *    force, else 409 with the reason; switching OFF always works.
 *  - point 4: the switch regenerates Admin-PM's identity at once; the file
 *    gains its section when on and loses it when off, and never the token.
 *  - point 5: the switch raises the authority generation; a session that
 *    reads the number fresh keeps its authority, a kept number is refused.
 *  - point 6: the two rules of the grant are in the section.
 *  - point 7: no session can switch it: a project launch, the admin session
 *    with its own token, the service token.
 *  - the flag is not a settable field of `PATCH /api/config`.
 *
 * Large, not medium: the switch regenerates the identity, and the regenerate
 * resolves the Master's engine, which may spawn; the medium guard refuses
 * any spawn even when product code catches it.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setLevel: setLogLevel } = require('../lib/logger');

setLogLevel('error');

const store = require('../lib/store');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const sharedDocsAccess = require('../lib/shared-docs-access');
const serviceToken = require('../lib/service-token');
const { createServer } = require('../server');
const { operatorHeaders, sendAs, bindProject } = require('./_shared-docs-callers');
require('./_tmux-guard').installTmuxGuard();

const SECTION = /## Setting up projects and fleets/;

/** One JSON request. @returns {Promise<{status: number, body: *}>} */
function request(server, method, urlPath, body, callerHeaders = {}) {
  return new Promise((resolve, reject) => {
    const bodyStr = body !== undefined ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...callerHeaders };
    if (bodyStr !== null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, headers }, (res) => {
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
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

describe('the switch "May set up projects and fleets" at POST /api/master/fleet-provisioning (#4364)', () => {
  let tmpDir;
  let server;
  let operatorWriteHeaders;
  const realHome = process.env.TANGLECLAW_HOME;
  const realLiveMasterLaunchId = master.liveMasterLaunchId;

  const authority = () => masterAuthority.getAuthorityState(store.config.load());
  const identity = () => fs.readFileSync(master.masterIdentityPath(master.masterHome()), 'utf8');
  const post = (enabled, headers = operatorWriteHeaders, extra = {}) =>
    request(server, 'POST', '/api/master/fleet-provisioning', { enabled, ...extra }, headers);
  const status = async () => {
    const res = await request(server, 'GET', '/api/master/status', undefined, operatorWriteHeaders);
    assert.equal(res.status, 200);
    return res.body.settings.fleetProvisioning;
  };

  /**
   * Move the access level the way the Operator's routes do, so the generation
   * advances and a `write` grant mints its token (unless `token: false`).
   * @param {string} level
   * @param {{token?: boolean}} [opts]
   */
  function setLevel(level, opts = {}) {
    const config = store.config.load();
    if (config.master && typeof config.master === 'object') config.master = { ...config.master };
    masterAuthority.applyOperatorAuthorityChange(config, {
      accessLevel: level, actor: 'test-operator', apiTokenEnabled: opts.token === false ? false : undefined
    });
    if (opts.token === false) {
      config.master.apiTokenEnabled = false;
      delete config.master.apiToken;
    }
    store.config.save(config);
    master.refreshMasterIdentity();
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fp-switch-'));
    process.env.TANGLECLAW_HOME = path.join(tmpDir, 'home');
    fs.mkdirSync(process.env.TANGLECLAW_HOME, { recursive: true });
    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();
    const config = store.config.load();
    config.projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(config.projectsDir, { recursive: true });
    config.deletePassword = null;
    store.config.save(config);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    operatorWriteHeaders = operatorHeaders(server);
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, operatorWriteHeaders);
    if (me.data && me.data.openInstallToken) {
      operatorWriteHeaders = { ...operatorWriteHeaders, 'x-tc-open-token': me.data.openInstallToken };
    }
    // The route regenerates an identity that EXISTS; a settings change never
    // creates a master home, so the home is made here, as opening Admin-PM would.
    master.refreshMasterIdentity();
    assert.ok(fs.existsSync(master.masterIdentityPath(master.masterHome())), 'precondition: a master identity to regenerate');
  });

  after(async () => {
    master.liveMasterLaunchId = realLiveMasterLaunchId;
    await new Promise((resolve) => server.close(resolve));
    store.close();
    if (realHome === undefined) delete process.env.TANGLECLAW_HOME; else process.env.TANGLECLAW_HOME = realHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Back to a fresh install's posture: read-only, grant off, no token.
    master.liveMasterLaunchId = realLiveMasterLaunchId;
    const config = store.config.load();
    config.master = { ...(config.master || {}), accessLevel: 'read-only', fleetProvisioningEnabled: false, apiTokenEnabled: false };
    delete config.master.apiToken;
    store.config.save(config);
    master.refreshMasterIdentity();
  });

  it('a fresh install reports the switch off and unavailable, with the reason, in GET /api/master/status', async () => {
    const fp = await status();
    assert.equal(fp.enabled, false);
    assert.equal(fp.canEnable, false);
    assert.match(fp.cannotEnableReason, /access level is read-only/);
    assert.equal(fp.generation, authority().generation);
    assert.doesNotMatch(identity(), SECTION, 'off: no section in the identity');
  });

  it('point 3: switching on at read-only is refused with 409 FLEET_PROVISIONING_NEEDS_WRITE and changes nothing', async () => {
    const before = authority();
    const res = await post(true);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, 'FLEET_PROVISIONING_NEEDS_WRITE');
    assert.match(res.body.error, /read-only/);
    assert.deepEqual(authority(), before, 'a refusal moves neither the flag nor the generation');
    assert.doesNotMatch(identity(), SECTION);
  });

  it('point 3: switching on at write without a token is refused with 409 FLEET_PROVISIONING_NEEDS_TOKEN', async () => {
    setLevel('write', { token: false });
    const before = authority();
    assert.equal(before.accessLevel, 'write');
    const res = await post(true);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, 'FLEET_PROVISIONING_NEEDS_TOKEN');
    assert.match(res.body.error, /no API token/);
    assert.deepEqual(authority(), before);
    const fp = await status();
    assert.equal(fp.canEnable, false);
    assert.match(fp.cannotEnableReason, /no API token/);
  });

  it('points 3, 4 and 6: the operator switches it on at write with a token; the generation advances and the identity gains the section, never the token', async () => {
    setLevel('write');
    const before = authority();
    const token = store.config.load().master.apiToken;
    assert.ok(typeof token === 'string' && token.length > 0, 'precondition: write minted a token');
    assert.doesNotMatch(identity(), SECTION, 'precondition: off, no section yet');

    const res = await post(true);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.fleetProvisioningEnabled, true);
    assert.equal(res.body.generation, before.generation + 1, 'the switch raises the authority generation');
    assert.equal(res.body.identityRefreshed, true, 'the switch regenerated the identity at once');

    const md = identity();
    assert.match(md, SECTION);
    assert.match(md, /create, import, archive and unregister projects/);
    assert.match(md, /`engine`, `medusaEnabled`, `medusaWake`, `tags`/);
    assert.match(md, /POST \/api\/master\/fleet-provisioning|POST \/api\/projects/);
    assert.match(md, /Authorization: Bearer \$TANGLECLAW_MASTER_API_TOKEN/);
    assert.match(md, new RegExp(`x-tangleclaw-authority-generation: ${before.generation + 1}`));
    assert.match(md, /before EACH call/, 'point 5: told to read the number fresh');
    assert.match(md, /only when the Operator asks you to, or when that fleet.s[\s\S]{0,40}Project Manager asks you for help/, 'point 6, rule 1');
    assert.match(md, /Operator.s own word, given in the Operator.s own window/, 'point 6, rule 2');
    assert.match(md, /Never on a request[\s\S]{0,20}that arrives from Discord or from another session/, 'point 6, rule 2');
    assert.doesNotMatch(md, new RegExp(token), 'the raw token is never written into the identity');

    const fp = await status();
    assert.equal(fp.enabled, true);
    assert.equal(fp.canEnable, true);
    assert.equal(fp.cannotEnableReason, null);
  });

  it('point 3: switching off always works and the identity loses the section; at read-only too', async () => {
    setLevel('write');
    assert.equal((await post(true)).status, 200);
    assert.match(identity(), SECTION, 'precondition: on, with the section');

    const off = await post(false);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.fleetProvisioningEnabled, false);
    assert.equal(off.body.identityRefreshed, true);
    assert.doesNotMatch(identity(), SECTION, 'off: the section is gone at once');

    setLevel('read-only');
    const offAgain = await post(false);
    assert.equal(offAgain.status, 200, 'off needs neither write nor a token');
    assert.equal(authority().fleetProvisioningEnabled, false);
  });

  it('point 5: the switch raises the generation; a session that reads it fresh keeps its authority, a kept number is refused as stale', async () => {
    setLevel('write');
    const kept = Number(/x-tangleclaw-authority-generation: (\d+)/.exec(identity())[1]);
    assert.equal(kept, authority().generation, 'precondition: the identity carries the generation of its writing');
    assert.equal((await post(true)).status, 200);

    const config = store.config.load();
    const headers = { authorization: `Bearer ${config.master.apiToken}`, 'x-tangleclaw-role': 'master' };
    const stale = masterAuthority.evaluateLifecycleCall(config, { headers, action: 'launch', expectedGeneration: kept });
    assert.equal(stale.allowed, false);
    assert.equal(stale.code, 'AUTHORITY_GENERATION_STALE', 'the number written into the identity is now stale');

    const fresh = await request(server, 'GET', '/api/master/authority', undefined, operatorWriteHeaders);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.generation, kept + 1);
    const ok = masterAuthority.evaluateLifecycleCall(config, { headers, action: 'launch', expectedGeneration: fresh.body.generation });
    assert.equal(ok.allowed, true, 'a lifecycle call with the number read fresh works');

    // And the grant itself, at the real route: stale refused, fresh admitted.
    master.liveMasterLaunchId = () => ({ launchId: 'm-switch-fresh', answered: true, cause: null });
    const masterHeaders = { ...headers, 'x-tangleclaw-launch-id': 'm-switch-fresh' };
    const refused = await request(server, 'POST', '/api/projects', { name: 'fp-switch-stale' },
      { ...masterHeaders, [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(kept) });
    assert.equal(refused.status, 409);
    assert.equal(store.projects.getByName('fp-switch-stale'), null);
    const made = await request(server, 'POST', '/api/projects', { name: 'fp-switch-made' },
      { ...masterHeaders, [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(fresh.body.generation) });
    assert.equal(made.status, 201, JSON.stringify(made.body));
  });

  describe('point 7: no session can switch it', () => {
    it('a project launch is refused, on and off', async () => {
      setLevel('write');
      const created = await request(server, 'POST', '/api/projects', { name: 'fp-launch-caller' }, operatorWriteHeaders);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const bound = bindProject(store.projects.getByName('fp-launch-caller'));
      const before = authority();
      const on = await post(true, bound.headers);
      assert.notEqual(on.status, 200);
      assert.ok(on.body && on.body.code, 'a refusal with the server\'s own code');
      const off = await post(false, bound.headers);
      assert.notEqual(off.status, 200);
      assert.deepEqual(authority(), before, 'nothing moved');
    });

    it('the admin session, with its own token and the current generation, is refused', async () => {
      setLevel('write');
      master.liveMasterLaunchId = () => ({ launchId: 'm-switch-self', answered: true, cause: null });
      const config = store.config.load();
      const before = authority();
      const headers = {
        'x-tangleclaw-role': 'master',
        'x-tangleclaw-launch-id': 'm-switch-self',
        Authorization: `Bearer ${config.master.apiToken}`,
        [sharedDocsAccess.AUTHORITY_GENERATION_HEADER]: String(before.generation)
      };
      const res = await post(true, headers);
      assert.notEqual(res.status, 200);
      assert.deepEqual(authority(), before, 'the Master cannot grant itself the capability');
      assert.doesNotMatch(identity(), SECTION);
    });

    it('the service token is refused', async () => {
      setLevel('write');
      const config = store.config.load();
      config.serviceTokenEnabled = true;
      config.serviceToken = serviceToken.generateToken();
      store.config.save(config);
      const before = authority();
      const res = await post(true, { Authorization: `Bearer ${config.serviceToken}` });
      assert.notEqual(res.status, 200);
      assert.deepEqual(authority(), before);
      const cleanup = store.config.load();
      cleanup.serviceTokenEnabled = false;
      cleanup.serviceToken = null;
      store.config.save(cleanup);
    });
  });

  describe('A-690-AF-B: the consent names the version of the permissions list it was given under', () => {
    it('switching on stores the version the page showed, status reports it, and switching off clears it', async () => {
      setLevel('write');
      const current = masterAuthority.FLEET_PROVISIONING_PERMISSIONS_VERSION;
      const res = await post(true, undefined, { permissionsVersion: current });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.fleetProvisioningPermissionsVersion, current);
      assert.equal(store.config.load().master.fleetProvisioningPermissionsVersion, current, 'stored beside the grant');
      let fp = await status();
      assert.equal(fp.permissionsVersion, current);
      assert.equal(fp.consentedPermissionsVersion, current);
      assert.equal(fp.currentPermissionsVersion, current);
      assert.equal(fp.consentOutdated, false);
      assert.match(identity(), new RegExp(`under version ${current} of its permissions list`));
      assert.match(identity(), /FLEET_PROVISIONING_CONSENT_OUTDATED/);

      const off = await post(false);
      assert.equal(off.status, 200);
      assert.equal(store.config.load().master.fleetProvisioningPermissionsVersion, null, 'cleared with the off');
      fp = await status();
      assert.equal(fp.permissionsVersion, null);
    });

    it('a version the list has not reached, or not a whole number, is refused as a bad request and nothing moves', async () => {
      setLevel('write');
      const before = authority();
      for (const bad of [masterAuthority.FLEET_PROVISIONING_PERMISSIONS_VERSION + 1, 0, 1.5, 'one']) {
        const res = await post(true, undefined, { permissionsVersion: bad });
        assert.equal(res.status, 400, `permissionsVersion ${JSON.stringify(bad)}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.code, 'AUTHORITY_BAD_REQUEST');
      }
      const after = authority();
      assert.equal(after.fleetProvisioningEnabled, false);
      assert.equal(after.generation, before.generation, 'a refused switch raises nothing');
    });

    it('a stored version counts as 1 when missing or unreadable, and covers today\'s actions only', async () => {
      setLevel('write');
      const res = await post(true); // no version sent: an older page
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.fleetProvisioningPermissionsVersion, null);
      const config = store.config.load();
      assert.equal(masterAuthority.consentedPermissionsVersion(config), 1);
      config.master.fleetProvisioningPermissionsVersion = 'garbage';
      assert.equal(masterAuthority.consentedPermissionsVersion(config), 1, 'unreadable reads as 1');
      for (const action of masterAuthority.FLEET_PROVISIONING_ACTIONS) {
        assert.equal(masterAuthority.consentCoversAction(action, 1), true, `${action} is one of today's`);
      }
      const fp = await status();
      assert.equal(fp.consentedPermissionsVersion, 1);
    });

    it('an action added to the list after the consent is refused with its own code until the grant is switched off and on again', async () => {
      setLevel('write');
      assert.equal((await post(true, undefined, { permissionsVersion: 1 })).status, 200);
      const config = store.config.load();
      const token = config.master.apiToken;
      const generation = config.master.lifecycleGeneration;
      // A future list: today's actions at 1 and a new one at 2.
      const since = { ...masterAuthority.FLEET_PROVISIONING_ACTION_SINCE, 'fleet-seat-add': 2 };
      assert.equal(masterAuthority.consentCoversAction('fleet-seat-add', 1, since), false, 'not covered at consent 1');
      assert.equal(masterAuthority.consentCoversAction('fleet-seat-add', 2, since), true, 'covered once consented at 2');
      assert.equal(masterAuthority.consentCoversAction('project-create', 1, since), true, 'today\'s stay covered');
      assert.equal(masterAuthority.consentCoversAction('never-listed', 9, since), false, 'an action with no version is covered by nothing');
      // The live evaluator, with a consent that stops short: a distinct code,
      // not the generic disabled one, so the operator learns what to do.
      const verdict = masterAuthority.evaluateFleetProvisioningCall(
        { ...config, master: { ...config.master, fleetProvisioningPermissionsVersion: 0 } },
        { headers: { authorization: `Bearer ${token}` }, action: 'project-create', expectedGeneration: generation }
      );
      assert.equal(verdict.allowed, true, 'an unreadable stored version (0) still covers today\'s fourteen');
      const live = masterAuthority.evaluateFleetProvisioningCall(config,
        { headers: { authorization: `Bearer ${token}` }, action: 'project-create', expectedGeneration: generation });
      assert.equal(live.allowed, true);
      assert.notEqual(masterAuthority.FLEET_PROVISIONING_ACTIONS.length, Object.keys(since).length, 'the fixture list is wider than today\'s');
    });
  });

  it('the flag is not a settable field of PATCH /api/config, so the switch route is the only way in', async () => {
    setLevel('write');
    const before = authority();
    const res = await request(server, 'PATCH', '/api/config', { master: { fleetProvisioningEnabled: true } }, operatorWriteHeaders);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.match(res.body.error, /not a settable field/);
    assert.deepEqual(authority(), before);
  });
});
