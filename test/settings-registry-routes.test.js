'use strict';

// #3484, ruling A690-LA-R1-3: what the settings registry says about a route,
// tried on the real routes in a store of its own. `PATCH /api/config` and
// `PATCH /api/projects/:name` answer 200 for a field they do not store, so an
// entry that names a registered route can still send a reader to a save that
// never happens: 17 did. The registry's shape, and its parity with the code's
// defaults and the dashboard, is test/settings-api-and-help-parity.test.js.
//
// Large: reading a project through its route starts the directory scanner, and
// a changed engine is looked for on the PATH. What would touch the real home or
// watch the machine's ports is replaced below.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('./_tmux-guard').installTmuxGuard();

const store = require('../lib/store');
const projectConfig = require('../lib/project-config');
const tmux = require('../lib/tmux');
const master = require('../lib/master');
const gitHooks = require('../lib/git-hooks');
const gitTemplate = require('../lib/git-template');
const hostInventory = require('../lib/host-inventory');
const httpsSetup = require('../lib/https-setup');
const portScanner = require('../lib/port-scanner');
const helpIndex = require('../lib/help-index');
const { setLevel } = require('../lib/logger');
const { createServer } = require('../server');
const { operatorHeaders, sendAs, signInOperator } = require('./_shared-docs-callers');

const registry = helpIndex.loadRegistry();

/** The two routes that save settings, and the two that return them. */
const SAVES = Object.freeze({ global: 'PATCH /api/config', project: 'PATCH /api/projects/:name' });
const RETURNS = Object.freeze({ global: 'GET /api/config', project: 'GET /api/projects/:name' });

