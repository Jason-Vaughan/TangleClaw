'use strict';

/*
 * Car V675-W1-A (#3419, #3420):
 *   (a) Global Settings keeps v6 Fleet View active across open/close, and
 *       the Bridge & Notifications panel's Reach list gets a live
 *       search/filter plus a Select visible / Clear selection helper bar.
 *   (b) Engines & Quotas gets an interactive model/reasoning-effort roster
 *       panel for the selected engine, and an Advisor quick-config card;
 *       lib/advisor.js's CURATED_KNOWLEDGE gains an operator-tips file.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration, loadEsc } = require('./helpers/lift');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const UI_PATH = path.join(__dirname, '..', 'public', 'ui.js');
const UI_SRC = fs.readFileSync(UI_PATH, 'utf8');
const BRIDGE_UI_PATH = path.join(__dirname, '..', 'public', 'bridge-settings-ui.js');
const ADVISOR_LIB_PATH = path.join(__dirname, '..', 'lib', 'advisor.js');
const esc = loadEsc();

describe('Global Settings keeps v6 Fleet View active across open/close (#3420)', () => {
  it('openGlobalSettings captures the current hash into _gsReturnHash, unless it is itself a #settings/* deep link', () => {
    const fn = liftDeclaration(UI_SRC, 'function openGlobalSettings(');
    assert.match(fn, /_gsReturnHash\s*=\s*window\.location\.hash\.startsWith\(GS_HASH_PREFIX\)\s*\?\s*''\s*:\s*window\.location\.hash/);
  });

  it('_gsShowCategory skips writing #settings/<cat> whenever a return hash is set', () => {
    const fn = liftDeclaration(UI_SRC, 'function _gsShowCategory(');
    assert.match(fn, /if\s*\(_gsReturnHash\)\s*return;/);
  });

  it('closeGlobalSettings restores _gsReturnHash via replaceState, then clears it', () => {
    const fn = liftDeclaration(UI_SRC, 'function closeGlobalSettings(');
    assert.match(fn, /if\s*\(_gsReturnHash\)\s*\{/);
    assert.match(fn, /window\.history\.replaceState\(null, '', window\.location\.pathname \+ window\.location\.search \+ _gsReturnHash\)/);
    assert.match(fn, /_gsReturnHash\s*=\s*'';/);
  });

  it('saveGlobalSettings still delegates to closeGlobalSettings (so saving also restores the route)', () => {
    const fn = liftDeclaration(UI_SRC, 'async function saveGlobalSettings(');
    assert.match(fn, /closeGlobalSettings\(\);/);
  });
});

describe('_gsShowCategory real execution never clobbers a preserved v6 route (#3420)', () => {
  /**
   * Build the GS_CATEGORIES-through-_gsWireSearchFilter block (same span
   * test/global-settings-workspace-ui.test.js's own harness uses) and run
   * it in an isolated sandbox, with `_gsReturnHash` settable from outside
   * via the returned `setReturnHash`.
   * @returns {{showCategory: Function, setReturnHash: Function, getActive: Function, historyCalls: string[], win: object}}
   */
  function loadGs() {
    const startIdx = UI_SRC.indexOf('const GS_CATEGORIES = [');
    assert.ok(startIdx > -1, 'GS_CATEGORIES must exist');
    const wireSearchDecl = liftDeclaration(UI_SRC, 'function _gsWireSearchFilter(');
    const endIdx = UI_SRC.indexOf(wireSearchDecl) + wireSearchDecl.length;
    const block = UI_SRC.slice(startIdx, endIdx);

    const historyCalls = [];
    const sections = [
      { category: 'general', hidden: false }, { category: 'storage', hidden: false },
      { category: 'engines', hidden: false }, { category: 'security', hidden: false },
      { category: 'backups', hidden: false }, { category: 'bridge', hidden: false }
    ];
    const railItems = sections.map((s) => ({ category: s.category, classes: new Set(), attrs: {} }));
    const win = { location: { hash: '' }, history: { replaceState: (_s, _t, url) => { historyCalls.push(url); win.location.hash = String(url).includes('#') ? url.slice(url.indexOf('#')) : ''; } } };
    const searchEl = { value: '' };
    const doc = {
      querySelectorAll: (sel) => {
        if (sel === '.gs-category-section') {
          return sections.map((s) => ({
            getAttribute: () => s.category,
            set hidden(v) { s.hidden = v; },
            get hidden() { return s.hidden; }
          }));
        }
        if (sel === '.gs-category-rail-item') {
          return railItems.map((r) => ({
            getAttribute: () => r.category,
            classList: { toggle: (c, on) => (on ? r.classes.add(c) : r.classes.delete(c)) },
            setAttribute: (name, v) => { r.attrs[name] = v; }
          }));
        }
        return [];
      },
      getElementById: (id) => (id === 'gsSearchFilter' ? searchEl : null)
    };
    const factory = new Function('document', 'window', `
      ${block}
      return {
        showCategory: _gsShowCategory,
        activeCategoryFromHash: _gsActiveCategoryFromHash,
        setReturnHash: (v) => { _gsReturnHash = v; },
        getActive: () => gsActiveCategory
      };
    `);
    const gs = factory(doc, win);
    return { ...gs, historyCalls, win };
  }

  it('with no return hash set, still writes #settings/<cat> (unchanged #3319 behavior)', () => {
    const gs = loadGs();
    gs.showCategory('bridge');
    assert.equal(gs.historyCalls.length, 1);
    assert.equal(gs.win.location.hash, '#settings/bridge');
  });

  it('with a return hash set (opened over a v6 route), writes nothing at all', () => {
    const gs = loadGs();
    gs.setReturnHash('#v6');
    gs.win.location.hash = '#v6';
    gs.showCategory('bridge');
    assert.equal(gs.historyCalls.length, 0, 'must never call replaceState while a return hash is held');
    assert.equal(gs.win.location.hash, '#v6', 'the real route must be left exactly as it was');
    assert.equal(gs.getActive(), 'bridge', 'the category still switches internally -- only the URL write is skipped');
  });
});

