'use strict';

/*
 * #3319 — Global Settings rebuilt from a skinny 440px modal into a
 * full-screen workspace with a left-hand category rail (General & Server,
 * Storage & System Health, Engines & Quotas, Security & Auth, Backups &
 * Maintenance, Bridge & Notifications — the charter's own list), a search
 * box that filters across every category, and a deep-linkable `#settings/
 * <category>` hash. Every existing control/id/handler from the old modal
 * must survive unchanged (`saveGlobalSettings`/`closeGlobalSettings`/
 * `openGlobalSettings` and every `gs*`-prefixed id other test files already
 * assert on), so this file does not re-test those — only what #3319 added.
 *
 * `public/ui.js` renders via innerHTML strings with many top-level
 * dependencies (state, esc, api, apiMutate), so — matching this repo's own
 * established convention for this file (see test/settings-credential.test.js)
 * — the markup/wiring shape is pinned with structural source assertions.
 * The new rail/search/hash logic (`_gsShowCategory`, `_gsApplySearchFilter`,
 * `_gsActiveCategoryFromHash`) is small and free of DOM-mutation side
 * effects beyond simple property/attribute writes, so it is additionally
 * lifted and run against a minimal hand-built fake document/window to pin
 * real behavior, not just source shape.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');
require('../public/api-helper.js'); // the lifted pickers call its helpers

const UI_PATH = path.join(__dirname, '..', 'public', 'ui.js');
const UI_SRC = fs.readFileSync(UI_PATH, 'utf8');
const HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');
const CSS_PATH = path.join(__dirname, '..', 'public', 'style.css');
const SESSION_HTML_PATH = path.join(__dirname, '..', 'public', 'session.html');
const API_HELPER_PATH = path.join(__dirname, '..', 'public', 'api-helper.js');

const CATEGORIES = ['general', 'storage', 'engines', 'security', 'backups', 'bridge'];

describe('Global Settings workspace markup (#3319)', () => {
  let html;
  let modalBlock;

  before(() => {
    html = fs.readFileSync(HTML_PATH, 'utf8');
    const start = html.indexOf('<div class="modal-backdrop" id="globalSettingsModal">');
    assert.ok(start > -1, 'globalSettingsModal must exist');
    const end = html.indexOf('<!-- Setup Wizard Overlay -->', start);
    assert.ok(end > start, 'could not bound the Global Settings modal block');
    modalBlock = html.slice(start, end);
  });

  it('is a true full-viewport page, not the old bounded 440px box', () => {
    assert.doesNotMatch(modalBlock, /max-width:\s*440px/);
    assert.match(modalBlock, /position:\s*fixed;\s*inset:\s*0/);
    assert.match(modalBlock, /width:\s*100vw;\s*height:\s*100vh/);
  });

  it('carries the global-settings-modal class for the new CSS layout rules', () => {
    assert.match(modalBlock, /class="modal-content global-settings-modal"/);
  });

  it('has a search input and a dedicated close button, both with accessible labels', () => {
    assert.match(modalBlock, /id="gsSearchFilter"/);
    assert.match(modalBlock, /aria-label="Search Global Settings"/);
    assert.match(modalBlock, /id="globalSettingsCloseBtn"/);
    assert.match(modalBlock, /aria-label="Close Global Settings"/);
  });

  it('has exactly the 6 charter categories in the rail, each with a stable id', () => {
    for (const cat of CATEGORIES) {
      assert.match(modalBlock, new RegExp(`data-gs-category="${cat}"`),
        `rail is missing category "${cat}"`);
    }
    const railButtons = modalBlock.match(/data-gs-category="[a-z]+"/g) || [];
    assert.equal(railButtons.length, CATEGORIES.length,
      'rail must declare each category exactly once');
  });

  it('still has the Cancel/Save actions, unchanged ids', () => {
    assert.match(modalBlock, /id="globalSettingsCancelBtn"/);
    assert.match(modalBlock, /id="globalSettingsSaveBtn"/);
  });

  it('still has the #globalSettingsBody content pane the save/load code targets', () => {
    assert.match(modalBlock, /id="globalSettingsBody"/);
  });

  it('has a hidden-by-default "No matching settings" empty state for the search box (#3664)', () => {
    assert.match(modalBlock, /id="gsSearchEmptyState"[^>]*hidden/);
    assert.match(modalBlock, /No matching settings/);
  });
});

describe('Global Settings workspace CSS (#3319)', () => {
  let css;

  before(() => {
    css = fs.readFileSync(CSS_PATH, 'utf8');
  });

  it('defines the full-viewport flex-column shell, mirroring .settings-modal', () => {
    assert.match(css, /\.modal-content\.global-settings-modal\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.modal-content\.global-settings-modal\s*\{[^}]*flex-direction:\s*column/s);
  });

  it('defines the rail and content pane as a row, and a narrow-viewport collapse', () => {
    // #3346 extended this selector with a `.ps-category-rail` sibling (the
    // project Settings modal's own rail) rather than duplicating the rule
    // body — `[^{]*` tolerates the trailing `, .ps-category-rail` before
    // the `{` either way.
    assert.match(css, /\.gs-category-rail\b[^{]*\{/);
    assert.match(css, /\.gs-workspace-content\b[^{]*\{/);
    assert.match(css, /@media \(max-width:\s*720px\)\s*\{[^]*\.gs-category-rail/);
  });

  it('uses this app\'s real theme variables, not guessed/undefined ones', () => {
    const railBlock = css.slice(css.indexOf('.gs-category-rail'), css.indexOf('.gs-workspace-content'));
    assert.doesNotMatch(railBlock, /--border-color\b/, 'this app uses --border, not --border-color');
    assert.doesNotMatch(railBlock, /--accent\b/, 'this app uses --primary, not --accent');
    assert.doesNotMatch(railBlock, /--hover-bg\b/, 'this app uses --elevated-bg for hover states');
  });

  it('hides a non-active/non-matching category section out of layout entirely', () => {
    // #3346 extended this selector with a `.ps-category-section[hidden]`
    // sibling, same reasoning as the rail selector above.
    assert.match(css, /\.gs-category-section\[hidden\][^{]*\{\s*display:\s*none;\s*\}/);
  });
});

describe('openGlobalSettings() re-bucketing and the new storage field (#3319)', () => {
  let src;
  let fn;

  before(() => {
    src = fs.readFileSync(UI_PATH, 'utf8');
    fn = liftDeclaration(src, 'function openGlobalSettings(');
  });

  it('wraps every section in a <section data-gs-category> with balanced open/close tags', () => {
    const opens = (fn.match(/<section class="gs-category-section"/g) || []).length;
    const closes = (fn.match(/^\s*<\/section>\s*$/gm) || []).length;
    assert.ok(opens > 0, 'must have at least one category section');
    assert.equal(opens, closes, 'every <section> opened in the template must be closed');
  });

  it('declares every one of the 6 charter categories at least once', () => {
    for (const cat of CATEGORIES) {
      assert.match(fn, new RegExp(`data-gs-category="${cat}"`), `missing section for "${cat}"`);
    }
  });

  it('keeps every existing control the save/load handlers depend on, unchanged by id', () => {
    // gsTailscaleMode is deliberately excluded here: it is rendered by a
    // separate renderTailscaleModeSetting(c) call interpolated into this
    // template, so its id literal lives in THAT function's own source, not
    // openGlobalSettings's — saveGlobalSettings's own test below already
    // covers that the Save handler still reads it.
    //
    // gsDefaultEngine moved out of this template and into the "Global
    // Project Defaults" card (#3441), loaded by _loadGlobalDefaultsCard()
    // the same deferred-container way gsEngineSettingsContainer already
    // works — gsGlobalDefaultsCard is that container's own id, present
    // here same as gsEngineSettingsContainer is; saveGlobalSettings still
    // reads #gsDefaultEngine by id regardless of which function rendered it.
    const existingIds = [
      'gsTheme', 'gsPeekMode', 'gsChimeMuted', 'gsGlobalDefaultsCard', 'gsProjectsDir',
      'gsPortScannerEnabled', 'gsPortScannerInterval', 'gsStripAiCoauthors',
      'gsServiceTokenEnabled', 'gsBindAllInterfaces',
      'gsOperatorBridgeSection', 'gsBridgeStepUpSection', 'gsBridgeSettingsSection',
      'gsIsolationOverrideSection', 'gsEngineSettingsContainer', 'gsRestartBtn',
      'gsRecoveryCodesSection', 'gsViewAccessSection'
    ];
    for (const id of existingIds) {
      assert.match(fn, new RegExp(`id="${id}"`), `must still render #${id}`);
    }
  });

  it('draws the view-only access panel into its section (#3836)', () => {
    assert.match(fn, /tcCreateViewAccessPanel\(\{ rootId: 'gsViewAccessSection'/);
  });

  it('renders the Tailscale mode setting inside the "security" category (via its own helper call)', () => {
    const securityStart = fn.indexOf('data-gs-category="security"');
    const securityEnd = fn.indexOf('</section>', securityStart);
    const securityBlock = fn.slice(securityStart, securityEnd);
    assert.match(securityBlock, /renderTailscaleModeSetting\(c\)/);
  });

  it('places the new storage threshold field inside the "storage" category only', () => {
    const storageSection = fn.slice(
      fn.indexOf('data-gs-category="storage"'),
      fn.indexOf('</section>', fn.indexOf('data-gs-category="storage"'))
    );
    assert.match(storageSection, /id="gsStorageWarningThresholdPct"/);
    assert.match(storageSection, /min="50"/);
    assert.match(storageSection, /max="98"/);

    // And nowhere else.
    const occurrences = (fn.match(/id="gsStorageWarningThresholdPct"/g) || []).length;
    assert.equal(occurrences, 1);
  });

  it('defaults the storage threshold to 85 and clamps to [50, 98] when reading config', () => {
    assert.match(src, /storageWarningThresholdPct\s*=\s*Math\.min\(98,\s*Math\.max\(50,/);
    assert.match(src, /\?\?\s*c\.storageWarningThresholdPct\s*\?\?\s*85/);
  });

  it('shows a "not yet active" caveat on the storage field until the backend recognizes either field name (Critic finding, Car V667-W1-A)', () => {
    assert.match(src, /storageThresholdPersists\s*=\s*\n?\s*c\.diskWarningThresholdPercent !== undefined \|\| c\.storageWarningThresholdPct !== undefined/);
    const storageSection = fn.slice(
      fn.indexOf('data-gs-category="storage"'),
      fn.indexOf('</section>', fn.indexOf('data-gs-category="storage"'))
    );
    assert.match(storageSection, /storageThresholdPersists \? '' : '<br><strong>Not yet active:/);
  });

  it('shows a "Loading…" placeholder for the Advisor cards, like their sibling cards, rather than rendering bare empty (#3664)', () => {
    // Both cards' real content is filled in only after _loadEngineInventorySection's
    // own fetch resolves (lib/ui.js#_loadEngineInventorySection calling
    // _loadAdvisorQuickConfigCard/_loadAdvisorPolicyCard) -- a bare `<div
    // id="..."></div>` with no placeholder read as "zero body content" for
    // the whole window before that fetch completes, the exact #3664 symptom.
    assert.match(fn, /id="gsAdvisorQuickConfigCard"><div class="form-hint">Loading…<\/div><\/div>/);
    assert.match(fn, /id="gsAdvisorPolicyCard"><div class="form-hint">Loading…<\/div><\/div>/);
  });

  it('declares gsAdvisorQuickConfigCard/gsAdvisorPolicyCard exactly once each across the whole file (#3664)', () => {
    // _loadEngineInventorySection used to re-declare both ids a second time
    // inside its own fetched container markup -- dead, duplicate-id markup
    // that getElementById's document-order resolution always skipped past,
    // since the real cards above render earlier in the DOM.
    assert.equal((src.match(/id="gsAdvisorQuickConfigCard"/g) || []).length, 1);
    assert.equal((src.match(/id="gsAdvisorPolicyCard"/g) || []).length, 1);
  });

  it('selects the initial category on every open, but does NOT re-wire the rail/search box', () => {
    assert.match(fn, /_gsShowCategory\(_gsActiveCategoryFromHash\(\) \|\| 'general'\)/);
    // Critic cumulative review, Car V667-W1-A: the rail and search box are
    // static markup outside #globalSettingsBody, so wiring them from inside
    // openGlobalSettings() would stack a fresh listener on every open. They
    // are wired exactly once at module load instead — see the two "wires
    // exactly once at module load" tests below.
    assert.doesNotMatch(fn, /_gsWireCategoryRail\(\);/);
    assert.doesNotMatch(fn, /_gsWireSearchFilter\(\);/);
  });
});

describe('Rail/search wiring happens exactly once, not on every open (#3319)', () => {
  let src;

  before(() => {
    src = fs.readFileSync(UI_PATH, 'utf8');
  });

  it('_gsWireCategoryRail() and _gsWireSearchFilter() are each called exactly once in the whole file', () => {
    const wireRailCalls = (src.match(/_gsWireCategoryRail\(\);/g) || []).length;
    const wireSearchCalls = (src.match(/_gsWireSearchFilter\(\);/g) || []).length;
    assert.equal(wireRailCalls, 1, '_gsWireCategoryRail() must be called exactly once (module load), never from openGlobalSettings()');
    assert.equal(wireSearchCalls, 1, '_gsWireSearchFilter() must be called exactly once (module load), never from openGlobalSettings()');
  });

  it('that one call site sits in the top-level event-wiring block, not inside a function', () => {
    const idx = src.indexOf('_gsWireCategoryRail();');
    assert.ok(idx > -1);
    // Top-level statements in this file are not indented; a call wired
    // inside openGlobalSettings() or any other function would be indented.
    const lineStart = src.lastIndexOf('\n', idx) + 1;
    assert.equal(src.slice(lineStart, idx), '', 'the call must be a top-level, unindented statement');
  });
});

describe('saveGlobalSettings() sends the storage threshold under its canonical name only (#3319/#3318)', () => {
  let fn;

  before(() => {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    fn = liftDeclaration(src, 'async function saveGlobalSettings(');
  });

  it('sends only diskWarningThresholdPercent — PATCH /api/config refuses 400 if both names are present', () => {
    assert.match(fn, /diskWarningThresholdPercent:\s*storageThresholdPct/);
    assert.doesNotMatch(fn, /storageWarningThresholdPct:/);
  });

  it('clamps a manually-typed out-of-range or non-numeric value before sending it', () => {
    assert.match(fn, /parseInt\(storageThresholdEl\.value,\s*10\)/);
    assert.match(fn, /Math\.min\(98,\s*Math\.max\(50,\s*isNaN\(storageThresholdRaw\)\s*\?\s*85\s*:\s*storageThresholdRaw\)\)/);
  });

  it('still sends every pre-existing field unchanged', () => {
    for (const key of [
      'theme:', 'peekMode:', 'chimeMuted:', 'defaultEngine:', 'projectsDir:',
      'portScannerEnabled:', 'portScannerIntervalMs:', 'stripAiCoauthors:',
      'serviceTokenEnabled:', 'tailscaleMode:'
    ]) {
      assert.match(fn, new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
  });
});

/*
 * #3441 PRR-B R-Gate FINAL B2: the Engines & Quotas model/effort picker
 * renders asynchronously (its own engine-catalog fetch), so Save is
 * reachable before `#gsDefaultModel`/`#gsDefaultEffort` exist. Lifted and
 * RUN (not just source-pinned) against a minimal fake document, because the
 * bug is a runtime behavior (what the PATCH body actually contains when a
 * select is absent), not a shape a regex over the source could prove.
 */
