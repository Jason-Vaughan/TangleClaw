'use strict';

/*
 * #3482: the Quota & Model Load Balancing section of the Fleet Settings panel.
 *
 * The real module runs in a `vm` sandbox against a page of two elements. A test
 * presses the controls the module really drew: `control()` reads a control's
 * tag out of the drawn markup, so a control that is missing, off or carries the
 * wrong argument fails the test. The server's side is the real balancer: a
 * policy the section sends has to pass `validateBalancerPolicy()`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const balancer = require('../lib/fleet-quota-balancer');
const { makeDocument, makeElement } = require('./_mini-dom');
const { liftDeclaration, loadEsc } = require('./helpers/lift');
require('../public/api-helper.js');

const PUBLIC = path.join(__dirname, '..', 'public');
const SRC = fs.readFileSync(path.join(PUBLIC, 'fleet-balancer-ui.js'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(PUBLIC, 'ui.js'), 'utf8');
/** The dashboard's own engine picker, which the panel passes in. */
const engineOptions = new Function('tcBuildEngineOptions', 'esc', `${liftDeclaration(UI_SRC, 'const LEGACY_CLAUDE_VARIANT_DEFAULTS')}
  ${liftDeclaration(UI_SRC, 'function buildEngineOptions')}
  return buildEngineOptions;`)(globalThis.tcBuildEngineOptions, loadEsc());
const CLAUDE = { engine: 'claude', model: 'opus' };
const CODEX = { engine: 'codex', model: 'gpt-5.6' };
const LOCAL = { engine: 'aider', model: 'monad', unmetered: true };
const ENGINES = [{ id: 'claude', name: 'Claude Code', available: true }, { id: 'codex', name: 'Codex', available: true }, { id: 'aider', name: 'Aider', available: true }];
const MODELS = { claude: ['opus', 'sonnet'], codex: ['gpt-5.6'], aider: [] };

/** Let every pending answer arrive. @returns {Promise<void>} */
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
/** A copy without the sandbox's own prototypes. @param {*} v @returns {*} */
const plain = (v) => JSON.parse(JSON.stringify(v));
/** @param {string} html @returns {string} Its text, as a person reads it. */
const textOf = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

/**
 * A preview answer.
 * @param {object} [over]
 * @returns {object}
 */
function preview(over) {
  return { ok: true, mode: 'advisory', revision: 1, planId: 'plan-1', moves: [], holds: [], queued: [], nextRestoreAt: null, staleReadings: [], warnings: [], ...over };
}

/**
 * A planned move of a seat from claude to codex.
 * @param {string} seatId
 * @param {string} name
 * @returns {object}
 */
function move(seatId, name) {
  return { seatId, name, action: 'shed', from: CLAUDE, to: CODEX, reason: 'burst-hard', priority: 'P3', trigger: { engine: 'claude', remainingPct: 7.6 } };
}

/**
 * Open the section on a fleet kept in memory.
 * @param {object} [o]
 * @param {object} [o.policy]
 * @param {Array<string|object>} [o.seats] - Names, or seats with more said.
 * @param {object} [o.preview]
 * @param {object[]} [o.engines]
 * @param {function(string, string, object): (object|undefined|Promise<object>)} [o.answer] - Overrides one answer of the server.
 * @returns {Promise<object>}
 */
