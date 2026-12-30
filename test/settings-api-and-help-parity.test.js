'use strict';

// #3484 (v6.9.0 look-ahead, Car V690-W1-A): the single-source settings and
// help registry, its day-one parity gate, and the thin help index over the
// one knowledge base. Every check here runs against this repo's real files:
// the registry, the live defaults in code, the registered routes, the manual
// manifest, the help pages and the `data-tc-setting` controls under public/.
// Whether the routes an entry names really save and return the setting is
// tried in test/settings-registry-routes.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const store = require('../lib/store');
const projects = require('../lib/projects');
const projectConfig = require('../lib/project-config');
const productManual = require('../lib/product-manual');
const f1 = require('../lib/v6/f1-knowledge-base');
const f2 = require('../lib/v6/f2-code-doc-parity');
const helpIndex = require('../lib/help-index');
const { liftDeclaration } = require('./helpers/lift');

const ROOT = path.join(__dirname, '..');
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
const registry = helpIndex.loadRegistry();
const live = { globalDefaults: store.DEFAULT_CONFIG, projectDefaults: projectConfig.DEFAULT_PROJECT_CONFIG };

/** Every repo file that registers routes: the entry point, the route modules, and library modules that call `route(`. */
function routeSourceFiles() {
  const files = [{ file: 'server.js', source: fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8') }];
  for (const dir of ['lib', 'lib/routes']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) {
      if (!name.endsWith('.js')) continue;
      const file = `${dir}/${name}`;
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      if (/\broute\(/.test(source)) files.push({ file, source });
    }
  }
  return files;
}

describe('the settings registry (docs/settings-registry.json)', () => {
  it('loads with the registry schema and passes its own shape check', () => {
    assert.equal(registry.schema, helpIndex.REGISTRY_SCHEMA);
    const shape = helpIndex.validateRegistry(registry);
    assert.deepEqual(shape.problems, []);
    assert.ok(registry.entries.length >= 60);
  });

  it('day one: every global and project default key has an entry whose default matches the live code, and no entry names a key the code lacks', () => {
    const { problems } = helpIndex.validateRegistry(registry, live);
    assert.deepEqual(problems, [], problems.join('\n'));
    const globalKeys = registry.entries.filter((e) => e.scope === 'global' && !e.noDefault).map((e) => e.key).sort();
    assert.deepEqual(globalKeys, Object.keys(store.DEFAULT_CONFIG).sort());
    const projectKeys = registry.entries.filter((e) => e.scope === 'project' && !e.noDefault).map((e) => e.key).sort();
    assert.deepEqual(projectKeys, Object.keys(projectConfig.DEFAULT_PROJECT_CONFIG).sort());
  });

  it('classifies every entry by scope, exposure and risk level, and an internal entry says why', () => {
    for (const e of registry.entries) {
      assert.ok(helpIndex.SCOPES.includes(e.scope), e.key);
      assert.ok(helpIndex.EXPOSURES.includes(e.exposure), e.key);
      assert.ok(helpIndex.RISK_LEVELS.includes(e.riskLevel), `${e.key} needs a riskLevel (safe | sensitive | destructive)`);
      if (e.exposure === 'internal') assert.ok(e.internalReason && e.internalReason.length > 10, `${e.key} needs an internalReason`);
      if (e.exposure === 'ui') assert.match(e.uiSurface, /^public\//, `${e.key} names its control's file`);
      // Without a stored default the summary is the only place that can say what applies.
      if (e.noDefault) assert.match(e.summary, /absent/, `${e.key} has no stored default: its summary says what happens while it is absent`);
    }
    assert.deepEqual(Object.keys(registry.exposures).sort(), [...helpIndex.EXPOSURES].sort());
    const byExposure = Object.fromEntries(helpIndex.EXPOSURES.map((x) => [x, registry.entries.filter((e) => e.exposure === x).length]));
    assert.ok(byExposure.ui > 0 && byExposure.api > 0 && byExposure.file > 0 && byExposure.internal > 0, JSON.stringify(byExposure));
    // The header's vocabulary is the module's, sentence for sentence present.
    assert.deepEqual(Object.keys(registry.riskLevels).sort(), [...helpIndex.RISK_LEVELS].sort());
    for (const level of helpIndex.RISK_LEVELS) assert.ok(registry.riskLevels[level].length > 20, level);
    // A credential, a listener, an ingress knob or a command the wrap runs is never 'safe'.
    // Read once at start, and none of them opens a port: two timers and the log's level.
    const readAtStart = ['updateCheckIntervalMs', 'modelStatusIntervalMs', 'logLevel'];
    // A launch mode can switch an engine's approvals off, and the picker is what shows its warning.
    const approvals = ['defaultLaunchMode', 'showLaunchModePicker'];
    for (const key of approvals) assert.ok(helpIndex.entryFor(registry, 'project', key), key);
    for (const e of registry.entries) {
      if (e.secret || approvals.includes(e.key) || (e.restart && !readAtStart.includes(e.key)) || /Command$/.test(e.key) || /^(?:caddy|https|basicAuth|auth|serviceToken|bindAll)/.test(e.key)) {
        assert.notEqual(e.riskLevel, 'safe', `${e.scope}.${e.key} cannot be safe`);
      }
    }
  });

  // Exposure is declared by whoever writes the entry, and both ways of getting
  // it wrong have happened: settings with a control listed as having none, and
  // settings no page offers listed as dashboard settings. These two cases hold
  // both claims to the dashboard's own code.
  it('a setting that is not ui has no dashboard write of its key; each lookalike is named with its reason, and the reason is proven', () => {
    const uiKeys = new Set(registry.entries.filter((e) => e.exposure === 'ui').map((e) => e.key));
    const others = [...new Set(registry.entries.filter((e) => e.exposure !== 'ui').map((e) => e.key))].filter((key) => !uiKeys.has(key));
    const writes = helpIndex.findDashboardWrites(others);
    // A write that is not a setting's control. Each row says why, and the
    // assertions after it prove that reason.
    const lookalikes = {
      ports: 'the landing page keeps PortHub\'s leases and a display model for the lease-import banner under this name; the import itself (the dashboard\'s importLeaseProjects) posts {names} only, never ports.',
      setupComplete: 'the setup wizard marks itself finished; its entry is internal and says so.'
    };
    // #4456: only this nested global master write shares the file-only
    // project key. Prove its destination with the real Save handler below.
    const masterNoticeWrite = (w) => w.key === 'suppressNonActionableWakes'
      && w.file === 'public/api-helper.js'
      && w.text === 'masterPatch.suppressNonActionableWakes = skipDocs.checked;';
    assert.equal(writes.filter(masterNoticeWrite).length, 1);
    const unexplained = writes.filter((w) => !lookalikes[w.key] && !masterNoticeWrite(w));
    assert.deepEqual(unexplained, [], `entries with no dashboard control that a dashboard script writes (make them ui with their uiSurface, or name the lookalike with its reason):\n${unexplained.map((w) => `  ${w.file}:${w.line} ${w.key}: ${w.text}`).join('\n')}`);
    for (const key of Object.keys(lookalikes)) assert.ok(writes.some((w) => w.key === key), `${key} is listed as a lookalike but no longer matches: drop the row`);
    const setup = helpIndex.entryFor(registry, 'global', 'setupComplete');
    assert.equal(setup.exposure, 'internal');
    for (const w of writes.filter((x) => x.key === 'setupComplete')) assert.ok(setup.internalReason.includes(w.file), `${w.file} is the writer the entry names`);
    // The reason, run rather than read: the real importLeaseProjects, lifted
    // from the dashboard script, posts {names} and nothing about ports.
    const calls = [];
    const sandbox = {
      apiMutate: async (url, method, body) => { calls.push({ url, method, body }); return { ok: true }; },
      showToast() {}, dismissImportBanner() {}, loadProjects: async () => {}, checkPortImports() {}
    };
    vm.createContext(sandbox);
    vm.runInContext(`${liftDeclaration(UI_SRC, 'async function importLeaseProjects(names)')}
    globalThis.__run = importLeaseProjects;`, sandbox);
    return sandbox.__run(['alpha', 'beta']).then(() => {
      // The body was built inside the sandbox realm, so compare its JSON, not its prototype.
      assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ url: '/api/projects/import', method: 'POST', body: { names: ['alpha', 'beta'] } }]);
    });
  });

  it('Admin Fleet Settings writes the wake preference only under global master, leaving the project key file-only', async () => {
    assert.equal(helpIndex.entryFor(registry, 'project', 'suppressNonActionableWakes').exposure, 'file');
    assert.equal(helpIndex.entryFor(registry, 'global', 'master').exposure, 'ui');
    const apiHelperSource = fs.readFileSync(path.join(ROOT, 'public/api-helper.js'), 'utf8');
    const calls = [];
    const skipDocs = { disabled: false, defaultChecked: true, checked: false };
    const sandbox = {
      document: {
        querySelector: () => null,
        getElementById: (id) => id === 'masterSkipRoutineDocs' ? skipDocs : null
      },
      apiMutate: async (url, method, body) => { calls.push({ url, method, body }); return { ok: true }; },
      _setMasterRulesStatus() {}, onSaved() {}, adoptSavedMasterSettings: async () => {}
    };
    vm.runInNewContext(liftDeclaration(apiHelperSource, 'async function saveMasterSettings()'), sandbox);
    await sandbox.saveMasterSettings();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/config');
    assert.equal(calls[0].method, 'PATCH');
    assert.deepEqual(Object.keys(calls[0].body), ['master']);
    assert.equal(calls[0].body.master.suppressNonActionableWakes, false);
  });

  it('a ui setting has a control in the file it names: that file writes its key, or calls a route of the setting\'s own', () => {
    const settingsRoutes = ['/api/config', '/api/projects/:name'];
    const ui = registry.entries.filter((e) => e.exposure === 'ui');
    const writes = helpIndex.findDashboardWrites([...new Set(ui.map((e) => e.key))]);
    const without = ui.filter((e) => {
      const own = e.routes.filter((r) => !r.startsWith('GET ')).map((r) => r.split(' ')[1]).filter((p) => !settingsRoutes.includes(p));
      return !writes.some((w) => w.key === e.key && w.file === e.uiSurface)
        && !helpIndex.findDashboardCalls(own).some((c) => c.file === e.uiSurface);
    });
    assert.deepEqual(without.map((e) => `${e.scope}.${e.key} in ${e.uiSurface}`), [], 'listed as a dashboard setting, with no control in the file the entry names');
  });

  it('the dashboard-write scanner reads assignments and payload fields, skips comments, and reports where', () => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tc-setting-writes-'));
    fs.mkdirSync(path.join(dir, 'public'));
    fs.writeFileSync(path.join(dir, 'public', 'a.js'), [
      '// serverPort: 1 is a comment', ' * theme: also a comment', 'body.theme = pick();', "wizard['serverPort'] = 3102;",
      '  peekMode: value,', 'if (a.theme === b) {}', 'const x = { nested: { ttydPort: 1 } };', 'label: "serverPort:"',
      "await apiMutate('/api/config', 'PATCH', { master: patch, chimeMuted });", '    { activePlan: filename }',
      "if (config.master) apiMutate('/api/x', 'POST', {});", "// apiMutate('/api/auth/add-login')", "apiMutate('/api/auth/add-login', 'POST', {});"
    ].join('\n'));
    const keys = ['serverPort', 'theme', 'peekMode', 'ttydPort', 'master', 'chimeMuted', 'activePlan'];
    const found = helpIndex.findDashboardWrites(keys, path.join(dir, 'public'));
    assert.deepEqual(found.map((w) => [w.key, w.line]), [['theme', 3], ['serverPort', 4], ['peekMode', 5], ['master', 9], ['chimeMuted', 9], ['activePlan', 10]]);
    assert.equal(found[0].file, 'public/a.js');
    assert.deepEqual(helpIndex.findDashboardCalls(['/api/auth/add-login', '/api/auth'], path.join(dir, 'public')).map((c) => [c.path, c.file, c.line]), [['/api/auth/add-login', 'public/a.js', 13]]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a secret or internal setting carries metadata only: no default, no value, anywhere in the registry or the rendered pages', () => {
    const guarded = registry.entries.filter((e) => e.secret || e.exposure === 'internal');
    assert.ok(guarded.some((e) => e.key === 'deletePassword' && e.secret));
    assert.ok(guarded.some((e) => e.key === 'basicAuthHash' && e.secret));
    assert.ok(guarded.some((e) => e.key === 'serviceToken' && e.secret));
    for (const e of guarded) {
      assert.ok(!Object.prototype.hasOwnProperty.call(e, 'default'), `${e.key} must not carry a default`);
      assert.ok(!Object.prototype.hasOwnProperty.call(e, 'value'), `${e.key} must not carry a value`);
    }
    // A registry that DID carry a secret's value is refused by the validator.
    const leaky = JSON.parse(JSON.stringify(registry));
    leaky.entries.find((e) => e.key === 'serviceToken').default = 'tok_abc';
    assert.ok(helpIndex.validateRegistry(leaky).problems.some((p) => /serviceToken.*metadata only/.test(p)));
    const rendered = helpIndex.renderRegistryPages(registry);
    for (const markdown of Object.values(rendered.contentsByPath)) {
      assert.ok(!/Default: .*tok_/.test(markdown));
      for (const e of guarded) {
        const section = markdown.split(`(\`${e.key}\`)`)[1];
        if (section) assert.ok(!/^- Default:/m.test(section.split('\n## ')[0]), `${e.key}'s section must show no default`);
      }
    }
  });

  it('every route an entry names is a route the code registers (via lib/v6/f2-code-doc-parity.js extractRoutes)', () => {
    const extracted = f2.extractRoutes(routeSourceFiles(), { helpers: ['controlRoute', 'mergeQueueRoute', 'checkWatchRoute'] });
    const registered = new Set(extracted.rows.map((r) => `${r.method} ${r.path}`));
    assert.ok(registered.has('PATCH /api/config') && registered.has('PATCH /api/projects/:name'), 'the two setting routes exist');
    const missing = [];
    for (const e of registry.entries) for (const r of e.routes) if (!registered.has(r)) missing.push(`${e.scope}.${e.key} -> ${r}`);
    assert.deepEqual(missing, [], `routes the registry names but the code does not register:\n${missing.join('\n')}`);
  });

  it('every help citation an entry names resolves to a real page and section of the one knowledge base', () => {
    const { kb, snapshot } = helpIndex.buildHelpKnowledgeBase({ version: '6.9.0' });
    assert.deepEqual(snapshot.missingPages, []);
    const citations = new Set(snapshot.sections.map((s) => s.citation));
    const dangling = registry.entries.map((e) => e.help).filter((c) => !citations.has(c));
    assert.deepEqual([...new Set(dangling)], [], 'help citations with no section');
    for (const e of registry.entries) assert.equal(helpIndex.helpSection(kb, e.help, { audience: 'human' }).ok, true, e.help);
  });

  it('refuses a malformed registry loudly, naming every problem', () => {
    const broken = {
      schema: 'wrong',
      entries: [
        { key: '9bad', scope: 'nowhere', title: '', summary: '', type: '', exposure: 'ui', secret: 'no', routes: [], help: 'x' },
        { key: 'ok', scope: 'global', title: 'Ok', summary: 'Fine.', type: 'string', exposure: 'internal', riskLevel: 'safe', secret: false, routes: ['GET /api/config'], help: 'help-settings#global-settings', default: 'x' },
        { key: 'odd', scope: 'project', title: 'Odd', summary: 'Odd one.', type: 'string', exposure: 'magic', secret: false, routes: ['GET /api/projects/:name'], help: 'help-settings#project-settings', default: 1 }
      ]
    };
    const { problems } = helpIndex.validateRegistry(broken);
    for (const needle of ['schema', 'key must be an identifier', 'scope must be', 'title', 'summary', 'exposure', 'riskLevel must be one of safe, sensitive, destructive', 'secret must be', 'routes must be', 'help must be', 'uiSurface', 'internalReason', 'metadata only']) {
      assert.ok(problems.some((p) => p.includes(needle)), `expected a problem mentioning "${needle}" in:\n${problems.join('\n')}`);
    }
    // One fault at a time on an entry that is otherwise right: each is refused, and nothing else is.
    const fileEntry = {
      key: 'byHand', scope: 'project', title: 'By hand', summary: 'Off while absent.', type: 'boolean', exposure: 'file',
      configFile: '.tangleclaw/project.json', secret: false, riskLevel: 'safe', routes: [], help: 'help-settings#project-settings', noDefault: true
    };
    const problemsOf = (change, top = {}) => helpIndex.validateRegistry({ schema: helpIndex.REGISTRY_SCHEMA, entries: [{ ...fileEntry, ...change }], ...top }).problems;
    assert.deepEqual(problemsOf({}), []);
    assert.deepEqual(problemsOf({ alsoWrittenBy: ['the importer'], routes: ['GET /api/projects/:name'] }), []);
    for (const [change, needle] of [
      [{ routes: ['PATCH /api/projects/:name'] }, 'may only be GET routes'],
      [{ configFile: 'config.json' }, 'must name its configFile'],
      [{ configFile: undefined }, 'must name its configFile'],
      [{ exposure: 'api', routes: ['PATCH /api/projects/:name'] }, 'has a configFile but is not file'],
      [{ exposure: 'api', configFile: undefined }, 'routes must be a non-empty array'],
      [{ alsoWrittenBy: [] }, 'alsoWrittenBy must be'],
      [{ default: false }, 'one or the other'],
      [{ noDefault: undefined }, 'or noDefault: true'],
      [{ noDefault: 'yes' }, 'noDefault must be true'],
      [{ type: 'null' }, 'type must be'],
      [{ noDefault: undefined, default: null }, 'but its default is null'],
      [{ noDefault: undefined, default: 'off' }, 'but its default is "off"']
    ]) {
      const got = problemsOf(change);
      assert.ok(got.length === 1 && got[0].includes(needle), `${JSON.stringify(change)} -> ${JSON.stringify(got)}`);
    }
    for (const [exclusions, needle] of [
      ['name', 'must be an array'],
      [[{ key: 'name', scope: 'project' }], 'reason must say why'],
      [[{ key: 'name', scope: 'fleet', reason: 'Not one.' }], 'scope must be'],
      [[{ key: 'byHand', scope: 'project', reason: 'Not one.' }], 'is also an entry']
    ]) {
      const got = problemsOf({}, { exclusions });
      assert.ok(got.length === 1 && got[0].includes(needle), `${JSON.stringify(exclusions)} -> ${JSON.stringify(got)}`);
    }
    const against = (change, projectDefaults) => helpIndex.validateRegistry({ schema: helpIndex.REGISTRY_SCHEMA, entries: [{ ...fileEntry, ...change }] }, { projectDefaults }).problems;
    assert.deepEqual(against({}, {}), []);
    assert.match(against({}, { byHand: false }).join(), /says noDefault but the code has one/);
    assert.match(against({ noDefault: undefined, default: false }, {}).join(), /the code has no such default/);
    assert.throws(() => helpIndex.loadRegistry(path.join(ROOT, 'docs/manual-manifest.json')), helpIndex.HelpIndexError);
    assert.throws(() => helpIndex.loadRegistry('/no/such/registry.json'), helpIndex.HelpIndexError);
  });
});

