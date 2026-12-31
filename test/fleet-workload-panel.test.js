'use strict';

/*
 * #3844: the dashboard's fleet workload panel. Runs the real page files; the lanes
 * they draw are composed by the product's own lib/workload-compose.js, so a renamed
 * provenance or stale reason fails here instead of drawing a wrong badge.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { composeLane } = require('../lib/workload-compose');
const { makeDocument } = require('./_mini-dom');
const { liftDeclaration } = require('./helpers/lift');

const PANEL = fs.readFileSync(path.join(__dirname, '..', 'public', 'fleet-workload-panel.js'), 'utf8');
const LANDING = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
const WORKER = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const NOW = Date.parse('2026-12-24T12:00:00Z');
const KEY = 'tc.fleetWorkload.collapsed';

/**
 * One row as `GET /api/tc/sessions` sends it, its verdict composed by the product.
 * @param {number} id - Session id
 * @param {string|null} projectName - Its project
 * @param {object} [facts] - What to change: `minutes` since the report (null for no report),
 *   `summary`, `nudge`, or any input of `composeLane`
 * @returns {object}
 */
function lane(id, projectName, { minutes = 5, summary = `work of ${id}`, nudge = null, ...facts } = {}) {
  const receivedAt = new Date(NOW - minutes * 60000).toISOString();
  const receipt = minutes === null ? null : { state: 'working', clearance: 'do-not-clear', summary, receivedAt };
  const verdict = composeLane({
    receipt, sessionActive: true, launchLive: true, engine: { activity: 'at-rest' }, nowMs: NOW, ...facts
  });
  return { id, projectId: id, projectName, engineId: 'claude', status: 'active', nudge, ...verdict };
}

/** What the server sends for a lane whose composition threw (`_composedLane`, lib/routes/tc.js). */
const composeFailed = (id, projectName) => ({
  id, projectName, engineId: 'claude',
  workload: { receipt: null, provenance: 'none', staleReason: null, ageSeconds: null },
  composed: { availability: 'UNKNOWN', clearance: 'unknown', reasons: ['compose-failed'] }
});

/**
 * A `localStorage` holding `initial`.
 * @param {object} [initial]
 * @returns {{kept: object, getItem: Function, setItem: Function}}
 */
function memoryStorage(initial = {}) {
  const kept = { ...initial };
  return { kept, getItem: (k) => (k in kept ? kept[k] : null), setItem: (k, v) => { kept[k] = String(v); } };
}

/**
 * The panel script in a page that holds its container, hidden as index.html ships it.
 * @param {{storage?: function(): object, clock?: {now: number}}} [opts] - `storage` answers the page's
 *   `localStorage`, or throws as a browser that blocks it does
 * @returns {object} The container, a `render`, and readers of what is drawn
 */
function load({ storage = () => memoryStorage(), clock = { now: NOW } } = {}) {
  const { doc, ids } = makeDocument(['fleetWorkloadPanel']);
  const panel = ids.fleetWorkloadPanel;
  panel.classList.add('hidden');
  doc.head = doc.createElement('head');
  const sandbox = { document: doc, Date: class extends Date { constructor() { super(clock.now); } } };
  Object.defineProperty(sandbox, 'localStorage', { get: storage });
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PANEL, sandbox);
  return {
    panel, head: doc.head,
    render: (data) => sandbox.tcRenderFleetWorkloadPanel(panel, data),
    line: () => panel.querySelector('.fwp-summary').text,
    rows: () => panel.querySelectorAll('.fwp-row'),
    badges: () => panel.querySelectorAll('.fwp-badge').map((b) => b.text),
    list: () => panel.querySelector('.fwp-rows'),
    toggle: () => panel.querySelector('button')
  };
}

const visible = (panel) => panel.classList.contains('hidden') === false;
const everyNode = (el) => [el, ...el.childNodes.flatMap(everyNode)];