async function openSection(o = {}) {
  const { doc } = makeDocument();
  const host = makeElement('div', doc);
  const nodes = {};
  for (const id of ['fleetBalancerBody', 'fleetBalancerStatus']) {
    nodes[id] = makeElement('div', doc);
    nodes[id].id = id;
  }
  const body = nodes.fleetBalancerBody;
  const status = nodes.fleetBalancerStatus;

  /** A drawn control as an element. @param {string} id @returns {object|null} */
  const drawn = (id) => {
    const safe = id.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`<([a-z0-9]+)((?:\\s[^<>]*)?\\sid="${safe}"[^<>]*)>`).exec(body.innerHTML);
    if (!m) return null;
    const attr = (name) => { const a = new RegExp(`\\s${name}="([^"]*)"`).exec(m[2]); return a ? a[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&') : null; };
    const inner = body.innerHTML.slice(m.index + m[0].length).split(`</${m[1]}>`)[0];
    const chosen = /<option value="([^"]*)" selected/.exec(inner);
    return {
      id, disabled: /\sdisabled(\s|$)/.test(m[2]), checked: /\schecked(\s|$)/.test(m[2]), hidden: /\shidden(\s|$)/.test(m[2]),
      value: m[1] === 'select' ? (chosen ? chosen[1] : null) : attr('value'), type: attr('type'), text: textOf(inner), html: inner,
      getAttribute: attr, closest() { return this; }, focus() { doc.activeElement = this; }, setSelectionRange(at) { this.caret = at; }
    };
  };
  doc.getElementById = (id) => nodes[id] || drawn(id);

  const server = { policy: plain(o.policy || {}), revision: o.policy ? 1 : 0, preview: preview(o.preview) };
  const seats = (o.seats || ['Ada', 'Bo', 'Cy']).map((s, i) => ({ seatId: String(i + 1), current: CLAUDE, queued: null, lastMove: null, ...(typeof s === 'string' ? { name: s } : s) }));
  const calls = [];
  const call = async (url, method, sent) => {
    const what = url.replace('/api/v6/fleets/g%201/', '');
    if (method) calls.push({ what, method, body: plain(sent) });
    const special = o.answer && await o.answer(what, method, sent, server);
    if (special) return special;
    const models = /^\/api\/engines\/(.+)\/models$/.exec(what);
    if (models && !MODELS[models[1]]) return { ok: false, code: 'NOT_FOUND', error: 'not found' };
    if (models) return { ok: true, data: { models: MODELS[models[1]].map((id) => ({ id, label: id, available: true })) } };
    if (what === 'rebalance/preview') return { ok: true, data: plain(server.preview) };
    if (what === 'rebalance/apply') return { ok: true, data: { ok: true, notified: true, queued: server.preview.moves } };
    if (what.endsWith('/pin')) {
      server.revision += 1;
      return { ok: true, data: { ok: true, pinned: sent.pinned, pinUntilReset: sent.untilReset ? '2026-12-24T15:00:00.000Z' : null, revision: server.revision, moveRunning: false } };
    }
    if (method === 'PUT') {
      const errors = balancer.validateBalancerPolicy(plain(sent.policy));
      if (errors.length) return { ok: false, code: 'INVALID_REQUEST', error: errors.join('; ') };
      server.policy = plain(sent.policy);
      server.revision += 1;
    }
    return { ok: true, data: { ok: true, policy: plain(server.policy), revision: server.revision, seats: plain(seats) } };
  };

  const sandbox = { console, document: doc };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const ui = sandbox.tcFleetBalancer;
  const listeners = {};
  host.addEventListener = (type, fn) => { (listeners[type] || (listeners[type] = [])).push(fn); };
  const fire = (type, target, more) => { for (const fn of listeners[type] || []) fn({ type, target, preventDefault() {}, ...more }); };
  await ui.open(host, { groupId: 'g 1', engines: o.engines || ENGINES, engineOptions, call });
  await settle();

  /** A drawn control, which has to be there. @param {string} id @returns {object} */
  const control = (id) => { const el = drawn(id); assert.ok(el, `#${id} is on screen`); return el; };
  const set = async (id, change) => {
    const el = control(id);
    assert.equal(el.disabled, false, `#${id} is on`);
    doc.activeElement = Object.assign(el, change);
    fire('input', el);
    fire('change', el);
    await settle();
  };
  return {
    ui, host, calls, server, status, listeners, doc, fire, control, drawn,
    press: async (id) => { const el = control(id); assert.equal(el.disabled, false, `#${id} is on`); doc.activeElement = el; fire('click', el); await settle(); },
    choose: (id, value) => set(id, { value: String(value) }),
    tick: (id, checked) => set(id, { checked }),
    text: () => textOf(body.innerHTML),
    html: () => body.innerHTML,
    puts: () => calls.filter((c) => c.method === 'PUT').map((c) => c.body)
  };
}

const ADVISORY = { fleet: { mode: 'advisory', primary: CLAUDE, fallbackChain: [CODEX, LOCAL], priority: 'P3' } };
const GROUPED = { ...ADVISORY, roleGroups: [{ id: 'Builders', seats: ['1', '2'], policy: { cooldownMinutes: 5 } }] };

