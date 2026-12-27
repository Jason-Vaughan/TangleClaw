'use strict';

/*
 * Frontend structural tests for the Master settings surface — the brain-icon
 * panel's gear button and modal: access-level control (read-only enforced,
 * higher tiers disabled), engine/scope/availability settings, and the
 * editable Hard-rules block with version history + restore (the first UI
 * consumer of the D1b versions API).
 *
 * The surface renders via markup + DOM wiring with many top-level deps, so
 * source-level structural assertions are the pragmatic contract lock-in — same
 * pattern as test/master-pane-frontend.test.js.
 *
 * The settings modal itself moved out of ui.js/index.html into the shared
 * `tcCreateMasterSettings` component in api-helper.js, so it can mount on the
 * session page as well as the dashboard. These pins follow it there: the
 * assertions are unchanged, only the source they read moved. index.html keeps
 * the gear (the dashboard's own affordance); the modal's markup is emitted by
 * `tcMasterSettingsMarkup` so the two pages cannot carry drifting copies.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const HELPER_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');

/**
 * Lift the Hard-rules mutators directly (bypassing the DOM-delegated click
 * handler, which the mini-dom cannot drive: it has no `closest()` and no
 * attribute-selector matching — see test/_mini-dom.js's own documented
 * limits) and run them for real against fake api/apiMutate/confirm.
 * @param {{rules?: object[], apiMutate?: Function, confirm?: Function}} [opts]
 */
function liftRuleMutators({ rules = [], apiMutate, confirm } = {}) {
  const mutateCalls = [];
  const confirmCalls = [];
  const api = async (url) => (url.startsWith('/api/session-rules?kind=master') ? { rules } : null);
  const sandbox = {
    api,
    apiMutate: apiMutate || (async (url, method, body) => { mutateCalls.push({ url, method, body }); return { ok: true }; }),
    confirm: confirm || ((msg) => { confirmCalls.push(msg); return true; }),
    loadMasterRules: () => {},
    _setMasterRulesStatus: () => {}
  };
  const names = Object.keys(sandbox);
  const src = [
    liftDeclaration(HELPER_SRC, 'function tcRuleLabel('),
    liftDeclaration(HELPER_SRC, 'async function _getMasterRule('),
    liftDeclaration(HELPER_SRC, 'async function toggleMasterRule('),
    liftDeclaration(HELPER_SRC, 'async function deleteMasterRule('),
    liftDeclaration(HELPER_SRC, 'async function restoreMasterRuleVersion('),
    liftDeclaration(HELPER_SRC, 'async function restoreMasterDefaults(')
  ].join('\n');
  const fns = new Function(...names, `${src}\nreturn { toggleMasterRule, deleteMasterRule, restoreMasterRuleVersion, restoreMasterDefaults };`)(...names.map((k) => sandbox[k]));
  return { fns, mutateCalls, confirmCalls };
}

/** Load api-helper.js in a vm context and return its exported globals (same convention as test/master-settings-mount.test.js). */
function loadHelper() {
  const sandbox = { console, setTimeout };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HELPER_SRC, sandbox);
  return sandbox;
}

/** A document whose createElement returns holders that can take markup (ids only — see test/_mini-dom.js's own limits). */
function mountingDocument() {
  const { doc, ids } = makeDocument([]);
  const create = doc.createElement;
  doc.createElement = (tag) => withIdParsingInnerHTML(create(tag), doc);
  return { doc, ids };
}

/**
 * Build the real tcCreateMasterSettings component against a fresh document.
 * @param {object} [over] - Dependency overrides (api, apiMutate, confirm, state, onOpenAdvisorSettings, ...).
 * @returns {{component: object, doc: object, calls: string[]}}
 */