describe('saveGlobalSettings() does not erase defaultModel/defaultEffort before the async picker has loaded (#3441 PRR-B R-Gate FINAL B2)', () => {
  function makeEl(overrides = {}) {
    return { value: '', checked: false, disabled: false, dataset: {}, trim() { return this.value; }, ...overrides };
  }

  /**
   * Run the real `saveGlobalSettings` against a fake document, optionally
   * including the model/effort selects (simulating the picker having
   * finished loading), and capture the PATCH body `apiMutate` received.
   * @param {boolean} pickerLoaded
   * @param {object} [stored] - The settings as stored.
   * @returns {Promise<object>} The patch body.
   */
  async function runSave(pickerLoaded, stored = {}) {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    const fn = `${liftDeclaration(src, 'function _changedModelAndEffort(')}\n${liftDeclaration(src, 'async function saveGlobalSettings(')}`;
    const nodes = {
      gsPortScannerInterval: makeEl({ value: '60' }),
      gsStorageWarningThresholdPct: makeEl({ value: '85' }),
      gsTheme: makeEl({ value: 'dark' }),
      gsPeekMode: makeEl({ value: 'hover' }),
      gsChimeMuted: makeEl({ checked: false }),
      gsDefaultEngine: makeEl({ value: 'claude' }),
      gsProjectsDir: makeEl({ value: '/projects' }),
      gsPortScannerEnabled: makeEl({ checked: true }),
      gsStripAiCoauthors: makeEl({ checked: false }),
      gsServiceTokenEnabled: makeEl({ checked: false }),
      gsTailscaleMode: makeEl({ checked: false }),
      gsBindAllInterfaces: null
    };
    if (pickerLoaded) {
      nodes.gsDefaultModel = makeEl({ value: 'claude-opus-5-5' });
      nodes.gsDefaultEffort = makeEl({ value: 'high' });
    }
    let sentPatch = null;
    const sandbox = {
      document: { getElementById: (id) => (Object.prototype.hasOwnProperty.call(nodes, id) ? nodes[id] : null) },
      apiMutate: async (url, method, patch) => { sentPatch = patch; return { config: {}, warnings: [] }; },
      state: { config: stored },
      applyTheme: () => {},
      showToast: () => {},
      closeGlobalSettings: () => {}
    };
    const fullFn = new Function(...Object.keys(sandbox), `${fn}\nreturn saveGlobalSettings;`)(...Object.values(sandbox));
    await fullFn();
    return sentPatch;
  }

  it('omits defaultModel/defaultEffort entirely while the picker has not rendered its selects yet', async () => {
    const patch = await runSave(false);
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'defaultModel'), false,
      'an absent select must not be sent as null, which would erase a saved default');
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'defaultEffort'), false);
  });

  it('sends the operator\'s real choice once the picker has rendered', async () => {
    const patch = await runSave(true);
    assert.equal(patch.defaultModel, 'claude-opus-5-5');
    assert.equal(patch.defaultEffort, 'high');
  });

  it('saves another setting without the stored model, so a model that cannot be confirmed does not block it (#4265)', async () => {
    const patch = await runSave(true, { defaultModel: 'claude-opus-5-5', defaultEffort: 'high' });
    assert.deepEqual(Object.keys(patch).filter((key) => /^default(Model|Effort)$/.test(key)), []);
    assert.equal(patch.theme, 'dark');
    assert.deepEqual(await runSave(true, { defaultModel: 'claude-opus-5-5', defaultEffort: 'low' }).then(({ defaultModel, defaultEffort }) => ({ defaultModel, defaultEffort })),
      { defaultModel: undefined, defaultEffort: 'high' });
  });
});