describe('what an entry says about a route, tried on the real routes (A690-LA-R1-3)', () => {
  const CATALOG_MODEL = 'claude-opus-5-6';
  /**
   * A value to save for each setting whose route takes only certain ones. A
   * boolean needs none: its opposite is sent. A setting a PATCH route is said to
   * save and that has no value here fails the test by name.
   */
  const SAMPLES = {
    global: {
      medusaCrossFleetPolicy: 'blocked',
      serverPort: 3999, ttydPort: 3998, defaultEngine: 'codex', defaultModel: CATALOG_MODEL, defaultEffort: 'high',
      master: { autoStart: true }, projectsDir: '/tmp/elsewhere', deletePassword: 'a-new-password',
      quickCommands: [{ label: 'Status', command: 'git status' }], theme: 'light', peekMode: 'modal', ignoredLeaseProjects: ['other'],
      portScannerIntervalMs: 90000, diskWarningThresholdPercent: 77, httpsCertPath: '/tmp/cert.pem', httpsKeyPath: '/tmp/key.pem',
      ingressMode: 'caddy', publicDomain: 'tc.example.com', caddyHttpsPort: 8449, caddyHttpPort: 8089, medusaWatchdog: { enabled: false }
    },
    project: {
      engine: 'codex', releaseMode: 'off', versionFilePath: 'version.json', wrapSections: ['Next action'],
      wrapStepOverrides: { 'version-bump': { enabled: false } }, provenanceWatermark: { enabled: true }, defaultLaunchMode: 'plan',
      rules: { extensions: { docsParity: true } }, quickCommands: [{ label: 'Status', command: 'git status' }], tags: ['one'],
      evalAuditMode: { enabled: false }, launchSequence: { unreadyWindowMinutes: 25 }, workloadNudge: { enabled: true },
      decisionAuthorityPolicy: 'pm', model: CATALOG_MODEL, effort: 'high', activePlan: 'plan.md'
    }
  };
  /** What a scope holds before the save, where the value alone would be refused or would change nothing. */
  const STARTS = {
    evalAuditMode: { evalAuditMode: { ...projectConfig.DEFAULT_PROJECT_CONFIG.evalAuditMode, enabled: true } },
    // The route takes the two paths together or not at all.
    httpsCertPath: { httpsCertPath: '/tmp/old-cert.pem', httpsKeyPath: '/tmp/key.pem' },
    httpsKeyPath: { httpsCertPath: '/tmp/cert.pem', httpsKeyPath: '/tmp/old-key.pem' }
  };
  /** Project settings kept in the store's own row for the project, not in its file. */
  const ROW = { engine: 'claude', tags: [] };
  let tmpDir;
  let server;
  let files;
  let alphaId;
  let baseline;
  // What would start a process, touch the real home or watch the machine's
  // ports. Swapped by name: a module handed to a helper whole reads as a use of
  // every one of its exports, which hides dead ones from the audit.
  const real = {
    readSessionEnv: tmux.readSessionEnv, masterLiveness: master.masterLiveness,
    startScanner: portScanner.startScanner, stopScanner: portScanner.stopScanner,
    syncGitHooks: gitHooks.syncGitHooks, syncGlobalTemplate: gitTemplate.syncGlobalTemplate,
    validateCertFiles: httpsSetup.validateCertFiles, execSync: hostInventory._internal.execSync
  };

  before(async () => {
    setLevel('error');
    tmux.readSessionEnv = () => ({ value: null, answered: true, cause: null });
    master.masterLiveness = () => ({ answered: false, live: false });
    portScanner.startScanner = () => {};
    portScanner.stopScanner = () => {};
    gitHooks.syncGitHooks = () => {};
    gitTemplate.syncGlobalTemplate = () => {};
    // Whether a certificate pair is a good one is test/https-setup.test.js's question.
    httpsSetup.validateCertFiles = () => ({ ok: true, error: null, expiry: null, subject: null });
    hostInventory._internal.execSync = () => { throw new Error('no overlay network in a test'); };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-settings-routes-'));
    store._setBasePath(tmpDir);
    store.init();
    const config = store.config.load();
    config.setupComplete = true;
    store.config.save(config);
    const dir = path.join(tmpDir, 'alpha');
    fs.mkdirSync(path.join(dir, '.tangleclaw', 'plans'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.tangleclaw', 'plans', 'plan.md'), '# Plan\n');
    fs.writeFileSync(path.join(dir, 'version.json'), '{"version":"1.0.0"}\n');
    alphaId = store.projects.create({ name: 'alpha', path: dir, engine: ROW.engine }).id;
    store.projectConfig.save(dir, projectConfig.load(dir));
    files = { global: path.join(tmpDir, 'config.json'), project: path.join(dir, '.tangleclaw', 'project.json') };
    baseline = { global: fs.readFileSync(files.global, 'utf8'), project: fs.readFileSync(files.project, 'utf8') };
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmux.readSessionEnv = real.readSessionEnv;
    master.masterLiveness = real.masterLiveness;
    portScanner.startScanner = real.startScanner;
    portScanner.stopScanner = real.stopScanner;
    gitHooks.syncGitHooks = real.syncGitHooks;
    gitTemplate.syncGlobalTemplate = real.syncGlobalTemplate;
    httpsSetup.validateCertFiles = real.validateCertFiles;
    hostInventory._internal.execSync = real.execSync;
  });

  const url = { global: '/api/config', project: '/api/projects/alpha' };
  const stored = (scope) => JSON.parse(fs.readFileSync(files[scope], 'utf8'));
  /** What the scope's GET route answers for the setting, as text; undefined when it does not name it. */
  const returned = async (scope, key) => {
    const res = await sendAs(server, 'GET', url[scope], undefined, operatorHeaders(server));
    assert.equal(res.status, 200, `${url[scope]}: ${JSON.stringify(res.data).slice(0, 200)}`);
    return JSON.stringify((scope === 'project' ? res.data.project || res.data : res.data)[key]);
  };
  /** Put a scope back as it was, with these settings changed by hand. */
  const place = (scope, change = {}) => {
    fs.writeFileSync(files[scope], JSON.stringify({ ...JSON.parse(baseline[scope]), ...change }, null, 2));
    if (scope !== 'project') return;
    const row = { ...ROW, ...change };
    store.projects.update(alphaId, { engine_id: row.engine, tags: row.tags });
  };
  /** A value of the entry's type that is not what the file holds now. */
  const other = (e) => {
    const [type] = e.type.split('|');
    if (type === 'boolean') return !stored(e.scope)[e.key];
    return { string: 'probe', number: 123456, object: { probe: true }, array: ['probe'] }[type];
  };

  it('a setting whose entry names a PATCH route is saved by it, with a restart where the entry says so, and one whose entry does not is left as it was', async () => {
    const wrong = [];
    for (const e of registry.entries) {
      place(e.scope, STARTS[e.key]);
      const says = e.routes.includes(SAVES[e.scope]);
      const sample = SAMPLES[e.scope][e.key];
      if (says && sample === undefined && !e.type.startsWith('boolean')) { wrong.push(`${e.scope}.${e.key}: give it a value in SAMPLES`); continue; }
      const read = async () => JSON.stringify([stored(e.scope)[e.key], await returned(e.scope, e.key)]);
      const was = await read();
      const value = sample !== undefined ? sample : other(e);
      const res = await sendAs(server, 'PATCH', url[e.scope], { [e.key]: value }, operatorHeaders(server));
      const saved = (await read()) !== was;
      if (e.scope === 'project' && e.key === 'mayMergePrs') {
        // Signed-in, revision-checked persistence is covered by project-recovery-mode-control.
        assert.equal(says, true);
        assert.equal(res.status, 403);
        assert.equal(saved, false);
        assert.equal(store.getDb().prepare('SELECT COUNT(*) n FROM project_authority_policies WHERE project_id = ? AND setting_key = ?').get(alphaId, e.key).n, 0);
        continue;
      }
      // What the route says about a restart is what the reader has to be told (review of #3865).
      const needsRestart = res.data.requiresRestart === true;
      if (says && needsRestart !== Boolean(e.restart)) wrong.push(`${e.scope}.${e.key}: the route answers requiresRestart ${needsRestart}, and the entry ${e.restart ? 'says a restart is needed' : 'does not say so'}`);
      if (saved !== says) wrong.push(`${e.scope}.${e.key} (${e.exposure}): the entry says ${says ? 'saved' : 'not saved'}, the route answered ${res.status} and ${saved ? 'saved it' : 'did not'} ${JSON.stringify(res.data.error || res.data.errors || '')}`);
    }
    place('global'); place('project');
    assert.deepEqual(wrong, [], wrong.join('\n'));
  });

  it('a setting whose entry names the GET route is returned by it, and one whose entry does not is not', async () => {
    const wrong = [];
    for (const e of registry.entries) {
      const says = e.routes.includes(RETURNS[e.scope]);
      place(e.scope);
      const was = await returned(e.scope, e.key);
      // Turning the login on would lock this caller out, so its presence is the answer.
      if (e.key === 'authEnabled') { if (says !== (was !== undefined)) wrong.push(`${e.scope}.${e.key}`); continue; }
      place(e.scope, { [e.key]: SAMPLES[e.scope][e.key] !== undefined ? SAMPLES[e.scope][e.key] : other(e) });
      const shows = (await returned(e.scope, e.key)) !== was;
      if (says && !shows) wrong.push(`${e.scope}.${e.key}: the entry names ${RETURNS[e.scope]}, which does not return it`);
      if (!says && shows) wrong.push(`${e.scope}.${e.key}: ${RETURNS[e.scope]} returns it, and the entry does not name it`);
    }
    place('global'); place('project');
    assert.deepEqual(wrong, [], wrong.join('\n'));
  });

  // The global half, and what a session may see, is
  // test/help-routes-and-settings-parity.test.js.
  it('the help route shows a project setting as GET /api/projects/:name returns it, and never more', async () => {
    /** Whether everything help shows is in the read route's answer: that one may resolve or add to what is stored. */
    const within = (shown, answer) => (shown && typeof shown === 'object' && !Array.isArray(shown)
      ? Object.keys(shown).every((key) => within(shown[key], answer && answer[key]))
      : JSON.stringify(shown) === JSON.stringify(answer));
    const wrong = [];
    let compared = 0;
    for (const e of registry.entries.filter((x) => x.scope === 'project')) {
      place('project', { [e.key]: SAMPLES.project[e.key] !== undefined ? SAMPLES.project[e.key] : other(e) });
      const res = await sendAs(server, 'GET', `/api/v6/help/setting/${e.key}?projectId=${alphaId}`, undefined, operatorHeaders(server));
      assert.equal(res.status, 200, e.key);
      const help = res.data.entries.find((x) => x.scope === 'project');
      if (!e.routes.includes(RETURNS.project)) { if ('value' in help) wrong.push(`${e.key}: help shows a value no read route returns`); continue; }
      const answer = JSON.parse(await returned('project', e.key));
      compared += 1;
      // The read route answers with the engine's whole profile; the setting is its id.
      if (!within(help.value, e.key === 'engine' ? answer.id : answer)) wrong.push(`${e.key}: help shows ${JSON.stringify(help.value)}, the read route ${JSON.stringify(answer)}`);
    }
    place('project');
    assert.ok(compared > 10, `${compared} settings compared`);
    assert.deepEqual(wrong, [], wrong.join('\n'));
  });

  it('the dedicated policy route saves the registered value without a restart', async () => {
    const entry = helpIndex.entryFor(registry, 'global', 'medusaCrossFleetPolicy');
    const route = entry.routes.find((name) => name.startsWith('PATCH '));
    place('global', { authEnabled: true });
    try {
      const as = await signInOperator(server);
      const value = SAMPLES.global[entry.key];
      const result = await sendAs(server, 'PATCH', route.slice(6), { [entry.key]: value }, as);
      assert.equal(result.status, 200);
      assert.equal(Boolean(result.data.requiresRestart), Boolean(entry.restart));
      assert.equal(stored('global')[entry.key], value);
    } finally {
      place('global');
    }
  });
});
