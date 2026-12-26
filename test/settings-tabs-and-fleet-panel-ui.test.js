'use strict';

// #3463: the four-tab Edit Session modal (Engine & Launch, Fleet & Authority,
// Rules & Wrap, Advanced) and the Fleet Settings panel, which talks to #3460's
// fleet governance routes (GET/PATCH /api/v6/fleets/:groupId/settings,
// POST /api/v6/fleets/:groupId/bulk-config). Source-level for the modal's
// markup (openSettings has too many page dependencies to invoke whole, the
// constraint test/engine-model-picker.test.js documents) and behavioural for
// the helpers and the panel, lifted out of public/ui.js and run against a
// small stand-in document.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration, liftBody, loadEsc } = require('./helpers/lift');
const shared = require('./_api-helper-globals')();

const UI_PATH = path.join(__dirname, '..', 'public', 'ui.js');
const INDEX_PATH = path.join(__dirname, '..', 'public', 'index.html');
const CSS_PATH = path.join(__dirname, '..', 'public', 'style.css');
const UI_SRC = fs.readFileSync(UI_PATH, 'utf8');
const INDEX_SRC = fs.readFileSync(INDEX_PATH, 'utf8');
const esc = loadEsc();

const TABS = ['engine', 'fleet', 'rules', 'advanced'];

/**
 * The source text of the #3463 helpers and the Fleet Settings panel: from the
 * JSDoc above `isFleetSeat` to the JSDoc above `renderProjectRulesSection`.
 * @returns {string}
 */
function helperBlock() {
  const start = UI_SRC.lastIndexOf('\n/**', UI_SRC.indexOf('function isFleetSeat('));
  const end = UI_SRC.lastIndexOf('\n/**', UI_SRC.indexOf('function renderProjectRulesSection('));
  assert.ok(start > -1 && end > start, 'the #3463 helper block is where it is expected');
  return UI_SRC.slice(start, end);
}

/**
 * A stand-in element: what the helpers read and write.
 * @param {object} [init]
 * @returns {object}
 */
function el(init) {
  const classes = new Set();
  return Object.assign({
    value: '',
    checked: false,
    innerHTML: '',
    textContent: '',
    attrs: {},
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    getAttribute(n) { return this.attrs[n] == null ? null : this.attrs[n]; },
    focus() { this.focused = true; }
  }, init || {});
}

/**
 * Run the helper block with injected page globals.
 * @param {object} [o]
 * @returns {object} The block's functions, and the recorded calls.
 */
function loadPanel(o) {
  const opts = o || {};
  const elements = Object.assign({}, opts.elements || {});
  const calls = [];
  const sourced = [];
  const document = opts.document || {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: (sel) => (sel === '#fleetSettingsBody .fleet-roster-check' ? (opts.rosterChecks || []) : []),
    querySelector: () => null,
    createElement: () => el(),
    body: { appendChild() {} }
  };
  const api = async (url, fetchOpts) => {
    calls.push({ url, opts: fetchOpts || null });
    const answer = typeof opts.answer === 'function' ? opts.answer(url, fetchOpts) : null;
    api.lastError = answer ? null : (opts.lastError || 'boom');
    api.lastErrorCode = answer ? null : (opts.lastErrorCode || null);
    return answer;
  };
  api.lastError = null;
  api.lastErrorCode = null;
  const tcOperatorProofHeaders = async () => ({ 'Content-Type': 'application/json', 'X-TC-Open-Token': 'page-token' });
  const state = Object.assign({ projects: [], engines: [{ id: 'claude', name: 'Claude Code' }] }, opts.state || {});
  const buildEngineOptions = () => '<option value="claude">Claude Code</option>';
  const reloads = { projects: 0 };
  const loadProjects = () => { reloads.projects += 1; if (opts.onReload) opts.onReload(state); };
  const source = `${helperBlock()}
    return {
      isFleetSeat, renderFleetAuthoritySection, describeSeatSuccessionRole, fetchFleetSettings, loadFleetAuthority,
      renderFleetRulesReadOnly, renderInheritedRulesStack, loadInheritedGlobalRules, renderAdvancedReadOnlySection,
      buildFleetSettingsModel, renderFleetSettingsPanel, readFleetChainForm, readFleetBulkForm, saveFleetSettings,
      applyFleetBulkConfig, handleFleetSettingsEvent, fleetGovernanceWrite, paintFleetSettings,
      handleFleetSettingsChange, openFleetSettings, closeFleetSettings, renderFleetManagedSettings, handleSettingsFleetEvent,
      consumeFleetSettingsQueryParam, FLEET_BULK_DEFAULT,
      FLEET_FAILOVER_OPTIONS, FLEET_BULK_FIELDS,
      setState: (st) => { fleetSettingsState = st; },
      getState: () => fleetSettingsState
    };`;
  const tcCsrfToken = () => (opts.csrf === undefined ? null : opts.csrf);
  const fns = new Function('document', 'api', 'tcOperatorProofHeaders', 'tcCsrfToken', 'state', 'esc', 'buildEngineOptions', 'loadProjects',
    'closeSettings', 'toggleRules', 'settingsTarget', 'ENGINES_API_BASE', 'tcBuildModelOptions', 'tcHonoredLaunchModes',
    'tcResolveEngineProfile', 'tcManagingFleets', 'tcFleetNames', 'tcShowModelSource', '_modelsNotShownHtml', '_readModelsAgain',
    'location', 'history', source)(
    document, api, tcOperatorProofHeaders, tcCsrfToken, state, esc, buildEngineOptions, loadProjects, () => {}, () => {}, opts.settingsTarget || null,
    '/api/engines', shared.tcBuildModelOptions, shared.tcHonoredLaunchModes, shared.tcResolveEngineProfile, shared.tcManagingFleets,
    shared.tcFleetNames, (...a) => sourced.push(a), (answer) => `<div>The models cannot be shown (${esc(answer.errors.join('; '))}).</div>`,
    opts.readAgain || (async () => null), opts.location, opts.history);
  return { fns, calls, elements, reloads, api, state, sourced };
}

const MEMBERS = [{ id: 11, name: 'Lane A' }, { id: 12, name: 'Lane B' }, { id: 13, name: 'Lane <C>' }];

/**
 * A settings read as GET /api/v6/fleets/:groupId/settings answers.
 * @param {object} [over]
 * @returns {object}
 */
function read(over) {
  return {
    ok: true,
    settings: Object.assign({
      groupId: 'g1', primaryDeciderId: 11, backupDeciderIds: [12, 13], failoverPolicy: 'manual',
      batonHolderId: 11, fleetRules: ['Ship small.'], revision: 4, updatedAt: null, updatedBy: null
    }, (over && over.settings) || {}),
    chain: [11, 12, 13],
    effectiveChain: [11, 12, 13],
    stale: (over && over.stale) || []
  };
}

describe('#3463 the Edit Session modal has four tabs', () => {
  it('index.html carries the four tabs as a tablist, each controlling its panel', () => {
    const start = INDEX_SRC.indexOf('<nav class="ps-category-rail" id="settingsCategoryRail"');
    const nav = INDEX_SRC.slice(start, INDEX_SRC.indexOf('</nav>', start));
    assert.match(nav, /role="tablist"/);
    assert.match(nav, /aria-orientation="vertical"/);
    const tabs = nav.match(/<button[^>]*>/g);
    assert.equal(tabs.length, 4);
    const ids = { engine: 'psRailEngine', fleet: 'psRailFleet', rules: 'psRailRules', advanced: 'psRailAdvanced' };
    TABS.forEach((cat, i) => {
      assert.match(tabs[i], /role="tab"/);
      assert.match(tabs[i], new RegExp(`data-ps-category="${cat}"`));
      assert.match(tabs[i], new RegExp(`id="${ids[cat]}"`));
      assert.match(tabs[i], new RegExp(`aria-controls="psPanel-${cat}"`));
    });
    assert.match(nav, />Engine &amp; Launch</);
    assert.match(nav, />Fleet &amp; Authority</);
    assert.match(nav, />Rules &amp; Wrap</);
    assert.match(nav, />Advanced</);
  });

  it('PS_RAIL_IDS names exactly the tabs index.html carries', () => {
    const decl = UI_SRC.slice(UI_SRC.indexOf('const PS_RAIL_IDS = '), UI_SRC.indexOf(';', UI_SRC.indexOf('const PS_RAIL_IDS = ')));
    const ids = new Function(`${decl}; return PS_RAIL_IDS;`)();
    assert.deepEqual(Object.keys(ids), TABS);
    for (const id of Object.values(ids)) assert.match(INDEX_SRC, new RegExp(`id="${id}"`));
  });

  it('each settingsCard section is a tabpanel labelled by its tab', () => {
    const body = liftBody(UI_SRC, 'function openSettings(');
    assert.match(body, /<section id="psPanel-\$\{category\}" role="tabpanel" aria-labelledby="\$\{PS_RAIL_IDS\[category\]\}" tabindex="0" class="ps-category-section" data-ps-category="\$\{category\}" hidden>/);
  });

  /**
   * The source of one tab's card inside openSettings.
   * @param {string} cat
   * @returns {string}
   */
  function tabSource(cat) {
    const body = liftBody(UI_SRC, 'function openSettings(');
    const at = body.search(new RegExp(`settingsCard\\('[^']*', '${cat}', \``));
    assert.ok(at > -1, `the ${cat} card exists`);
    const next = TABS.slice(TABS.indexOf(cat) + 1).map((c) => body.search(new RegExp(`settingsCard\\('[^']*', '${c}', \``))).filter((i) => i > at);
    return body.slice(at, next.length ? Math.min(...next) : body.indexOf('_psShowCategory(PS_CATEGORIES[0])'));
  }

  it('puts each existing field in the tab #3463 names, keeping every id', () => {
    const want = {
      engine: ['settingsEngine', 'settingsGeneratedConfigContainer', 'settingsModelEffortContainer', 'settingsAiderContainer',
        'settingsLaunchModeContainer', 'settingsSilentPrimeContainer', 'settingsMedusa"', 'settingsMedusaWakeContainer', 'settingsAcceptFolderTrust'],
      fleet: ['settingsRoleBadge', 'settingsFleetAuthority', 'settingsSiblingAuthority'],
      rules: ['settingsInheritedRules', 'renderProjectRulesSection(project)', 'settingsReleaseMode', 'settingsWrapKeepRunning'],
      advanced: ['settingsName', 'settingsPathBadge', 'settingsTags', 'settingsVersionFilePath', 'settingsFeatureIndexContainer',
        'settingsProjectMapContainer', 'settingsEvalAuditContainer', 'settingsSubagentParallelizationContainer',
        'settingsProvenance', 'renderAdvancedReadOnlySection(project)']
    };
    for (const [cat, ids] of Object.entries(want)) {
      const src = tabSource(cat);
      for (const id of ids) assert.ok(src.includes(id), `${id} is on the ${cat} tab`);
      for (const [other, otherIds] of Object.entries(want)) {
        if (other === cat) continue;
        for (const id of otherIds) assert.equal(src.includes(id), false, `${id} is not also on the ${cat} tab`);
      }
    }
  });

  it('the folder-trust hint says who decides, what the switch writes, when it starts on, what turning it off leaves and what accepting allows, in that order, with neither stale claim (#3932, #4267)', () => {
    const src = tabSource('engine');
    const at = src.indexOf('id="settingsAcceptFolderTrust"');
    assert.ok(at > -1, 'the switch is on the engine tab');
    const hintAt = src.indexOf('<div class="form-hint">', at);
    const hint = src.slice(hintAt, src.indexOf('</div>', hintAt));
    const order = ['Only the Operator decides this', 'writes the engine\'s own trust record', 'created in TangleClaw starts with this on',
      'leaves a trust record it already wrote', 'hooks, MCP servers and permission rules run'].map((claim) => hint.indexOf(claim));
    assert.ok(order[0] > -1 && order.every((at, i) => i === 0 || at > order[i - 1]), `each is said, in order: ${order}`);
    for (const claim of ['Before the engine starts', 'the moment this is turned on', 'only after positively seeing that dialog',
      'a seat a fleet coordinator provisions starts with the coordinator\'s own setting',
      'an attached repository starts with it off, whatever its files say', 'turn it off for a repository you do not trust']) {
      assert.ok(hint.includes(claim), `the hint says: ${claim}`);
    }
    for (const stale of ['Off by default', 'never writes the engine\'s own trust file', 'created and manages']) {
      assert.equal(hint.includes(stale), false, `the hint no longer says: ${stale}`);
    }
  });

  it('openSettings reads the fleet roles and the inherited Global Rules once the markup is in place', () => {
    const body = liftBody(UI_SRC, 'function openSettings(');
    const rulesAt = body.indexOf('loadProjectRules(project.id, project.name);');
    assert.ok(body.indexOf('loadFleetAuthority(project);') > rulesAt);
    assert.ok(body.indexOf('loadInheritedGlobalRules();') > rulesAt);
  });
});