describe('Bridge & Notifications Reach list: search/filter and selection helpers (#3420)', () => {
  /** @returns {object} The published globals of public/bridge-settings-ui.js. */
  function loadBridgeSettingsUiGlobal() {
    const sandbox = { console, setTimeout, clearTimeout };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(BRIDGE_UI_PATH, 'utf8'), sandbox);
    return sandbox;
  }

  const PROJECTS = [{ id: 1, name: 'alpha' }, { id: 2, name: 'beta' }, { id: 3, name: 'gamma' }];
  const ESC = (s) => String(s);
  let G;
  beforeEach(() => { G = loadBridgeSettingsUiGlobal(); });

  /** @returns {{doc: object, ui: object}} A mounted panel with the project list upgraded too. */
  function mountedWithClickableProjectList() {
    const { doc, ids } = makeDocument(['root']);
    withIdParsingInnerHTML(ids.root, doc);
    const ui = G.tcCreateBridgeSettingsUi({
      doc, rootId: 'root', prefix: 'bs', esc: ESC, projects: PROJECTS, eventKinds: [],
      api: async (p) => (p.includes('narrowing-prompt') ? { shouldPrompt: false } : { reach: { optouts: [{ projectId: 2 }] } })
    });
    ui.mount();
    withIdParsingInnerHTML(doc.getElementById('bsProjectList'), doc);
    return { doc, ui };
  }

  it('renders the search input, select/clear buttons, and a reach summary count after loadReach()', async () => {
    const { doc, ui } = mountedWithClickableProjectList();
    await ui.loadReach();
    const html = doc.getElementById('root').innerHTML;
    assert.match(html, /id="bsProjectSearch"/);
    assert.match(html, /id="bsSelectVisibleBtn"/);
    assert.match(html, /id="bsClearSelectionBtn"/);
    assert.match(doc.getElementById('bsReachStatus').textContent, /2 project\(s\) in reach, 1 opted out/);
  });

  it('typing in the search box re-renders the list filtered to matching names only', async () => {
    const { doc, ui } = mountedWithClickableProjectList();
    await ui.loadReach();
    const search = doc.getElementById('bsProjectSearch');
    search.value = 'bet';
    const fired = search.dispatch('input');
    assert.equal(fired, true, 'a listener must actually be bound');
    const html = doc.getElementById('bsProjectList').innerHTML;
    assert.match(html, /beta/);
    assert.doesNotMatch(html, /alpha/);
    assert.doesNotMatch(html, /gamma/);
  });

  it('clearing the search box restores every project to the list', async () => {
    const { doc, ui } = mountedWithClickableProjectList();
    await ui.loadReach();
    const search = doc.getElementById('bsProjectSearch');
    search.value = 'bet';
    search.dispatch('input');
    search.value = '';
    search.dispatch('input');
    const html = doc.getElementById('bsProjectList').innerHTML;
    assert.match(html, /alpha/);
    assert.match(html, /beta/);
    assert.match(html, /gamma/);
  });

  it('"Select visible" checks only the projects matching the current search term', async () => {
    const { doc, ui } = mountedWithClickableProjectList();
    await ui.loadReach();
    const search = doc.getElementById('bsProjectSearch');
    search.value = 'al'; // matches only "alpha"
    search.dispatch('input');
    doc.getElementById('bsSelectVisibleBtn').dispatch('click');
    assert.equal(doc.getElementById('bsProjectCheck_1').checked, true, 'alpha matches "al"');
    assert.equal(doc.getElementById('bsProjectCheck_2').checked, false, 'beta does not match "al"');
    assert.equal(doc.getElementById('bsProjectCheck_3').checked, false, 'gamma does not match "al"');
  });

  it('"Clear selection" unchecks every project, visible or not', async () => {
    const { doc, ui } = mountedWithClickableProjectList();
    await ui.loadReach();
    doc.getElementById('bsProjectCheck_1').checked = true;
    doc.getElementById('bsProjectCheck_2').checked = true;
    doc.getElementById('bsProjectCheck_3').checked = true;
    doc.getElementById('bsClearSelectionBtn').dispatch('click');
    assert.equal(doc.getElementById('bsProjectCheck_1').checked, false);
    assert.equal(doc.getElementById('bsProjectCheck_2').checked, false);
    assert.equal(doc.getElementById('bsProjectCheck_3').checked, false);
  });

  it('every pre-existing element id from the notification policy / channel sections is unchanged (dispatch requirement)', () => {
    const src = fs.readFileSync(BRIDGE_UI_PATH, 'utf8');
    for (const id of [
      '${p}ReachStatus', '${p}NarrowingPrompt', '${p}NarrowingPromptText', '${p}NarrowingPromptDismiss',
      '${p}ProjectList', '${p}ReachOptOutBtn', '${p}ReachOptInBtn', '${p}ProjectCheck_${project.id}',
      '${p}PolicyStatus', '${p}PolicyScope', '${p}PolicyList', '${p}PolicyToggle_${kind}', '${p}PolicyClear_${kind}',
      '${p}ChannelsStatus', '${p}ChannelList', '${p}NewChannelId', '${p}NewChannelName', '${p}NewChannelMode',
      '${p}RegisterChannelBtn'
    ]) {
      assert.ok(src.includes(id), `missing pre-existing id: ${id}`);
    }
  });
});