describe('the Global Project Defaults card shows the stored model for its own engine only (#4265)', () => {
  it('keeps it out of the picker of another engine', () => {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    const engine = { value: 'codex', addEventListener(type, fn) { this.change = fn; } };
    const drawn = [];
    const load = new Function('document', 'state', 'buildEngineOptions', '_renderModelEffortPicker', `${liftDeclaration(src, 'function _loadGlobalDefaultsCard(')}\nreturn _loadGlobalDefaultsCard;`)(
      { getElementById: (id) => (id === 'gsDefaultEngine' ? engine : {}) }, { config: { defaultEngine: 'codex', defaultModel: 'gpt-5', defaultEffort: 'high' }, engines: [] }, () => '', (...args) => drawn.push(args.slice(2)));
    load();
    for (const other of ['claude', 'codex']) { engine.value = other; engine.change(); }
    assert.deepEqual(drawn, [['codex', 'gpt-5', 'high'], ['claude', null, null], ['codex', 'gpt-5', 'high']]);
  });
});

/*
 * #3441 PRR-A R-Gate re-review W2: on an engine change, `_renderModelEffortPicker`
 * must clear the PREVIOUS engine's Model/Effort selects SYNCHRONOUSLY, before
 * its own async catalog fetch resolves -- otherwise a quick save mid-fetch
 * can pair the newly-selected engine with the old engine's stale model/effort
 * values (still present in the DOM) and fail validation, or worse, silently
 * persist a mismatched pair. Lifted and RUN against a fake document/api,
 * inspecting `body.innerHTML` in the synchronous window before the fake
 * `api()` call's promise is allowed to resolve.
 */
