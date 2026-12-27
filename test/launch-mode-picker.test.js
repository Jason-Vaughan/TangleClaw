'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const { LANDING_JSARG_SRC } = require('./_page-globals');
const LANDING_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
const API_HELPER_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
const engines = require('../lib/engines');
const { liftDeclaration } = require('./helpers/lift');

const readEngine = (id) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', `${id}.json`), 'utf8'));

/**
 * A project's `engine` as the server's rows carry it: the real projection of a
 * bundled profile, so a field the server does not send cannot stand in a test.
 * @param {string} id - Bundled profile to read
 * @param {object} [over] - What the server overrides, such as a connection's id
 * @returns {object} The client-facing engine
 */
const serverEngine = (id, over) => JSON.parse(JSON.stringify(engines.engineClientPayload(readEngine(id), { available: true, ...over })));

function setupLanding(state) {
  const ids = ['launchModeModal', 'launchModeText', 'launchModeList', 'launchModeWarning', 'launchModeConfirmBtn'];
  const { doc, ids: domIds } = makeDocument(ids);

  const ctx = {
    document: doc,
    window: { location: { host: 'localhost:3000' } },
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    pendingContinuityMode: null,
    launchModeTarget: null,
    selectedLaunchMode: null,
    // `proceedWithLaunchModeCheck` resolves the engine off `state`, exactly as
    // the page does. Supplied so tests can enter through the real gate rather
    // than handing the modal an engine the production caller never chose.
    state: state || { engines: [], config: {}, projects: [] }
  };

  vm.createContext(ctx);
  // A page global from landing.js itself (#1902), bound to this sandbox's `esc`.
  vm.runInContext(LANDING_JSARG_SRC, ctx);
  // The honored-mode predicate is shared frontend base (`public/api-helper.js`,
  // loaded before every page script), not landing-page code.
  vm.runInContext(liftDeclaration(API_HELPER_SRC, 'function tcHonoredLaunchModes'), ctx);
  vm.runInContext(liftDeclaration(API_HELPER_SRC, 'function tcResolveEngineProfile'), ctx);
  vm.runInContext(liftDeclaration(LANDING_SRC, 'function preselectedLaunchMode'), ctx);
  vm.runInContext(liftDeclaration(LANDING_SRC, 'function updateLaunchModeWarning'), ctx);
  vm.runInContext(liftDeclaration(LANDING_SRC, 'function openLaunchModeModal'), ctx);
  vm.runInContext(liftDeclaration(LANDING_SRC, 'function proceedWithLaunchModeCheck'), ctx);

  return { doc, ctx };
}

/**
 * Drive the picker through its REAL entry point, with `doLaunchProject` captured.
 *
 * The seed under test is chosen from the project, and only the production
 * caller supplies one — a fixture that calls `openLaunchModeModal` directly has
 * already made the decision being asserted, so a wrong seed is invisible to it.
 *
 * @param {object|null} project - Project record as `state.projects` holds it
 * @param {string} engineId - Engine the project resolves to
 * @returns {object} `{ doc, ctx, launched }`; `launched.called` marks a launch
 */
function launchThroughGate(project, engineId = 'claude') {
  // `id` last: the profile JSON carries its own. If it wins, the fixture's
  // engine is not the one `state.engines.find` resolves, the gate finds nothing
  // and launches directly — and the assertions still pass, for the opposite
  // reason to the one they name.
  const engine = Object.assign({}, readEngine(engineId), { id: engineId });
  const state = {
    engines: [engine],
    config: { defaultEngine: engineId },
    projects: project ? [project] : []
  };
  const { doc, ctx } = setupLanding(state);

  const launched = {};
  ctx.doLaunchProject = async (name, mode, contMode) => {
    Object.assign(launched, { called: true, name, mode, contMode });
  };
  vm.runInContext(liftDeclaration(LANDING_SRC, 'function closeLaunchModeModal'), ctx);
  vm.runInContext(liftDeclaration(LANDING_SRC, 'async function confirmLaunchMode'), ctx);

  ctx.proceedWithLaunchModeCheck(project ? project.name : 'MyProj', project, null);
  return { doc, ctx, launched };
}