describe('the settings in force (#3482)', () => {
  it('are the ones the balancer itself works out, for every layer', async () => {
    const s = await openSection();
    const policies = [{}, ADVISORY, GROUPED, {
      global: { burst: { softShedPct: 30 }, cooldownMinutes: 9 },
      fleet: { mode: 'auto-boundary', weekly: { restoreOnReset: false }, shedSteps: { soft: 10 }, maxTelemetryAgeMinutes: 3 },
      roleGroups: [{ id: 'A', seats: ['1'], policy: { burst: { hardShedPct: 5 }, primary: CODEX, shedSteps: { hard: 60 } } }],
      seats: { 1: { burst: { restoreMinPct: 77 }, fallbackChain: [], priority: 'P1' }, 2: { pinned: true, primary: LOCAL } }
    }];
    for (const policy of policies) {
      for (const id of ['1', '2', '9']) {
        const { seatId: _s, roleGroupId: _g, pinned: _p, pinUntilReset: _u, ...real } = balancer.resolveSeatPolicy(policy, id);
        assert.deepEqual(plain(s.ui.resolve(policy, { kind: 'seat', id })), plain(real));
      }
    }
  });

  it('has words for every reason the balancer gives', async () => {
    const s = await openSection();
    const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'fleet-quota-balancer.js'), 'utf8');
    const reasons = new Set([...lib.matchAll(/'([a-z]+(?:-[a-z]+)+)'/g)].map((m) => m[1]));
    reasons.delete('auto-boundary');
    assert.ok(reasons.has('group-share-reached') && reasons.has('reset-confirmed'), `found the reasons (${[...reasons]})`);
    // A reason without words of its own is shown as its code, without the dashes.
    for (const code of [...reasons, 'burst-soft', 'burst-hard', 'weekly-soft', 'weekly-hard']) assert.notEqual(s.ui.reasonText(code), code.replace(/-/g, ' '));
    assert.equal(s.ui.reasonText('some-new-reason'), 'some new reason');
  });
});

describe('choosing a role group or a seat (#3482)', () => {
  it('starts on the whole fleet and draws no seat until a list is opened', async () => {
    const s = await openSection({ policy: GROUPED, seats: Array.from({ length: 220 }, (_x, i) => `Seat-${i}`) });
    assert.equal(s.control('fb-scope-title').text, 'Whole fleet');
    assert.doesNotMatch(s.html(), /Seat-\d/);
    assert.match(s.control('fb-scope-group-Builders').text, /Builders 2/);
    await s.press('fb-scope-loose');
    assert.equal((s.html().match(/data-fb="scope-seat"/g) || []).length, 25);
    await s.press('fb-more');
    assert.equal((s.html().match(/data-fb="scope-seat"/g) || []).length, 50);
  });

  it('writes a role group\'s setting to the group and a seat\'s to the seat', async () => {
    const s = await openSection({ policy: GROUPED });
    await s.press('fb-scope-group-Builders');
    assert.equal(s.control('fb-source-cooldownMinutes').text, 'Set here');
    assert.equal(s.control('fb-source-priority').text, 'From the whole fleet');
    await s.choose('fb-priority', 'P1');
    await s.press('fb-scope-seat-2');
    assert.equal(s.control('fb-scope-title').text, 'Bo');
    assert.equal(s.control('fb-source-priority').text, 'From the role group');
    assert.equal(s.drawn('fb-shedSteps-soft'), null, 'a share of a group is not offered for one seat');
    await s.choose('fb-cooldown', 60);
    await s.press('fb-save');
    const [{ policy, expectedRevision }] = s.puts();
    assert.equal(expectedRevision, 1);
    assert.deepEqual(policy.roleGroups[0].policy, { cooldownMinutes: 5, priority: 'P1' });
    assert.deepEqual(policy.seats, { 2: { cooldownMinutes: 60 } });
    assert.deepEqual(policy.fleet, ADVISORY.fleet);
  });

  it('goes back to the inherited value, and leaves nothing behind', async () => {
    const s = await openSection({ policy: GROUPED });
    await s.press('fb-scope-group-Builders');
    await s.press('fb-inherit-cooldownMinutes');
    assert.equal(s.control('fb-cooldown').value, '30');
    assert.equal(s.control('fb-source-cooldownMinutes').text, 'From the built-in default');
    await s.press('fb-save');
    assert.deepEqual(s.puts()[0].policy.roleGroups, [{ id: 'Builders', seats: ['1', '2'] }]);
  });

  it('makes a role group, moves seats into it from another, and removes it', async () => {
    const s = await openSection({ policy: GROUPED });
    await s.choose('fb-new-group', '  builders ');
    await s.press('fb-new-group');
    s.fire('keydown', s.control('fb-new-group'), { key: 'Enter' });
    assert.match(s.status.textContent, /already a role group/);
    await s.choose('fb-new-group', 'Review <ers>');
    s.fire('keydown', s.control('fb-new-group'), { key: 'Enter' });
    assert.match(s.control('fb-scope-title').html, /Review &lt;ers&gt;/);
    assert.match(s.text(), /Ada now in Builders/);
    await s.tick('fb-member-1', true);
    await s.tick('fb-member-3', true);
    await s.press('fb-save');
    assert.deepEqual(s.puts()[0].policy.roleGroups.map((g) => [g.id, g.seats]), [['Builders', ['2']], ['Review <ers>', ['1', '3']]]);
    await s.press('fb-delete-group-Review <ers>');
    assert.equal(s.control('fb-scope-title').text, 'Whole fleet');
    await s.press('fb-save');
    assert.deepEqual(s.puts()[1].policy.roleGroups.map((g) => g.id), ['Builders']);
  });

  it('adds every seat the filter shows', async () => {
    const s = await openSection({ policy: { roleGroups: [{ id: 'PRR', seats: [] }] }, seats: ['PRR-A', 'Lane-A', 'PRR-B'] });
    await s.press('fb-scope-group-PRR');
    await s.press('fb-pick');
    s.fire('input', Object.assign(s.control('fb-filter'), { value: 'prr' }));
    await s.press('fb-pick-shown');
    await s.press('fb-save');
    assert.deepEqual(s.puts()[0].policy.roleGroups[0].seats, ['1', '3']);
  });

  it('does not draw again while an input method is composing', async () => {
    const s = await openSection();
    await s.press('fb-scope-loose');
    const before = s.html();
    s.fire('input', Object.assign(s.control('fb-filter'), { value: 'a' }), { isComposing: true });
    assert.equal(s.html(), before);
    s.fire('input', Object.assign(s.control('fb-filter'), { value: 'ad' }), { isComposing: false });
    assert.notEqual(s.html(), before);
  });
});