describe('_loadEngineInventorySection: model & reasoning-effort roster panel (#3419)', () => {
  it('renders a model selector then loads the effort selector for the default model', async () => {
    const effortSrc = [
      liftDeclaration(UI_SRC, 'async function _loadEngineInventorySection('),
      liftDeclaration(UI_SRC, 'async function _loadEngineModelEffortPanel('),
      liftDeclaration(UI_SRC, 'async function _loadEngineEffortSelector(')
    ].join('\n');

    const nodes = {};
    const makeNode = (id) => (nodes[id] = { id, innerHTML: '', _listeners: {}, addEventListener(type, fn) { this._listeners[type] = fn; }, value: '' });
    const docStub = { getElementById: (id) => nodes[id] || null };
    const panel = makeNode('gsEngineModelEffortPanel');
    const effortBody = makeNode('gsEngineEffortBody');
    // The real DOM auto-selects a freshly-rendered <select>'s first <option>
    // as its .value; this stand-in doesn't parse HTML, so it is set to match
    // what the real render below produces (its first model, "model-a") —
    // the same thing the code's own `modelSelect.value` read depends on.
    const modelSelect = makeNode('gsEngineModelSelect');
    modelSelect.value = 'model-a';

    const apiCalls = [];
    const apiImpl = async (url) => {
      apiCalls.push(url);
      if (url.includes('/models')) {
        return { state: 'ok', models: [{ id: 'model-a', label: 'Model A', available: true }, { id: 'model-b', label: 'Model B', available: false, reason: 'x' }] };
      }
      if (url.includes('/effort')) {
        return { state: 'ok', perModel: true, defaultLevel: 'medium', levels: [{ id: 'low', label: 'Low', available: true }, { id: 'medium', label: 'Medium', available: true }] };
      }
      return null;
    };

    const fn = new Function('document', 'api', 'esc', `${effortSrc}\nreturn _loadEngineInventorySection === undefined ? _loadEngineModelEffortPanel : _loadEngineModelEffortPanel;`);
    // Call _loadEngineModelEffortPanel directly (it is the one that renders
    // the model select AND triggers the effort load) rather than the whole
    // _loadEngineInventorySection, which also needs a real container and
    // the inventory endpoint -- that larger surface is PRR-B-pinned already
    // in test/global-engine-settings-ui.test.js and is not this file's job.
    const loadPanel = fn(docStub, apiImpl, esc);
    await loadPanel('engine-x');

    assert.ok(apiCalls.some((u) => u === '/api/engines/engine-x/models'));
    assert.match(panel.innerHTML, /id="gsEngineModelSelect"/);
    assert.match(panel.innerHTML, /value="model-a"[^]*?Model A/);
    assert.match(panel.innerHTML, /value="model-b" disabled[^]*?Model B \(unavailable\)/);

    // The model select's own change handler was wired; its FIRST load fires
    // immediately for the default (first) model.
    assert.ok(apiCalls.some((u) => u === '/api/engines/engine-x/effort?model=model-a'));
    assert.match(effortBody.innerHTML, /id="gsEngineEffortSelect"/);
    assert.match(effortBody.innerHTML, /value="medium" selected/);
  });

  it('reports no roster rather than throwing when the engine offers none', async () => {
    const src = liftDeclaration(UI_SRC, 'async function _loadEngineModelEffortPanel(');
    const nodes = { gsEngineModelEffortPanel: { innerHTML: '' } };
    const docStub = { getElementById: (id) => nodes[id] || null };
    const fn = new Function('document', 'api', 'esc', `${src}\nreturn _loadEngineModelEffortPanel;`)(
      docStub, async () => ({ state: 'ok', models: [] }), esc
    );
    await fn('engine-x');
    assert.match(nodes.gsEngineModelEffortPanel.innerHTML, /No model roster/);
  });
});