describe('what counts as a setting (A690-LA-R1-3)', () => {
  /** Whether a name is an entry or a named exclusion of its scope. */
  const accounted = (scope, key) => Boolean(helpIndex.entryFor(registry, scope, key))
    || registry.exclusions.some((x) => x.scope === scope && x.key === key);

  it('every field the two settings PATCH routes take has an entry, or an exclusion with its reason', () => {
    const configSource = fs.readFileSync(path.join(ROOT, 'lib/routes/config.js'), 'utf8');
    const list = /const allowedFields = \[([\s\S]*?)\];/.exec(configSource);
    assert.ok(list, 'lib/routes/config.js still lists what it takes in allowedFields');
    const globalFields = [...list[1].replace(/\/\/[^\n]*/g, '').matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]);
    const updates = fs.readFileSync(path.join(ROOT, 'lib/projects.js'), 'utf8').matchAll(/\bupdates\.([A-Za-z]+)\b/g);
    const projectFields = [...new Set([
      ...projects._PROJECT_UPDATE_VALIDATORS.flatMap((v) => v.keys), ...[...updates].map((m) => m[1])
    ])];
    // An empty or short list would pass below without having looked.
    assert.ok(globalFields.length >= 30 && globalFields.includes('theme') && globalFields.includes('medusaWatchdog'), globalFields.join(', '));
    const policy = helpIndex.entryFor(registry, 'global', 'medusaCrossFleetPolicy');
    assert.equal(policy.default, 'opt-in');
    assert.equal(policy.riskLevel, 'sensitive');
    assert.deepEqual(policy.routes, ['GET /api/config', 'PATCH /api/config/medusa-cross-fleet-policy']);
    assert.ok(!globalFields.includes(policy.key), 'the generic PATCH cannot grant the override');
    assert.ok(projectFields.length >= 25 && projectFields.includes('engine') && projectFields.includes('medusaEnabled'), projectFields.join(', '));
    const missing = [...globalFields.filter((k) => !accounted('global', k)).map((k) => `global.${k}`),
      ...projectFields.filter((k) => !accounted('project', k)).map((k) => `project.${k}`)];
    assert.deepEqual(missing, [], 'fields a settings PATCH takes that the registry does not know');
  });

  it('the settings tables in docs/configuration-reference.md and the registry agree: every row is accounted for, and every setting made by hand has a row', () => {
    const rows = { global: new Set(), project: new Set() };
    const tables = {
      '## Global Configuration (`config.json`)': 'global', '### Ingress and login gate': 'global',
      '## Per-Project Configuration (`project.json`)': 'project'
    };
    const seen = new Set();
    let scope = null;
    for (const line of fs.readFileSync(path.join(ROOT, 'docs/configuration-reference.md'), 'utf8').split('\n')) {
      if (/^#{1,6} /.test(line)) { scope = tables[line.trim()] || null; if (scope) seen.add(line.trim()); continue; }
      // `master.apiTokenEnabled` and `rules.core` are fields of one setting.
      const m = scope && /^\| `([A-Za-z]+)(?:\.[A-Za-z.]+)?` \|/.exec(line);
      if (m) rows[scope].add(m[1]);
    }
    assert.deepEqual([...seen].sort(), Object.keys(tables).sort(), 'the reference still has the three settings tables');
    const unknown = Object.entries(rows).flatMap(([s, keys]) => [...keys].filter((k) => !accounted(s, k)).map((k) => `${s}.${k}`));
    assert.deepEqual(unknown, [], 'settings the reference documents that the registry does not know');
    const undocumented = registry.entries.filter((e) => e.exposure === 'file' && !rows[e.scope].has(e.key)).map((e) => `${e.scope}.${e.key}`);
    assert.deepEqual(undocumented, [], 'settings made by hand in a file, with no row that says how');
  });

  it('an exclusion that says nothing loads the module behind it is right: no product code does', () => {
    const files = ['server.js'];
    for (const dir of ['lib', 'scripts']) {
      for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true })) if (/\.js$/.test(f)) files.push(path.join(dir, f));
    }
    const sources = files.map((file) => ({ file, source: fs.readFileSync(path.join(ROOT, file), 'utf8') }));
    const unused = registry.exclusions.filter((x) => x.unusedModule);
    assert.ok(unused.length > 0);
    for (const x of unused) {
      const own = sources.find((s) => s.file === x.unusedModule);
      assert.ok(own && new RegExp(`\\b${x.key}\\b`).test(own.source), `${x.unusedModule} reads ${x.key}`);
      const name = path.basename(x.unusedModule, '.js');
      const users = sources.filter((s) => new RegExp(`require\\(['"][^'"]*/${name}(?:\\.js)?['"]\\)`).test(s.source)).map((s) => s.file);
      assert.deepEqual(users, [], `${x.key} works now: give it an entry in place of the exclusion`);
      const readers = sources.filter((s) => s.file !== x.unusedModule && new RegExp(`\\.${x.key}\\b`).test(s.source)).map((s) => s.file);
      assert.deepEqual(readers, [], `${x.key} is read elsewhere: give it an entry in place of the exclusion`);
    }
  });
});