describe('engines, limits and the mode (#3482)', () => {
  it('adds, reorders and removes fallbacks, keeping what it does not show', async () => {
    const special = { ...CODEX, effort: 'high', poolId: 'team' };
    const s = await openSection({ policy: { fleet: { ...ADVISORY.fleet, fallbackChain: [special, LOCAL], maxTelemetryAgeMinutes: 4 } } });
    assert.match(s.text(), /effort high, account team/);
    assert.equal(s.control('fb-up-0').disabled, true);
    assert.equal(s.control('fb-down-1').disabled, true);
    await s.press('fb-down-0');
    assert.equal(s.doc.activeElement.id, 'fb-up-1', 'the focus follows the one that moved');
    assert.match(s.control('fb-path').text, /Claude Code · opus → then Aider · monad → then Codex/);
    await s.press('fb-up-1');
    assert.equal(s.doc.activeElement.id, 'fb-down-0', 'and never rests on a button that is off');
    await s.press('fb-down-0');
    await s.press('fb-add-fallback');
    assert.equal(s.doc.activeElement.id, 'fb-engine-2');
    await s.choose('fb-engine-2', 'claude');
    await s.choose('fb-model-2', 'sonnet');
    await s.press('fb-remove-0');
    await s.press('fb-save');
    assert.deepEqual(s.puts()[0].policy.fleet, { ...ADVISORY.fleet, fallbackChain: [special, { engine: 'claude', model: 'sonnet' }], maxTelemetryAgeMinutes: 4 });
  });

  it('changing an inherited chain copies it to the scope, and leaves the fleet\'s alone', async () => {
    const s = await openSection({ policy: GROUPED });
    await s.press('fb-scope-group-Builders');
    await s.tick('fb-unmetered-0', true);
    await s.press('fb-save');
    const { policy } = s.puts()[0];
    assert.deepEqual(policy.roleGroups[0].policy.fallbackChain, [{ ...CODEX, unmetered: true }, LOCAL]);
    assert.deepEqual(policy.fleet.fallbackChain, [CODEX, LOCAL]);
  });

  it('fills in a model once the engine\'s models are read, and takes a typed one where there is no list', async () => {
    const s = await openSection();
    assert.match(s.text(), /without a primary engine are never moved/);
    await s.choose('fb-engine-primary', 'claude');
    assert.equal(s.control('fb-model-primary').value, 'opus');
    await s.choose('fb-engine-primary', 'aider');
    assert.match(s.control('fb-problems').text, /needs a model/);
    assert.equal(s.control('fb-model-primary').type, 'text');
    await s.choose('fb-model-primary', ' monad ');
    assert.equal(s.control('fb-problems').hidden, true);
    await s.press('fb-save');
    assert.deepEqual(s.puts()[0].policy.fleet, { primary: { engine: 'aider', model: 'monad' } });
  });

  it('offers the engines the dashboard\'s own picker offers', async () => {
    const engines = [{ id: 'claude-fable-sprint', name: 'Old variant', available: true }, { id: 'grok', name: 'Grok', available: false }].concat(ENGINES);
    const s = await openSection({ engines, policy: { fleet: { primary: CLAUDE, fallbackChain: [{ engine: 'gone', model: 'x' }] } } });
    assert.doesNotMatch(s.html(), /Old variant/);
    assert.match(s.html(), /value="grok"\s+disabled>Grok \(not installed\)/);
    assert.match(s.control('fb-engine-0').html, /value="gone" selected>gone \(unavailable\)/);
    await s.press('fb-add-fallback');
    assert.equal(s.control('fb-engine-1').value, 'codex', 'a new fallback starts with an installed engine that is not used yet');
  });

  it('sliders, restore on reset and cooldown write only the field that changed', async () => {
    const s = await openSection({ policy: ADVISORY });
    const slider = s.control('fb-burst-softShedPct');
    const before = s.html();
    s.fire('input', Object.assign(slider, { value: '33' }));
    assert.equal(s.html(), before, 'a drag is not interrupted');
    await s.choose('fb-burst-softShedPct', 33);
    assert.match(s.text(), /Start moving seats at 33% or less left/);
    await s.tick('fb-weekly-restoreOnReset', false);
    await s.choose('fb-cooldown', 0);
    await s.choose('fb-cooldown', -1);
    assert.match(s.status.textContent, /zero or more/);
    await s.press('fb-save');
    assert.deepEqual(s.puts()[0].policy.fleet, { ...ADVISORY.fleet, burst: { softShedPct: 33 }, weekly: { restoreOnReset: false }, cooldownMinutes: 0 });
  });

  it('names limits that overlap, and keeps the draft when the server refuses it', async () => {
    const s = await openSection({ policy: ADVISORY });
    await s.choose('fb-weekly-hardShedPct', 45);
    assert.match(s.control('fb-problems').text, /^Weekly, monthly and budget limits:/);
    await s.press('fb-save');
    assert.match(s.status.textContent, /^Not saved: policy\.fleet: weekly needs/);
    assert.equal(s.control('fb-weekly-hardShedPct').value, '45');
    assert.equal(s.server.revision, 1);
  });

  it('switches the mode, and choosing Off on a fresh fleet changes nothing', async () => {
    const s = await openSection({ preview: { mode: 'off' } });
    assert.equal(s.control('fb-mode-off').checked, true);
    assert.equal(s.control('fb-save').disabled, true);
    await s.tick('fb-mode-auto-boundary', true);
    assert.match(s.control('fb-banner').text, /Save to turn it on/);
    await s.tick('fb-mode-off', true);
    assert.equal(s.control('fb-save').disabled, true);
    await s.tick('fb-mode-advisory', true);
    await s.press('fb-save');
    assert.deepEqual(s.puts(), [{ expectedRevision: 0, policy: { fleet: { mode: 'advisory' } } }]);
  });
});