describe('public/fleet-workload-panel.js (#3844)', () => {
  it('draws a project name and a summary as text, never as markup', () => {
    const p = load();
    const img = '<img src=x onerror=alert(1)>';
    p.render({ sessions: [lane(1, img, { summary: img })] });
    assert.equal(p.panel.querySelector('img'), null);
    assert.equal(p.rows()[0].text.split(img).length - 1, 2, 'both are shown exactly as sent');
    // The mini-DOM parses no markup, so an innerHTML write would pass the line above.
    assert.equal(everyNode(p.panel).map((n) => n.innerHTML).join(''), '');
  });

  it('puts the lanes that need an answer first, ties in name then id order, each with its age', () => {
    const p = load();
    p.render({ sessions: [
      lane(9, 'current', { minutes: 0 }), lane(3, 'never', { minutes: null }), lane(5, 'b-overdue', { minutes: 45 }),
      lane(7, 'master', { minutes: null, masterLane: true }), lane(4, 'a-overdue', { minutes: 60 }), lane(2, 'a-overdue', { minutes: 59 }),
      lane(6, 'nudged', { minutes: 2879, nudge: { nudgedAt: 't', escalatedAt: null } }),
      lane(8, 'escalated', { minutes: 2880, nudge: { nudgedAt: null, escalatedAt: 't' } })
    ] });
    assert.deepEqual(p.rows().map((r) => r.text.match(/#(\d+).*last report (.+?)(work of \d)?$/).slice(1, 3).join(': ')),
      ['8: 2d ago', '6: 47h 59m ago', '2: 59m ago', '4: 1h 0m ago', '5: 45m ago', '3: —', '7: —', '9: just now']);
    assert.deepEqual(p.badges(), ['overdue: expired, escalated', 'overdue: expired, nudged',
      'overdue: expired', 'overdue: expired', 'overdue: expired', 'never reported', 'n/a', 'current']);
  });

  it('stays visible, with its rows, when every lane is current', () => {
    const p = load();
    p.render({ sessions: [lane(1, 'one'), lane(2, null)] });
    assert.equal(visible(p.panel), true);
    assert.equal(p.line(), '2 live · 2 current · 0 overdue · 0 never reported');
    assert.deepEqual(p.rows().map((r) => r.text), [
      '(unknown project)current#2 · claudeWORKINGclearance do-not-clearlast report 5m agowork of 2',
      'onecurrent#1 · claudeWORKINGclearance do-not-clearlast report 5m agowork of 1'
    ]);
  });

  it('says the fleet is idle when no session is live', () => {
    const p = load();
    p.render({ sessions: [lane(1, 'one')] });
    p.render({ sessions: [] });
    assert.equal(visible(p.panel), true);
    assert.equal(p.line(), 'No live TangleClaw sessions — the fleet is idle, not unreachable.');
    assert.equal(p.rows().length, 0);
    assert.equal(p.toggle().hidden, true, 'nothing to hide');
  });

  it('keeps the last rows and says since when, when the read fails', () => {
    const clock = { now: new Date(2026, 11, 24, 9, 5, 7).getTime() };
    const p = load({ clock });
    p.render({ sessions: [lane(1, 'one')] });
    clock.now += 60000;
    for (const failed of [null, {}, { sessions: 'nope' }]) {
      p.render(failed);
      assert.equal(p.panel.dataset.degraded, '1');
      assert.equal(p.line(), '1 live · 1 current · 0 overdue · 0 never reported · could not refresh (last good 09:05:07)');
      assert.equal(p.rows().length, 1);
    }
    p.render({ sessions: [lane(1, 'one')] });
    assert.deepEqual(['degraded' in p.panel.dataset, p.line()], [false, '1 live · 1 current · 0 overdue · 0 never reported']);
  });

  it('says it is unavailable when the read fails and there are no rows to keep', () => {
    for (const before of [[], [{ sessions: [] }]]) {
      const p = load();
      [...before, null].forEach(p.render);
      assert.equal(visible(p.panel), true);
      assert.deepEqual([p.line(), p.rows().length, p.panel.dataset.degraded, p.toggle().hidden], ['Fleet workload unavailable', 0, '1', true]);
    }
  });

  it('never counts a Project Master lane as overdue', () => {
    const p = load();
    p.render({ sessions: [lane(1, 'master', { minutes: 45, masterLane: true })] });
    assert.deepEqual(p.badges(), ['n/a']);
    assert.equal(p.line(), '1 live · 0 current · 0 overdue · 0 never reported · 1 master lane');
  });

  it('says why a report stopped counting, for every reason the server gives', () => {
    const p = load();
    const control = (kind) => ({ controlEvents: [{ kind, createdAt: new Date(NOW).toISOString() }] });
    p.render({ sessions: [lane(1, 'a', { launchLive: false }), lane(2, 'b', { sessionActive: false }), lane(3, 'c', { wrapStartedAtMs: NOW }),
      lane(4, 'd', control('hold')), lane(5, 'e', { receipt: { state: 'working', receivedAt: 'never' } })] });
    assert.deepEqual(p.badges(), ['overdue: launch ended', 'overdue: launch ended', 'overdue: wrap started',
      'overdue: control event (hold)', 'overdue: unreadable report']);
  });

  it('does not say a lane never reported when the server could not read it, and never throws on a bad row', () => {
    const p = load();
    p.render({ sessions: [lane(1, 'z', { minutes: null }), composeFailed(2, 'b'), null, { id: 3, workload: { provenance: 'new-kind' } }] });
    assert.deepEqual(p.badges(), ['could not check', 'could not check', 'could not check', 'never reported']);
    assert.equal(p.line(), '4 live · 0 current · 0 overdue · 1 never reported · 3 could not be checked');
  });

  it('hides the rows but not the summary, and remembers it for the next load', () => {
    const storage = memoryStorage();
    const page = () => { const p = load({ storage: () => storage }); p.render({ sessions: [lane(1, 'one')] }); return p; };
    const state = (p) => [p.list().hidden, p.toggle().text, p.toggle().getAttribute('aria-expanded')];
    const first = page();
    assert.deepEqual(state(first), [false, 'Hide', 'true']);
    first.toggle().dispatch('click');
    assert.deepEqual(state(first), [true, 'Show', 'false']);
    first.render({ sessions: [lane(1, 'one')] });
    assert.deepEqual(state(first), [true, 'Show', 'false'], 'a poll does not open it again');
    assert.match(first.line(), /^1 live/);
    assert.deepEqual(storage.kept, { [KEY]: '1' });
    const next = page();
    assert.deepEqual(state(next), [true, 'Show', 'false']);
    next.toggle().dispatch('click');
    assert.deepEqual(state(page()), [false, 'Hide', 'true']);

    const blocked = load({ storage: () => { throw new Error('SecurityError'); } });
    blocked.render({ sessions: [lane(1, 'one')] });
    blocked.toggle().dispatch('click');
    assert.deepEqual(state(blocked), [true, 'Show', 'false'], 'works without storage');
  });

  it('builds its frame and its one style sheet once, so a poll keeps the focused button', () => {
    const p = load();
    p.render({ sessions: [lane(1, 'one')] });
    const button = p.toggle();
    p.render({ sessions: [lane(1, 'one'), lane(2, 'two')] });
    assert.equal(p.toggle(), button);
    assert.deepEqual(p.head.childNodes.map((s) => s.id), ['fleetWorkloadPanelStyle']);
    const unscoped = p.head.text.split('\n').filter((l) => l && !l.startsWith('.fleet-workload-panel'));
    assert.deepEqual(unscoped, [], 'every rule stays inside the panel');
    assert.equal(p.list().getAttribute('aria-live'), 'off', 'only the summary line is announced');
  });
});

describe('the panel on the dashboard page (#3844)', () => {
  it('is precached and served network-first by the service worker', () => {
    const ctx = vm.createContext({ self: { addEventListener() {} } });
    vm.runInContext(WORKER, ctx);
    assert.equal(vm.runInContext("STATIC_ASSETS.filter((f) => f === '/fleet-workload-panel.js').length", ctx), 1);
    assert.equal(vm.runInContext("NETWORK_FIRST_PATHS.has('/fleet-workload-panel.js')", ctx), true);
  });

  it('has its container after the health panel, and its script before landing.js', () => {
    assert.match(PAGE, /id="systemHealthPanel"[^>]*><\/div>\s*(<!--[\s\S]*?-->\s*)?<div id="fleetWorkloadPanel" class="fleet-workload-panel hidden" role="region" aria-label="Fleet workload" aria-live="polite"><\/div>/);
    assert.match(PAGE, /<script src="\/health-panel\.js"><\/script>\s*<script src="\/fleet-workload-panel\.js"><\/script>[\s\S]*<script src="\/landing\.js"><\/script>/);
  });

  it('is asked for at boot and every 30 s, tolerates a missing renderer, and hands a failed read over', async () => {
    const seen = [];
    const timers = [];
    const ctx = vm.createContext({
      state: {}, localStorage: memoryStorage(), checkSetupWizard: () => false, setTimeout: (fn, ms) => timers.push({ fn, ms }),
      document: { getElementById: (id) => id, addEventListener() {} }, api: async (url) => { seen.push(url); return null; }
    });
    ctx.window = ctx;
    // The page's real boot and polling run, without the panel script; the other functions do nothing.
    for (const [, name] of LANDING.matchAll(/\b(?!tcRender)([a-z]\w*)\(/g)) ctx[name] ||= async () => {};
    vm.runInContext(liftDeclaration(LANDING, 'async function loadFleetWorkload('), ctx);
    vm.runInContext(liftDeclaration(LANDING, 'function startPolling('), ctx);
    vm.runInContext(liftDeclaration(LANDING, 'async function init('), ctx);
    await ctx.init();
    assert.deepEqual(seen, ['/api/tc/sessions']);
    ctx.tcRenderFleetWorkloadPanel = (panel, data) => seen.push([panel, data]);
    for (const { fn } of timers.filter((t) => t.ms === 30000)) await fn();
    assert.deepEqual(seen, ['/api/tc/sessions', '/api/tc/sessions', ['fleetWorkloadPanel', null]]);
  });
});