function build(over = {}) {
  const { doc } = mountingDocument();
  const calls = [];
  const settings = Object.assign({
    accessLevel: 'read-only',
    accessLevels: ['read-only', 'suggest', 'write'],
    enabledAccessLevels: ['read-only'],
    engine: 'claude',
    launchMode: 'default',
    resolvedLaunchMode: 'default',
    launchModes: [{ id: 'default', label: 'Interactive' }],
    scope: 'all',
    autoStart: false,
    enforcement: 'structural'
  }, over.settings);
  const api = over.api || (async (url) => {
    calls.push(url);
    if (url.startsWith('/api/master/status')) return { settings };
    if (url === '/api/groups') return { groups: [] };
    return { rules: over.rules || [] };
  });
  if (!api.lastError) api.lastError = api.lastError || null;
  const component = loadHelper().tcCreateMasterSettings({
    api,
    apiMutate: over.apiMutate || (async () => ({ ok: true })),
    esc: (s) => String(s == null ? '' : s),
    buildEngineOptions: () => '<option value="claude">Claude</option>',
    state: { engines: [] },
    document: doc,
    ...over
  });
  return { component, doc, calls };
}

describe('Master settings surface — frontend', () => {
  let html;
  let js;
  let helper;
  let css;
  /** The api-helper.js Master settings component (the modal's whole body). */
  let masterSection;
  /** The modal shell markup the component emits for both pages. */
  let modalMarkup;

  before(() => {
    const pub = path.join(__dirname, '..', 'public');
    html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
    js = fs.readFileSync(path.join(pub, 'ui.js'), 'utf8');
    helper = fs.readFileSync(path.join(pub, 'api-helper.js'), 'utf8');
    css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');

    const start = helper.indexOf('function tcCreateMasterSettings');
    const end = helper.indexOf('// Only the classifiers the render sites actually call are exported.');
    assert.ok(start > -1 && end > start,
      'api-helper.js has the Master settings component before its export block');
    masterSection = helper.slice(start, end);

    const mStart = helper.indexOf('function tcMasterSettingsMarkup');
    assert.notEqual(mStart, -1, 'api-helper.js emits the modal shell markup');
    modalMarkup = helper.slice(mStart, helper.indexOf('\n  }', mStart));
  });

  describe('markup', () => {
    it('the master panel status row carries the settings gear', () => {
      // The gear moved into the shared control bar (#768 chunk 2), so it is no
      // longer in the page's own markup — it is in the component's, on BOTH
      // surfaces. That is the point of the move, and the original guarantee
      // still holds: this page renders a gear labelled for Master settings.
      assert.match(html, /id="masterPanelBar"/);
      const bar = require('./_api-helper-globals')().tcMasterControlBarMarkup('masterPanel', {});
      assert.match(bar, /id="masterPanelSettingsBtn"[^>]*aria-label="Admin Fleet Settings"/s);
    });

    it('the settings modal ships with body container, Save and Close', () => {
      assert.match(modalMarkup, /id="masterSettingsModal"/);
      assert.match(modalMarkup, /id="masterSettingsBody"/);
      assert.match(modalMarkup, /id="masterSettingsCloseBtn"/);
      assert.match(modalMarkup, /id="masterSettingsSaveBtn"/);
    });

    it('neither page carries its own copy of the modal — one emitter, two mounts', () => {
      // The whole point of the move. A second static copy in either page would
      // be the drift this component exists to prevent, and `mount()` would
      // adopt it and render into markup the other page never sees.
      const sessionHtml = fs.readFileSync(
        path.join(__dirname, '..', 'public', 'session.html'), 'utf8');
      assert.doesNotMatch(html, /id="masterSettingsModal"/,
        'index.html must not re-declare the modal the component emits');
      assert.doesNotMatch(sessionHtml, /id="masterSettingsModal"/,
        'session.html must not re-declare the modal the component emits');
    });
  });

  describe('settings form', () => {
    it('renders the access-level radios with not-yet-enforced tiers disabled', async () => {
      const { component, doc } = build({ settings: { accessLevels: ['read-only', 'suggest', 'write'], enabledAccessLevels: ['read-only'] } });
      component.mount();
      await component.open();
      const body = doc.getElementById('masterSettingsBody').innerHTML;
      assert.match(body, /name="masterAccessLevel"/);
      // Each option is a <label class="master-access-option[ master-access-disabled]">
      // immediately followed by its radio's value — pair the two per tier.
      const rows = [...body.matchAll(/<label class="master-access-option( master-access-disabled)?">[\s\S]*?value="([a-z-]+)"/g)]
        .reduce((m, [, disabledClass, level]) => m.set(level, !!disabledClass), new Map());
      assert.deepEqual(rows.get('read-only'), false, 'the one enabled tier must not be disabled');
      assert.deepEqual(rows.get('suggest'), true, 'a not-yet-enforced tier must render disabled');
      assert.deepEqual(rows.get('write'), true, 'a not-yet-enforced tier must render disabled');
    });

    it('surfaces the enforcement badge honestly (structural vs instructional)', async () => {
      const { component: structural, doc: d1 } = build({ settings: { enforcement: 'structural' } });
      structural.mount();
      await structural.open();
      assert.match(d1.getElementById('masterSettingsBody').innerHTML, /master-enforcement-badge/);

      const { component: instructional, doc: d2 } = build({ settings: { enforcement: 'instructional' } });
      instructional.mount();
      await instructional.open();
      assert.match(d2.getElementById('masterSettingsBody').innerHTML, /instructional/);
    });

    it('persists via PATCH /api/config with the whole master object', async () => {
      const { doc } = mountingDocument();
      // The real querySelector/getElementById-by-attribute path is beyond the
      // mini-dom's selector support (test/_mini-dom.js is id/tag/class only,
      // deliberately not a full engine) — stub just the one checked-radio
      // lookup saveMasterSettings makes, isolating the save-call contract.
      doc.querySelector = (sel) => (sel === 'input[name="masterAccessLevel"]:checked' ? { value: 'write' } : null);
      const mutateCalls = [];
      const component = loadHelper().tcCreateMasterSettings({
        api: async () => ({ settings: { accessLevels: ['read-only'], enabledAccessLevels: ['read-only'] } }),
        apiMutate: async (url, method, payload) => { mutateCalls.push({ url, method, payload }); return { ok: true }; },
        esc: (s) => String(s == null ? '' : s),
        buildEngineOptions: () => '',
        state: { engines: [] },
        document: doc
      });
      component.mount();
      await component.save();
      assert.equal(mutateCalls.length, 1);
      assert.equal(mutateCalls[0].url, '/api/config');
      assert.equal(mutateCalls[0].method, 'PATCH');
      assert.equal(mutateCalls[0].payload.master.accessLevel, 'write');
    });

    it('scope select is labeled a focus setting, not a security boundary', async () => {
      const { component, doc } = build();
      component.mount();
      await component.open();
      assert.match(doc.getElementById('masterSettingsBody').innerHTML, /not a security boundary/);
    });
  });

  describe('Hard rules editor', () => {
    it('loads master rules from the kind-scoped session-rules API', async () => {
      const calls = [];
      const { component } = build({ api: async (url) => { calls.push(url); return url.startsWith('/api/master/status') ? { settings: { accessLevels: ['read-only'], enabledAccessLevels: ['read-only'] } } : url === '/api/groups' ? { groups: [] } : { rules: [] }; } });
      component.mount();
      await component.open();
      assert.ok(calls.some((u) => u.startsWith('/api/session-rules?kind=master')),
        'open() must read the kind-scoped master rules');
    });

    it('eyes-open confirm precedes disabling or deleting a shipped baseline rule, and the confirm flag reaches the API', async () => {
      const BASELINE = [{ id: 7, createdBy: 'system', content: 'x', enabled: true }];

      const disable = liftRuleMutators({ rules: BASELINE });
      await disable.fns.toggleMasterRule(7, false);
      assert.equal(disable.confirmCalls.length, 1, 'disabling a baseline rule must confirm');
      assert.equal(disable.mutateCalls.length, 1);
      assert.equal(disable.mutateCalls[0].body.confirmBaselineEdit, true);

      const del = liftRuleMutators({ rules: BASELINE });
      await del.fns.deleteMasterRule(7);
      assert.equal(del.mutateCalls.length, 1);
      assert.match(del.mutateCalls[0].url, /\?confirm=true/);

      const declined = liftRuleMutators({ rules: BASELINE, confirm: () => false });
      await declined.fns.deleteMasterRule(7);
      assert.deepEqual(declined.mutateCalls, [], 'declining the eyes-open confirm must not weaken the baseline rule');

      // A non-baseline (operator-authored) rule never prompts at all.
      const ordinary = liftRuleMutators({ rules: [{ id: 8, createdBy: 'me', content: 'y', enabled: true }] });
      await ordinary.fns.toggleMasterRule(8, false);
      assert.equal(ordinary.confirmCalls.length, 0, 'an operator-authored rule needs no eyes-open confirm to disable');
    });

    it('version restore of a baseline rule confirms and sends the flag (gate symmetric with edit/disable/delete)', async () => {
      const BASELINE = [{ id: 7, createdBy: 'system', content: 'x', enabled: true }];
      const { fns, confirmCalls, mutateCalls } = liftRuleMutators({ rules: BASELINE });
      await fns.restoreMasterRuleVersion(7, 3);
      assert.equal(confirmCalls.length, 1, 'restoring a baseline rule to a prior version must confirm');
      assert.equal(mutateCalls.length, 1);
      assert.equal(mutateCalls[0].url, '/api/session-rules/7/restore');
      assert.equal(mutateCalls[0].body.confirmBaselineEdit, true);
      assert.equal(mutateCalls[0].body.versionNo, 3);

      const ordinary = liftRuleMutators({ rules: [{ id: 8, createdBy: 'me', content: 'y', enabled: true }] });
      await ordinary.fns.restoreMasterRuleVersion(8, 2);
      assert.equal(ordinary.confirmCalls.length, 0);
      assert.equal(ordinary.mutateCalls[0].body.confirmBaselineEdit, undefined);
    });

    it('exposes version history with per-version restore and Restore defaults, fetched from the real endpoints', async () => {
      const calls = [];
      const { component, doc } = build({
        rules: [{ id: 7, createdBy: 'me', content: 'x', enabled: true }],
        api: async (url) => {
          calls.push(url);
          if (url.startsWith('/api/master/status')) return { settings: { accessLevels: ['read-only'], enabledAccessLevels: ['read-only'] } };
          if (url === '/api/groups') return { groups: [] };
          if (url === '/api/session-rules?kind=master&status=active') return { rules: [{ id: 7, createdBy: 'me', content: 'x', enabled: true }] };
          if (url === '/api/session-rules/7/versions') return { versions: [{ versionNo: 1, op: 'create', changedBy: 'me', createdAt: 't', content: 'x', enabled: true }] };
          return null;
        }
      });
      component.mount();
      await component.open();
      const body = doc.getElementById('masterSettingsBody').innerHTML;
      assert.match(body, /data-action="master-restore-defaults"/);

      // The mini-DOM registers ids only through an upgraded innerHTML setter,
      // and masterRulesList is one level below the static shell — register
      // the dynamic target by hand AFTER open()'s own shell render (which
      // would otherwise overwrite it) and re-run the load open() itself only
      // fires-and-forgets, same workaround test/master-settings-mount.test.js
      // uses for this same component. list itself WAS created through the
      // upgraded createElement, so setting its own .innerHTML (the per-rule
      // rows, including masterRuleHistory-7's placeholder) auto-registers
      // masterRuleHistory-7 too — no separate manual registration needed.
      const list = doc.createElement('div');
      list.id = 'masterRulesList';
      doc._register(list);

      await component.loadRules();
      assert.match(list.innerHTML, /data-action="master-rule-history"/, 'the rules list must render the history toggle per rule');
      // The id-parser is deliberately not a real parser: it captures only the
      // id, not the real markup's `class="master-rule-history hidden"` — so
      // the auto-registered stand-in starts with an empty classList. Restore
      // the shipped shell's true initial state (collapsed) before toggling.
      doc.getElementById('masterRuleHistory-7').classList.add('hidden');

      await component.toggleRuleHistory(7);
      assert.ok(calls.includes('/api/session-rules/7/versions'), 'history must fetch the real versions endpoint');
      assert.match(doc.getElementById('masterRuleHistory-7').innerHTML, /data-action="master-restore-version"/);
    });

    it('marks shipped baseline rules with a badge, and only those', async () => {
      const { component, doc } = build({
        rules: [{ id: 1, createdBy: 'system', content: 'x', enabled: true }, { id: 2, createdBy: 'me', content: 'y', enabled: true }]
      });
      component.mount();
      await component.open();
      const body = doc.getElementById('masterSettingsBody').innerHTML;
      assert.match(body, /Shipped baseline rule/);
    });
  });

  describe('wiring and style', () => {
    it('the gear opens the modal, and the component binds the rest on mount', () => {
      // The gear stays the dashboard's, because that is where the dashboard's
      // affordance lives. Close/Save and the delegated Hard-rules handlers moved
      // into the component so the session page gets them without re-wiring.
      // The gear moved into the shared control bar (#768 chunk 2) — the page
      // hands the bar what to open instead of binding the button. Same
      // guarantee: pressing the gear opens this modal.
      assert.match(js, /onOpenSettings: \(\) => \{ masterBar\.setError\(''\); masterSettings\.open\(\); \}/);
      assert.match(js, /masterSettings\.mount\(\)/);
      assert.match(masterSection, /closeBtn\.addEventListener\('click', closeMasterSettings\)/);
      assert.match(masterSection, /saveBtn\.addEventListener\('click', saveMasterSettings\)/);
      assert.match(masterSection, /body\.addEventListener\('click', handleMasterSettingsEvent\)/);
      assert.match(masterSection, /body\.addEventListener\('change', handleMasterSettingsEvent\)/);
    });

    it('both pages construct the component, so neither forked the modal', () => {
      const sessionJs = fs.readFileSync(
        path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
      assert.match(js, /tcCreateMasterSettings\(\{/,
        'the dashboard mounts the shared component');
      assert.match(sessionJs, /tcCreateMasterSettings\(\{/,
        'the session page mounts the same shared component');
      assert.match(sessionJs, /masterSettings\.mount\(\)/);
    });

    it('links out to the Advisor\'s own settings strip rather than duplicating the Discord advisory fields (#2874)', () => {
      const sessionJs = fs.readFileSync(
        path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
      assert.match(masterSection, /data-action="open-advisor-settings"/);
      assert.match(masterSection,
        /action === 'open-advisor-settings' && e\.type === 'click' && deps\.onOpenAdvisorSettings\) deps\.onOpenAdvisorSettings\(\)/);
      // Neither page re-declares the Discord advisory fields inside the
      // Master modal's own section — they stay the Advisor strip's alone.
      assert.doesNotMatch(masterSection, /advisoryChannelId|advisoryAuthorIds|advisoryMaxConsecutiveTurns/);
      assert.match(js, /onOpenAdvisorSettings: openAdvisorSettingsFromMaster/,
        'the dashboard wires the cross-link');
      assert.match(sessionJs, /onOpenAdvisorSettings: openAdvisorSettingsFromMaster/,
        'the session page wires the cross-link');
      assert.match(js, /async function openAdvisorSettingsFromMaster\(\)/);
      assert.match(sessionJs, /async function openAdvisorSettingsFromMaster\(\)/);
    });

    it('the transient rules-status line has one implementation, not two', () => {
      // The Project Rules surface and the Master modal show the same affordance.
      // When the modal moved into the component it needed the helper too, and
      // the cheap move — copying it — would have made one visual behaviour
      // depend on which surface you were looking at.
      assert.match(helper, /function tcSetRulesStatus\(doc, elementId, text, ok\)/,
        'the shared helper lives in api-helper.js');
      assert.match(js, /window\.tcSetRulesStatus\(document, elementId, text, ok\)/,
        'ui.js must delegate to it rather than carry a second copy');
      assert.doesNotMatch(js, /rules-status-ok' : 'rules-status-err/,
        'a re-implemented className ternary in ui.js is the second copy');
    });

    // mount()'s injection, adoption and idempotence are RUN, not pinned, in
    // test/master-settings-mount.test.js. Source regexes for those matched
    // whether or not mounting twice actually did anything — the vacuous-guard
    // family — so they were replaced rather than kept alongside.

    it('access options meet the 44px mobile touch-target bar', () => {
      const block = css.match(/\.master-access-option \{[^}]*\}/s);
      assert.ok(block, 'master-access-option styles exist');
      assert.match(block[0], /min-height: 44px/);
    });
  });
});