describe('the plan (#3482)', () => {
  const two = { moves: [move('1', 'Ada'), move('2', 'Bo')], holds: [{ seatId: '3', name: 'Cy', reason: 'protected-by-priority' }], nextRestoreAt: '2026-12-24T15:00:00.000Z', staleReadings: [{ engine: 'codex', poolId: null }], warnings: ['a <warning>'] };

  it('shows the moves, why the rest stay, the restore window and the warnings', async () => {
    const s = await openSection({ policy: ADVISORY, preview: two });
    const banner = s.text();
    assert.match(banner, /2 moves recommended Ada from Claude Code · opus to Codex · gpt-5\.6 5-hour limit is nearly used up, 8% left/);
    assert.match(banner, /Next restore window: \w+/);
    assert.match(banner, /No current quota reading for Codex\. a <warning>/);
    assert.match(banner, /Why 1 seat stays 1 seat: low on quota, but protected by its priority Cy/);
  });

  it('applies exactly the plan on screen', async () => {
    const s = await openSection({ policy: ADVISORY, preview: two });
    await s.press('fb-apply');
    assert.deepEqual(s.calls, [{ what: 'rebalance/apply', method: 'POST', body: { planId: 'plan-1' } }]);
    assert.match(s.status.textContent, /^2 moves queued\./);
  });

  it('shows the new plan, and applies nothing by itself, when the plan has changed', async () => {
    const s = await openSection({ policy: ADVISORY, preview: two, answer: (what, _m, _b, server) => {
      if (what !== 'rebalance/apply' || server.preview.planId !== 'plan-1') return undefined;
      server.preview = preview({ planId: 'plan-2', moves: [move('2', 'Bo')] });
      return { ok: false, code: 'PLAN_CHANGED', error: 'changed' };
    } });
    await s.press('fb-apply');
    assert.match(s.status.textContent, /Nothing was queued: the plan changed/);
    assert.match(s.text(), /1 move recommended/);
    assert.equal(s.calls.length, 1);
    await s.press('fb-apply');
    assert.deepEqual(s.calls[1].body, { planId: 'plan-2' });
  });

  it('says why when applying is refused', async () => {
    const s = await openSection({ policy: ADVISORY, preview: two, answer: (what) => what === 'rebalance/apply' && { ok: false, code: 'LOGIN_GATE_REQUIRED', error: 'Turn the login on.' } });
    await s.press('fb-apply');
    assert.equal(s.status.textContent, 'Nothing was queued: Turn the login on.');
    assert.equal(s.status.classList.contains('is-error'), true);
  });

  it('is not applied while there are unsaved changes, nor twice', async () => {
    const queued = { seatId: '1', name: 'Ada', to: CODEX, state: 'waiting', waitingFor: ['the seat is not at rest'] };
    const s = await openSection({ policy: ADVISORY, preview: { ...two, queued: [queued] } });
    assert.match(s.control('fb-apply').text, /\(1\)$/);
    assert.match(s.text(), /Ada Queued for Codex · gpt-5\.6, waiting: the seat is not at rest/);
    await s.choose('fb-cooldown', 1);
    assert.equal(s.control('fb-apply').disabled, true);
    assert.match(s.text(), /This plan is for the saved policy/);
    const all = await openSection({ policy: ADVISORY, preview: { ...two, queued: [queued, { ...queued, seatId: '2', name: 'Bo' }] } });
    assert.equal(all.drawn('fb-apply'), null);
  });

  it('offers a failed move again, with what went wrong', async () => {
    const failed = { seatId: '1', name: 'Ada', to: CODEX, state: 'failed', error: { message: 'no such model.', after: 'Its session is still running.' } };
    const s = await openSection({ policy: ADVISORY, preview: { moves: [move('1', 'Ada')], queued: [failed] } });
    assert.match(s.text(), /failed: no such model\. Its session is still running\./);
    assert.equal(s.control('fb-apply').disabled, false);
  });

  it('shows a long plan short, and all of it on request', async () => {
    const moves = Array.from({ length: 200 }, (_x, i) => move(String(i), `Seat-${i}`));
    const s = await openSection({ policy: ADVISORY, preview: { moves } });
    assert.equal((s.html().match(/<strong>Seat-/g) || []).length, 8);
    await s.press('fb-all-moves');
    assert.equal((s.html().match(/<strong>Seat-/g) || []).length, 200);
  });
});