describe('_renderModelEffortPicker clears stale selects before its async catalog fetch resolves (#3441 PRR-A R-Gate re-review W2)', () => {
  it('replaces the previous engine\'s Model/Effort selects with a loading placeholder before awaiting the new catalog', async () => {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    // #3518: `_renderModelEffortPicker`/`_renderEffortSelect` now close over
    // a module-level generation map and two helper functions -- free
    // FUNCTION/variable references this lift must supply too (same
    // discipline as the Advisor-card lift in
    // test/admin-fleet-and-advisor-ui.test.js).
    const genMapSrc = liftDeclaration(src, 'const modelEffortRenderGeneration');
    const claimGenSrc = liftDeclaration(src, 'function _claimModelEffortGeneration(');
    const stillCurrentSrc = liftDeclaration(src, 'function _modelEffortStillCurrent(');
    const fn = liftDeclaration(src, 'async function _renderModelEffortPicker(');
    const effortSrc = liftDeclaration(src, 'async function _renderEffortSelect(');
    const body = { innerHTML: '<select id="gsDefaultModel"><option value="codex-old-model" selected>Old</option></select>' };
    const makeNode = (id) => ({ id, innerHTML: '', value: '', _listeners: {}, addEventListener(type, fn) { this._listeners[type] = fn; } });
    const nodes = { gsDefaultModelEffortBody: body, gsDefaultModel: makeNode('gsDefaultModel'), gsDefaultEffortBody: makeNode('gsDefaultEffortBody') };
    let resolveFetch;
    const fetchGate = new Promise((resolve) => { resolveFetch = resolve; });
    const docStub = { getElementById: (id) => nodes[id] || null };
    const apiImpl = async (url) => { await fetchGate; return { models: [] }; };
    const fn2 = new Function('document', 'api', 'esc', `${genMapSrc}\n${claimGenSrc}\n${stillCurrentSrc}\n${effortSrc}\n${fn}\nreturn _renderModelEffortPicker;`)(docStub, apiImpl, (s) => s);
    const pending = fn2('gsDefaultModelEffortBody', 'gsDefault', 'claude', null, null);
    // The synchronous portion of the async function (everything up to its
    // first `await`) has already run by the time `fn2(...)` returns a
    // promise -- this is the exact window a quick save could land in.
    assert.doesNotMatch(body.innerHTML, /codex-old-model/, 'the previous engine\'s stale select must not survive into the fetch window');
    assert.match(body.innerHTML, /Loading/);
    resolveFetch();
    await pending;
  });

  // #3501: PRR-A identified this exact overlap on PR #3498 — when multiple
  // catalog requests for the same body are in flight, an older response
  // arriving after a newer one must never overwrite the newer picker
  // state. #3518 (b4f674183) already gives `_renderModelEffortPicker` the
  // generation guard this needs — `test/engine-model-picker.test.js`
  // already proves the mechanism for the non-underscored, Launch-modal
  // `renderModelEffortPicker` — but nothing proved it for THIS
  // underscore-prefixed Global Settings function specifically, which is
  // the exact one #3501's own "Suggested implementation" names. This is
  // that missing regression, not a new fix: the production code already
  // does the right thing, verified directly here for the first time.
  it('an older, slower catalog fetch never overwrites a newer one\'s render for the same body (#3501 overlap regression)', async () => {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    const genMapSrc = liftDeclaration(src, 'const modelEffortRenderGeneration');
    const claimGenSrc = liftDeclaration(src, 'function _claimModelEffortGeneration(');
    const stillCurrentSrc = liftDeclaration(src, 'function _modelEffortStillCurrent(');
    const fn = liftDeclaration(src, 'async function _renderModelEffortPicker(');
    const effortSrc = liftDeclaration(src, 'async function _renderEffortSelect(');
    const makeNode = (id) => ({ id, innerHTML: '', value: '', _listeners: {}, addEventListener(type, handler) { this._listeners[type] = handler; } });
    const nodes = {
      gsDefaultModelEffortBody: makeNode('gsDefaultModelEffortBody'),
      gsDefaultModel: makeNode('gsDefaultModel'),
      gsDefaultEffortBody: makeNode('gsDefaultEffortBody')
    };
    const docStub = { getElementById: (id) => nodes[id] || null };
    let resolveSlow, resolveFast;
    const slowGate = new Promise((resolve) => { resolveSlow = resolve; });
    const fastGate = new Promise((resolve) => { resolveFast = resolve; });
    const apiImpl = async (url) => {
      if (url === '/api/engines/engine-slow/models') { await slowGate; return { models: [{ id: 'slow-model', label: 'Slow', available: true }] }; }
      if (url === '/api/engines/engine-fast/models') { await fastGate; return { models: [{ id: 'fast-model', label: 'Fast', available: true }] }; }
      // The effort half of each call: resolved immediately, so the models
      // fetch above is the only contested resource this test is about.
      return { levels: [] };
    };
    const esc = (s) => s;
    const fn2 = new Function('document', 'api', 'esc',
      `${genMapSrc}\n${claimGenSrc}\n${stillCurrentSrc}\n${effortSrc}\n${fn}\nreturn _renderModelEffortPicker;`)(docStub, apiImpl, esc);
    // Two rapid selections into the SAME body: the first (slow) call's
    // models fetch is still in flight when the second (fast) one starts.
    const slowCall = fn2('gsDefaultModelEffortBody', 'gsDefault', 'engine-slow', null, null);
    const fastCall = fn2('gsDefaultModelEffortBody', 'gsDefault', 'engine-fast', null, null);
    // The newer (fast) call's fetch resolves first, same order a real
    // browser would deliver these in.
    resolveFast();
    await fastCall;
    assert.match(nodes.gsDefaultModelEffortBody.innerHTML, /fast-model/);
    // The OLDER (slow) call's fetch finally resolves after the fact — it
    // must not clobber the fast call's already-painted, newer result.
    resolveSlow();
    await slowCall;
    assert.match(nodes.gsDefaultModelEffortBody.innerHTML, /fast-model/);
    assert.doesNotMatch(nodes.gsDefaultModelEffortBody.innerHTML, /slow-model/);
  });
});

