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
  const document = {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: (sel) => (sel === '#fleetSettingsBody .fleet-roster-check' ? (opts.rosterChecks || []) : []),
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
  const loadProjects = () => { reloads.projects += 1; };
  const source = `${helperBlock()}
    return {
      isFleetSeat, renderFleetAuthoritySection, describeSeatSuccessionRole, fetchFleetSettings, loadFleetAuthority,
      renderFleetRulesReadOnly, renderInheritedRulesStack, loadInheritedGlobalRules, renderAdvancedReadOnlySection,
      buildFleetSettingsModel, renderFleetSettingsPanel, readFleetChainForm, readFleetBulkForm, saveFleetSettings,
      applyFleetBulkConfig, handleFleetSettingsEvent, fleetGovernanceWrite, paintFleetSettings,
      FLEET_FAILOVER_OPTIONS, FLEET_BULK_FIELDS,
      setState: (st) => { fleetSettingsState = st; },
      getState: () => fleetSettingsState
    };`;
  const tcCsrfToken = () => (opts.csrf === undefined ? null : opts.csrf);
  const fns = new Function('document', 'api', 'tcOperatorProofHeaders', 'tcCsrfToken', 'state', 'esc', 'buildEngineOptions', 'loadProjects',
    'closeSettings', 'toggleRules', 'settingsTarget', source)(
    document, api, tcOperatorProofHeaders, tcCsrfToken, state, esc, buildEngineOptions, loadProjects, () => {}, () => {}, null);
  return { fns, calls, elements, reloads, api };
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
        'settingsLaunchModeContainer', 'settingsSilentPrimeContainer', 'settingsMedusa"', 'settingsMedusaWakeContainer'],
      fleet: ['settingsRoleBadge', 'settingsFleetAuthority', 'settingsSiblingAuthority'],
      rules: ['settingsInheritedRules', 'renderProjectRulesSection(project)', 'settingsReleaseMode', 'settingsWrapKeepRunning'],
      advanced: ['settingsName', 'settingsPathBadge', 'settingsTags', 'settingsVersionFilePath', 'settingsFeatureIndexContainer',
        'settingsProjectMapContainer', 'settingsEvalAuditContainer', 'settingsSubagentParallelizationContainer',
        'settingsAcceptFolderTrust', 'settingsProvenance', 'renderAdvancedReadOnlySection(project)']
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

  it('the folder-trust hint says what the switch writes, when it starts on and what accepting allows, in that order, with neither stale claim (#3932)', () => {
    const src = tabSource('advanced');
    const at = src.indexOf('id="settingsAcceptFolderTrust"');
    assert.ok(at > -1, 'the switch is on the advanced tab');
    const hintAt = src.indexOf('<div class="form-hint">', at);
    const hint = src.slice(hintAt, src.indexOf('</div>', hintAt));
    const does = hint.indexOf('writes the engine\'s own trust record');
    const on = hint.indexOf('created in TangleClaw or provisioned as a fleet seat starts with this on');
    const caution = hint.indexOf('hooks, MCP servers and permission rules run');
    assert.ok(does > -1 && on > does && caution > on, 'what it does, then when it is on, then the caution');
    for (const claim of ['Before the engine starts', 'the moment this is turned on', 'only after positively seeing that dialog',
      'an attached repository starts with it off', 'turn it off for a repository you do not trust']) {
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

  it('role groups are still a read-only disclosure, and the separate chat delegate no longer is (#3556)', () => {
    const { fns } = loadPanel();
    const html = fns.renderFleetSettingsPanel(fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    const start = html.indexOf('id="fleetUnavailable"');
    const section = html.slice(start, html.indexOf('</section>', start));
    assert.doesNotMatch(section, /Chat Delegate/);
    assert.match(section, /Role groups/);
    assert.doesNotMatch(section, /<(input|select|button|textarea)\b/);
    assert.doesNotMatch(html, /role-group/i);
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
    assert.deepEqual(p.fns.FLEET_BULK_FIELDS, ['engine', 'model', 'effort', 'defaultLaunchMode']);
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

describe('#3556 separate Chat Delegate', () => {
  /** The saved settings of a fleet whose chat has a chain of its own. */
  const SPLIT = { separateChatDelegate: true, primaryChatDelegateId: 13, backupChatDelegateIds: [12] };
  /**
   * The panel's HTML for one settings read.
   * @param {object} settings
   * @param {object} [chatDelegate]
   * @returns {string}
   */
  function panelFor(settings, chatDelegate) {
    const { fns } = loadPanel();
    return fns.renderFleetSettingsPanel(fns.buildFleetSettingsModel('g1', 'Core', { ...read({ settings }), chatDelegate }, MEMBERS, null));
  }

  it('is off by default: the ruled helper text, an unticked switch, and the second chain hidden', () => {
    const html = panelFor({}, { projectId: 11, source: 'decider', reason: null, stale: [] });
    assert.match(html, /<h4 id="fleetChainHeading">Decider &amp; Chat Delegate Succession Chain<\/h4>/);
    assert.match(html, /id="fleetChainHint">By default, the active Decider is also your Fleet Chat Delegate and failover follows this chain\./);
    const box = html.match(/<input type="checkbox" id="fleetSeparateChatDelegate"[^>]*>/)[0];
    assert.doesNotMatch(box, /checked|disabled/);
    assert.match(html, /<span>Separate Chat Delegate from Decider<\/span>/);
    assert.match(html, /<div class="fleet-chat-chain" id="fleetChatChain"[^>]* hidden>/);
    assert.match(html, /Chat Delegate now: Lane A \(the active Decider\)\./);
  });

  it('switched on: shows the saved chain in its slots, names who left the roster, and says who it is now', () => {
    const html = panelFor(SPLIT, { projectId: 12, source: 'chat-delegate', reason: 'primary-offline', stale: [13] });
    assert.match(html, /<h4 id="fleetChainHeading">Decider Succession Chain<\/h4>/);
    assert.match(html, /id="fleetSeparateChatDelegate"[^>]* checked>/);
    assert.match(html, /<div class="fleet-chat-chain" id="fleetChatChain"[^>]*"fleetChatChainHeading">/);
    assert.match(html, /for="fleetPrimaryChatDelegate">Primary Chat Delegate<[^]*?<option value="13" selected>/);
    assert.match(html, /id="fleetChatBackup1">[^]*?<option value="12" selected>/);
    assert.match(html, /id="fleetChatBackup2"><option value="" selected>/);
    assert.match(html, /id="fleetStaleChatChain">No longer on the roster, so skipped: Lane &lt;C&gt;\./);
    assert.match(html, /Chat Delegate now: Lane B \(the Primary Chat Delegate is offline\)\./);
    assert.match(html, /Fleet chats do not use this yet/, 'a setting nothing reads yet says so');
  });

  it('says why whenever it is not simply the primary, and says nothing when the read did not', () => {
    const now = (o) => panelFor(SPLIT, { stale: [], ...o });
    assert.match(now({ projectId: 13, source: 'chat-delegate', reason: null }), /Chat Delegate now: Lane &lt;C&gt;\. Fleet/);
    assert.match(now({ projectId: 11, source: 'decider', reason: 'no-chat-delegate-on-roster' }), /Lane A \(the active Decider, because no one in the Chat Delegate chain is on the roster\)/);
    assert.match(now({ projectId: 13, source: 'chat-delegate', reason: 'no-live-chat-delegate' }), /\(no one in the Chat Delegate chain is online\)/);
    assert.match(now({ projectId: 12, source: 'chat-delegate', reason: 'primary-rotating' }), /being rotated/);
    assert.match(now({ projectId: null, source: 'decider', reason: null }), /no Chat Delegate now, because no one holds the baton/);
    assert.doesNotMatch(panelFor(SPLIT, undefined), /fleetChatDelegateNow/);
  });

  /**
   * Stand-in controls for both chains.
   * @param {object} o
   * @returns {object}
   */
  function els(o) {
    const v = { primary: '11', b1: '12', b2: '', policy: 'manual', split: true, chat: '', chat1: '', chat2: '', ...o };
    return {
      fleetPrimaryDecider: el({ value: v.primary }), fleetBackup1: el({ value: v.b1 }), fleetBackup2: el({ value: v.b2 }),
      fleetFailoverPolicy: el({ value: v.policy }), fleetSeparateChatDelegate: el({ checked: v.split }),
      fleetPrimaryChatDelegate: el({ value: v.chat }), fleetChatBackup1: el({ value: v.chat1 }), fleetChatBackup2: el({ value: v.chat2 }),
      fleetChatChain: el({ hidden: true }), fleetChainHeading: el(), fleetChainHint: el(), fleetRuleInput: el({ value: 'New rule' })
    };
  }

  it('saves the second chain while it is on, and only the switch while it is off', () => {
    const on = loadPanel({ elements: els({ chat: '13', chat2: '11' }) }).fns.readFleetChainForm();
    assert.deepEqual(on, { primaryDeciderId: 11, backupDeciderIds: [12], failoverPolicy: 'manual',
      separateChatDelegate: true, primaryChatDelegateId: 13, backupChatDelegateIds: [11] });
    const off = loadPanel({ elements: els({ split: false, chat: '13' }) }).fns.readFleetChainForm();
    assert.deepEqual(off, { primaryDeciderId: 11, backupDeciderIds: [12], failoverPolicy: 'manual', separateChatDelegate: false });
  });

  it('the switch shows and hides the chain and renames the section, without a repaint', () => {
    const e = els({});
    const p = loadPanel({ elements: { ...e, fleetSettingsBody: el({ innerHTML: 'as drawn' }) } });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    const flip = { disabled: false, getAttribute: (n) => (n === 'data-action' ? 'fleet-split-chat-delegate' : null) };
    p.fns.handleFleetSettingsEvent({ target: { closest: () => flip } });
    assert.deepEqual([e.fleetChatChain.hidden, e.fleetChainHeading.textContent], [false, 'Decider Succession Chain']);
    e.fleetSeparateChatDelegate.checked = false;
    p.fns.handleFleetSettingsEvent({ target: { closest: () => flip } });
    assert.deepEqual([e.fleetChatChain.hidden, e.fleetChainHeading.textContent], [true, 'Decider & Chat Delegate Succession Chain']);
    assert.match(e.fleetChainHint.textContent, /^By default/);
    assert.equal(p.elements.fleetSettingsBody.innerHTML, 'as drawn');
    assert.equal(p.calls.length, 0);
  });

  /**
   * A panel body whose repaint resets every control to a saved state, as a real one does.
   * @param {object} controls
   * @returns {object}
   */
  function resettingBody(controls) {
    const body = el();
    Object.defineProperty(body, 'innerHTML', {
      get: () => '',
      set() {
        for (const [id, c] of Object.entries(controls)) if (/Decider$|Backup|Policy$|Delegate$/.test(id)) Object.assign(c, { value: 'saved', checked: false });
      }
    });
    return body;
  }

  for (const [what, act] of [
    ['a refused save', (p) => p.fns.saveFleetSettings()],
    ['adding a rule', (p) => p.fns.handleFleetSettingsEvent({ target: { closest: () => ({ getAttribute: () => 'fleet-add-rule' }) } })],
    ['a bulk apply that is told to pick a seat', (p) => p.fns.applyFleetBulkConfig()]
  ]) {
    it(`${what} keeps every unsaved pick in its own slot`, async () => {
      const e = els({ primary: '12', b1: '', b2: '13', chat: '13', chat1: '', chat2: '11' });
      const p = loadPanel({ elements: { ...e, fleetSettingsBody: resettingBody(e) }, answer: () => null, lastError: 'refused' });
      p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
      await act(p);
      assert.deepEqual([e.fleetPrimaryDecider, e.fleetBackup1, e.fleetBackup2, e.fleetFailoverPolicy, e.fleetPrimaryChatDelegate, e.fleetChatBackup1, e.fleetChatBackup2]
        .map((c) => c.value), ['12', '', '13', 'manual', '13', '', '11']);
      assert.equal(e.fleetSeparateChatDelegate.checked, true);
      assert.equal(e.fleetChatChain.hidden, false);
    });
  }

  it('a successful save shows what was saved, not what was picked', async () => {
    const e = els({ primary: '12' });
    const p = loadPanel({ elements: { ...e, fleetSettingsBody: resettingBody(e) }, answer: () => ({ ok: true, settings: read().settings }) });
    p.fns.setState(p.fns.buildFleetSettingsModel('g1', 'Core', read(), MEMBERS, null));
    await p.fns.saveFleetSettings();
    assert.equal(p.fns.getState().status, 'Saved.');
    assert.equal(e.fleetPrimaryDecider.value, 'saved');
  });

  it('Edit Session names a seat\'s place in the chat chain, only while it is separate', () => {
    const { fns } = loadPanel();
    const say = (id, over) => fns.describeSeatSuccessionRole(id, read({ settings: { ...SPLIT, ...over } }));
    assert.match(say(13), /Primary Chat Delegate/);
    assert.match(say(12), /Chat Delegate Backup #1/);
    assert.doesNotMatch(say(11), /Chat Delegate/);
    assert.doesNotMatch(say(13, { separateChatDelegate: false }), /Chat Delegate/);
  });
});

describe('#3463 styles', () => {
  it('styles the tabs\' new content and folds the panel\'s phone layout into the 600px breakpoint', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    for (const sel of ['.fleet-authority-row', '.inherited-rules-layer', '.modal-content.fleet-settings-modal', '.fleet-roster-table', '.fleet-chain-grid', '.fleet-split-toggle', '.fleet-chat-chain[hidden]']) {
      assert.ok(css.includes(sel), `${sel} is styled`);
    }
    const block = css.slice(css.indexOf('/* ── Fleet Settings panel (#3463) ── */'));
    assert.match(block, /@media \(max-width: 600px\)/);
    assert.doesNotMatch(block, /@media \(max-width: 480px\)/);
  });
});