describe('pins (#3482)', () => {
  it('pin at once, and unsaved changes can still be saved after it', async () => {
    const s = await openSection({ policy: GROUPED });
    await s.press('fb-scope-group-Builders');
    await s.choose('fb-cooldown', 12);
    await s.press('fb-scope-seat-1');
    await s.press('fb-pin-1');
    assert.deepEqual(s.calls, [{ what: 'seats/1/pin', method: 'POST', body: { pinned: true } }]);
    assert.equal(s.control('fb-pin-state').text, 'Pinned');
    assert.equal(s.doc.activeElement.id, 'fb-unpin-1');
    await s.press('fb-save');
    assert.deepEqual(s.puts()[0], { expectedRevision: 2, policy: { ...ADVISORY, roleGroups: [{ id: 'Builders', seats: ['1', '2'], policy: { cooldownMinutes: 12 } }], seats: { 1: { pinned: true } } } });
  });

  it('pin until reset, and unpin, keeping the seat\'s own settings', async () => {
    const s = await openSection({ policy: { ...GROUPED, seats: { 1: { priority: 'P1' } } }, answer: (what, method, sent, server) => {
      if (what.endsWith('/pin')) server.policy.seats[1] = { priority: 'P1', ...(sent.pinned ? { pinUntilReset: '2026-12-24T15:00:00.000Z' } : {}) };
    } });
    await s.press('fb-scope-group-Builders');
    assert.match(s.control('fb-scope-seat-1').text, /Own settings/);
    await s.press('fb-scope-seat-1');
    await s.press('fb-pin-reset-1');
    assert.deepEqual(s.calls[0].body, { pinned: true, untilReset: true });
    assert.match(s.control('fb-pin-state').text, /^Pinned until /);
    await s.press('fb-unpin-1');
    assert.deepEqual(s.calls[1].body, { pinned: false });
    assert.equal(s.control('fb-pin-state').text, 'Not pinned');
    assert.equal(s.control('fb-source-priority').text, 'Set here');
    assert.equal(s.control('fb-save').disabled, true);
  });

  it('a refused pin leaves the seat as it was', async () => {
    const s = await openSection({ policy: GROUPED, answer: (what) => what.endsWith('/pin') && { ok: false, code: 'RESET_UNKNOWN', error: 'it is not known when.' } });
    await s.press('fb-scope-loose');
    await s.press('fb-scope-seat-3');
    await s.press('fb-pin-reset-3');
    assert.equal(s.status.textContent, 'Not changed: it is not known when.');
    assert.equal(s.control('fb-pin-state').text, 'Not pinned');
  });

  it('someone else\'s change before the pin still stops the save', async () => {
    const s = await openSection({ policy: GROUPED });
    await s.choose('fb-cooldown', 3);
    s.server.revision = 7;
    await s.press('fb-scope-loose');
    await s.press('fb-scope-seat-3');
    await s.press('fb-pin-3');
    await s.press('fb-save');
    assert.equal(s.puts()[0].expectedRevision, 1);
  });
});