describe('the help pages (docs/help/*.md) and the manual manifest', () => {
  const manifest = productManual.readManualManifest(path.join(ROOT, 'docs/manual-manifest.json'));

  it('explains the limits of the Admin-PM switch in both Help and the settings summary', () => {
    const page = fs.readFileSync(path.join(ROOT, 'docs/help/fleets-and-roles.md'), 'utf8');
    const section = page.split('## Admin-PM\n')[1].split('\n## ')[0];
    const summary = registry.entries.find((e) => e.key === 'master').summary;
    for (const text of [section.replace(/`/g, ''), summary]) {
      assert.match(text, /May set up projects and fleets.*off by default.*requires write access and an active API token/);
      assert.match(text, /API permission only.*Hard rules.*prevent.*Read-only.*session lifecycle/);
      assert.match(text, /seats to an existing fleet with a Fleet Coordinator.*answer to that coordinator.*Bypass by default/);
      assert.match(text, /off and back on to consent to version 2/);
      assert.match(text, /direct instruction from the Operator in the Operator's own window.*archiving.*unregistering.*removing a group member/);
      assert.match(text, /server checks.*authority generation and consent version.*cannot verify who gave the instruction/);
    }
  });

  it('registers every help page, in parity with its headings, readable by both audiences', () => {
    const files = fs.readdirSync(path.join(ROOT, 'docs/help')).filter((f) => f.endsWith('.md') && !f.startsWith('_')).sort();
    assert.deepEqual(files, ['advisor-and-discord.md', 'continuity.md', 'engines.md', 'fleets-and-roles.md', 'models-and-quota.md', 'settings.md', 'troubleshooting.md']);
    const contents = {};
    for (const f of files) {
      const page = manifest.pages.find((p) => p.path === `docs/help/${f}`);
      assert.ok(page, `docs/help/${f} is registered in docs/manual-manifest.json`);
      assert.equal(page.id, `help-${f.replace(/\.md$/, '')}`);
      assert.deepEqual([...page.audience].sort(), ['human', 'nhe']);
      contents[page.path] = fs.readFileSync(path.join(ROOT, page.path), 'utf8');
    }
    const parity = productManual.verifyManifestParity(manifest, contents);
    const helpPages = Object.entries(parity.pages).filter(([id]) => id.startsWith('help-'));
    assert.equal(helpPages.length, 7);
    const notOk = helpPages.filter(([, r]) => !r.ok);
    assert.deepEqual(notOk, [], JSON.stringify(notOk, null, 2));
  });

  it('the pages that list something the code also lists leave nothing out: the engines, and the settings that need a restart', () => {
    const engines = fs.readdirSync(path.join(ROOT, 'data/engines')).filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data/engines', f), 'utf8')).name);
    const enginesPage = fs.readFileSync(path.join(ROOT, 'docs/help/engines.md'), 'utf8');
    assert.ok(engines.length > 0);
    assert.deepEqual(engines.filter((name) => !enginesPage.includes(name)), [], 'engines docs/help/engines.md does not name');
    // Only the sentences about a restart count: the page names some of these settings elsewhere too.
    const settingsPage = fs.readFileSync(path.join(ROOT, 'docs/help/settings.md'), 'utf8')
      .split(/(?<=\.)\s/).filter((sentence) => /\brestart\b/.test(sentence)).join(' ');
    const restart = registry.entries.filter((e) => e.restart).map((e) => e.key);
    assert.ok(restart.length > 0);
    assert.deepEqual(restart.filter((key) => !settingsPage.includes(`\`${key}\``)), [], 'settings docs/help/settings.md does not name where it speaks of a restart');
  });

  it('never registers the virtual registry pages on disk: they exist only inside a snapshot', () => {
    for (const scope of helpIndex.SCOPES) {
      const v = helpIndex.VIRTUAL_PAGES[scope];
      assert.ok(!manifest.pages.some((p) => p.id === v.id || p.path === v.path), v.id);
      assert.ok(!fs.existsSync(path.join(ROOT, v.path)), v.path);
    }
  });
});