describe('_loadMedusaHubStatusCard (#3610 Part 1) — Medusa Hub version & status in Settings', () => {
  /**
   * Run the real function against a fake document/window/api.
   * @param {object|null} apiResponse - What the fake `api()` resolves to.
   * @param {object} [opts]
   * @param {boolean} [opts.missingCard] - Omit gsMedusaHubSection entirely.
   * @param {boolean} [opts.noFormatter] - Omit window.tcMedusaHubStatus.
   * @returns {Promise<{card: object, apiCalls: string[]}>}
   */
  async function run(apiResponse, opts = {}) {
    const fn = liftDeclaration(UI_SRC, 'async function _loadMedusaHubStatusCard(');
    const card = { id: 'gsMedusaHubSection', innerHTML: '' };
    // The real function re-resolves its Refresh button by id AFTER setting
    // card.innerHTML — the fake DOM has no parser, so a minimal stand-in is
    // always present, letting the wiring call `.addEventListener` without
    // throwing even though nothing actually produced this node from HTML.
    const refreshBtn = { _listeners: {}, addEventListener(type, handler) { this._listeners[type] = handler; } };
    const nodes = opts.missingCard ? {} : { gsMedusaHubSection: card, gsMedusaHubRefreshBtn: refreshBtn };
    const docStub = { getElementById: (id) => nodes[id] || null };
    const apiCalls = [];
    const apiImpl = async (url) => { apiCalls.push(url); return apiResponse; };
    const win = opts.noFormatter ? {} : {
      tcMedusaHubStatus: (data, esc) => {
        if (!data || !data.hub) return { headline: 'Not installed', detail: 'No Medusa Hub checkout was found on this machine.' };
        return { headline: data.hub.reachable ? 'Synced' : 'Unreachable', detail: `Running v${esc(String(data.hub.version))}.` };
      }
    };
    const fn2 = new Function('document', 'api', 'esc', 'window', `${fn}\nreturn _loadMedusaHubStatusCard;`)(docStub, apiImpl, (s) => s, win);
    await fn2();
    return { card, apiCalls, fn2, refreshBtn };
  }

  it('renders "Not installed" when the Hub has never been configured', async () => {
    const { card, apiCalls } = await run(null);
    assert.ok(apiCalls.includes('/api/system/medusa-drift'));
    assert.match(card.innerHTML, /Not installed/);
  });

  it('renders Synced when the Hub is reachable with no drift', async () => {
    const { card } = await run({ hub: { reachable: true, version: '1.4.1', gitSha: 'abcd1234' }, updateAvailable: false, hubRestartNeeded: false });
    assert.match(card.innerHTML, /Synced/);
    assert.match(card.innerHTML, /v1\.4\.1/);
  });

  it('renders Unreachable when the Hub does not answer', async () => {
    const { card } = await run({ hub: { reachable: false, version: '1.4.1' } });
    assert.match(card.innerHTML, /Unreachable/);
  });

  it('always includes a Refresh control', async () => {
    const { card } = await run({ hub: { reachable: true, version: '1.0.0' }, updateAvailable: false, hubRestartNeeded: false });
    assert.match(card.innerHTML, /id="gsMedusaHubRefreshBtn"/);
    assert.match(card.innerHTML, />Refresh</);
  });

  it('a missing section element is a quiet no-op, never a throw', async () => {
    await assert.doesNotReject(run(null, { missingCard: true }));
  });

  it('the formatter not being loaded yet is a quiet no-op too', async () => {
    const { card, apiCalls } = await run({ hub: { reachable: true, version: '1.0.0' } }, { noFormatter: true });
    assert.equal(apiCalls.length, 0, 'never fetches when it cannot render the result anyway');
    assert.equal(card.innerHTML, '', 'never touches the card at all in this case');
  });

  it('forceRefresh (the Refresh button) calls the refresh-forcing URL', async () => {
    const fn = liftDeclaration(UI_SRC, 'async function _loadMedusaHubStatusCard(');
    const card = { id: 'gsMedusaHubSection', innerHTML: '' };
    const docStub = { getElementById: (id) => (id === 'gsMedusaHubSection' ? card : null) };
    const apiCalls = [];
    const apiImpl = async (url) => { apiCalls.push(url); return { hub: { reachable: true, version: '1.0.0' }, updateAvailable: false, hubRestartNeeded: false }; };
    const win = { tcMedusaHubStatus: () => ({ headline: 'Synced', detail: 'Running v1.0.0.' }) };
    const fn2 = new Function('document', 'api', 'esc', 'window', `${fn}\nreturn _loadMedusaHubStatusCard;`)(docStub, apiImpl, (s) => s, win);
    await fn2(true);
    assert.deepEqual(apiCalls, ['/api/system/medusa-drift?refresh=1']);
  });
});

describe('closeGlobalSettings() drops the deep-link hash on close (#3319)', () => {
  it('clears the hash when one was set, leaving the rest of the URL untouched', () => {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    const fn = liftDeclaration(src, 'function closeGlobalSettings(');
    assert.match(fn, /_gsActiveCategoryFromHash\(\)/);
    assert.match(fn, /window\.history\.replaceState\(null, '', window\.location\.pathname \+ window\.location\.search\)/);
  });
});

describe('Escape and the dedicated close button (#3319)', () => {
  it('wires globalSettingsCloseBtn to closeGlobalSettings', () => {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    assert.match(src, /\$\('globalSettingsCloseBtn'\)\.addEventListener\('click', closeGlobalSettings\)/);
  });

  it('wires Escape to close the workspace only while it is open', () => {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    const idx = src.indexOf("e.key === 'Escape' && $('globalSettingsModal')");
    assert.ok(idx > -1, 'must guard Escape handling on the modal\'s own .open state');
    const handler = src.slice(idx, src.indexOf('});', idx) + 3);
    assert.match(handler, /classList\.contains\('open'\)/);
    assert.match(handler, /closeGlobalSettings\(\)/);
  });
});

/*
 * Behavioral coverage for the new rail/search/hash logic, lifted and run
 * against a minimal hand-built fake document/window — NOT a full mini-DOM.
 * Every fake element implements only what these functions actually call
 * (getAttribute/setAttribute/classList.toggle/querySelectorAll on `.form-
 * group`/textContent/hidden/dataset), listed explicitly below so a future change
 * that starts calling something new fails loudly here instead of silently
 * no-op'ing on an unimplemented fake method.
 */