describe('Advisor quick-config card (#3419, picker rebuilt live by #3441)', () => {
  // #3441 removed the hardcoded ADVISOR_MODEL_PRESETS array (the issue's own
  // explicit ask) in favor of a live fetch against the Advisor's configured
  // engine's real catalog -- this describe block's own two tests below
  // exercise the new behavior; test/advisor-discord-ip-and-ratelimit.test.js
  // is unrelated (#3444, a different car, same "Advisor" name).
  // #3441 (Architect Ruling A683-3441-2) rebuilt this card again on top of
  // the shared `_renderModelEffortPicker`/`_renderEffortSelect` cascade
  // (the same helper the Global Defaults card uses) to add a real
  // reasoning-effort picker -- all three declarations are lifted together,
  // the same "grep every isolated lift" discipline this repo's own
  // learnings require for a free FUNCTION reference, not just a free
  // variable.
  const liftAdvisorCard = () => [
    liftDeclaration(UI_SRC, 'async function _loadAdvisorQuickConfigCard('),
    liftDeclaration(UI_SRC, 'async function _renderModelEffortPicker('),
    liftDeclaration(UI_SRC, 'async function _renderEffortSelect(')
  ].join('\n');

  it('renders a live Model+Effort picker fed from the configured engine\'s catalog, current model/effort, and Discord Advisor running status', async () => {
    const src = liftAdvisorCard();
    const nodes = {};
    const makeNode = (id) => (nodes[id] = { id, innerHTML: '', _listeners: {}, addEventListener(type, fn) { this._listeners[type] = fn; }, value: '', textContent: '' });
    makeNode('gsAdvisorQuickConfigCard');
    makeNode('gsAdvisorModelEffortBody');
    makeNode('gsAdvisorEffortBody');
    makeNode('gsAdvisorModelPresetHint');
    makeNode('gsAdvisorModelPresetSaveBtn');
    // Same reasoning as the engine-inventory panel's own test above: the
    // real DOM auto-selects a freshly-rendered <select>'s first <option>,
    // this non-parsing stand-in does not, so it is pre-set to match what
    // the render below actually produces.
    makeNode('gsAdvisorModel').value = 'sonnet';
    const docStub = { getElementById: (id) => nodes[id] || null };
    const apiCalls = [];
    const apiImpl = async (url) => {
      apiCalls.push(url);
      if (url === '/api/advisor/settings') return { engine: 'claude', model: 'sonnet', effort: 'high', autoStart: false };
      if (url === '/api/advisor/status') return { exists: true };
      if (url === '/api/engines/claude/models') {
        return { models: [{ id: 'haiku', label: 'Haiku', available: true }, { id: 'sonnet', label: 'Sonnet', available: true }] };
      }
      if (url === '/api/engines/claude/effort?model=sonnet') {
        return { levels: [{ id: 'low', label: 'Low', available: true }, { id: 'high', label: 'High', available: true }] };
      }
      return null;
    };
    const fn = new Function('document', 'api', 'esc', `${src}\nreturn _loadAdvisorQuickConfigCard;`)(docStub, apiImpl, esc);
    await fn();
    assert.ok(apiCalls.includes('/api/engines/claude/models'), 'reads the configured engine\'s own live catalog');
    assert.ok(apiCalls.includes('/api/engines/claude/effort?model=sonnet'), 'reads the effort roster for the pre-selected model');
    assert.match(nodes.gsAdvisorQuickConfigCard.innerHTML, /Status: running/);
    assert.match(nodes.gsAdvisorModelEffortBody.innerHTML, /<select class="form-select" id="gsAdvisorModel">/);
    assert.match(nodes.gsAdvisorModelEffortBody.innerHTML, /value="sonnet" selected/);
    assert.match(nodes.gsAdvisorEffortBody.innerHTML, /id="gsAdvisorEffort"/);
    assert.match(nodes.gsAdvisorEffortBody.innerHTML, /value="high" selected/);
  });

  it('defaults the catalog read to claude when the Advisor has no engine pinned yet', async () => {
    const src = liftAdvisorCard();
    const nodes = {};
    const makeNode = (id) => (nodes[id] = { id, innerHTML: '', _listeners: {}, addEventListener() {}, value: '', textContent: '' });
    makeNode('gsAdvisorQuickConfigCard');
    makeNode('gsAdvisorModelEffortBody');
    makeNode('gsAdvisorEffortBody');
    makeNode('gsAdvisorModel');
    makeNode('gsAdvisorModelPresetHint');
    makeNode('gsAdvisorModelPresetSaveBtn');
    const docStub = { getElementById: (id) => nodes[id] || null };
    const apiCalls = [];
    const apiImpl = async (url) => {
      apiCalls.push(url);
      if (url === '/api/advisor/settings') return { engine: null, model: null, effort: null, autoStart: false };
      if (url === '/api/advisor/status') return { exists: false };
      if (url === '/api/engines/claude/models') return { models: [] };
      if (url.startsWith('/api/engines/claude/effort')) return { levels: [] };
      return null;
    };
    const fn = new Function('document', 'api', 'esc', `${src}\nreturn _loadAdvisorQuickConfigCard;`)(docStub, apiImpl, esc);
    await fn();
    assert.ok(apiCalls.includes('/api/engines/claude/models'));
  });

  it('offers the same presets as a datalist on the control bar\'s own Model input (public/api-helper.js)', () => {
    const apiHelperSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
    const fn = liftDeclaration(apiHelperSrc, 'function tcAdvisorControlBarMarkup(');
    assert.match(fn, /list="\$\{p\}ModelPresetList"/);
    for (const id of ['claude-haiku-4-5', 'haiku', 'claude-sonnet-4-6', 'sonnet', 'grok-4.7', 'gpt-5.4-mini']) {
      assert.match(fn, new RegExp(`<option value="${id.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}">`));
    }
  });
});