/**
 * A bundled engine profile as `state.engines` holds it, with named modes
 * disabled.
 *
 * `id` is applied last for the reason given in `launchThroughGate`: the profile
 * supplies its own, and a fixture whose engine id does not match the one the
 * gate resolves is never found, so the gate falls through and the test reports
 * the right answer for the wrong reason.
 *
 * @param {string} engineId - Bundled profile to read
 * @param {string[]} disabled - Mode keys to mark `disabled`
 * @param {*} value - Value to write into `disabled` (default `true`). Only
 *   exact `true` disables a mode; a truthy non-`true` value is the case where a
 *   `!disabled` spelling and a `disabled !== true` spelling disagree, so the
 *   parity check needs one to have anything to compare.
 * @returns {object} Engine object
 */
function engineWithDisabled(engineId, disabled, value = true) {
  const engine = Object.assign({}, readEngine(engineId), { id: engineId });
  const modes = Object.assign({}, engine.launchModes);
  for (const key of disabled) {
    assert.ok(modes[key], `fixture names a mode "${key}" that ${engineId} does not declare`);
    modes[key] = Object.assign({}, modes[key], { disabled: value });
  }
  engine.launchModes = modes;
  return engine;
}

/** @returns {string|null} The mode key carrying `checked`, or null. */
function checkedMode(doc) {
  const m = /value="([^"]+)" checked/.exec(doc.getElementById('launchModeList').innerHTML);
  return m ? m[1] : null;
}