describe('Global Settings rail/search/hash behavior (#3319)', () => {
  // #3664: the real rail labels from public/index.html, in CATEGORIES order
  // — used so a test query can realistically match (or not match) a
  // category's own title, the same way an operator reads the rail.
  const GS_RAIL_LABELS = {
    general: 'General & Server', storage: 'Storage & System Health', engines: 'Engines & Quotas',
    security: 'Security & Auth', backups: 'Backups & Maintenance', bridge: 'Bridge & Notifications'
  };

  function makeRailItem(category) {
    const item = { category, classes: new Set(), attrs: {}, textContent: GS_RAIL_LABELS[category] };
    item.getAttribute = (name) => (name === 'data-gs-category' ? item.category : null);
    item.setAttribute = (name, val) => { item.attrs[name] = val; };
    item.classList = {
      toggle: (cls, state) => { if (state) item.classes.add(cls); else item.classes.delete(cls); },
      remove: (cls) => { item.classes.delete(cls); }
    };
    return item;
  }

  function makeGroup(text) {
    return { textContent: text, hidden: false, dataset: {} };
  }

  function makeSection(category, groups) {
    const section = { category, hidden: true, groups: groups || [] };
    section.getAttribute = (name) => (name === 'data-gs-category' ? section.category : null);
    section.querySelectorAll = (sel) => (sel === '.form-group' ? section.groups : []);
    return section;
  }

  function makeEnv({ hash = '' } = {}) {
    const sections = CATEGORIES.map((cat) => makeSection(cat, [makeGroup(`${cat} field one`), makeGroup(`${cat} field two`)]));
    const railItems = CATEGORIES.map((cat) => makeRailItem(cat));
    const searchEl = { value: '' };
    const emptyStateEl = { hidden: true };
    const historyCalls = [];
    const win = {
      location: { hash, pathname: '/app', search: '' },
      history: {
        replaceState(state, title, url) {
          historyCalls.push(url);
          win.location.hash = url.indexOf('#') === 0 ? url : '';
        }
      }
    };
    const doc = {
      querySelectorAll(sel) {
        if (sel === '.gs-category-section') return sections;
        if (sel === '.gs-category-rail-item') return railItems;
        return [];
      },
      getElementById(id) {
        if (id === 'gsSearchFilter') return searchEl;
        if (id === 'gsSearchEmptyState') return emptyStateEl;
        return null;
      }
    };
    return { doc, win, sections, railItems, searchEl, emptyStateEl, historyCalls };
  }

  function loadGs() {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    const startIdx = src.indexOf('const GS_CATEGORIES = [');
    assert.ok(startIdx > -1, 'GS_CATEGORIES must exist');
    const wireSearchDecl = liftDeclaration(src, 'function _gsWireSearchFilter(');
    const endIdx = src.indexOf(wireSearchDecl) + wireSearchDecl.length;
    const block = src.slice(startIdx, endIdx);
    const factory = new Function('document', 'window', `
      ${block}
      return {
        showCategory: _gsShowCategory,
        wireCategoryRail: _gsWireCategoryRail,
        applySearchFilter: _gsApplySearchFilter,
        wireSearchFilter: _gsWireSearchFilter,
        activeCategoryFromHash: _gsActiveCategoryFromHash,
        categories: GS_CATEGORIES,
        hashPrefix: GS_HASH_PREFIX,
        getActive: () => gsActiveCategory
      };
    `);
    return factory;
  }

  it('GS_CATEGORIES is exactly the 6 charter categories, in rail order', () => {
    const { doc, win } = makeEnv();
    const gs = loadGs()(doc, win);
    assert.deepEqual(gs.categories, CATEGORIES);
  });

  it('_gsShowCategory shows only the chosen category\'s section and marks its rail item active', () => {
    const { doc, win, sections, railItems } = makeEnv();
    const gs = loadGs()(doc, win);
    gs.showCategory('security');
    for (const section of sections) {
      assert.equal(section.hidden, section.category !== 'security',
        `section "${section.category}" hidden should reflect whether it is the chosen category`);
    }
    for (const item of railItems) {
      assert.equal(item.classes.has('is-active'), item.category === 'security');
      assert.equal(item.attrs['aria-pressed'], item.category === 'security' ? 'true' : 'false');
    }
  });

  it('_gsShowCategory falls back to "general" for an unknown category name', () => {
    const { doc, win } = makeEnv();
    const gs = loadGs()(doc, win);
    gs.showCategory('not-a-real-category');
    assert.equal(gs.getActive(), 'general');
  });

  it('_gsShowCategory reflects the chosen category in the hash via replaceState', () => {
    const { doc, win, historyCalls } = makeEnv();
    const gs = loadGs()(doc, win);
    gs.showCategory('bridge');
    assert.equal(historyCalls[historyCalls.length - 1], '#settings/bridge');
    assert.equal(win.location.hash, '#settings/bridge');
  });

  it('_gsShowCategory clears the search box so switching categories never leaves a stale filter applied', () => {
    const { doc, win, searchEl } = makeEnv();
    searchEl.value = 'leftover query';
    const gs = loadGs()(doc, win);
    gs.showCategory('engines');
    assert.equal(searchEl.value, '');
  });

  it('_gsActiveCategoryFromHash reads a valid deep-link hash', () => {
    const { doc, win } = makeEnv({ hash: '#settings/security' });
    const gs = loadGs()(doc, win);
    assert.equal(gs.activeCategoryFromHash(), 'security');
  });

  it('_gsActiveCategoryFromHash rejects an unknown category name in the hash', () => {
    const { doc, win } = makeEnv({ hash: '#settings/not-a-category' });
    const gs = loadGs()(doc, win);
    assert.equal(gs.activeCategoryFromHash(), null);
  });

  it('_gsActiveCategoryFromHash returns null for a hash that is not a settings deep link at all', () => {
    const { doc, win } = makeEnv({ hash: '#/some/other/route' });
    const gs = loadGs()(doc, win);
    assert.equal(gs.activeCategoryFromHash(), null);
  });

  it('a non-empty search query reveals every category that has a matching field, not just the active one', () => {
    const { doc, win, sections } = makeEnv();
    const gs = loadGs()(doc, win);
    gs.showCategory('general'); // start somewhere other than the matches, to prove search isn't scoped to it
    gs.applySearchFilter('bridge field');
    const bridgeSection = sections.find((s) => s.category === 'bridge');
    const generalSection = sections.find((s) => s.category === 'general');
    assert.equal(bridgeSection.hidden, false, 'the category containing a match must be revealed');
    assert.equal(generalSection.hidden, true, 'a category with no matching field must hide');
  });

  it('search hides only the non-matching fields within a revealed category, not the matching ones', () => {
    const { doc, win, sections } = makeEnv();
    const gs = loadGs()(doc, win);
    const target = sections.find((s) => s.category === 'storage');
    target.groups = [makeGroup('storage warning threshold'), makeGroup('unrelated storage field')];
    gs.applySearchFilter('warning threshold');
    assert.equal(target.groups[0].hidden, false);
    assert.equal(target.groups[1].hidden, true);
  });

  it('search is case-insensitive', () => {
    const { doc, win, sections } = makeEnv();
    const gs = loadGs()(doc, win);
    gs.applySearchFilter('SECURITY');
    const securitySection = sections.find((s) => s.category === 'security');
    assert.equal(securitySection.hidden, false);
  });

  it('clearing the search query reverts to the plain single-category view', () => {
    const { doc, win, sections } = makeEnv();
    const gs = loadGs()(doc, win);
    gs.showCategory('engines');
    gs.applySearchFilter('bridge field');
    gs.applySearchFilter(''); // clear
    for (const section of sections) {
      assert.equal(section.hidden, section.category !== 'engines',
        'an empty query must restore the rail\'s own current category selection');
    }
  });

  it('_gsWireCategoryRail attaches a click listener per rail item that calls showCategory', () => {
    const listeners = [];
    const { doc, win, railItems } = makeEnv();
    for (const item of railItems) {
      item.addEventListener = (type, fn) => listeners.push({ type, fn, category: item.category });
    }
    const gs = loadGs()(doc, win);
    gs.wireCategoryRail();
    assert.equal(listeners.length, CATEGORIES.length);
    const bridgeListener = listeners.find((l) => l.category === 'bridge');
    bridgeListener.fn();
    assert.equal(gs.getActive(), 'bridge');
  });

  it('_gsWireSearchFilter attaches an input listener that calls applySearchFilter with the live value', () => {
    const { doc, win, searchEl, sections } = makeEnv();
    searchEl.addEventListener = (type, fn) => { searchEl._inputHandler = fn; };
    const gs = loadGs()(doc, win);
    gs.wireSearchFilter();
    searchEl.value = 'bridge field';
    searchEl._inputHandler();
    const bridgeSection = sections.find((s) => s.category === 'bridge');
    assert.equal(bridgeSection.hidden, false);
  });

  describe('search: category-title priority + empty state (#3664)', () => {
    it('an exact category-title match (e.g. "backup" vs "Backups & Maintenance") wins over an unrelated field match elsewhere, and marks that rail item active', () => {
      const { doc, win, sections, railItems } = makeEnv();
      // Plant an unrelated match for the SAME query inside a different
      // category's own field prose — the exact failure mode #3664 reported:
      // "backup" loose-matching into Bridge & Notifications instead of
      // Backups & Maintenance.
      const bridgeSection = sections.find((s) => s.category === 'bridge');
      bridgeSection.groups.push(makeGroup('remember to configure your off-site backup schedule'));
      const gs = loadGs()(doc, win);
      gs.showCategory('general'); // start somewhere other than either match
      gs.applySearchFilter('backup');
      const backupsSection = sections.find((s) => s.category === 'backups');
      assert.equal(backupsSection.hidden, false, 'the exact title match must win');
      assert.equal(bridgeSection.hidden, true, 'an unrelated field match elsewhere must not also show');
      const backupsItem = railItems.find((i) => i.category === 'backups');
      assert.equal(backupsItem.classes.has('is-active'), true);
      assert.equal(backupsItem.attrs['aria-pressed'], 'true');
      const bridgeItem = railItems.find((i) => i.category === 'bridge');
      assert.equal(bridgeItem.classes.has('is-active'), false);
    });

    it('a title match does not clear the search box, unlike a plain rail click', () => {
      const { doc, win, searchEl } = makeEnv();
      searchEl.value = 'backup';
      const gs = loadGs()(doc, win);
      gs.applySearchFilter('backup');
      assert.equal(searchEl.value, 'backup', 'the operator\'s own in-progress query must survive a title match');
    });

    it('a title match reveals every field in that category, not just ones that happen to repeat the query', () => {
      const { doc, win, sections } = makeEnv();
      const gs = loadGs()(doc, win);
      gs.applySearchFilter('backup');
      const backupsSection = sections.find((s) => s.category === 'backups');
      for (const group of backupsSection.groups) assert.equal(group.hidden, false);
    });

    it('a query matching nothing at all shows the "No matching settings" empty state', () => {
      const { doc, win, emptyStateEl } = makeEnv();
      const gs = loadGs()(doc, win);
      gs.applySearchFilter('zzzznomatch');
      assert.equal(emptyStateEl.hidden, false);
    });

    it('a title match hides the empty state', () => {
      const { doc, win, emptyStateEl } = makeEnv();
      const gs = loadGs()(doc, win);
      gs.applySearchFilter('zzzznomatch');
      assert.equal(emptyStateEl.hidden, false);
      gs.applySearchFilter('backup');
      assert.equal(emptyStateEl.hidden, true);
    });

    it('a plain field match hides the empty state', () => {
      const { doc, win, emptyStateEl } = makeEnv();
      const gs = loadGs()(doc, win);
      gs.applySearchFilter('bridge field');
      assert.equal(emptyStateEl.hidden, true);
    });

    it('clicking a rail item directly, or clearing the query, dismisses the empty state', () => {
      const { doc, win, emptyStateEl } = makeEnv();
      const gs = loadGs()(doc, win);
      gs.applySearchFilter('zzzznomatch');
      assert.equal(emptyStateEl.hidden, false);
      gs.showCategory('engines');
      assert.equal(emptyStateEl.hidden, true);
    });
  });
});