describe('the help index is a thin layer over the one knowledge base (A690-LA R1 §1)', () => {
  const built = helpIndex.buildHelpKnowledgeBase({ version: '6.9.0' });

  it('renders the registry as manual-shaped virtual pages, one section per setting, inside the SAME snapshot as the manual', () => {
    const ids = built.snapshot.pages.map((p) => p.id);
    assert.ok(ids.includes('user-guide') && ids.includes('settings-registry-global') && ids.includes('settings-registry-project'));
    assert.equal(built.kb.snapshots.length, 1, 'one snapshot, one corpus');
    const cite = 'settings-registry-global#default-engine-defaultengine';
    const section = helpIndex.helpSection(built.kb, cite, { audience: 'human' });
    assert.equal(section.ok, true, JSON.stringify(section));
    assert.match(section.section.text, /PATCH \/api\/config/);
    assert.match(section.section.text, /Default: `"claude"`/);
    const perKey = built.snapshot.sections.filter((s) => s.pageId.startsWith('settings-registry-') && s.anchor !== s.pageId);
    assert.ok(perKey.length >= registry.entries.length);
    // A setting made by hand names its file and offers no route; one with no stored default invents none.
    const textOf = (citation) => helpIndex.helpSection(built.kb, citation, { audience: 'human' }).section.text;
    const byHand = textOf('settings-registry-project#test-command-testcommand');
    assert.match(byHand, /set it by hand in `\.tangleclaw\/project\.json`; no settings PATCH accepts it/);
    assert.match(byHand, /Routes: none returns or saves it/);
    assert.doesNotMatch(byHand, /PATCH \/api/);
    assert.match(textOf('settings-registry-global#update-check-interval-updatecheckintervalms'), /Default: none is stored/);
    assert.match(textOf('settings-registry-global#canonical-tailnet-host-caddytailnethost'), /Also written by: .*generate-cert/);
    assert.match(textOf('settings-registry-project#engine-engine'), /type string\|null/);
  });

  it('searchHelp, helpFor and helpSection answer byte-for-byte what f1 answers: nothing is re-ranked, re-ordered, truncated or merged', () => {
    const ctx = { audience: 'human', budgetTokens: 600 };
    assert.deepEqual(helpIndex.searchHelp(built.kb, 'release lease policy', ctx), f1.search(built.kb, 'release lease policy', ctx));
    assert.deepEqual(helpIndex.helpFor(built.kb, 'lib/routes/config.js', ctx), f1.contextualHelp(built.kb, 'lib/routes/config.js', ctx));
    assert.deepEqual(helpIndex.helpSection(built.kb, 'help-settings#global-settings', { audience: 'nhe' }), f1.getSection(built.kb, 'help-settings#global-settings', { audience: 'nhe' }));
    const source = fs.readFileSync(path.join(ROOT, 'lib/help-index.js'), 'utf8');
    assert.ok(!/\.sort\(/.test(source) && !/\.slice\(0, maxChars/.test(source) && !/budgetTokens -/.test(source), 'no ranking, packing or truncation lives here');
  });

  it('smoke: "change the default engine" at 1,500 tokens surfaces the registry and help entries (A690-LA R1 §2)', () => {
    const out = helpIndex.searchHelp(built.kb, 'change the default engine', { audience: 'human', budgetTokens: 1500 });
    assert.equal(out.ok, true);
    assert.ok(out.usedTokens <= 1500);
    const pages = out.results.map((r) => r.pageId);
    assert.ok(pages.includes('help-engines'), `help page missing from ${pages.join(', ')}`);
    assert.ok(out.results.some((r) => r.citation === 'help-engines#change-the-default-engine'), pages.join(', '));
    assert.ok(pages.includes('settings-registry-global'), `registry entry missing from ${pages.join(', ')}`);
    assert.ok(out.results.some((r) => r.citation === 'settings-registry-global#default-engine-defaultengine'));
    for (const r of out.results) assert.ok(r.text.length / 4 <= 1500 / 2, `${r.citation} takes more than half of the budget`);
  });

  it('buildHelpSnapshot composes a caller\'s manifest and pages with the registry\'s virtual pages into ONE f1 snapshot, no disk involved', () => {
    const manifest = {
      schema: 'tc.manual-manifest/v1',
      pages: [{ id: 'mini', path: 'docs/mini.md', title: 'Mini guide', audience: ['human'], surfaces: ['lib/mini.js'], sections: [] }]
    };
    const snapshot = helpIndex.buildHelpSnapshot(manifest, { 'docs/mini.md': '# Mini guide\n## Only\nOne section about the default engine.' }, registry, '6.9.0');
    assert.deepEqual(snapshot.missingPages, []);
    assert.deepEqual(snapshot.pages.map((p) => p.id), ['mini', 'settings-registry-global', 'settings-registry-project']);
    assert.ok(snapshot.sections.some((s) => s.citation === 'settings-registry-project#engine-engine'));
    assert.equal(snapshot.version, '6.9.0');
    assert.ok(!fs.existsSync(path.join(ROOT, helpIndex.VIRTUAL_PAGES.global.path)), 'virtual means virtual');
    // The defaults the index reads from are the repo's own files, by the paths it publishes.
    assert.equal(helpIndex.REGISTRY_PATH, 'docs/settings-registry.json');
    assert.equal(helpIndex.MANIFEST_PATH, 'docs/manual-manifest.json');
    assert.ok(fs.existsSync(path.join(ROOT, helpIndex.REGISTRY_PATH)) && fs.existsSync(path.join(ROOT, helpIndex.MANIFEST_PATH)));
  });

  it('a manual page that cannot be read is left out and reported; the rest of the manual and the registry still answer', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-help-missing-'));
    try {
      const page = (id) => ({ id, path: `docs/${id}.md`, title: `The ${id} guide`, audience: ['human'], surfaces: [`lib/${id}.js`], sections: [] });
      fs.mkdirSync(path.join(root, 'docs', 'folder.md'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'mini.md'), '# The mini guide\n## Only\nHow a zebra is configured.');
      fs.writeFileSync(path.join(root, 'docs', 'manual-manifest.json'), JSON.stringify({ schema: 'tc.manual-manifest/v1', pages: [page('gone'), page('folder'), page('mini')] }));
      const registryPath = path.join(ROOT, helpIndex.REGISTRY_PATH);
      const { kb, snapshot } = helpIndex.buildHelpKnowledgeBase({ root, registryPath, version: '6.9.0' });
      assert.deepEqual(snapshot.missingPages, ['gone', 'folder']);
      const ctx = { audience: 'human', budgetTokens: 600 };
      assert.ok(helpIndex.searchHelp(kb, 'zebra', ctx).results.some((r) => r.pageId === 'mini'));
      assert.ok(helpIndex.searchHelp(kb, 'default engine', ctx).results.some((r) => r.pageId === 'settings-registry-global'));
      // Without its manifest there is nothing to serve, and that is said loudly.
      fs.rmSync(path.join(root, 'docs', 'manual-manifest.json'));
      assert.throws(() => helpIndex.buildHelpKnowledgeBase({ root, registryPath, version: '6.9.0' }));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a default that holds a backtick stays inside its inline code, and still reads as the same value', () => {
    const value = 'run `date` now';
    const entry = { ...helpIndex.entryFor(registry, 'global', 'theme'), default: value };
    const { contentsByPath } = helpIndex.renderRegistryPages({ entries: [entry] });
    const shown = /^- Default: `([^`]*)`$/m.exec(contentsByPath[helpIndex.VIRTUAL_PAGES.global.path]);
    assert.ok(shown, 'one code span, closed at its end');
    assert.equal(JSON.parse(shown[1]), value);
  });

  it('contextual help for the config route surfaces the global registry page', () => {
    const out = helpIndex.helpFor(built.kb, 'lib/routes/config.js', { audience: 'human', budgetTokens: 800 });
    assert.equal(out.ok, true);
    assert.ok(out.pages.includes('settings-registry-global'), out.pages.join(', '));
  });
});

describe('data-tc-setting controls under public/ (A690-LA R1 §4)', () => {
  it('every control names a registry key; a control with no entry fails loudly, and finding none is not asserted', () => {
    const controls = helpIndex.findUiSettingControls();
    // Deliberately NOT: assert.equal(controls.length, 0). Today public/ has
    // no such control; the day one appears, this check must bind it.
    const orphans = controls.filter((c) => !helpIndex.entryFor(registry, 'project', c.key.split('.')[0]) && !helpIndex.entryFor(registry, 'global', c.key.split('.')[0]));
    assert.deepEqual(orphans, [], `data-tc-setting controls with no registry entry:\n${orphans.map((o) => `${o.file}:${o.line} ${o.key}`).join('\n')}`);
  });

  it('the scanner finds a control and the check would refuse an unknown key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tc-setting-'));
    fs.mkdirSync(path.join(dir, 'public'));
    fs.writeFileSync(path.join(dir, 'public', 'x.html'), '<input data-tc-setting="defaultEngine"><input data-tc-setting="noSuchSetting">');
    fs.writeFileSync(path.join(dir, 'public', 'y.js'), 'el.innerHTML = `<select data-tc-setting=\'theme\'></select>`;');
    const found = helpIndex.findUiSettingControls(path.join(dir, 'public'));
    assert.deepEqual(found.map((c) => c.key).sort(), ['defaultEngine', 'noSuchSetting', 'theme']);
    const orphans = found.filter((c) => !helpIndex.entryFor(registry, 'global', c.key) && !helpIndex.entryFor(registry, 'project', c.key));
    assert.deepEqual(orphans.map((o) => o.key), ['noSuchSetting']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