describe('Launch Mode picker (#596)', () => {
  it('renders all enabled modes from the engine profile and checks the default', () => {
    const { doc, ctx } = setupLanding();
    const claude = readEngine('claude');
    
    ctx.openLaunchModeModal('MyProj', claude);
    
    const list = doc.getElementById('launchModeList');
    const html = list.innerHTML;
    
    // Assert vacuous pass prevention
    assert.ok(html.includes('launch-mode-option'), 'must render at least one option');
    
    // Check modes
    assert.match(html, /value="default"/);
    assert.match(html, /value="acceptEdits"/);
    assert.match(html, /value="plan"/);
    assert.match(html, /value="auto"/);
    assert.match(html, /value="bypassPermissions"/);
    
    // No project is supplied here, which is the only case where the engine's
    // own default is the seed. A project carrying `defaultLaunchMode` overrides
    // it — see the preselect suite below.
    assert.match(html, /value="default" checked/);
  });
  
  it('renders the warning for bypassPermissions', () => {
    const { doc, ctx } = setupLanding();
    const claude = readEngine('claude');
    
    ctx.openLaunchModeModal('MyProj', claude);
    
    const list = doc.getElementById('launchModeList');
    assert.match(list.innerHTML, /Only use in isolated environments/);
  });

  it('says before the start that a mode\'s sandbox may keep TangleClaw\'s commands out (#4344)', () => {
    const { doc, ctx } = setupLanding();
    const codex = readEngine('codex');
    ctx.openLaunchModeModal('MyProj', codex);
    const options = doc.getElementById('launchModeList').innerHTML.split('<label').slice(1);
    const option = (key) => options.find((html) => html.includes(`value="${key}"`));
    for (const key of ['default', 'fullAuto']) {
      assert.match(option(key), /<span class="launch-mode-notice">Note: Codex&#39;s sandbox|<span class="launch-mode-notice">Note: Codex's sandbox/);
      assert.ok(option(key).indexOf('launch-mode-notice') < option(key).indexOf('</label>'), 'inside the label, so it is read with the choice');
    }
    assert.doesNotMatch(option('default'), /launch-mode-warning/);
    assert.doesNotMatch(option('bypassPermissions'), /launch-mode-notice/);
  });

  it('shows no such note for a mode that does not declare the block', () => {
    const { doc, ctx } = setupLanding();
    ctx.openLaunchModeModal('MyProj', {
      id: 'x', launchModes: { default: { label: 'One', sandboxNotice: 'stray text' }, other: { label: 'Two', sandboxBlocksLoopback: true } }
    });
    assert.doesNotMatch(doc.getElementById('launchModeList').innerHTML, /launch-mode-notice|stray text|undefined/);
  });

  it('wires Launch button to doLaunchProject with selected mode', async () => {
    const { doc, ctx } = setupLanding();
    const claude = readEngine('claude');
    
    let launched = null;
    ctx.doLaunchProject = async (name, mode, contMode) => {
      launched = { name, mode, contMode };
    };
    // We need to lift closeLaunchModeModal and confirmLaunchMode as well
    vm.runInContext(liftDeclaration(LANDING_SRC, 'function closeLaunchModeModal'), ctx);
    vm.runInContext(liftDeclaration(LANDING_SRC, 'async function confirmLaunchMode'), ctx);

    ctx.openLaunchModeModal('MyProj', claude);
    ctx.selectedLaunchMode = 'bypassPermissions';
    await ctx.confirmLaunchMode();
    
    assert.deepEqual(launched, {
      name: 'MyProj',
      mode: 'bypassPermissions',
      contMode: null
    }, 'must launch with the currently selected mode');
  });
});

/*
 * The picker preselects the PROJECT's configured launch mode (#596).
 *
 * The picker sends its selection explicitly on every launch, and
 * `lib/sessions.js` applies the project's stored `defaultLaunchMode` only when
 * the caller sent none. The seed is therefore what makes that setting apply at
 * all on a launch showing the picker — the shipped default.
 *
 * These drive `proceedWithLaunchModeCheck`, the real caller, because the seed
 * comes from the project only the real caller supplies.
 */
describe('launch picker preselects the project default (#596)', () => {
  it('opens on the project\'s configured mode, not the engine\'s', () => {
    const { doc } = launchThroughGate({ name: 'Planner', engine: serverEngine('claude'), defaultLaunchMode: 'plan' });
    assert.equal(checkedMode(doc), 'plan',
      'a project configured for plan must open the picker on plan');
  });

  it('launches in the project default when the operator just presses Launch', async () => {
    // The end-to-end the bug breaks. Nothing touches the radios: this is the
    // operator opening the picker and accepting what it offers.
    const { ctx, launched } = launchThroughGate({ name: 'Planner', engine: serverEngine('claude'), defaultLaunchMode: 'plan' });
    await ctx.confirmLaunchMode();

    assert.equal(launched.called, true, 'must reach doLaunchProject');
    assert.equal(launched.mode, 'plan',
      'the mode sent to the server must be the project default, not the engine default');
  });

  it('preselects a warning-carrying mode the project configured', () => {
    // `bypassPermissions` is deliberately NOT special-cased. The settings modal
    // already gates this combination eyes-open — it refuses to hide the picker
    // when the default carries a warning — and that guard is only coherent if a
    // shown picker actually reflects the stored choice, warning and all.
    const { doc } = launchThroughGate({ name: 'Yolo', engine: serverEngine('claude'), defaultLaunchMode: 'bypassPermissions' });
    assert.equal(checkedMode(doc), 'bypassPermissions');
    assert.match(doc.getElementById('launchModeList').innerHTML, /Only use in isolated environments/,
      'the warning must still render on the mode it preselected');
  });

  it('falls back to the engine default when the stored mode is not a mode of this engine', () => {
    // A stale key, e.g. a hand-edited project.json. Checking a radio that is
    // not rendered would open the picker with nothing selected.
    const { doc } = launchThroughGate({ name: 'Stale', engine: serverEngine('claude'), defaultLaunchMode: 'fullAuto' });
    assert.equal(checkedMode(doc), 'default');
  });

  it('falls back to the engine default when the stored mode is disabled', () => {
    const engine = engineWithDisabled('claude', ['plan']);
    const project = { name: 'Disabled', engine: serverEngine('claude'), defaultLaunchMode: 'plan' };
    const { doc, ctx } = setupLanding({
      engines: [engine], config: { defaultEngine: 'claude' }, projects: [project]
    });
    ctx.doLaunchProject = async () => {};
    ctx.proceedWithLaunchModeCheck('Disabled', project, null);

    assert.equal(checkedMode(doc), 'default',
      'a disabled mode is not a choice, so it cannot be the preselected one');
  });

  it('is unchanged for a project that configured nothing', () => {
    const { doc } = launchThroughGate({ name: 'Plain', engine: serverEngine('claude') });
    assert.equal(checkedMode(doc), 'default');
  });

  it('falls past the ENGINE default too when the engine disabled its own', () => {
    // The last rung of the fallback. Reachable because `defaultLaunchMode` and
    // `launchModes[key].disabled` are independent fields of a profile, so a
    // profile can disable the very mode it names as its default — and seeding
    // an unrendered radio is the failure either way.
    const engine = engineWithDisabled('claude', ['default']);
    const project = { name: 'NoDefault', engine: serverEngine('claude') };
    const { doc, ctx } = setupLanding({
      engines: [engine], config: { defaultEngine: 'claude' }, projects: [project]
    });
    ctx.doLaunchProject = async () => {};
    ctx.proceedWithLaunchModeCheck('NoDefault', project, null);

    const checked = checkedMode(doc);
    assert.notEqual(checked, null, 'something must be preselected — an empty picker cannot be launched');
    assert.notEqual(checked, 'default', 'the engine default is disabled, so it is not a choice');
    assert.match(doc.getElementById('launchModeList').innerHTML, new RegExp(`value="${checked}"`),
      'the preselected mode must be one the picker actually rendered');
  });
});

/*
 * Every browser surface offering a launch mode, and the gate that decides to
 * open the picker, read one predicate: `tcHonoredLaunchModes`. A surface that
 * answers "which modes will this engine run" differently offers the operator a
 * mode another surface refuses.
 */
describe('launch picker offers only modes the engine honors (#596)', () => {
  it('omits a disabled mode from the rendered options', () => {
    const engine = engineWithDisabled('claude', ['auto']);
    const { doc, ctx } = setupLanding({
      engines: [engine], config: { defaultEngine: 'claude' }, projects: []
    });
    ctx.doLaunchProject = async () => {};
    ctx.proceedWithLaunchModeCheck('MyProj', { name: 'MyProj', engine: serverEngine('claude') }, null);

    const html = doc.getElementById('launchModeList').innerHTML;
    assert.ok(html.includes('launch-mode-option'), 'must still render the honored options');
    assert.match(html, /value="plan"/, 'the honored modes must survive the filter');
    assert.doesNotMatch(html, /value="auto"/,
      'a disabled mode must not be offered — the gate already excluded it from the count');
  });

  it('launches directly when the engine is unknown, instead of throwing', () => {
    // The server sends `engine: null` for a project pinned to an engine this
    // install does not have. The gate leans on the predicate returning an empty
    // list, so the no-engine path needs its own assertion or the behavior rests
    // on nothing.
    const project = { name: 'Ghost', engine: null };
    const { doc, ctx } = setupLanding({ engines: [], config: {}, projects: [project] });
    let launched = null;
    ctx.doLaunchProject = async (name, mode) => { launched = { name, mode }; };
    ctx.proceedWithLaunchModeCheck('Ghost', project, null);

    assert.deepEqual(launched, { name: 'Ghost', mode: null });
    assert.equal(doc.getElementById('launchModeList').innerHTML, '');
  });

  it('answers exactly what the server predicate answers, for every bundled profile', () => {
    // The browser copy exists because `public/` cannot require `lib/` — no
    // bundler, no build step. What keeps it a boundary rather than a variant is
    // this assertion: `engines.honorsLaunchMode` is the server's definition of
    // "this engine will run that mode", and the two must not drift apart.
    const { ctx } = setupLanding();
    const profiles = fs.readdirSync(path.join(__dirname, '..', 'data', 'engines'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => readEngine(path.basename(f, '.json')));
    assert.ok(profiles.length > 0, 'no bundled profiles found — this would assert nothing');

    const fixtures = profiles.concat([
      engineWithDisabled('claude', ['plan', 'auto']),
      // The only shape the two spellings disagree on. Without it this loop
      // compares `!disabled` and `disabled !== true` over values where they
      // agree, and passes while the copies have drifted.
      engineWithDisabled('claude', ['plan'], 'yes'),
      engineWithDisabled('claude', ['auto'], 1)
    ]);

    let modesChecked = 0;
    for (const profile of fixtures) {
      // `Array.from` in this realm: the helper runs inside a vm context, so the
      // array it returns has that realm's prototype and deepStrictEqual reports
      // two identical-looking lists as unequal.
      const browser = Array.from(ctx.tcHonoredLaunchModes(profile), ([key]) => key);
      const server = Object.keys(profile.launchModes || {})
        .filter((key) => engines.honorsLaunchMode(profile, key));
      assert.deepEqual(browser, server,
        `${profile.id}: the browser and server predicates must honor the same modes`);
      modesChecked += Object.keys(profile.launchModes || {}).length;
    }
    assert.ok(modesChecked > 0, 'the profiles carried no launch modes — nothing was compared');
  });

  it('does not open the picker when only one mode is honored', () => {
    // The gate and the options now agree, so an engine with one real choice
    // launches straight through instead of showing a one-option modal.
    const engine = engineWithDisabled('claude', ['plan', 'auto', 'acceptEdits', 'bypassPermissions']);
    assert.equal(engine.launchModes.default.disabled, undefined,
      'exactly one mode must remain honored, or this asserts nothing');
    const project = { name: 'Solo', engine: serverEngine('claude') };
    const { doc, ctx } = setupLanding({
      engines: [engine], config: { defaultEngine: 'claude' }, projects: [project]
    });
    let launched = null;
    ctx.doLaunchProject = async (name, mode) => { launched = { name, mode }; };
    ctx.proceedWithLaunchModeCheck('Solo', project, null);

    assert.deepEqual(launched, { name: 'Solo', mode: null },
      'one honored mode is not a choice — launch directly, sending no explicit mode');
    assert.equal(doc.getElementById('launchModeList').innerHTML, '',
      'the picker must not have been rendered');
  });
});

describe('a launch of a project whose settings the list does not hold (#4300)', () => {
  const stored = { name: 'app', engine: serverEngine('claude'), settingsUnread: false, defaultLaunchMode: 'plan', showLaunchModePicker: true };

  /**
   * Launch from an unread row, with this answer to the read of the one project.
   * @param {object|null} answer
   * @returns {Promise<object>} `asked`, `launched` and the page's document.
   */
  async function launchUnread(answer) {
    const engine = Object.assign({}, readEngine('claude'), { id: 'claude' });
    const { doc, ctx } = setupLanding({ engines: [engine], config: { defaultEngine: 'claude' }, projects: [] });
    const asked = [];
    const launched = [];
    ctx.api = async (url) => { asked.push(url); assert.equal(asked.length, 1, 'read once, never in a loop'); return answer; };
    ctx.doLaunchProject = (...args) => { launched.push(args); };
    vm.runInContext(liftDeclaration(LANDING_SRC, 'async function launchUnreadProject'), ctx);
    await ctx.proceedWithLaunchModeCheck('app', { ...stored, defaultLaunchMode: 'default', settingsUnread: true }, 'fresh');
    return { doc, asked, launched, mode: vm.runInContext('selectedLaunchMode', ctx) };
  }

  it('reads the project first, so the picker starts from the stored mode', async () => {
    const r = await launchUnread(stored);
    assert.deepEqual([r.asked, r.launched, r.mode], [['/api/projects/app'], [], 'plan']);
  });

  it('names no mode when the project cannot be read, so the server uses the stored one', async () => {
    for (const answer of [null, { ...stored, settingsUnread: true }]) {
      assert.deepEqual((await launchUnread(answer)).launched, [['app', null, 'fresh']]);
    }
  });
});

describe('the launch dialog is the one of the project\'s own engine (#4302)', () => {
  const BUNDLED = fs.readdirSync(path.join(__dirname, '..', 'data', 'engines'))
    .filter((f) => f.endsWith('.json')).map((f) => path.basename(f, '.json'));

  /**
   * Press Launch for a project on a page that knows every engine of the roster.
   * @param {object|null} engine - The row's `engine`
   * @param {string} defaultEngine - The install's default engine
   * @param {object} [row] - Further fields of the row
   * @returns {{modes: string[], lists: Array<Array>, launched: Array<Array>, leftover: string, doc: object}}
   *   the modes offered, each request for the model and effort lists, each
   *   launch made at once, and what the lists' place held when they were asked for.
   */
  function press(engine, defaultEngine, row = {}) {
    const project = { name: 'app', engine, ...row };
    const roster = BUNDLED.map(readEngine).filter((p) => !p.pickerHidden).map((p) => serverEngine(p.id));
    const { doc, ctx } = setupLanding({ engines: roster, config: { defaultEngine }, projects: [project] });
    const place = { innerHTML: '<select id="launchModel"><option>of the last project</option></select>' };
    const byId = doc.getElementById.bind(doc);
    doc.getElementById = (id) => (id === 'launchModelEffortContainer' ? place : byId(id));
    const out = { lists: [], launched: [], leftover: null, doc };
    ctx.renderModelEffortPicker = (id, model, effort) => { out.leftover = place.innerHTML; out.lists.push([id, model, effort]); };
    ctx.doLaunchProject = (...args) => { out.launched.push(args); };
    ctx.proceedWithLaunchModeCheck('app', project, null);
    out.modes = [...byId('launchModeList').innerHTML.matchAll(/value="([^"]+)"/g)].map((m) => m[1]);
    return out;
  }

  it('offers each engine\'s own modes, models and efforts, whatever the default engine is', () => {
    assert.ok(BUNDLED.length > 1);
    for (const id of BUNDLED) {
      const own = Object.keys(readEngine(id).launchModes || {}).filter((key) => engines.honorsLaunchMode(readEngine(id), key));
      for (const defaultEngine of BUNDLED) {
        const r = press(serverEngine(id), defaultEngine, { model: 'm-1', effort: 'high' });
        const said = `${id}, default engine ${defaultEngine}`;
        if (own.length > 1) {
          assert.deepEqual([r.modes, r.lists, r.launched], [own, [[id, 'm-1', 'high']], []], said);
        } else {
          assert.deepEqual([r.modes, r.lists, r.launched], [[], [], [['app', null, null]]], said);
        }
      }
    }
  });

  it('shows Codex\'s sandbox note for a Codex project where another engine is the default (#4344)', () => {
    assert.match(press(serverEngine('codex'), 'claude').doc.getElementById('launchModeList').innerHTML, /launch-mode-notice/);
    assert.doesNotMatch(press(serverEngine('claude'), 'codex').doc.getElementById('launchModeList').innerHTML, /launch-mode-notice/);
  });

  it('takes the row\'s own profile for an engine the roster leaves out', () => {
    const two = { launchModes: { default: { label: 'One' }, other: { label: 'Two' } }, defaultLaunchMode: 'other' };
    const r = press(serverEngine('openclaw', { id: 'openclaw:c1', name: 'Home (OpenClaw)', ...two }), 'claude');
    assert.deepEqual([r.modes, r.lists, r.launched], [['default', 'other'], [['openclaw:c1', null, null]], []]);
  });

  it('guesses no engine where the row names none', () => {
    const r = press(null, 'claude');
    assert.deepEqual([r.modes, r.lists, r.launched], [[], [], [['app', null, null]]]);
  });

  it('drops the last project\'s model list before it asks for this engine\'s', () => {
    assert.equal(press(serverEngine('codex'), 'claude').leftover, '');
  });
});