/*
 * #3346 — several other narrow (380px-680px) settings/config modals become
 * full-page workspaces, and the project #settingsModal's 3 groupings (#3214's
 * side-by-side responsive cards) become rail categories of their own —
 * `.ps-category-section`/`.ps-category-rail-item`, deliberately NOT a reuse
 * of this file's own `.gs-category-section`/`.gs-category-rail-item`,
 * because `_gsShowCategory` above queries those classes with an unscoped
 * `document.querySelectorAll` that would otherwise touch the project
 * Settings modal's sections too. Added here (rather than a new test file)
 * per this car's own file scope, which keeps test/tiers.json and
 * .testament.toml untouched by this car.
 */
describe('#3346 — full-page modal markup', () => {
  let indexHtml;
  let sessionHtml;
  let css;
  let apiHelperSrc;

  before(() => {
    indexHtml = fs.readFileSync(HTML_PATH, 'utf8');
    sessionHtml = fs.readFileSync(SESSION_HTML_PATH, 'utf8');
    css = fs.readFileSync(CSS_PATH, 'utf8');
    apiHelperSrc = fs.readFileSync(API_HELPER_PATH, 'utf8');
  });

  describe('#masterSettingsModal (public/api-helper.js)', () => {
    it('is full-page, not the old 540px/85vh box', () => {
      const start = apiHelperSrc.indexOf('id="masterSettingsModal"');
      assert.ok(start > -1);
      const block = apiHelperSrc.slice(start, start + 600);
      assert.doesNotMatch(block, /max-width:540px/);
      assert.match(block, /position:fixed; inset:0; width:100vw; height:100vh; max-width:100vw; max-height:100vh; margin:0; border-radius:0;/);
    });

    it('does the full-page flex-column layout entirely inline, not via a CSS class — this markup is shared by two pages with two separate stylesheets (#768)', () => {
      const start = apiHelperSrc.indexOf('id="masterSettingsModal"');
      const block = apiHelperSrc.slice(start, start + 600);
      // no new class name — a class-based rule living in only one of the
      // two stylesheets would leave the modal unstyled on the other page.
      assert.doesNotMatch(block, /class="modal-content master-settings-modal"/);
      assert.match(block, /overflow:hidden; display:flex; flex-direction:column;/);
      assert.match(block, /<h3 class="modal-title" style="flex-shrink:0;">/);
      assert.match(block, /id="masterSettingsBody" style="flex:1 1 auto;[^"]*overflow-y:auto;/);
      assert.match(block, /<div class="modal-actions" style="flex-shrink:0;">/);
    });

    it('public/style.css carries no now-dead .master-settings-modal class rule', () => {
      assert.doesNotMatch(css, /\.master-settings-modal/);
    });
  });

  describe('Project #settingsModal (public/index.html + public/ui.js)', () => {
    let modalBlock;

    before(() => {
      const start = indexHtml.indexOf('<div class="modal-backdrop" id="settingsModal">');
      assert.ok(start > -1);
      const end = indexHtml.indexOf('</div>\n  </div>\n\n\n  <!--', start);
      modalBlock = end > start ? indexHtml.slice(start, end) : indexHtml.slice(start, start + 3000);
    });

    it('is still full-page via the #3214 inline style (unchanged by #3346)', () => {
      assert.match(modalBlock, /position:fixed; inset:0; width:100vw; height:100vh; max-width:100vw; max-height:100vh; margin:0; border-radius:0;/);
    });

    it('has a rail of exactly 4 categories beside #settingsBody (#3463)', () => {
      assert.match(modalBlock, /<nav class="ps-category-rail" id="settingsCategoryRail"/);
      const railButtons = modalBlock.match(/data-ps-category="(\w+)"/g) || [];
      assert.deepEqual(railButtons, [
        'data-ps-category="engine"',
        'data-ps-category="fleet"',
        'data-ps-category="rules"',
        'data-ps-category="advanced"'
      ]);
      assert.match(modalBlock, /<div class="ps-workspace-content" id="settingsBody"><\/div>/);
    });

    it('public/style.css no longer sizes .settings-modal to 680px/90vh (shadowed, now updated to match the inline full-page style)', () => {
      const idx = css.indexOf('.modal-content.settings-modal {');
      assert.ok(idx > -1);
      const block = css.slice(idx, idx + 400);
      assert.doesNotMatch(block, /max-width:\s*680px/);
      assert.doesNotMatch(block, /max-height:\s*90vh/);
      assert.match(block, /max-width:\s*100vw/);
      assert.match(block, /max-height:\s*100vh/);
    });

    it('public/style.css extends the rail mechanics with .ps-* selectors alongside the Global Settings .gs-* ones, never replacing them', () => {
      assert.match(css, /\.gs-category-rail,\s*\n\s*\.ps-category-rail\s*\{/);
      assert.match(css, /\.gs-category-rail-item\.is-active,\s*\n\s*\.ps-category-rail-item\.is-active\s*\{/);
      assert.match(css, /\.gs-category-section\[hidden\],\s*\n\s*\.ps-category-section\[hidden\]\s*\{/);
    });

    it("openSettings() builds 4 .ps-category-section blocks via settingsCard(title, 'engine'|'fleet'|'rules'|'advanced', ...), not .gs-category-section (#3463)", () => {
      const src = fs.readFileSync(UI_PATH, 'utf8');
      const fn = liftDeclaration(src, 'function openSettings(');
      assert.match(fn, /class="ps-category-section" data-ps-category="\$\{category\}" hidden/);
      // title stays settingsCard's FIRST argument (test/engine-model-picker.test.js's
      // "settingsCard title escaping" suite, R-Gate R1 BLOCKING 3, extracts it
      // by regex in that position) — category is the second.
      const calls = fn.match(/, '(\w+)', `$/gm) || [];
      assert.deepEqual(calls, [
        ", 'engine', `",
        ", 'fleet', `",
        ", 'rules', `",
        ", 'advanced', `"
      ]);
      // its own explanatory comment legitimately names .gs-category-section
      // (why this modal does NOT reuse it) — only the markup it builds matters.
      assert.doesNotMatch(fn, /class="gs-category-section"/);
    });
  });

  describe('Session #settingsModal (public/session.html)', () => {
    it('is full-page via an inline style (session.css is a separate stylesheet, out of this car\'s file scope)', () => {
      const start = sessionHtml.indexOf('<div class="modal-backdrop" id="settingsModal">');
      assert.ok(start > -1);
      const block = sessionHtml.slice(start, start + 600);
      assert.match(block, /position:fixed; inset:0; width:100vw; height:100vh; max-width:100vw; max-height:100vh; margin:0; border-radius:0;/);
      assert.match(block, /display:flex; flex-direction:column;/);
    });
  });

  describe('#groupModal and #openclawModal (public/index.html)', () => {
    it('#openclawModal is full-page with its own body wrapper', () => {
      const start = indexHtml.indexOf('<div class="modal-backdrop" id="openclawModal">');
      assert.ok(start > -1);
      const block = indexHtml.slice(start, start + 600);
      assert.doesNotMatch(block, /max-width:440px/);
      assert.match(block, /position:fixed; inset:0; width:100vw; height:100vh; max-width:100vw; max-height:100vh; margin:0; border-radius:0;/);
      assert.match(block, /class="modal-content openclaw-modal"/);
      assert.match(block, /<div class="oc-modal-body">/);
    });

    it('#groupModal is full-page with its own body wrapper', () => {
      const start = indexHtml.indexOf('<div class="modal-backdrop" id="groupModal">');
      assert.ok(start > -1);
      const block = indexHtml.slice(start, start + 600);
      assert.doesNotMatch(block, /max-width:420px/);
      assert.match(block, /position:fixed; inset:0; width:100vw; height:100vh; max-width:100vw; max-height:100vh; margin:0; border-radius:0;/);
      assert.match(block, /class="modal-content group-modal"/);
      assert.match(block, /<div class="group-modal-body">/);
    });

    it('public/style.css gives both a flex-column layout and one scrolling body region', () => {
      assert.match(css, /\.modal-content\.openclaw-modal,\s*\n\s*\.modal-content\.group-modal\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s);
      assert.match(css, /\.oc-modal-body,\s*\n\s*\.group-modal-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*overflow-y:\s*auto;/s);
    });
  });
});

/*
 * Behavioral coverage for the project Settings modal's own rail, lifted and
 * run against a minimal hand-built fake document — mirroring this file's own
 * established pattern above ("Global Settings rail/search/hash behavior").
 * The one behavior worth pinning here that a structural assertion cannot
 * show: this rail's functions only ever touch `.ps-*`-classed elements,
 * never `.gs-*`-classed ones, even when both are present in the same fake
 * document at once — the actual isolation #3346 depends on.
 */
describe('Project Settings rail behavior (#3346) — isolated from Global Settings', () => {
  const PS_CATEGORIES = ['engine', 'fleet', 'rules', 'advanced'];

  function makePsRailItem(prefix, category) {
    const item = { prefix, category, classes: new Set(), attrs: {} };
    item.getAttribute = (name) => (name === `data-${prefix}-category` ? item.category : null);
    item.setAttribute = (name, val) => { item.attrs[name] = val; };
    item.classList = { toggle: (cls, state) => { if (state) item.classes.add(cls); else item.classes.delete(cls); } };
    return item;
  }

  function makePsSection(prefix, category) {
    const section = { prefix, category, hidden: true };
    section.getAttribute = (name) => (name === `data-${prefix}-category` ? section.category : null);
    return section;
  }

  function makePsEnv() {
    // Both modals' elements exist in the same fake document at once — this
    // is the scenario that matters: both modals' markup is always in the DOM
    // (only `.open` on the backdrop differs), regardless of which is open.
    const psSections = PS_CATEGORIES.map((c) => makePsSection('ps', c));
    const psRailItems = PS_CATEGORIES.map((c) => makePsRailItem('ps', c));
    const gsSections = ['general', 'storage'].map((c) => makePsSection('gs', c));
    const gsRailItems = ['general', 'storage'].map((c) => makePsRailItem('gs', c));
    const doc = {
      querySelectorAll(sel) {
        if (sel === '.ps-category-section') return psSections;
        if (sel === '.ps-category-rail-item') return psRailItems;
        // A real `.gs-category-section`/`.gs-category-rail-item` query must
        // never come from _psShowCategory/_psWireCategoryRail.
        if (sel === '.gs-category-section' || sel === '.gs-category-rail-item') {
          throw new Error(`_psShowCategory/_psWireCategoryRail must never query ${sel}`);
        }
        return [];
      }
    };
    return { doc, psSections, psRailItems, gsSections, gsRailItems };
  }

  function loadPs() {
    const src = fs.readFileSync(UI_PATH, 'utf8');
    const startIdx = src.indexOf('const PS_CATEGORIES = [');
    assert.ok(startIdx > -1, 'PS_CATEGORIES must exist');
    const wireDecl = liftDeclaration(src, 'function _psWireCategoryRail(');
    const endIdx = src.indexOf(wireDecl) + wireDecl.length;
    const block = src.slice(startIdx, endIdx);
    const factory = new Function('document', `
      ${block}
      return {
        showCategory: _psShowCategory,
        wireCategoryRail: _psWireCategoryRail,
        categories: PS_CATEGORIES,
        getActive: () => psActiveCategory
      };
    `);
    return factory;
  }

  it('PS_CATEGORIES is exactly the 4 rail categories, in rail order (#3463)', () => {
    const { doc } = makePsEnv();
    const ps = loadPs()(doc);
    assert.deepEqual(ps.categories, PS_CATEGORIES);
  });

  it('_psShowCategory shows only the chosen category and marks its rail item active, never touching .gs-* elements', () => {
    const { doc, psSections, psRailItems } = makePsEnv();
    const ps = loadPs()(doc);
    assert.doesNotThrow(() => ps.showCategory('engine'));
    for (const section of psSections) {
      assert.equal(section.hidden, section.category !== 'engine');
    }
    for (const item of psRailItems) {
      assert.equal(item.classes.has('is-active'), item.category === 'engine');
      assert.equal(item.attrs['aria-selected'], item.category === 'engine' ? 'true' : 'false', 'a tab, not a toggle button (#3463)');
    }
  });

  it('_psShowCategory falls back to the first category for an unknown name', () => {
    const { doc } = makePsEnv();
    const ps = loadPs()(doc);
    ps.showCategory('not-a-real-category');
    assert.equal(ps.getActive(), 'engine');
  });

  it('_psWireCategoryRail wires exactly once even if called twice (no doubled listeners)', () => {
    const { doc, psRailItems } = makePsEnv();
    let addCount = 0;
    for (const item of psRailItems) {
      item.addEventListener = () => { addCount++; };
    }
    const ps = loadPs()(doc);
    ps.wireCategoryRail();
    ps.wireCategoryRail();
    assert.equal(addCount, psRailItems.length, 'second call must be a no-op');
  });
});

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