describe('#3463 rail tab behaviour', () => {
  /**
   * Run PS_CATEGORIES through _psWireCategoryRail with a stand-in document.
   * @param {object[]} items
   * @param {object} byId
   * @returns {object}
   */
  function loadRail(items, byId, win) {
    const start = UI_SRC.indexOf('const PS_CATEGORIES = [');
    const wire = liftDeclaration(UI_SRC, 'function _psWireCategoryRail(');
    const block = UI_SRC.slice(start, UI_SRC.indexOf(wire) + wire.length);
    const doc = {
      querySelectorAll: (sel) => (sel === '.ps-category-rail-item' ? items : []),
      getElementById: (id) => byId[id] || null
    };
    return new Function('document', 'window', `${block}; return { _psShowCategory, _psCategoryForKey, _psWireCategoryRail, _psSyncRailOrientation, PS_RAIL_HORIZONTAL_QUERY };`)(doc, win);
  }

  /**
   * A stand-in `window.matchMedia` for one query whose answer a test can flip,
   * firing the `change` listeners the way a browser does on a resize.
   * @param {boolean} narrow - Whether the viewport starts at 720px or below.
   * @returns {object}
   */
  function mediaWindow(narrow) {
    const listeners = [];
    const mq = {
      matches: narrow,
      addEventListener: (type, fn) => { if (type === 'change') listeners.push(fn); },
      resize(toNarrow) { mq.matches = toNarrow; listeners.forEach((fn) => fn({ matches: toNarrow })); }
    };
    const queries = [];
    return { mq, listeners, queries, matchMedia: (q) => { queries.push(q); return mq; } };
  }

  /**
   * A stand-in rail element that records its attributes.
   * @returns {object}
   */
  function railEl() {
    const r = el();
    r.setAttribute = (n, v) => { r.attrs[n] = v; };
    return r;
  }

  it('declares the rail vertical above 720px and horizontal at or below, the breakpoint style.css lays it out by', () => {
    const wide = railEl();
    const wideWin = mediaWindow(false);
    loadRail([], { settingsCategoryRail: wide }, wideWin)._psSyncRailOrientation();
    assert.equal(wide.attrs['aria-orientation'], 'vertical');
    const narrow = railEl();
    const narrowWin = mediaWindow(true);
    const rail = loadRail([], { settingsCategoryRail: narrow }, narrowWin);
    rail._psSyncRailOrientation();
    assert.equal(narrow.attrs['aria-orientation'], 'horizontal');
    assert.equal(rail.PS_RAIL_HORIZONTAL_QUERY, '(max-width: 720px)');
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    const at = css.indexOf(`@media ${rail.PS_RAIL_HORIZONTAL_QUERY} {`);
    assert.ok(at > -1, 'style.css has the same breakpoint');
    const block = css.slice(at, css.indexOf('\n}', at));
    assert.match(block, /\.ps-category-rail \{[^}]*flex-direction: row/, 'and lays the rail out as a row inside it');
  });

  it('follows a resize across the breakpoint while the modal is open, both ways, wired once', () => {
    const r = railEl();
    const win = mediaWindow(false);
    const rail = loadRail([], { settingsCategoryRail: r }, win);
    rail._psWireCategoryRail();
    rail._psWireCategoryRail();
    assert.equal(win.listeners.length, 1, 'one change listener, however often the modal opens');
    rail._psSyncRailOrientation();
    assert.equal(r.attrs['aria-orientation'], 'vertical');
    win.mq.resize(true);
    assert.equal(r.attrs['aria-orientation'], 'horizontal');
    win.mq.resize(false);
    assert.equal(r.attrs['aria-orientation'], 'vertical');
  });

  it('keeps the vertical default where matchMedia is unavailable', () => {
    const r = railEl();
    loadRail([], { settingsCategoryRail: r }, undefined)._psSyncRailOrientation();
    assert.equal(r.attrs['aria-orientation'], 'vertical');
  });

  it('openSettings declares the orientation every time it opens, after wiring the rail', () => {
    const body = liftBody(UI_SRC, 'function openSettings(');
    assert.ok(body.indexOf('_psSyncRailOrientation();') > body.indexOf('_psWireCategoryRail();'));
  });

  /**
   * A stand-in rail tab.
   * @param {string} cat
   * @returns {object}
   */
  function tab(cat) {
    const t = el({ attrs: { 'data-ps-category': cat } });
    t.classList = { toggle: (c, on) => { t[`class_${c}`] = on; } };
    t.setAttribute = (n, v) => { t.attrs[n] = v; };
    t.listeners = {};
    t.addEventListener = (type, fn) => { t.listeners[type] = fn; };
    return t;
  }

  it('selects one tab: aria-selected and the only tab in the Tab order', () => {
    const items = TABS.map(tab);
    const rail = loadRail(items, {});
    rail._psShowCategory('rules');
    for (const t of items) {
      const on = t.attrs['data-ps-category'] === 'rules';
      assert.equal(t.attrs['aria-selected'], on ? 'true' : 'false');
      assert.equal(t.attrs.tabindex, on ? '0' : '-1');
      assert.equal(t['class_is-active'], on);
      assert.equal(t.attrs['aria-pressed'], undefined, 'a tab is not a toggle button');
    }
  });

  it('arrow keys step through the tabs, wrapping; Home and End jump to the ends', () => {
    const rail = loadRail([], {});
    assert.equal(rail._psCategoryForKey('engine', 'ArrowDown'), 'fleet');
    assert.equal(rail._psCategoryForKey('engine', 'ArrowRight'), 'fleet');
    assert.equal(rail._psCategoryForKey('advanced', 'ArrowDown'), 'engine');
    assert.equal(rail._psCategoryForKey('engine', 'ArrowUp'), 'advanced');
    assert.equal(rail._psCategoryForKey('rules', 'ArrowLeft'), 'fleet');
    assert.equal(rail._psCategoryForKey('rules', 'Home'), 'engine');
    assert.equal(rail._psCategoryForKey('fleet', 'End'), 'advanced');
    assert.equal(rail._psCategoryForKey('fleet', 'Enter'), null);
  });

  it('a key press on a wired tab selects and focuses the next tab', () => {
    const items = TABS.map(tab);
    const byId = { psRailEngine: items[0], psRailFleet: items[1], psRailRules: items[2], psRailAdvanced: items[3] };
    const rail = loadRail(items, byId);
    rail._psWireCategoryRail();
    let prevented = false;
    items[0].onkeydown({ key: 'ArrowDown', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(items[1].attrs['aria-selected'], 'true');
    assert.equal(items[1].focused, true);
    items[1].onkeydown({ key: 'Tab', preventDefault: () => { throw new Error('Tab must not be swallowed'); } });
  });
});

describe('#3463 Fleet & Authority and Rules & Wrap helpers', () => {
  it('a project in no group is not a fleet seat, and says so', () => {
    const { fns } = loadPanel();
    assert.equal(fns.isFleetSeat({ groups: [] }), false);
    assert.equal(fns.isFleetSeat({}), false);
    assert.match(fns.renderFleetAuthoritySection({ groups: [] }), /not a seat in any fleet/);
  });

  it('a seat lists each fleet with its Fleet Settings button and a role slot, escaped', () => {
    const { fns } = loadPanel();
    const html = fns.renderFleetAuthoritySection({ groups: [{ id: 'g1', name: 'Core <Fleet>' }, { id: 'g2', name: 'Ops' }] });
    assert.match(html, /Core &lt;Fleet&gt;/);
    assert.equal((html.match(/data-action="open-fleet-settings"/g) || []).length, 2);
    assert.match(html, /id="settingsFleetRole-g1"/);
    assert.match(html, /id="settingsFleetRole-g2"/);
  });

  it('names the seat\'s place in the chain, the baton, a stale entry and the policy', () => {
    const { fns } = loadPanel();
    assert.equal(fns.describeSeatSuccessionRole(11, read()), 'Primary Decider · holds the baton now · failover: manual');
    assert.equal(fns.describeSeatSuccessionRole(12, read()), 'Backup #1 · failover: manual');
    assert.equal(fns.describeSeatSuccessionRole(13, read({ settings: { failoverPolicy: 'auto-when-offline-or-rotating' } })),
      'Backup #2 · failover: automatic when offline or rotating');
    assert.equal(fns.describeSeatSuccessionRole(99, read()), 'Not in the decider chain · failover: manual');
    assert.equal(fns.describeSeatSuccessionRole(12, read({ stale: [12] })), 'Backup #1 · no longer on the roster · failover: manual');
    assert.equal(fns.describeSeatSuccessionRole(11, read({ settings: { primaryDeciderId: null, backupDeciderIds: [], batonHolderId: null } })),
      'No decider named for this fleet · failover: manual');
  });

  it('fills each role slot and fleet-rules layer from the settings read, with the operator proof', async () => {
    const role = el();
    const rules = el();
    const { fns, calls } = loadPanel({
      elements: { 'settingsFleetRole-g1': role, 'settingsFleetRules-g1': rules },
      answer: (url) => (url === '/api/v6/fleets/g1/settings' ? read() : null)
    });
    await fns.loadFleetAuthority({ id: 12, groups: [{ id: 'g1', name: 'Core' }] });
    assert.equal(role.textContent, 'Backup #1 · failover: manual');
    assert.match(rules.innerHTML, /<li>Ship small\.<\/li>/);
    assert.equal(calls[0].opts.headers['X-TC-Open-Token'], 'page-token');
  });

  it('the settings read carries the CSRF token on a signed-in install, since the route asks the write proof of it', async () => {
    const signedIn = loadPanel({ csrf: 'csrf-1', answer: () => read() });
    await signedIn.fns.fetchFleetSettings('g1');
    assert.equal(signedIn.calls[0].opts.headers['X-CSRF-Token'], 'csrf-1');
    assert.equal(signedIn.calls[0].opts.headers['X-TC-Open-Token'], 'page-token');
    const open = loadPanel({ answer: () => read() });
    await open.fns.fetchFleetSettings('g1');
    assert.equal('X-CSRF-Token' in open.calls[0].opts.headers, false, 'no cookie, no header');
  });

  it('a failed settings read says it failed and why, never "not in the chain"', async () => {
    const role = el();
    const { fns } = loadPanel({ elements: { 'settingsFleetRole-g1': role }, answer: () => null, lastError: 'fleet governance is operator-only' });
    await fns.loadFleetAuthority({ id: 12, groups: [{ id: 'g1', name: 'Core' }] });
    assert.equal(role.textContent, 'Decider chain unavailable: fleet governance is operator-only');
    assert.equal(role.classList.contains('is-error'), true);
  });

  it('the inheritance stack shows Global Rules, then each fleet\'s rules, each with its jump link', () => {
    const { fns } = loadPanel();
    const solo = fns.renderInheritedRulesStack({ groups: [] });
    assert.match(solo, /Inherited Global Rules/);
    assert.match(solo, /data-action="edit-global-rules"/);
    assert.doesNotMatch(solo, /Inherited Fleet Rules/);
    const seat = fns.renderInheritedRulesStack({ groups: [{ id: 'g1', name: 'Core' }] });
    assert.ok(seat.indexOf('Inherited Global Rules') < seat.indexOf('Inherited Fleet Rules — Core'));
    assert.match(seat, /data-action="open-fleet-settings" data-group-id="g1"/);
    assert.match(seat, /id="settingsFleetRules-g1"/);
  });

  it('fleet rules render escaped, and an empty list says so', () => {
    const { fns } = loadPanel();
    assert.match(fns.renderFleetRulesReadOnly(['<b>x</b>']), /<li>&lt;b&gt;x&lt;\/b&gt;<\/li>/);
    assert.match(fns.renderFleetRulesReadOnly([]), /no fleet rules/);
  });

  it('the Global Rules layer uses the text the dashboard loaded, else reads it, else says it failed', async () => {
    const pre = el();
    let p = loadPanel({ elements: { settingsGlobalRulesText: pre }, state: { globalRulesContent: 'Be kind.' } });
    await p.fns.loadInheritedGlobalRules();
    assert.equal(pre.textContent, 'Be kind.');
    assert.equal(p.calls.length, 0);
    p = loadPanel({ elements: { settingsGlobalRulesText: pre }, answer: () => ({ content: 'Read rules.' }) });
    await p.fns.loadInheritedGlobalRules();
    assert.equal(pre.textContent, 'Read rules.');
    p = loadPanel({ elements: { settingsGlobalRulesText: pre }, answer: () => null, lastError: 'Connection lost.' });
    await p.fns.loadInheritedGlobalRules();
    assert.equal(pre.textContent, 'Global Rules unavailable: Connection lost.');
  });

  it('the rules heading is Seat Rules for a fleet seat and Project Rules otherwise', () => {
    const fn = liftDeclaration(UI_SRC, 'function renderProjectRulesSection(');
    const render = new Function('esc', 'WRAP_SECTION_NAMES', 'PROJECT_RULE_KINDS', `${fn}; return renderProjectRulesSection;`)(esc, [], []);
    assert.match(render({ groups: [{ id: 'g1' }] }), /id="settingsRulesHeading">Seat Rules</);
    assert.match(render({ groups: [] }), /id="settingsRulesHeading">Project Rules</);
  });

  it('the Advanced tab lists the project\'s ports, read-only', () => {
    const { fns } = loadPanel();
    assert.match(fns.renderAdvancedReadOnlySection({ ports: { web: { port: 3205 } } }), /<code>web<\/code>: 3205/);
    assert.match(fns.renderAdvancedReadOnlySection({ ports: {} }), /No ports registered/);
  });
});

describe('#3463 Fleet Settings panel', () => {
  it('a failed read locks every control and says why; nothing is shown as an empty chain', () => {
    const { fns } = loadPanel();
    const model = fns.buildFleetSettingsModel('g1', 'Core', null, MEMBERS, 'fleet governance is operator-only');
    assert.equal(model.error, 'fleet governance is operator-only');
    const html = fns.renderFleetSettingsPanel(model);
    assert.match(html, /role="alert">Fleet governance is unavailable: fleet governance is operator-only/);
    const controls = html.match(/<(select|input|textarea)\b[^>]*>|<button\b[^>]*data-action="fleet-[^"]*"[^>]*>/g);
    assert.ok(controls.length > 0);
    for (const c of controls) assert.match(c, / disabled/, `${c} is disabled`);
  });

  it('the footer Save is locked while reading or saving and after a failed read, and enabled after a good read', () => {
    const save = el({ disabled: false });
    const p = loadPanel({ elements: { fleetSettingsBody: el(), fleetSettingsSaveBtn: save } });
    const reading = p.fns.buildFleetSettingsModel('g1', 'Core', null, null, null);
    reading.error = null;
    reading.saving = true;
    p.fns.setState(reading);
    p.fns.paintFleetSettings();
    assert.equal(save.disabled, true, 'locked while the first read is in flight');
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', null, MEMBERS, 'down'));
    p.fns.paintFleetSettings();
    assert.equal(save.disabled, true, 'locked after a failed read');
    const good = p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null);
    p.fns.setState(good);
    p.fns.paintFleetSettings();
    assert.equal(save.disabled, false, 'enabled after a good read');
    good.saving = true;
    p.fns.paintFleetSettings();
    assert.equal(save.disabled, true, 'locked while a save is in flight');
    assert.match(liftDeclaration(UI_SRC, 'function ensureFleetSettingsModal('), /id="fleetSettingsSaveBtn" data-action="fleet-save" disabled>/, 'starts locked before the first paint');
  });

  it('a roster read that failed is a failure too', () => {
    const { fns } = loadPanel();
    assert.ok(fns.buildFleetSettingsModel('g1', 'Core', read(), null, 'Group "g1" not found').error);
  });

  it('renders the chain pickers on the roster, the baton, the policy, and escapes every name and rule', () => {
    const { fns } = loadPanel({ state: { projects: [{ id: 11, engine: { id: 'claude' }, model: 'opus', effort: 'high', defaultLaunchMode: 'bypass' }] } });
    const html = fns.renderFleetSettingsPanel(fns.buildFleetSettingsModel('g1', 'Core', read({ settings: { fleetRules: ['<i>rule</i>'] } }), MEMBERS, null));
    assert.match(html, /<select class="form-select" id="fleetPrimaryDecider"><option value="">— none —<\/option><option value="11" selected>Lane A/);
    assert.match(html, /id="fleetBackup1">[^]*?<option value="12" selected>Lane B/);
    assert.match(html, /id="fleetBackup2">[^]*?<option value="13" selected>Lane &lt;C&gt;/);
    assert.match(html, /Baton held now by Lane A\./);
    assert.match(html, /<option value="manual" selected>/);
    assert.match(html, /<span class="fleet-rule-text">&lt;i&gt;rule&lt;\/i&gt;<\/span>/);
    assert.match(html, /<td>claude<\/td>\s*<td>opus<\/td>\s*<td>high<\/td>\s*<td>bypass<\/td>/);
    assert.doesNotMatch(html, / disabled/, 'nothing is locked after a good read');
  });

  it('names a chain member who is no longer on the roster', () => {
    const { fns } = loadPanel();
    const html = fns.renderFleetSettingsPanel(fns.buildFleetSettingsModel('g1', 'Core', read({ stale: [13] }), MEMBERS, null));
    assert.match(html, /id="fleetStaleChain">No longer on the roster, so skipped by succession: Lane &lt;C&gt;\./);
  });

  it('the two unsupported addenda are read-only disclosures, never controls', () => {
    const { fns } = loadPanel();
    const html = fns.renderFleetSettingsPanel(fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    const start = html.indexOf('id="fleetUnavailable"');
    const section = html.slice(start, html.indexOf('</section>', start));
    assert.match(section, /Separate Chat Delegate chain/);
    assert.match(section, /Role groups/);
    assert.doesNotMatch(section, /<(input|select|button|textarea)\b/);
    assert.doesNotMatch(html, /fleetSplitDelegate|role-group/i);
    assert.match(html, /By default, the active Decider is also your Fleet Chat Delegate and failover follows this chain\./);
  });

  /**
   * Stand-in controls for the chain pickers and policy.
   * @param {object} v
   * @returns {object}
   */
  function chainEls(v) {
    return {
      fleetPrimaryDecider: el({ value: v.primary }),
      fleetBackup1: el({ value: v.b1 }),
      fleetBackup2: el({ value: v.b2 }),
      fleetFailoverPolicy: el({ value: v.policy }),
      fleetSettingsBody: el()
    };
  }

  it('saves only the persisted settings fields, under compare-and-swap, with the operator proof', async () => {
    const p = loadPanel({
      elements: chainEls({ primary: '12', b1: '', b2: '11', policy: 'auto-when-offline-or-rotating' }),
      answer: (url, o) => (o && o.method === 'PATCH' ? { ok: true, settings: Object.assign(read().settings, { revision: 5 }) } : null)
    });
    const model = p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null);
    model.rules.push('Second rule.');
    p.fns.setState(model);
    await p.fns.saveFleetSettings();
    assert.equal(p.calls.length, 1);
    assert.equal(p.calls[0].url, '/api/v6/fleets/g1/settings');
    assert.equal(p.calls[0].opts.method, 'PATCH');
    assert.equal(p.calls[0].opts.headers['X-TC-Open-Token'], 'page-token');
    const body = JSON.parse(p.calls[0].opts.body);
    assert.deepEqual(Object.keys(body).sort(), ['backupDeciderIds', 'expectedRevision', 'failoverPolicy', 'fleetRules', 'primaryDeciderId']);
    assert.deepEqual(body, {
      primaryDeciderId: 12, backupDeciderIds: [11], failoverPolicy: 'auto-when-offline-or-rotating',
      fleetRules: ['Ship small.', 'Second rule.'], expectedRevision: 4
    });
    assert.equal(p.fns.getState().status, 'Saved.');
    assert.equal(p.fns.getState().read.settings.revision, 5, 'the next save carries the new revision');
  });

  it('a revision conflict asks the operator to reopen, never overwrites', async () => {
    const p = loadPanel({ elements: chainEls({ primary: '11', b1: '', b2: '', policy: 'manual' }), answer: () => null, lastErrorCode: 'REVISION_CONFLICT' });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    await p.fns.saveFleetSettings();
    assert.equal(p.calls.length, 1);
    assert.match(p.fns.getState().status, /Someone else changed this fleet since you opened it/);
  });

  it('a panel whose read failed never saves', async () => {
    const p = loadPanel({ elements: chainEls({ primary: '', b1: '', b2: '', policy: 'manual' }) });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', null, MEMBERS, 'down'));
    await p.fns.saveFleetSettings();
    assert.equal(p.calls.length, 0);
  });

  /**
   * Stand-in bulk controls.
   * @param {object} v
   * @returns {object}
   */
  function bulkEls(v) {
    return {
      fleetBulkEngine: el({ value: v.engine || '' }),
      fleetBulkModel: el({ value: v.model || '' }),
      fleetBulkEffort: el({ value: v.effort || '' }),
      fleetBulkLaunchMode: el({ value: v.mode || '' }),
      fleetBulkFolderTrust: el({ value: v.trust || '' }),
      fleetSettingsBody: el()
    };
  }

  /**
   * A stand-in roster checkbox.
   * @param {number} id
   * @param {boolean} checked
   * @returns {object}
   */
  const check = (id, checked) => el({ checked, attrs: { 'data-member-id': String(id) } });

  it('bulk apply sends only the filled fields to the checked seats, with the operator proof', async () => {
    const p = loadPanel({
      elements: bulkEls({ engine: 'claude', effort: '  high ' }),
      rosterChecks: [check(11, true), check(12, false), check(13, true)],
      answer: (url, o) => (o && o.method === 'POST' ? { ok: true, code: 'APPLIED', results: [] } : null)
    });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    await p.fns.applyFleetBulkConfig();
    assert.equal(p.calls[0].url, '/api/v6/fleets/g1/bulk-config');
    assert.equal(p.calls[0].opts.headers['X-TC-Open-Token'], 'page-token');
    assert.deepEqual(JSON.parse(p.calls[0].opts.body), { config: { engine: 'claude', effort: 'high' }, memberIds: [11, 13] });
    assert.equal(p.fns.getState().status, 'Applied to 2 seats.');
    assert.equal(p.reloads.projects, 1, 'the dashboard re-reads the seats it just changed');
    assert.deepEqual(p.fns.FLEET_BULK_FIELDS, ['engine', 'model', 'effort', 'defaultLaunchMode', 'acceptFolderTrust']);
  });

  describe('folder trust for several seats (#4267)', () => {
    const press = (p, action) => p.fns.handleFleetSettingsEvent({ target: { closest: () => ({ disabled: false, getAttribute: () => action }) } });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const SEATS = [{ id: 11, acceptFolderTrust: true }, { id: 12, acceptFolderTrust: false }];

    /** The panel with a filled bulk form over seats 11 (on), 12 (off) and 13 (not known here). */
    const panel = (form, checks, answer) => {
      const p = loadPanel({
        elements: Object.assign(bulkEls(form), chainEls({ primary: '13', b1: '', b2: '', policy: 'manual' })), rosterChecks: checks, state: { projects: SEATS },
        answer: answer || (() => ({ ok: true, code: 'APPLIED', results: [] }))
      });
      p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
      return p;
    };

    it('shows each seat\'s value, and leaves the choice unchanged until one is made', () => {
      const p = panel({}, []);
      const html = p.fns.renderFleetSettingsPanel(p.fns.getState());
      const cell = (name) => html.slice(html.indexOf(`<td>${name}</td>`), html.indexOf('</tr>', html.indexOf(`<td>${name}</td>`))).match(/<td>([^<]*)<\/td>\s*$/)[1];
      assert.deepEqual([cell('Lane A'), cell('Lane B'), cell('Lane &lt;C&gt;')], ['on', 'off', '—']);
      assert.match(html, /id="fleetBulkFolderTrust"><option value="">— unchanged —<\/option><option value="on">On<\/option><option value="off">Off<\/option>/);
    });

    it('names the seats that change and sends nothing until it is confirmed', async () => {
      const checks = [check(11, true), check(12, true), check(13, true)];
      const p = panel({ trust: 'on', effort: 'high' }, checks);
      press(p, 'fleet-bulk-apply');
      await settle();
      assert.equal(p.calls.length, 0);
      const html = p.elements.fleetSettingsBody.innerHTML;
      assert.match(html, /Turn folder trust on for 2 seats\?/);
      assert.match(html, /<p>Lane B, Lane &lt;C&gt;<\/p>/);
      assert.match(html, /hooks, MCP servers and permission rules run/);
      assert.match(html, /apply to all 3 selected seats/);
      assert.match(html, /data-action="fleet-bulk-apply" disabled/, 'nothing changes under the question');
      await p.fns.saveFleetSettings();
      await p.fns.applyFleetBulkConfig();
      assert.equal(p.calls.length, 0);

      press(p, 'fleet-trust-confirm');
      await settle();
      assert.deepEqual(p.calls.map((c) => JSON.parse(c.opts.body)), [{ config: { effort: 'high', acceptFolderTrust: true }, memberIds: [11, 12, 13] }]);
      assert.equal(p.fns.getState().status, 'Applied to 3 seats.');
      assert.doesNotMatch(p.elements.fleetSettingsBody.innerHTML, /fleetTrustConfirm/);
    });

    it('cancelling sends nothing and keeps what was filled in', async () => {
      const checks = [check(11, true), check(12, false)];
      const p = panel({ trust: 'off', model: 'opus' }, checks);
      press(p, 'fleet-bulk-apply');
      await settle();
      assert.match(p.elements.fleetSettingsBody.innerHTML, /Turn folder trust off for 1 seat\?[\s\S]*A trust record already written stays/);
      p.elements.fleetBulkFolderTrust.value = '';
      p.elements.fleetBulkModel.value = '';
      checks.forEach((c) => { c.checked = false; });
      press(p, 'fleet-trust-cancel');
      await settle();
      assert.equal(p.calls.length, 0);
      assert.equal(p.fns.getState().status, 'Nothing was changed.');
      assert.deepEqual([p.elements.fleetBulkFolderTrust.value, p.elements.fleetBulkModel.value, p.elements.fleetPrimaryDecider.value], ['off', 'opus', '13']);
      assert.deepEqual(checks.map((c) => c.checked), [true, false]);
    });

    it('asks nothing when no chosen seat changes, and shows what the server added for a seat', async () => {
      const p = panel({ trust: 'on' }, [check(11, true)], () => ({ ok: true, code: 'APPLIED', results: [{ projectId: 11, name: 'Lane A', ok: true, errors: [], warnings: ['The trust file was not changed.'] }] }));
      press(p, 'fleet-bulk-apply');
      await settle();
      assert.equal(p.calls.length, 1);
      assert.equal(p.fns.getState().status, 'Applied to 1 seat. Note: Lane A: The trust file was not changed.');
    });
  });

  it('a partial apply names each seat that did not take it', async () => {
    const p = loadPanel({
      elements: bulkEls({ model: 'opus' }),
      rosterChecks: [check(11, true), check(12, true)],
      answer: () => ({ ok: false, code: 'PARTIAL_APPLY', results: [{ projectId: 11, name: 'Lane A', ok: true, errors: [] }, { projectId: 12, name: 'Lane B', ok: false, errors: ['disk full'] }] })
    });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    await p.fns.applyFleetBulkConfig();
    assert.equal(p.fns.getState().status, 'Applied to 1 of 2 seats. Not applied: Lane B (disk full).');
  });

  it('bulk apply needs a checked seat and a filled field, and sends nothing otherwise', async () => {
    let p = loadPanel({ elements: bulkEls({ engine: 'claude' }), rosterChecks: [check(11, false)] });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    await p.fns.applyFleetBulkConfig();
    assert.equal(p.calls.length, 0);
    assert.equal(p.fns.getState().status, 'Select at least one seat to configure.');
    p = loadPanel({ elements: bulkEls({}), rosterChecks: [check(11, true)] });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    await p.fns.applyFleetBulkConfig();
    assert.equal(p.calls.length, 0);
    assert.equal(p.fns.getState().status, 'Fill in at least one field to apply.');
  });

  it('adding or removing a rule keeps unsaved chain picks and saves nothing until Save', () => {
    const els = Object.assign(chainEls({ primary: '13', b1: '11', b2: '', policy: 'manual' }), { fleetRuleInput: el({ value: ' New rule ' }) });
    const p = loadPanel({ elements: els });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    const target = (action, attrs) => ({ disabled: false, getAttribute: (n) => (n === 'data-action' ? action : (attrs || {})[n]) });
    p.fns.handleFleetSettingsEvent({ target: { closest: () => target('fleet-add-rule') } });
    assert.deepEqual(p.fns.getState().rules, ['Ship small.', 'New rule']);
    assert.equal(els.fleetPrimaryDecider.value, '13');
    assert.equal(els.fleetBackup1.value, '11');
    p.fns.handleFleetSettingsEvent({ target: { closest: () => target('fleet-remove-rule', { 'data-index': '0' }) } });
    assert.deepEqual(p.fns.getState().rules, ['New rule']);
    assert.equal(p.calls.length, 0);
  });
});

/**
 * A document that holds the Fleet Settings panel as the page draws it: every
 * control in the markup exists, a select takes only a value it offers, and a
 * redrawn part replaces its controls.
 * @returns {object} The document, with `at(id)` for a control and `box(id)` for a seat's tick box.
 */
function panelDocument() {
  const nodes = new Map();
  let focused = null;
  const node = (id, tag, attrs, inner) => {
    const n = el({ id, attrs, disabled: ' disabled' in attrs, isConnected: true });
    let html = '';
    let value = attrs.value || '';
    n.options = [...inner.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)/g)].map((m) => ({ value: m[1], flags: m[2], text: m[3] }));
    if (tag === 'select') {
      const first = n.options.find((o) => / selected/.test(o.flags)) || n.options[0];
      value = first ? first.value : '';
    }
    Object.defineProperty(n, 'value', { get: () => value, set: (v) => { value = tag === 'select' && !n.options.some((o) => o.value === v) ? '' : v; } });
    Object.defineProperty(n, 'innerHTML', { get: () => html, set: (v) => { html = v; parse(v); } });
    n.focus = () => { focused = n; };
    n.scrollIntoView = () => {};
    n.addEventListener = () => {};
    n.contains = () => true;
    html = inner;
    return n;
  };
  const parse = (html) => {
    for (const m of html.matchAll(/<(select|input|textarea|button|div|h4)\b([^>]*)>/g)) {
      const attrs = Object.fromEntries([...m[2].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
      if (/ disabled/.test(m[2])) attrs[' disabled'] = true;
      const id = attrs.id || (attrs['data-member-id'] && `box${attrs['data-member-id']}`);
      if (!id) continue;
      const end = m[1] === 'select' ? html.indexOf('</select>', m.index) : m.index + m[0].length;
      nodes.set(id, node(id, m[1], attrs, html.slice(m.index + m[0].length, end)));
    }
  };
  const body = node('fleetSettingsBody', 'div', {}, '');
  nodes.set('fleetSettingsBody', body);
  Object.defineProperty(body, 'innerHTML', { get: () => body.drawn || '', set: (v) => { nodes.clear(); nodes.set('fleetSettingsBody', body); body.drawn = v; parse(v); } });
  const boxes = () => [...nodes.values()].filter((n) => n.attrs.class === 'fleet-roster-check');
  const permanent = { fleetSettingsModal: el(), fleetSettingsTitle: el(), fleetSettingsSaveBtn: el() };
  return {
    at: (id) => nodes.get(id) || null,
    box: (id) => nodes.get(`box${id}`) || null,
    getElementById: (id) => nodes.get(id) || permanent[id] || null,
    querySelectorAll: boxes,
    querySelector: (sel) => { const m = /data-member-id="(\d+)"/.exec(sel); return m ? nodes.get(`box${m[1]}`) || null : null; },
    get activeElement() { return focused; }
  };
}

describe('Fleet Settings decides a seat\'s engine, model, effort and launch mode (#4264)', () => {
  const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const ENGINES = [
    { id: 'claude', name: 'Claude Code', launchModes: { default: { label: 'Normal' }, bypass: { label: 'Bypass', warning: 'It asks nothing.' }, off: { label: 'Off', disabled: true } } },
    { id: 'codex', name: 'Codex', launchModes: { default: { label: 'Normal' }, fullAuto: { label: 'Full auto' } } }
  ];
  const MODELS = {
    claude: { state: 'ok', source: null, models: [{ id: 'opus', label: 'Opus', available: true }, { id: 'old', label: 'Old', available: false }] },
    codex: { state: 'ok', source: null, models: [{ id: 'sol', label: 'Sol', available: true }, { id: 'luna', label: 'Luna', available: true }] },
    aider: { state: 'none', source: null, models: [] }
  };
  const level = (id) => ({ id, label: id });
  const EFFORT = {
    '/api/engines/claude/effort': { state: 'ok', perModel: false, levels: [level('high')] },
    '/api/engines/claude/effort?model=opus': { state: 'ok', perModel: false, levels: [level('high')] },
    '/api/engines/codex/effort': { state: 'ok', perModel: true, levels: [] },
    '/api/engines/codex/effort?model=sol': { state: 'ok', perModel: true, levels: [level('ultra')] },
    '/api/engines/codex/effort?model=luna': { state: 'ok', perModel: true, levels: [level('low')] },
    '/api/engines/aider/effort': { state: 'none', perModel: false, levels: [] }
  };
  const seat = (id, engine, more) => ({ id, name: `Lane ${id}`, engine: { id: engine, name: engine }, groups: [{ id: 'g1', name: 'Core', governed: true }], ...more });

  /**
   * The panel, opened over seats 11 and 12 on Claude, 13 on Codex and an archived 14.
   * @param {object} [o] - `revision`, `projects`, `bulk(body)` for the answer to an apply, `seatId`, `hold` of a URL to answer later.
   * @returns {Promise<object>}
   */
  async function open(o) {
    const opts = o || {};
    const document = panelDocument();
    const sent = [];
    const held = {};
    const projects = opts.projects || [seat(11, 'claude', { model: 'opus' }), seat(12, 'claude', { model: 'opus' }), seat(13, 'codex', { model: 'luna' })];
    const p = loadPanel(Object.assign({
      document, state: { projects, engines: ENGINES }, settingsTarget: 'Lane 11',
      answer: (url, req) => {
        if (held[url]) return held[url];
        if (/\/bulk-config$/.test(url)) { const body = JSON.parse(req.body); sent.push(body); return opts.bulk ? opts.bulk(body, p) : { ok: true, code: 'APPLIED', results: [] }; }
        if (/\/settings$/.test(url)) return req && req.method === 'PATCH' ? { ok: true, settings: { revision: 1, fleetRules: [] } } : read({ settings: { revision: opts.revision === undefined ? 4 : opts.revision } });
        if (/\/members$/.test(url)) return { members: [11, 12, 13].map((id) => ({ id, name: `Lane ${id}`, archived: false })).concat({ id: 14, name: 'Lane 14', archived: true }) };
        const models = /engines\/(\w+)\/models$/.exec(url);
        return models ? MODELS[models[1]] : EFFORT[url] || null;
      }
    }, opts.panel || {}));
    const page = {
      ...p, document, sent, held, at: document.at,
      html: () => document.at('fleetSettingsBody').innerHTML,
      offers: (id) => document.at(id).options.filter((x) => !/ disabled/.test(x.flags)).map((x) => x.value),
      pick: async (id, value) => { document.at(id).value = value; p.fns.handleFleetSettingsChange({ target: document.at(id) }); await settle(); },
      tick: async (...ids) => {
        for (const id of ids) document.box(id).checked = !document.box(id).checked;
        p.fns.handleFleetSettingsChange({ target: { classList: { contains: (c) => c === 'fleet-roster-check' } } });
        await settle();
      },
      press: async (action) => { p.fns.handleFleetSettingsEvent({ target: { closest: () => ({ disabled: false, getAttribute: () => action }) } }); await settle(); }
    };
    await p.fns.openFleetSettings('g1', 'Core', opts.seatId);
    await settle();
    return page;
  }

  it('each picker offers what the one before it allows, and no model, effort or mode has to be typed', async () => {
    const p = await open();
    const own = p.fns.FLEET_BULK_DEFAULT;
    assert.deepEqual(['fleetBulkModel', 'fleetBulkEffort', 'fleetBulkLaunchMode'].map(p.offers), [['', own], ['', own], ['', 'default']], 'nothing is known yet');
    await p.pick('fleetBulkEngine', 'claude');
    assert.deepEqual(['fleetBulkModel', 'fleetBulkEffort', 'fleetBulkLaunchMode'].map(p.offers), [['', own, 'opus'], ['', own, 'high'], ['', 'default', 'bypass']],
      'neither an unavailable model nor a disabled mode');
    assert.doesNotMatch(p.html(), /<input type="text"/);
  });

  it('with the engine unchanged, the lists are those of the engine and model that all ticked seats share', async () => {
    const p = await open();
    await p.tick(11, 12);
    assert.ok(p.offers('fleetBulkModel').includes('opus'));
    await p.tick(13);
    assert.deepEqual(p.offers('fleetBulkModel'), ['', p.fns.FLEET_BULK_DEFAULT], 'two engines share no list');
    await p.tick(11, 12);
    assert.deepEqual([p.offers('fleetBulkModel').slice(2), p.offers('fleetBulkEffort').slice(2)], [['sol', 'luna'], ['low']], 'the effort levels are those of its stored model');
  });

  it('another engine starts model, effort and mode over; another model the effort', async () => {
    const p = await open();
    await p.pick('fleetBulkEngine', 'claude');
    await p.pick('fleetBulkModel', 'opus');
    p.at('fleetBulkEffort').value = 'high';
    p.at('fleetBulkLaunchMode').value = 'bypass';
    p.document.at('fleetBulkEngine').options.push({ value: 'codex', flags: '', text: 'Codex' });
    await p.pick('fleetBulkEngine', 'codex');
    assert.deepEqual(['fleetBulkModel', 'fleetBulkEffort', 'fleetBulkLaunchMode'].map((id) => p.at(id).value), ['', '', '']);
    await p.pick('fleetBulkModel', 'sol');
    p.at('fleetBulkEffort').value = 'ultra';
    await p.pick('fleetBulkModel', 'luna');
    assert.deepEqual([p.at('fleetBulkEffort').value, p.offers('fleetBulkEffort').slice(2)], ['', ['low']]);
  });

  it('an answer for an engine that was left meanwhile is dropped, and a read that failed offers no picker', async () => {
    const p = await open();
    let late;
    p.held['/api/engines/claude/models'] = new Promise((resolve) => { late = resolve; });
    await p.pick('fleetBulkEngine', 'claude');
    assert.equal(p.at('fleetBulkModel').disabled, true, 'locked while the list is read');
    await p.pick('fleetBulkEngine', '');
    late(MODELS.claude);
    await settle();
    assert.deepEqual(p.offers('fleetBulkModel'), ['', p.fns.FLEET_BULK_DEFAULT]);
    delete p.held['/api/engines/claude/models'];
    MODELS.claude.state = 'invalid';
    MODELS.claude.errors = ['broken'];
    try { await p.pick('fleetBulkEngine', 'claude'); } finally { MODELS.claude.state = 'ok'; delete MODELS.claude.errors; }
    assert.match(p.at('fleetBulkModelField').innerHTML, /cannot be shown \(broken\)/);
    assert.doesNotMatch(p.at('fleetBulkModelField').innerHTML, /<select/);
  });

  it('a late answer for an engine or a model that was left does not undo the choice made since', async () => {
    const p = await open();
    const late = {};
    const hold = (url) => { p.held[url] = new Promise((resolve) => { late[url] = resolve; }); };
    p.at('fleetBulkEngine').options.push({ value: 'codex', flags: '', text: 'Codex' });
    hold('/api/engines/claude/models');
    hold('/api/engines/codex/effort?model=sol');
    await p.pick('fleetBulkEngine', 'claude');
    await p.pick('fleetBulkEngine', 'codex');
    await p.pick('fleetBulkModel', 'sol');
    late['/api/engines/claude/models'](MODELS.claude);
    await settle();
    assert.equal(p.at('fleetBulkModel').value, 'sol', 'the list of the engine that was left redraws nothing');
    await p.pick('fleetBulkModel', 'luna');
    p.at('fleetBulkEffort').value = 'low';
    late['/api/engines/codex/effort?model=sol'](EFFORT['/api/engines/codex/effort?model=sol']);
    await settle();
    assert.deepEqual([p.at('fleetBulkEffort').value, p.offers('fleetBulkEffort').slice(2)], ['low', ['low']]);
  });

  it('"unchanged" sends nothing, and "engine default" sends null', async () => {
    const p = await open();
    await p.tick(11);
    await p.press('fleet-bulk-apply');
    assert.deepEqual([p.sent, p.fns.getState().status], [[], 'Fill in at least one field to apply.']);
    p.at('fleetBulkModel').value = p.fns.FLEET_BULK_DEFAULT;
    p.at('fleetBulkLaunchMode').value = 'default';
    await p.press('fleet-bulk-apply');
    assert.deepEqual(p.sent, [{ config: { model: null, defaultLaunchMode: 'default' }, memberIds: [11] }]);
  });

  it('a redraw keeps the ticks and what is filled in; an apply starts the fields over, keeps the ticks and shows the new values', async () => {
    const p = await open({ panel: { onReload: (state) => { state.projects[0].model = null; } } });
    await p.tick(11);
    p.at('fleetBulkModel').value = 'opus';
    p.at('fleetRuleInput').value = 'half a rule';
    await p.press('fleet-toggle-archived');
    assert.deepEqual([p.document.box(11).checked, p.document.box(12).checked, p.at('fleetBulkModel').value, p.at('fleetRuleInput').value], [true, false, 'opus', 'half a rule']);
    await p.press('fleet-bulk-apply');
    assert.deepEqual([p.document.box(11).checked, p.at('fleetBulkModel').value, p.at('fleetRuleInput').value], [true, '', 'half a rule']);
    assert.match(p.html(), /<td>Lane 11<\/td>\s*<td>claude<\/td>\s*<td>—<\/td>/);
    assert.match(p.html(), /Applied to 1 seat\./);
  });

  it('archived seats are out of the table until they are asked for, and cannot be ticked', async () => {
    const p = await open();
    assert.doesNotMatch(p.html(), /Lane 14<\/td>|Lane 14 \(archived\)/);
    assert.match(p.html(), /aria-expanded="false">Show archived \(1\)</);
    await p.press('fleet-toggle-archived');
    assert.match(p.html(), /<td>Lane 14 \(archived\)<\/td>[\s\S]*aria-expanded="true">Hide archived \(1\)</);
    assert.equal(p.document.box(14).disabled, true);
  });

  it('seats that would launch into a warned mode unseen are named, with the warning, before they are confirmed', async () => {
    const refusal = { failures: [{ projectId: 12, name: 'Lane 12', error: 'resend', needsConfirm: true }] };
    const p = await open({
      bulk: (body, panel) => {
        if (body.confirmBypassHidden) return { ok: true, code: 'APPLIED', results: [] };
        panel.api.lastBody = refusal;
        return null;
      },
      panel: { lastErrorCode: 'BULK_CONFIG_REJECTED' }
    });
    await p.tick(11, 12);
    p.at('fleetBulkLaunchMode').value = 'bypass';
    await p.press('fleet-bulk-apply');
    const box = p.html().slice(p.html().indexOf('id="fleetHiddenConfirm"'));
    assert.match(box, /Let 1 seat launch without showing this warning\?[\s\S]*<p>Lane 12<\/p>\s*<p class="launch-mode-warning">Bypass: It asks nothing\.<\/p>/);
    assert.equal(p.at('fleetBulkEngine').disabled, true, 'nothing changes under the question');
    await p.press('fleet-hidden-cancel');
    assert.deepEqual([p.sent.length, p.fns.getState().status, p.at('fleetBulkLaunchMode').value, p.document.box(12).checked], [1, 'Nothing was changed.', 'bypass', true]);
    await p.press('fleet-bulk-apply');
    await p.press('fleet-hidden-confirm');
    assert.deepEqual(p.sent.at(-1), { config: { defaultLaunchMode: 'bypass' }, memberIds: [11, 12], confirmBypassHidden: [12] });
    refusal.failures.push({ projectId: 11, name: 'Lane 11', error: 'no such mode' });
    p.at('fleetBulkLaunchMode').value = 'bypass';
    await p.press('fleet-bulk-apply');
    assert.equal(p.fns.getState().status, 'Not applied: Lane 11: no such mode', 'nothing to confirm while another seat is refused');
  });

  it('a ticked seat whose settings were not read counts for nothing in the pickers, and the panel says so (#4306, #4319)', async () => {
    const p = await open({ projects: [seat(11, 'claude', { model: 'opus', settingsUnread: true }), seat(12, 'claude', { model: 'opus' })] });
    await p.tick(12);
    assert.ok(p.offers('fleetBulkModel').includes('opus'), 'a read seat gives its lists');
    assert.equal(p.at('fleetBulkNotes').innerHTML, '');
    await p.tick(11);
    assert.deepEqual(p.offers('fleetBulkModel'), ['', p.fns.FLEET_BULK_DEFAULT], 'a seat not read is not taken as Claude on opus');
    assert.match(p.at('fleetBulkNotes').innerHTML, /Not known yet: the settings of Lane 11 have not been read, so the lists here do not start from them\./);
    await p.pick('fleetBulkEngine', 'claude');
    assert.ok(p.offers('fleetBulkModel').includes('opus'), 'a chosen engine lists its models');
    assert.deepEqual(p.offers('fleetBulkEffort').slice(2), ['high'], 'the efforts are the engine default\'s, not those of a model the seat is only assumed to have');
    await p.tick(11);
    assert.equal(p.at('fleetBulkNotes').innerHTML, '', 'unticked, it is no longer mentioned');
  });

  it('a ticked seat not read is still told that a changed engine starts with that engine\'s own values: its engine comes from the database (#4319)', async () => {
    const p = await open({ projects: [seat(11, 'codex', { settingsUnread: true })] });
    await p.tick(11);
    await p.pick('fleetBulkEngine', 'claude');
    assert.match(p.at('fleetBulkNotes').innerHTML, /A seat that changes its engine starts with that engine&#39;s own model, effort and launch mode/);
    assert.match(p.at('fleetBulkNotes').innerHTML, /Not known yet: the settings of Lane 11/);
  });

  it('names the other fleet of a ticked seat before anything is applied', async () => {
    const both = [{ id: 'g1', name: 'Core', governed: true }, { id: 'g2', name: 'Site <B>', governed: true }, { id: 'g3', name: 'Papers', governed: false }];
    const projects = () => [seat(11, 'claude', { groups: both }), seat(12, 'claude')];
    let p = await open({ projects: projects() });
    await p.tick(12);
    assert.equal(p.at('fleetBulkNotes').innerHTML, '');
    await p.tick(11);
    assert.match(p.at('fleetBulkNotes').innerHTML, /Also a seat of the fleet &quot;Site &lt;B&gt;&quot;: Lane 11\. Both fleets can set these values, and the last change counts\./);
    p = await open({ projects: projects(), revision: 0 });
    await p.tick(11);
    assert.match(p.at('fleetBulkNotes').innerHTML, /The Fleet Settings of &quot;Site &lt;B&gt;&quot; decide [^.]*Lane 11\. Change them there\./, 'a group without saved settings may not');
  });

  it('a fleet without saved settings says what makes it decide, and its first save reads the seats again', async () => {
    const p = await open({ revision: 0 });
    assert.match(p.html(), /has no saved settings yet[^<]*can also be changed in its Project Settings\. Choose a Primary Decider above and save/);
    p.at('fleetPrimaryDecider').value = '11';
    await p.press('fleet-save');
    assert.equal(p.reloads.projects, 1);
    assert.match(p.html(), /are changed here\. Their Project Settings only show them\./);
    await p.press('fleet-save');
    assert.equal(p.reloads.projects, 1, 'a later save changes no seat');
  });

  it('opened for one seat, it ticks that seat and goes to the pickers', async () => {
    let p = await open({ seatId: 12 });
    assert.deepEqual([11, 12, 13].map((id) => p.document.box(id).checked), [false, true, false]);
    assert.ok(p.offers('fleetBulkModel').includes('opus'));
    assert.equal(p.document.activeElement.id, 'fleetBulkEngine');
    p = await open({ seatId: 14 });
    assert.deepEqual([11, 12, 13].map((id) => p.document.box(id).checked), [false, false, false], 'an archived seat is not in the table');
  });

  it('the address of the session page opens the panel once, for that seat', async () => {
    const history = { replaceState: (a, b, url) => { history.url = url; } };
    const p = await open({ panel: { history, location: { search: '?fleetSettings=g1&seat=13&theme=dark', pathname: '/', hash: '#/x' } } });
    p.fns.closeFleetSettings();
    p.fns.consumeFleetSettingsQueryParam();
    await settle();
    assert.equal(history.url, '/?theme=dark#/x');
    assert.deepEqual([p.fns.getState().name, p.document.box(13).checked], ['Core', true]);
  });

  it('the model list is read again in place, and "engine default" is not taken for a model', async () => {
    const newer = { state: 'ok', source: null, models: [{ id: 'new', label: 'New', available: true }] };
    const p = await open({ panel: { readAgain: async (id) => (id === 'claude' ? newer : null) } });
    MODELS.claude.source = { kind: 'cli' };
    await p.pick('fleetBulkEngine', 'claude');
    const [select, , , opts] = p.sourced.at(-1);
    select.value = p.fns.FLEET_BULK_DEFAULT;
    assert.equal(opts.chosen(), '');
    assert.match(opts.options(newer), /<option value="\(engine default\)" selected>[\s\S]*value="new"/);
    assert.equal(await opts.read(), newer);
    assert.equal(p.fns.getState().lists.models, newer, 'and stays after a redraw');
  });

  describe('in Project Settings', () => {
    const project = (more) => seat(11, 'claude', { model: 'opus', effort: null, defaultLaunchMode: 'bypass', ...more });

    it('only a group with saved Fleet Settings decides', () => {
      const groups = [{ id: 'g1', governed: true }, { id: 'g2', governed: false }, { id: 'g3' }, null];
      assert.equal(shared.tcManagingFleets({ groups }).map((g) => g.id).join(), 'g1');
      assert.deepEqual([shared.tcManagingFleets({}).length, shared.tcManagingFleets(null).length], [0, 0]);
    });

    it('shows the four values as text, who decides them, and a button there for this seat', () => {
      const { fns } = loadPanel({ state: { projects: [], engines: ENGINES } });
      const html = fns.renderFleetManagedSettings(project());
      assert.deepEqual([...html.matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)</g)].map((m) => m.slice(1)),
        [['Engine', 'claude'], ['Model', 'opus'], ['Reasoning effort', 'Engine default'], ['Default launch mode', 'Bypass']]);
      assert.match(html, /The Fleet Settings of &quot;Core&quot; decide these four values/);
      assert.match(html, /data-action="open-fleet-seat" data-group-id="g1">⚙ Change in Fleet Settings</);
      assert.doesNotMatch(html, /<(select|input)/);
    });

    it('the button opens the fleet with this seat ticked; the Fleet tab\'s own opens it with none', async () => {
      const p = await open();
      const click = async (action) => {
        p.fns.closeFleetSettings();
        p.fns.handleSettingsFleetEvent({ preventDefault() {}, target: { closest: () => ({ getAttribute: (n) => (n === 'data-action' ? action : 'g1') }) } });
        await settle();
        return p.document.box(11).checked;
      };
      assert.deepEqual([await click('open-fleet-seat'), await click('open-fleet-settings')], [true, false]);
    });

    it('openSettings draws them in place of the pickers for a managed seat only, and a save then sends no engine', () => {
      const body = liftBody(UI_SRC, 'function openSettings(');
      assert.match(body, /const fleetManaged = tcManagingFleets\(project\)\.length > 0;/);
      assert.match(body, /\$\{fleetManaged \? `<input type="hidden" id="settingsEngine"[\s\S]*?renderFleetManagedSettings\(project\)[\s\S]*?` : `<label class="form-label" for="settingsEngine">/);
      assert.match(body, /if \(!fleetManaged\) renderModelEffortPicker\(initialSelection\.engine/);
      assert.match(liftBody(UI_SRC, 'async function doSaveSettings('), /if \(engineEl\.type === 'hidden'\) delete body\.engine;/);
    });

    it('the launch mode part keeps only the picker switch', () => {
      const container = el();
      const draw = new Function('document', 'state', 'esc', 'tcResolveEngineProfile', 'tcHonoredLaunchModes',
        `${liftDeclaration(UI_SRC, 'function renderLaunchModeSettings(')}; return renderLaunchModeSettings;`)(
        { getElementById: () => container }, { engines: ENGINES }, esc, shared.tcResolveEngineProfile, shared.tcHonoredLaunchModes);
      draw('claude', 'bypass', false, null, null, true);
      assert.doesNotMatch(container.innerHTML, /settingsDefaultLaunchMode/);
      assert.match(container.innerHTML, /id="settingsShowLaunchPicker"/);
      draw('claude', 'bypass', false, null, null);
      assert.match(container.innerHTML, /settingsDefaultLaunchMode/);
    });
  });
});

describe('#3463 styles', () => {
  it('styles the tabs\' new content and folds the panel\'s phone layout into the 600px breakpoint', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    for (const sel of ['.fleet-authority-row', '.inherited-rules-layer', '.modal-content.fleet-settings-modal', '.fleet-roster-table', '.fleet-chain-grid']) {
      assert.ok(css.includes(sel), `${sel} is styled`);
    }
    const block = css.slice(css.indexOf('/* ── Fleet Settings panel (#3463) ── */'));
    assert.match(block, /@media \(max-width: 600px\)/);
    assert.doesNotMatch(block, /@media \(max-width: 480px\)/);
  });
});

describe('Project Settings never shows or saves settings that were not read (#4300)', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const SECTIONS = ['summary', 'nextSteps', 'learnings'];
  const ROW = {
    id: 7, name: 'app', path: '/w/app', exists: true, settingsUnread: false, engine: { id: 'claude', name: 'Claude Code' }, tags: ['a', 'b'],
    silentPrime: true, evalAudit: { storedEnabled: true }, featureIndexEnabled: true, projectMapEnabled: true, releaseMode: 'agent',
    versionFilePath: 'v.json', medusaEnabled: true, acceptFolderTrust: true, medusaWake: true, subagentParallelizationEnabled: true,
    wrapSections: ['summary', 'learnings'], wrapKeepSessionRunning: true, showLaunchModePicker: false, defaultLaunchMode: 'plan',
    model: 'opus', effort: 'high', groups: []
  };
  /** A row as a list holds it for a project that was not read: the defaults, and the mark. */
  const UNREAD = {
    id: 7, name: 'app', path: '/w/app', exists: true, settingsUnread: true, engine: ROW.engine, tags: ROW.tags, evalAudit: { storedEnabled: false },
    releaseMode: 'operator', wrapSections: null, showLaunchModePicker: true, defaultLaunchMode: 'default', model: null, effort: null, groups: []
  };

  /**
   * The dialog's own functions over stand-in controls. Drawing the form is
   * replaced by filling those controls from the project it is handed, as the
   * form does.
   * @param {object} o - `answer(url)` for a GET; `row` in the dashboard's list.
   * @returns {object}
   */
  function dialog(o) {
    const els = {};
    const at = (id) => (els[id] = els[id] || el({ classes: new Set() }));
    for (const id of ['settingsModal', 'settingsCategoryRail', 'settingsSaveBtn', 'settingsSaveLaunchBtn', 'settingsBody', 'settingsTitleText', 'settingsStatusBadge']) {
      const node = at(id);
      node.classList = {
        add: (c) => node.classes.add(c), remove: (c) => node.classes.delete(c), contains: (c) => node.classes.has(c),
        toggle: (c, on) => (on ? node.classes.add(c) : node.classes.delete(c))
      };
    }
    const drawn = [];
    const sent = [];
    const state = { projects: [o.row || UNREAD], engines: [] };
    const names = ['openSettings', 'readProjectForSettings', '_setSettingsFormReady', '_showSettingsDialog', 'closeSettings', 'handleSettingsFleetEvent',
      'saveSettings', 'doSaveSettings', 'dropUnchangedSettings', '_submitSettings', 'collectWrapSectionsSelection', 'pathHealthBadgeHtml'];
    const whole = (name) => liftDeclaration(UI_SRC, `${new RegExp(`^async function ${name}\\(`, 'm').test(UI_SRC) ? 'async ' : ''}function ${name}(`);
    // Everything of openSettings after the check of the row it draws is the form.
    const open = whole('openSettings');
    const cut = open.indexOf('  document.getElementById(\'settingsTitleText\')');
    assert.ok(cut > 0);
    const src = names.map((n) => (n === 'openSettings' ? `${open.slice(0, cut)}  drawn(project);\n  _showSettingsDialog();\n}` : whole(n))).join('\n');
    const checks = SECTIONS.map((s) => ({ checked: true, getAttribute: () => s }));
    const document = { activeElement: null, getElementById: (id) => els[id] || null, querySelectorAll: () => checks };
    const api = async (url) => (o.answer ? o.answer(url) : ROW);
    api.lastError = o.lastError || null;
    const env = {
      document, state, api, esc: loadEsc(),
      drawn: (p) => {
        drawn.push(p);
        const box = (id, checked) => { at(id).checked = Boolean(checked); };
        Object.assign(at('settingsEngine'), { value: p.engine.id, type: 'select-one' });
        at('settingsName').value = p.name;
        at('settingsTags').value = p.tags.join(', ');
        box('settingsSilentPrime', p.silentPrime); box('settingsEvalAudit', p.evalAudit.storedEnabled); box('settingsFeatureIndex', p.featureIndexEnabled);
        box('settingsProjectMap', p.projectMapEnabled); box('settingsMedusa', p.medusaEnabled); box('settingsAcceptFolderTrust', p.acceptFolderTrust);
        box('settingsMedusaWake', p.medusaWake); box('settingsSubagentParallelization', p.subagentParallelizationEnabled);
        box('settingsWrapKeepRunning', p.wrapKeepSessionRunning); box('settingsShowLaunchPicker', p.showLaunchModePicker !== false);
        at('settingsReleaseMode').value = p.releaseMode;
        at('settingsVersionFilePath').value = p.versionFilePath || '';
        at('settingsDefaultLaunchMode').value = p.defaultLaunchMode;
        at('settingsModel').value = p.model || '';
        at('settingsEffort').value = p.effort || '';
        checks.forEach((c) => { c.checked = !p.wrapSections || p.wrapSections.includes(c.getAttribute()); });
      },
      apiMutate: async (url, method, body) => { sent.push([url, method, body]); return {}; },
      WRAP_SECTION_NAMES: SECTIONS, _clearSettingsSaveStatus() {}, _settingsSaveStatusEl: () => null, renderSettingsWarnings() {},
      loadProjects: async () => {}, launchProject: async (n) => { sent.push(['launch', n]); }, openFleetSettings() {}, toggleRules() {},
      tcLaunchModePatch: shared.tcLaunchModePatch, tcResolveEngineProfile: shared.tcResolveEngineProfile, tcProvenancePatch: shared.tcProvenancePatch,
      readAiderSettingsForm: () => null, aiderSettingsPatch: () => undefined, openBypassHiddenModal() { assert.fail('no confirmation is due'); }
    };
    const fns = new Function(...Object.keys(env), `let settingsTarget = null, settingsRow = null, settingsReading = null, settingsOfferLaunch = false,
      settingsAiderBaseline = null, isolationOverrideReveal = false, projectRulesTargetId = null, projectRulesTargetName = null;
      ${src}\nreturn { ${names.join(', ')}, target: () => settingsTarget };`)(...Object.values(env));
    return { ...fns, at, drawn, sent, state, locked: () => ['settingsSaveBtn', 'settingsSaveLaunchBtn'].map((id) => at(id).disabled) };
  }

  it('the form is drawn from the project read for it, not from the row in the list', async () => {
    const d = dialog({});
    const opening = d.openSettings('app');
    assert.deepEqual([d.drawn.length, d.locked(), d.at('settingsCategoryRail').classes.has('hidden')], [0, [true, true], true], 'no form and no Save until it is read');
    assert.match(d.at('settingsBody').innerHTML, /Reading this project's settings/);
    assert.equal(d.at('settingsModal').classes.has('open'), true);
    await d.saveSettings();
    assert.deepEqual(d.sent, []);
    await opening;
    assert.deepEqual([d.drawn, d.locked(), d.at('settingsCategoryRail').classes.has('hidden')], [[ROW], [false, false], false]);
  });

  it('a read that fails, or that is marked too, shows no form, says why, and can be tried again', async () => {
    let answer = null;
    const d = dialog({ answer: () => answer, lastError: 'The <server> is gone' });
    await d.openSettings('app');
    assert.match(d.at('settingsBody').innerHTML, /could not be read[\s\S]*The &lt;server&gt; is gone[\s\S]*Try again/);
    answer = { ...UNREAD, exists: false, unreadable: 'EPERM', unreadableHint: 'Allow Full Disk Access' };
    const again = () => { d.handleSettingsFleetEvent({ target: { closest: () => ({ getAttribute: () => 'settings-read-again' }) }, preventDefault() {} }); return tick(); };
    await again();
    assert.match(d.at('settingsBody').innerHTML, /\/w\/app[\s\S]*Unreadable: EPERM — Allow Full Disk Access/);
    await d.saveSettings();
    assert.deepEqual([d.drawn, d.locked(), d.sent], [[], [true, true], []]);
    answer = ROW;
    await again();
    assert.deepEqual([d.drawn, d.locked()], [[ROW], [false, false]]);
  });

  it('an answer that comes after the dialog was closed, or opened for something else, draws nothing', async () => {
    const waiting = [];
    const d = dialog({ answer: () => new Promise((resolve) => waiting.push(resolve)) });
    d.openSettings('app');
    d.closeSettings();
    waiting[0](ROW);
    await tick();
    assert.deepEqual([d.drawn, d.target()], [[], null]);
    d.openSettings('app');
    d.openSettings('app');
    waiting[1]({ ...ROW, id: 'older' });
    await tick();
    assert.deepEqual(d.drawn, []);
    waiting[2](ROW);
    await tick();
    assert.deepEqual(d.drawn, [ROW]);
  });

  it('a save sends what was changed and nothing else, and one without a change sends nothing', async () => {
    const changes = [
      ['settingsTags', 'value', 'a, b, c', { tags: ['a', 'b', 'c'] }],
      ['settingsSilentPrime', 'checked', false, { silentPrime: false }],
      ['settingsEvalAudit', 'checked', false, { evalAuditMode: { enabled: false } }],
      ['settingsFeatureIndex', 'checked', false, { featureIndexEnabled: false }],
      ['settingsProjectMap', 'checked', false, { projectMapEnabled: false }],
      ['settingsReleaseMode', 'value', 'off', { releaseMode: 'off' }],
      ['settingsVersionFilePath', 'value', '', { versionFilePath: '' }],
      ['settingsMedusa', 'checked', false, { medusaEnabled: false }],
      ['settingsAcceptFolderTrust', 'checked', false, { acceptFolderTrust: false }],
      ['settingsMedusaWake', 'checked', false, { medusaWake: false }],
      ['settingsSubagentParallelization', 'checked', false, { subagentParallelizationEnabled: false }],
      ['settingsName', 'value', 'app2', { name: 'app2' }]
    ];
    for (const [id, field, value, body] of changes) {
      const d = dialog({});
      await d.openSettings('app');
      d.at(id)[field] = value;
      await d.saveSettings();
      assert.deepEqual(d.sent, [['/api/projects/app', 'PATCH', body]], id);
    }
    const d = dialog({});
    await d.openSettings('app', { offerLaunch: true });
    await d.saveSettings(true);
    assert.deepEqual([d.sent, d.target()], [[['launch', 'app']], null], 'it closes, and still launches when asked to');
  });

  it('all wrap sections, some, and a stored list that names all of them are told apart', async () => {
    const saved = async (stored, tickAll) => {
      const d = dialog({ answer: () => ({ ...ROW, wrapSections: stored }) });
      await d.openSettings('app');
      if (tickAll) d.at('settingsTags').value = 'x';
      return d;
    };
    for (const stored of [null, SECTIONS, ['learnings', 'summary'], []]) {
      const d = await saved(stored);
      await d.saveSettings();
      assert.deepEqual(d.sent, [], JSON.stringify(stored));
    }
  });

  it('a refresh that puts an unread row in the list meanwhile hides no change, not even one to a default value', async () => {
    const d = dialog({ row: ROW });
    await d.openSettings('app');
    d.state.projects = [UNREAD];
    d.at('settingsAcceptFolderTrust').checked = false;
    d.at('settingsModel').value = '';
    d.at('settingsEffort').value = '';
    d.at('settingsDefaultLaunchMode').value = 'default';
    d.at('settingsShowLaunchPicker').checked = true;
    d.at('settingsWrapKeepRunning').checked = false;
    await d.saveSettings();
    assert.deepEqual(d.sent, [['/api/projects/app', 'PATCH', {
      acceptFolderTrust: false, model: null, effort: null, defaultLaunchMode: 'default', showLaunchModePicker: true, wrapKeepSessionRunning: false
    }]]);
  });

  it('Fleet Settings shows a seat that was not read as unknown, and counts it as one whose folder trust changes', async () => {
    const seat = (id, more) => ({ id, name: `Lane ${id}`, engine: { id: 'claude', name: 'Claude' }, model: null, effort: null, defaultLaunchMode: 'default', acceptFolderTrust: false, ...more });
    const p = loadPanel({
      state: { projects: [seat(11, { settingsUnread: true }), seat(12)] },
      elements: { fleetBulkEngine: el({ value: '' }), fleetBulkModel: el({ value: '' }), fleetBulkEffort: el({ value: '' }), fleetBulkLaunchMode: el({ value: '' }), fleetBulkFolderTrust: el({ value: 'off' }), fleetSettingsBody: el() },
      rosterChecks: [11, 12].map((id) => el({ checked: true, attrs: { 'data-member-id': String(id) } }))
    });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    const rows = p.fns.renderFleetSettingsPanel(p.fns.getState()).match(/<td>claude<\/td>(?:\s*<td>[^<]*<\/td>){4}/g).map((r) => r.replace(/<\/?td>/g, ' ').trim().split(/\s+/));
    assert.deepEqual(rows, [['claude', '—', '—', '—', '—'], ['claude', '—', '—', 'default', 'off']]);
    await p.fns.applyFleetBulkConfig();
    assert.deepEqual(p.fns.getState().trustConfirm.changes, ['Lane A'], 'the seat known to be off does not change');
  });

  it('the values a fleet decides are shown as unknown when the row they come from was not read', () => {
    const render = new Function('tcManagingFleets', 'tcFleetNames', 'tcResolveEngineProfile', 'state', 'esc',
      `${liftDeclaration(UI_SRC, 'function renderFleetManagedSettings(')}; return renderFleetManagedSettings;`)(
      shared.tcManagingFleets, shared.tcFleetNames, () => null, { engines: [] }, loadEsc());
    const groups = [{ id: 'g1', name: 'Core', governed: true }];
    assert.deepEqual(render({ ...UNREAD, groups }).match(/<dd>[^<]*/g), ['<dd>Claude Code', '<dd>Not known yet', '<dd>Not known yet', '<dd>Not known yet']);
    assert.deepEqual(render({ ...ROW, groups }).match(/<dd>[^<]*/g), ['<dd>Claude Code', '<dd>opus', '<dd>high', '<dd>plan']);
  });
});