describe('what others change, and what goes wrong (#3482)', () => {
  it('a conflict saves nothing, keeps the changes, and discarding them shows the current policy', async () => {
    const s = await openSection({ policy: ADVISORY, answer: (_w, method) => method === 'PUT' && { ok: false, code: 'REVISION_CONFLICT', error: 'moved on' } });
    await s.choose('fb-cooldown', 3);
    s.server.policy = { fleet: { ...ADVISORY.fleet, cooldownMinutes: 77 } };
    s.server.revision = 5;
    await s.press('fb-save');
    assert.match(s.status.textContent, /^Not saved: someone else changed this policy/);
    assert.equal(s.control('fb-cooldown').value, '3');
    await s.press('fb-refresh');
    assert.equal(s.control('fb-cooldown').value, '3', 'a refresh keeps unsaved changes');
    await s.press('fb-discard');
    assert.equal(s.control('fb-cooldown').value, '77');
    assert.equal(s.control('fb-save').disabled, true);
  });

  it('drops seats that left the fleet from what it saves, and says so', async () => {
    const s = await openSection({ policy: { ...ADVISORY, roleGroups: [{ id: 'B', seats: ['1', '99'] }], seats: { 99: { pinned: true }, 1: { priority: 'P1' } } } });
    assert.match(s.control('fb-strays').text, /^1 seat in this policy left the fleet/);
    assert.match(s.control('fb-scope-group-B').text, /B 1$/);
    await s.choose('fb-cooldown', 3);
    await s.press('fb-save');
    const { policy } = s.puts()[0];
    assert.deepEqual([policy.roleGroups[0].seats, policy.seats], [['1'], { 1: { priority: 'P1' } }]);
  });

  it('a failed read offers no control but trying again', async () => {
    let isDown = true;
    const s = await openSection({ policy: ADVISORY, answer: (what) => isDown && what.startsWith('rebalance/') && { ok: false, error: 'no <Origin>' } });
    assert.match(s.html(), /no &lt;Origin&gt;/);
    assert.deepEqual([...s.html().matchAll(/data-fb="([^"]+)"/g)].map((m) => m[1]), ['reload']);
    isDown = false;
    await s.press('fb-reload');
    assert.ok(s.control('fb-save'));
  });

  it('answers that come after the panel closed, or for another fleet, change nothing', async () => {
    let release;
    const s = await openSection({ policy: ADVISORY, answer: (_w, method) => (method === 'PUT' ? new Promise((r) => { release = r; }) : undefined) });
    await s.choose('fb-cooldown', 3);
    await s.press('fb-save');
    assert.equal(s.control('fb-save').disabled, true);
    s.ui.close();
    const before = s.html();
    release({ ok: true, data: { policy: {}, revision: 9 } });
    await settle();
    assert.equal(s.html(), before);
    s.fire('click', { closest() { throw new Error('a closed section reads no click'); } });
  });

  it('opening again does not listen twice', async () => {
    const s = await openSection({ policy: ADVISORY });
    await s.ui.open(s.host, { groupId: 'g 1', engines: ENGINES, engineOptions, call: async () => ({ ok: false, error: 'x' }) });
    assert.deepEqual(Object.values(s.listeners).map((l) => l.length), [1, 1, 1, 1, 1]);
  });
});

describe('the section in the page (#3482)', () => {
  it('is opened and closed with the Fleet Settings panel, outside the body the panel redraws', async () => {
    const { doc, ids } = makeDocument(['fleetSettingsTitle', 'fleetSettingsBody', 'fleetSettingsModal', 'fleetBalancerMount']);
    const seen = [];
    const api = async (url, opts) => { seen.push([url, opts]); if (url === '/bad') { api.lastError = 'why'; api.lastErrorCode = 'CODE'; return null; } return { url }; };
    const tcFleetBalancer = { open: (...a) => seen.push(['open', ...a]), close: () => seen.push(['close']) };
    const lifted = ['fleetGovernanceRead', 'fleetGovernanceWrite', 'fleetBalancerCall', 'openFleetSettings', 'closeFleetSettings']
      .map((name) => liftDeclaration(UI_SRC, `${name.startsWith('close') ? '' : 'async '}function ${name}`)).join('\n');
    const panel = new Function('document', 'window', 'api', 'state', 'buildEngineOptions', `let fleetSettingsState = null;
      const ensureFleetSettingsModal = () => document.getElementById('fleetSettingsModal'); const paintFleetSettings = () => {};
      const buildFleetSettingsModel = (groupId) => ({ groupId }); const fetchFleetSettings = async () => ({});
      const tcOperatorProofHeaders = async () => ({ proof: 'yes' }); const tcCsrfToken = () => 'csrf';
      ${lifted}
      return { openFleetSettings, closeFleetSettings };`)(doc, { tcFleetBalancer }, api, { engines: ENGINES }, engineOptions);
    await panel.openFleetSettings('g1', 'Core');
    const [, host, given] = seen.find(([what]) => what === 'open');
    assert.equal(host, ids.fleetBalancerMount);
    assert.deepEqual([given.groupId, given.engines, given.engineOptions], ['g1', ENGINES, engineOptions]);
    assert.deepEqual(await given.call('/ok'), { ok: true, data: { url: '/ok' } });
    assert.deepEqual(seen.at(-1)[1].headers, { proof: 'yes', 'X-CSRF-Token': 'csrf' });
    assert.deepEqual(await given.call('/bad', 'PUT', { a: 1 }), { ok: false, error: 'why', code: 'CODE' });
    assert.deepEqual(seen.at(-1)[1], { method: 'PUT', headers: { proof: 'yes' }, body: '{"a":1}' });
    panel.closeFleetSettings();
    assert.deepEqual(seen.at(-1), ['close']);
    const modal = liftDeclaration(UI_SRC, 'function ensureFleetSettingsModal');
    assert.match(modal, /id="fleetSettingsBody"><\/div>\s*<div id="fleetBalancerMount"><\/div>/);
  });

  it('is loaded before ui.js, by the page and by the service worker, and served fresh', () => {
    const scripts = [...fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(scripts.includes('/fleet-balancer-ui.js') && scripts.indexOf('/fleet-balancer-ui.js') < scripts.indexOf('/ui.js'));
    const sandbox = { self: { addEventListener() {}, skipWaiting() {} }, caches: {}, URL, console };
    vm.createContext(sandbox);
    vm.runInContext(`${fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8')}\nthis.lists = [STATIC_ASSETS, [...NETWORK_FIRST_PATHS]];`, sandbox);
    for (const list of sandbox.lists) assert.ok(list.includes('/fleet-balancer-ui.js'));
  });
});
