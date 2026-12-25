'use strict';

// #3484 (v6.9.0 look-ahead, Car V690-W1-A): the single-source settings and
// help registry, its day-one parity gate, and the thin help index over the
// one knowledge base. Every check here runs against this repo's real files:
// the registry, the live defaults in code, the registered routes, the manual
// manifest, the help pages and the `data-tc-setting` controls under public/.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const store = require('../lib/store');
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
    const globalKeys = registry.entries.filter((e) => e.scope === 'global').map((e) => e.key).sort();
    assert.deepEqual(globalKeys, Object.keys(store.DEFAULT_CONFIG).sort());
    const projectKeys = registry.entries.filter((e) => e.scope === 'project').map((e) => e.key).sort();
    assert.deepEqual(projectKeys, Object.keys(projectConfig.DEFAULT_PROJECT_CONFIG).sort());
  });

  it('classifies every entry by scope, exposure and risk level, and an internal entry says why', () => {
    for (const e of registry.entries) {
      assert.ok(helpIndex.SCOPES.includes(e.scope), e.key);
      assert.ok(helpIndex.EXPOSURES.includes(e.exposure), e.key);
      assert.ok(helpIndex.RISK_LEVELS.includes(e.riskLevel), `${e.key} needs a riskLevel (safe | sensitive | destructive)`);
      if (e.exposure === 'internal') assert.ok(e.internalReason && e.internalReason.length > 10, `${e.key} needs an internalReason`);
      if (e.exposure === 'ui') assert.match(e.uiSurface, /^public\//, `${e.key} names its control's file`);
    }
    const byExposure = Object.fromEntries(helpIndex.EXPOSURES.map((x) => [x, registry.entries.filter((e) => e.exposure === x).length]));
    assert.ok(byExposure.ui > 0 && byExposure.api > 0 && byExposure.internal > 0, JSON.stringify(byExposure));
    // The header's vocabulary is the module's, sentence for sentence present.
    assert.deepEqual(Object.keys(registry.riskLevels).sort(), [...helpIndex.RISK_LEVELS].sort());
    for (const level of helpIndex.RISK_LEVELS) assert.ok(registry.riskLevels[level].length > 20, level);
    // A credential, a listener, an ingress knob or a command the wrap runs is never 'safe'.
    for (const e of registry.entries) {
      if (e.secret || e.restart || /Command$/.test(e.key) || /^(?:caddy|https|basicAuth|auth|serviceToken|bindAll)/.test(e.key)) {
        assert.notEqual(e.riskLevel, 'safe', `${e.scope}.${e.key} cannot be safe`);
      }
    }
  });

  // The Integrator's finding on PR #3865: `portScannerIntervalMs` and
  // `wrapKeepSessionRunning` were `api` ("no dashboard control today") while
  // `public/ui.js` saved both from Settings controls, and the parity test
  // accepted it because exposure was author-declared with no cross-check:
  // the one control binding (`data-tc-setting`, below) is an attribute no
  // control carries yet. This case holds the `api` claim to the code.
  it('an api entry ("no dashboard control today") has no dashboard write of its key; each lookalike is named with its reason, and the reason is proven', () => {
    const apiKeys = registry.entries.filter((e) => e.exposure === 'api').map((e) => e.key);
    const writes = helpIndex.findDashboardWrites(apiKeys);
    // A view-model field that shares a setting's name. Each row says why it is
    // not a setting write, and the assertion after it proves that reason.
    const lookalikes = {
      ports: 'the landing page builds a display model for the lease-import banner with a ports field; the import itself (the dashboard\'s importLeaseProjects) posts {names} only, never ports.'
    };
    const unexplained = writes.filter((w) => !lookalikes[w.key]);
    assert.deepEqual(unexplained, [], `api entries written by a dashboard script (make them ui with their uiSurface, or name the lookalike with its reason):\n${unexplained.map((w) => `  ${w.file}:${w.line} ${w.key}: ${w.text}`).join('\n')}`);
    for (const key of Object.keys(lookalikes)) assert.ok(writes.some((w) => w.key === key), `${key} is listed as a lookalike but no longer matches: drop the row`);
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

  it('the four entries the finding reclassified are ui, and each names as its uiSurface a file where the dashboard writes the key', () => {
    const flipped = ['portScannerIntervalMs', 'wrapKeepSessionRunning', 'httpsCertPath', 'httpsKeyPath'];
    const writes = helpIndex.findDashboardWrites(flipped);
    for (const key of flipped) {
      const e = registry.entries.find((x) => x.key === key);
      assert.equal(e.exposure, 'ui', key);
      assert.ok(writes.some((w) => w.key === key && w.file === e.uiSurface), `${e.uiSurface} writes ${key}: ${JSON.stringify(writes.filter((w) => w.key === key))}`);
    }
  });

  it('the dashboard-write scanner reads assignments and payload fields, skips comments, and reports where', () => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tc-setting-writes-'));
    fs.mkdirSync(path.join(dir, 'public'));
    fs.writeFileSync(path.join(dir, 'public', 'a.js'), [
      '// serverPort: 1 is a comment', ' * theme: also a comment', 'body.theme = pick();', "wizard['serverPort'] = 3102;",
      '  peekMode: value,', 'if (a.theme === b) {}', 'const x = { nested: { ttydPort: 1 } };', 'label: "serverPort:"'
    ].join('\n'));
    const found = helpIndex.findDashboardWrites(['serverPort', 'theme', 'peekMode', 'ttydPort'], path.join(dir, 'public'));
    assert.deepEqual(found.map((w) => [w.key, w.line]), [['theme', 3], ['serverPort', 4], ['peekMode', 5]]);
    assert.equal(found[0].file, 'public/a.js');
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
    assert.throws(() => helpIndex.loadRegistry(path.join(ROOT, 'docs/manual-manifest.json')), helpIndex.HelpIndexError);
    assert.throws(() => helpIndex.loadRegistry('/no/such/registry.json'), helpIndex.HelpIndexError);
  });
});

describe('the help pages (docs/help/*.md) and the manual manifest', () => {
  const manifest = productManual.readManualManifest(path.join(ROOT, 'docs/manual-manifest.json'));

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
    assert.ok(out.results.length >= 3, 'the first result no longer consumes the whole budget');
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
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tc-tc-setting-'));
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