describe('lib/advisor.js CURATED_KNOWLEDGE: operator tips file (#3419)', () => {
  const advisorSrc = fs.readFileSync(ADVISOR_LIB_PATH, 'utf8');

  it('declares the new knowledge file', () => {
    assert.match(advisorSrc, /'knowledge\/tangleclaw-operator-tips-and-workflows\.md':/);
  });

  it('covers every topic the dispatch named', () => {
    const start = advisorSrc.indexOf("'knowledge/tangleclaw-operator-tips-and-workflows.md':");
    assert.ok(start > -1);
    const end = advisorSrc.indexOf('\n});', start);
    const text = advisorSrc.slice(start, end);
    for (const topic of [
      'v6 Fleet View', 'Under the Hood', 'ghost-text autocomplete', 'Send Immediately', 'Alt+M',
      'Multi-Engine Fleet Roles', 'Medusa switchboard', 'Dual R-Gate', 'Testament'
    ]) {
      assert.match(text, new RegExp(topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), `missing topic: ${topic}`);
    }
  });

  it('is written to the sandbox by ensureAdvisorSandbox, same as every other curated file', () => {
    const advisor = require('../lib/advisor');
    const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-advisor-tips-'));
    try {
      advisor.ensureAdvisorSandbox(tmp);
      assert.ok(fs.existsSync(path.join(tmp, 'knowledge', 'tangleclaw-operator-tips-and-workflows.md')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
