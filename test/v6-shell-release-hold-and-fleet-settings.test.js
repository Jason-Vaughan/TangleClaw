'use strict';

/*
 * #3464 (Car 2 of the v6.8.5 mini-train): two v6 shell controls.
 *
 *   1. A ⚙ Fleet Settings button on each sidebar fleet row that resolves to
 *      exactly one real fleet (a `project_groups` roster), passing that exact
 *      group id and name to `options.onOpenFleetSettings`, which
 *      `public/ui.js` maps to #3463's `openFleetSettings`. The sidebar's
 *      fleets are synthesized from name prefixes, so the group comes from the
 *      members' own `/api/projects` rows (`resolveFleetGroup`, Arc ruling A).
 *   2. Release Hold in the chat header, only while the lane's control
 *      assignment is HELD: confirm first, then a fresh read and a release of
 *      exactly the active holds at the generation read, with no optimistic
 *      success.
 *
 * Harness: the real module via `vm.runInContext`, DOM via
 * `test/_mini-dom.js`, the same pattern as
 * `test/v6-shell-start-fleet-header-sync.test.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

/**
 * Load the real module into a fresh sandbox.
 * @returns {object} The sandbox, whose globals are the module's exports.
 */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/**
 * A minimal `window` with a hash and hashchange listeners.
 * @param {string} initialHash
 * @returns {object}
 */
function makeFakeWindow(initialHash) {
  let hash = initialHash || '';
  const listeners = {};
  return {
    location: {
      get hash() { return hash; },
      set hash(v) {
        hash = v.startsWith('#') ? v : `#${v}`;
        (listeners.hashchange || []).slice().forEach((fn) => fn());
      }
    },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn);
    }
  };
}

/**
 * An in-memory Storage.
 * @returns {object}
 */
function makeStorage() {
  const data = Object.create(null);
  return {
    getItem(key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem(key, value) { data[key] = String(value); },
    removeItem(key) { delete data[key]; }
  };
}

const GROUP = 'bb51da0f-8041-4ce7-80db-82981b08df80';

/**
 * Three TC-Lane seats, each a member of `groups` (one real fleet by default).
 * @param {Array<object>|Function} [groups] - The groups every row carries, or a per-row function.
 * @returns {Array<object>}
 */
function fleetRows(groups) {
  const g = groups === undefined ? [{ id: GROUP, name: 'Core <Fleet>' }] : groups;
  return [
    { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: null },
    { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: { active: true } },
    { id: 14, name: 'TC-Lane-B', engine: { id: 'claude' }, session: null }
  ].map((r, i) => Object.assign(r, { groups: typeof g === 'function' ? g(r, i) : g }));
}

/**
 * A held assignment for project 12, as `GET /api/control/assignments` lists it.
 * @param {object} [over]
 * @returns {object}
 */
function assignment(over) {
  return Object.assign({
    assignmentId: 'asg-1', projectId: 12, state: 'held', stateGeneration: 7, activeHoldIds: ['h-a', 'h-b']
  }, over || {});
}

/** Let un-awaited promises (the control read is fire-and-forget) settle. */
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

/**
 * A shell wired to a live controller as `public/ui.js` wires them, on the
 * TC-Lane fleet's chat (its delegate is TC-Lane-PM, project 12).
 * @param {object} [opts]
 * @returns {object}
 */
function mountChat(opts) {
  const o = opts || {};
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = makeFakeWindow(o.initialHash || '#/projects/tc-lane');
  const calls = [];
  const map = Object.assign({
    '/api/projects': { projects: fleetRows() },
    '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 900, idle: false },
    '/api/v6/projects/12/sessions/900/conversation/events': { events: [] },
    '/api/v6/projects/12/sessions/900/conversation/events?includeDeleted=1': { events: [] },
    '/api/v6/projects/12/sessions/900/attestations': { attestations: [] },
    '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: [] },
    '/api/sessions/TC-Lane-PM/medusa/status': { enabled: false },
    '/api/control/assignments': { assignments: [assignment()] },
    '/api/control/assignments/asg-1': () => ({ assignment: map['/api/control/assignments'].assignments[0] })
  }, o.map || {});
  const api = async (url) => {
    calls.push(url);
    const v = map[url];
    const out = typeof v === 'function' ? v(url) : (v === undefined ? null : v);
    api.lastError = out ? null : 'not found';
    api.lastErrorCode = null;
    return out;
  };
  api.lastError = null;
  api.lastErrorCode = null;
  const mutateCalls = [];
  const apiMutate = async (url, method, body) => {
    mutateCalls.push({ url, method, body: JSON.parse(JSON.stringify(body)) });
    const r = typeof o.mutate === 'function' ? o.mutate(url, method, body, api, map) : { ok: true };
    return r;
  };
  const timers = [];
  const storage = makeStorage();
  let shell = null;
  const pending = [];
  const fleetOpens = [];
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate, storage,
    setInterval: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
    clearInterval: (id) => { if (timers[id]) timers[id].cleared = true; }
  });
  const releaseSteps = [];
  shell = G.tcCreateV6Shell(doc, {
    root, window: win, storage,
    onRender: (route) => pending.push(live.handleRoute(route)),
    onReleaseHold: (step) => { releaseSteps.push(step); return live.releaseHold(step); },
    onOpenFleetSettings: (groupId, name) => fleetOpens.push([groupId, name])
  });
  pending.push(live.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); await flush(); };
  return { G, shell, root, doc, live, calls, mutateCalls, map, settle, fleetOpens, releaseSteps };
}

describe('resolveFleetGroup: a sidebar fleet resolves to one real fleet or none (#3464, Arc ruling A)', () => {
  const G = loadV6Shell();
  const rowsBy = (rows) => (id) => rows.find((r) => String(r.id) === String(id)) || null;
  // The sandbox's objects have the sandbox's prototypes; compare plain copies.
  const plain = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const fleetOf = (rows, id) => ({ id: id || 'tc-lane', members: rows.map((r) => ({ seatId: String(r.id), role: r.name })) });

  it('every member in exactly one common group: that group id and its name, exactly', () => {
    const rows = fleetRows([{ id: GROUP, name: 'Core <Fleet>' }, { id: 'docs-only', name: 'Docs' }].map((g) => g))
      .map((r, i) => (i === 2 ? Object.assign(r, { groups: [{ id: GROUP, name: 'Core <Fleet>' }] }) : r));
    assert.deepEqual(plain(G.tcV6ResolveFleetGroup(fleetOf(rows), rowsBy(rows))), { groupId: GROUP, name: 'Core <Fleet>' });
  });

  it('two groups every member shares are ambiguous: no gear', () => {
    const rows = fleetRows([{ id: GROUP, name: 'Core' }, { id: 'other', name: 'Other' }]);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(rows), rowsBy(rows)), null);
  });

  it('a member missing the group, or with no group list or no row, means no gear', () => {
    const missing = fleetRows((r, i) => (i === 1 ? [{ id: 'other', name: 'Other' }] : [{ id: GROUP, name: 'Core' }]));
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(missing), rowsBy(missing)), null);
    const noList = fleetRows((r, i) => (i === 1 ? undefined : [{ id: GROUP, name: 'Core' }]));
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(noList), rowsBy(noList)), null);
    const rows = fleetRows();
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(rows), rowsBy(rows.slice(0, 2))), null, 'a member with no row');
  });

  it('members naming the common group differently conflict: no gear', () => {
    const rows = fleetRows((r, i) => [{ id: GROUP, name: i === 2 ? 'Renamed' : 'Core' }]);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(rows), rowsBy(rows)), null);
  });

  it('the catch-all Workspace Projects fleet and an empty fleet never get a gear', () => {
    const rows = fleetRows();
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(rows, 'workspace'), rowsBy(rows)), null);
    assert.equal(G.tcV6ResolveFleetGroup({ id: 'tc-lane', members: [] }, rowsBy(rows)), null);
  });

  it('group ids compare as strings, so a numeric id and its string form are one group', () => {
    const rows = fleetRows((r, i) => [{ id: i === 0 ? 5 : '5', name: 'Five' }]);
    assert.deepEqual(plain(G.tcV6ResolveFleetGroup(fleetOf(rows), rowsBy(rows))), { groupId: '5', name: 'Five' });
  });

  /**
   * A TA-shaped fleet (#3746): `grouped` seats in the given groups, then
   * `stray` seats whose rows list no group at all.
   * @param {number} grouped - Seats carrying `groupsFor(i)`.
   * @param {number} stray - Seats with `groups: []`.
   * @param {(i: number) => Array<object>} [groupsFor] - Groups for grouped seat i.
   * @returns {Array<object>}
   */
  const taRows = (grouped, stray, groupsFor) => Array.from({ length: grouped + stray }, (_, i) => ({
    id: 300 + i, name: `TA-${i}`, engine: { id: 'claude' }, session: null,
    groups: i < grouped ? (groupsFor ? groupsFor(i) : [{ id: GROUP, name: 'TangleArk-Fleet' }]) : []
  }));

  it('12 grouped seats and 1 ungrouped stray seat resolve to the shared group (#3746)', () => {
    const rows = taRows(12, 1);
    assert.deepEqual(plain(G.tcV6ResolveFleetGroup(fleetOf(rows, 'ta'), rowsBy(rows))), { groupId: GROUP, name: 'TangleArk-Fleet' });
    // Wherever the stray seat sits in the member order.
    const strayFirst = [rows[12]].concat(rows.slice(0, 12));
    assert.deepEqual(plain(G.tcV6ResolveFleetGroup(fleetOf(strayFirst, 'ta'), rowsBy(rows))), { groupId: GROUP, name: 'TangleArk-Fleet' });
  });

  it('a stray seat does not mask a conflict: grouped members in distinct groups still mean no gear (#3746)', () => {
    const rows = taRows(12, 1, (i) => [i === 5 ? { id: 'other', name: 'Other' } : { id: GROUP, name: 'TangleArk-Fleet' }]);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(rows, 'ta'), rowsBy(rows)), null);
    const twoShared = taRows(12, 1, () => [{ id: GROUP, name: 'TangleArk-Fleet' }, { id: 'x', name: 'X' }]);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(twoShared, 'ta'), rowsBy(twoShared)), null, 'two common groups stay ambiguous');
    const renamed = taRows(12, 1, (i) => [{ id: GROUP, name: i === 3 ? 'Renamed' : 'TangleArk-Fleet' }]);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(renamed, 'ta'), rowsBy(renamed)), null, 'conflicting names stay a conflict');
  });

  it('all members ungrouped, or too few grouped, mean no gear (#3746)', () => {
    const none = taRows(0, 13);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(none, 'ta'), rowsBy(none)), null);
    // One grouped seat of two is neither two grouped members nor a majority.
    const half = taRows(1, 1);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(half, 'ta'), rowsBy(half)), null);
    // One grouped seat of five likewise.
    const minority = taRows(1, 4);
    assert.equal(G.tcV6ResolveFleetGroup(fleetOf(minority, 'ta'), rowsBy(minority)), null);
    // Two grouped seats of five are enough; a lone grouped member of a one-seat fleet still resolves.
    const two = taRows(2, 3);
    assert.deepEqual(plain(G.tcV6ResolveFleetGroup(fleetOf(two, 'ta'), rowsBy(two))), { groupId: GROUP, name: 'TangleArk-Fleet' });
    const solo = taRows(1, 0);
    assert.deepEqual(plain(G.tcV6ResolveFleetGroup(fleetOf(solo, 'ta'), rowsBy(solo))), { groupId: GROUP, name: 'TangleArk-Fleet' });
  });
});

describe('the sidebar ⚙ Fleet Settings button (#3464)', () => {
  const G = loadV6Shell();
  const tree = [{
    id: 'tc-lane', displayName: 'TC-Lane',
    fleets: [{ id: 'tc-lane', displayName: 'TC-Lane Fleet', members: [{ seatId: '10', role: 'TC-Lane-A' }] }]
  }, {
    id: 'workspace', displayName: 'Workspace Projects',
    fleets: [{ id: 'workspace', displayName: 'Workspace Projects', members: [{ seatId: '20', role: 'solo' }] }]
  }];

  it('draws one gear per resolved fleet with the group id and name escaped, and none without a resolver', () => {
    const html = G.tcV6SidebarMarkup(tree, {
      fleetGroup: (f) => (f.id === 'tc-lane' ? { groupId: 'g"1<', name: 'Core <Fleet> & "Co"' } : null)
    });
    const gears = html.match(/id="v6TreeFleetSettings-[^"]+"/g) || [];
    assert.deepEqual(gears, ['id="v6TreeFleetSettings-f0-0"']);
    assert.match(html, /data-fleet-settings-group="g&quot;1&lt;"/);
    assert.match(html, /aria-label="Fleet Settings for Core &lt;Fleet&gt; &amp; &quot;Co&quot;"/);
    assert.doesNotMatch(html, /Core <Fleet>/, 'never unescaped');
    assert.doesNotMatch(G.tcV6SidebarMarkup(tree, {}), /v6TreeFleetSettings/);
  });

  it('a click passes the exact group id and name to onOpenFleetSettings, once per click, across re-renders', async () => {
    const m = mountChat();
    await m.settle();
    const gear = m.doc.getElementById('v6TreeFleetSettings-f0-0');
    assert.ok(gear, 'the resolved fleet row has its gear');
    assert.match(m.root.innerHTML, /data-fleet-settings-group="bb51da0f-8041-4ce7-80db-82981b08df80"/);
    // Re-render twice, then click the current button once.
    await m.live.refresh();
    await m.settle();
    await m.live.refresh();
    await m.settle();
    m.doc.getElementById('v6TreeFleetSettings-f0-0').dispatch('click');
    assert.deepEqual(m.fleetOpens, [[GROUP, 'Core <Fleet>']]);
  });

  it('an ungrouped stray seat keeps the gear, drawn beside the fleet Start button (#3746)', async () => {
    const rows = fleetRows((r, i) => (i === 2 ? [] : [{ id: GROUP, name: 'Core <Fleet>' }]));
    const m = mountChat({ map: { '/api/projects': { projects: rows } } });
    await m.settle();
    const gear = m.doc.getElementById('v6TreeFleetSettings-f0-0');
    assert.ok(gear, 'the gear survives the stray seat');
    assert.match(m.root.innerHTML, /data-fleet-settings-group="bb51da0f-8041-4ce7-80db-82981b08df80"/);
    // The gear and the fleet's Start button share the fleet row, gear first.
    const row = m.root.innerHTML.match(/id="v6TreeFleetSettings-f0-0"[\s\S]*?<\/div>/);
    assert.ok(row, 'the gear sits in a fleet row');
    assert.match(row[0], /data-start-fleet=/, 'the Start button follows the gear in the same row');
    gear.dispatch('click');
    assert.deepEqual(m.fleetOpens, [[GROUP, 'Core <Fleet>']]);
  });

  it('no gear when the fleet does not resolve to a single real fleet', async () => {
    const m = mountChat({ map: { '/api/projects': { projects: fleetRows([{ id: GROUP, name: 'Core' }, { id: 'x', name: 'X' }]) } } });
    await m.settle();
    assert.equal(m.doc.getElementById('v6TreeFleetSettings-f0-0'), null);
    assert.doesNotMatch(m.root.innerHTML, /v6TreeFleetSettings/);
  });

  it('public/ui.js maps the callback straight to #3463 openFleetSettings', () => {
    assert.match(UI_SRC, /onOpenFleetSettings\(groupId, name\) \{ openFleetSettings\(groupId, name\); \},/);
    assert.match(UI_SRC, /onReleaseHold\(step\) \{ v6Live\.releaseHold\(step\); \},/);
  });
});

describe('Release Hold markup: only for a held lane (#3464)', () => {
  const G = loadV6Shell();
  const ctl = (over) => Object.assign({ assignment: assignment(), confirming: false, pending: false, error: null, notice: null }, over || {});

  it('shows the button for a held lane with active holds', () => {
    const html = G.tcV6ReleaseHoldMarkup(ctl());
    assert.match(html, /id="v6ChatReleaseHold"/);
    assert.match(html, /class="v6-chat-pill is-held"/);
  });

  it('never for an active, stopped or closed lane, a held lane with no active hold, or no assignment', () => {
    for (const state of ['active', 'stopped', 'closed']) {
      assert.doesNotMatch(G.tcV6ReleaseHoldMarkup(ctl({ assignment: assignment({ state }) })), /v6ChatReleaseHold/, state);
    }
    assert.doesNotMatch(G.tcV6ReleaseHoldMarkup(ctl({ assignment: assignment({ activeHoldIds: [] }) })), /v6ChatReleaseHold/);
    assert.equal(G.tcV6ReleaseHoldMarkup(ctl({ assignment: null })), '');
    assert.equal(G.tcV6ReleaseHoldMarkup(null), '');
  });

  it('confirming asks about the exact hold count; pending locks both buttons', () => {
    const asking = G.tcV6ReleaseHoldMarkup(ctl({ confirming: true }));
    assert.match(asking, /Release 2 holds on this lane\?/);
    assert.match(asking, /id="v6ChatReleaseHoldConfirm" class="btn btn-primary btn-small">Release</);
    assert.match(asking, /id="v6ChatReleaseHoldCancel" class="btn btn-secondary btn-small">Cancel</);
    const busy = G.tcV6ReleaseHoldMarkup(ctl({ confirming: true, pending: true }));
    assert.match(busy, /id="v6ChatReleaseHoldConfirm" class="btn btn-primary btn-small" disabled aria-busy="true">Releasing…/);
    assert.match(busy, /id="v6ChatReleaseHoldCancel" class="btn btn-secondary btn-small" disabled>/);
  });

  it('the confirmation shows the exact sorted hold ids and generation it confirms, escaped, also to a screen reader', () => {
    const html = G.tcV6ReleaseHoldMarkup(ctl({ confirming: true, confirmFor: { holdIds: ['h-a', 'h<b>'], generation: 7 } }));
    assert.match(html, /id="v6ChatReleaseHoldExact"[^>]*data-hold-ids="h-a,h&lt;b&gt;" data-generation="7">Holds h-a, h&lt;b&gt; at generation 7</);
    assert.match(html, /aria-label="Release 2 holds on this lane\? Holds h-a, h&lt;b&gt; at generation 7\."/);
    const fromAssignment = G.tcV6ReleaseHoldMarkup(ctl({ confirming: true, assignment: assignment({ activeHoldIds: ['h-b', 'h-a', 'h-a'] }) }));
    assert.match(fromAssignment, />Holds h-a, h-b at generation 7</, 'normalized: distinct and sorted');
  });

  it('a refusal shows, escaped, even once the lane is no longer held', () => {
    const html = G.tcV6ReleaseHoldMarkup(ctl({ assignment: assignment({ state: 'active' }), error: 'Not released: <b>x</b>.' }));
    assert.match(html, /role="alert">Not released: &lt;b&gt;x&lt;\/b&gt;\.</);
    assert.doesNotMatch(html, /v6ChatReleaseHold"/);
  });
});

describe('Release Hold flow (#3464)', () => {
  it('reads the lane state on chat load and shows the button only while HELD', async () => {
    const m = mountChat();
    await m.settle();
    assert.ok(m.calls.includes('/api/control/assignments'));
    assert.ok(m.doc.getElementById('v6ChatReleaseHold'));
    const active = mountChat({ map: { '/api/control/assignments': { assignments: [assignment({ state: 'active', activeHoldIds: [] })] } } });
    await active.settle();
    assert.equal(active.doc.getElementById('v6ChatReleaseHold'), null);
    const stopped = mountChat({ map: { '/api/control/assignments': { assignments: [assignment({ state: 'stopped' })] } } });
    await stopped.settle();
    assert.equal(stopped.doc.getElementById('v6ChatReleaseHold'), null);
    const other = mountChat({ map: { '/api/control/assignments': { assignments: [assignment({ projectId: 99 })] } } });
    await other.settle();
    assert.equal(other.doc.getElementById('v6ChatReleaseHold'), null, 'another lane held is not this lane held');
  });

  it('the first click only asks; Cancel withdraws it, and nothing is sent', async () => {
    const m = mountChat();
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    await m.settle();
    assert.ok(m.doc.getElementById('v6ChatReleaseHoldConfirm'));
    m.doc.getElementById('v6ChatReleaseHoldCancel').dispatch('click');
    await m.settle();
    // The mini DOM keeps an id registered after it leaves the markup, so
    // absence is read from the rendered HTML.
    assert.match(m.root.innerHTML, /id="v6ChatReleaseHold"/);
    assert.doesNotMatch(m.root.innerHTML, /id="v6ChatReleaseHoldConfirm"/);
    assert.equal(m.mutateCalls.length, 0, 'never a bare release');
    const reads = m.calls.length;
    await m.live.releaseHold('confirm');
    await m.settle();
    assert.equal(m.mutateCalls.length, 0, 'confirm without a request first sends nothing');
    assert.ok(!m.calls.slice(reads).includes('/api/control/assignments/asg-1'), 'and does not even re-read');
    assert.doesNotMatch(m.root.innerHTML, /id="v6ChatReleaseHoldConfirm"/, 'nor opens a confirmation');
  });

  it('confirm re-reads fresh and releases exactly the confirmed holds at the confirmed generation, then refreshes', async () => {
    const m = mountChat({
      mutate: (url, method, body, api, map) => {
        map['/api/control/assignments'] = { assignments: [assignment({ state: 'active', stateGeneration: 8, activeHoldIds: [] })] };
        return { assignment: { state: 'active' } };
      }
    });
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /Release 2 holds on this lane\?/);
    const before = m.calls.length;
    m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
    await m.settle();
    assert.ok(m.calls.slice(before).includes('/api/control/assignments/asg-1'), 'a fresh read before the release');
    assert.equal(m.mutateCalls.length, 1);
    const call = m.mutateCalls[0];
    assert.equal(call.url, '/api/control/assignments/asg-1/release');
    assert.equal(call.method, 'POST');
    assert.deepEqual(Object.keys(call.body).sort(), ['expectedGeneration', 'holdIds', 'reasonCode', 'requestId']);
    assert.deepEqual(call.body.holdIds, ['h-a', 'h-b']);
    assert.equal(call.body.expectedGeneration, 7);
    assert.equal(call.body.reasonCode, 'operator-directive');
    assert.match(call.body.requestId, /^[A-Za-z0-9._:-]{1,128}$/);
    assert.doesNotMatch(m.root.innerHTML, /id="v6ChatReleaseHold"/, 'the refreshed lane is active: no button');
    assert.match(m.root.innerHTML, /role="status">Hold released\./);
  });

  for (const [label, changed, count] of [
    ['a hold was added', assignment({ stateGeneration: 8, activeHoldIds: ['h-a', 'h-b', 'h-c'] }), 3],
    ['a hold was removed', assignment({ stateGeneration: 8, activeHoldIds: ['h-b'] }), 1],
    ['only the generation moved', assignment({ stateGeneration: 8 }), 2],
    ['a hold was swapped at the same generation', assignment({ activeHoldIds: ['h-a', 'h-z'] }), 2]
  ]) {
    it(`when ${label} since the confirmation was drawn, nothing is sent until the new set is confirmed`, async () => {
      const m = mountChat({
        mutate: (url, method, body, api, map) => {
          map['/api/control/assignments'] = { assignments: [assignment({ state: 'active', stateGeneration: 9, activeHoldIds: [] })] };
          return { assignment: { state: 'active' } };
        }
      });
      await m.settle();
      m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
      await m.settle();
      assert.match(m.root.innerHTML, /Release 2 holds on this lane\?/);
      assert.match(m.root.innerHTML, />Holds h-a, h-b at generation 7</, 'the first confirmation names its exact set');
      m.map['/api/control/assignments/asg-1'] = { assignment: changed };
      m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
      await m.settle();
      assert.equal(m.mutateCalls.length, 0, `${label}: zero POST`);
      assert.match(m.root.innerHTML, new RegExp(`Release ${count} holds? on this lane\\?`), `${label}: the confirmation names the new set`);
      assert.match(m.root.innerHTML, /Confirm again to release exactly these\./);
      const exact = `Holds ${[...changed.activeHoldIds].sort().join(', ')} at generation ${changed.stateGeneration}`;
      assert.ok(m.root.innerHTML.includes(`>${exact}<`), `${label}: the redrawn confirmation names "${exact}"`);
      assert.ok(!m.root.innerHTML.includes('>Holds h-a, h-b at generation 7<'), `${label}: and visibly differs from the first`);
      // The second, explicit confirmation releases exactly what it now names.
      m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
      await m.settle();
      assert.equal(m.mutateCalls.length, 1, `${label}: one POST after reconfirming`);
      assert.deepEqual(m.mutateCalls[0].body.holdIds, [...changed.activeHoldIds].sort());
      assert.equal(m.mutateCalls[0].body.expectedGeneration, changed.stateGeneration);
      assert.match(m.mutateCalls[0].body.requestId, /^[A-Za-z0-9._:-]{1,128}$/);
      assert.match(m.root.innerHTML, /Hold released\./);
    });
  }

  for (const [label, stale] of [
    ['would have redrawn the confirmation', assignment({ stateGeneration: 8 })],
    ['would have sent the release', assignment()]
  ]) {
    it(`a delayed fresh read that ${label} lands after a newer ACTIVE read: nothing written, drawn or sent`, async () => {
      let answerDetail;
      const m = mountChat();
      await m.settle();
      m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
      await m.settle();
      m.map['/api/control/assignments/asg-1'] = () => new Promise((r) => { answerDetail = () => r({ assignment: stale }); });
      const confirming = m.live.releaseHold('confirm');
      await new Promise((r) => setImmediate(r));
      // A newer list read lands first: the lane is ACTIVE now.
      m.map['/api/control/assignments'] = { assignments: [assignment({ state: 'active', stateGeneration: 9, activeHoldIds: [] })] };
      await m.live.refreshChatControl({ id: 12 });
      await m.settle();
      assert.doesNotMatch(m.root.innerHTML, /id="v6ChatReleaseHold/, 'the newer ACTIVE read is on screen');
      const shown = m.root.innerHTML;
      answerDetail();
      await confirming;
      await m.settle();
      assert.equal(m.root.innerHTML, shown, 'the stale HELD answer redraws nothing');
      assert.doesNotMatch(m.root.innerHTML, /Confirm again|class="v6-chat-pill is-held"/);
      assert.equal(m.mutateCalls.length, 0, 'and sends nothing');
    });
  }

  it('a newer read while the release is in flight does not unlock a second release', async () => {
    let finish;
    const m = mountChat({ mutate: () => new Promise((r) => { finish = r; }) });
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    await m.settle();
    const first = m.live.releaseHold('confirm');
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    assert.equal(m.mutateCalls.length, 1);
    await m.live.refreshChatControl({ id: 12 });
    assert.match(m.root.innerHTML, /id="v6ChatReleaseHold" class="btn btn-secondary btn-small v6-chat-release-btn"[^>]*disabled/, 'still locked after the newer read');
    await m.live.releaseHold('request');
    await m.live.releaseHold('confirm');
    assert.equal(m.mutateCalls.length, 1, 'no second release while the first is out');
    finish({ ok: true });
    await first;
    await m.settle();
  });

  it('a control read that started before a release and finishes after it never redraws the lane as HELD', async () => {
    let releaseOld;
    let deferNext = false;
    const m = mountChat({
      mutate: (url, method, body, api, map) => {
        map.__active = true;
        return { assignment: { state: 'active' } };
      },
      map: {
        '/api/control/assignments': () => {
          if (deferNext) {
            deferNext = false;
            // Answers HELD, but only when the test lets it, after the release.
            return new Promise((r) => { releaseOld = () => r({ assignments: [assignment()] }); });
          }
          return m.map.__active
            ? { assignments: [assignment({ state: 'active', stateGeneration: 8, activeHoldIds: [] })] }
            : { assignments: [assignment()] };
        },
        '/api/control/assignments/asg-1': { assignment: assignment() }
      }
    });
    await m.settle();
    deferNext = true;
    const older = m.live.refreshChatControl({ id: 12 });
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /Hold released\./);
    assert.doesNotMatch(m.root.innerHTML, /id="v6ChatReleaseHold"/);
    releaseOld();
    assert.equal(await older, null, 'the superseded read reports nothing');
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /id="v6ChatReleaseHold"/, 'the late HELD answer is ignored');
    assert.doesNotMatch(m.root.innerHTML, /class="v6-chat-pill is-held"/);
    assert.match(m.root.innerHTML, /Hold released\./);
  });

  it('each release attempt carries a new request id', async () => {
    let n = 0;
    const m = mountChat({ mutate: (url, method, body, api) => { n += 1; api.lastError = 'refused'; return null; } });
    await m.settle();
    for (let i = 0; i < 2; i++) {
      m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
      await m.settle();
      m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
      await m.settle();
    }
    assert.equal(n, 2);
    assert.notEqual(m.mutateCalls[0].body.requestId, m.mutateCalls[1].body.requestId);
  });

  it('a stale generation or a changed hold is refused and shown, never as released, and the state is re-read', async () => {
    for (const code of ['STALE_GENERATION', 'HOLD_NOT_ACTIVE']) {
      const m = mountChat({ mutate: (url, method, body, api) => { api.lastError = 'the release was built on an older state'; api.lastErrorCode = code; return null; } });
      await m.settle();
      m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
      await m.settle();
      const before = m.calls.length;
      m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
      await m.settle();
      assert.match(m.root.innerHTML, /role="alert">Not released: the lane changed since it was read; review its state and try again\./, code);
      assert.doesNotMatch(m.root.innerHTML, /Hold released/, code);
      assert.ok(m.calls.slice(before).filter((u) => u === '/api/control/assignments').length >= 1, `${code}: re-read after`);
      assert.match(m.root.innerHTML, /id="v6ChatReleaseHold"/, `${code}: still held, so the button is back`);
    }
  });

  it('any other refusal shows the server message', async () => {
    const m = mountChat({ mutate: (url, method, body, api) => { api.lastError = 'Only a signed-in operator can release a HOLD or STOP'; api.lastErrorCode = 'LOGIN_GATE_REQUIRED'; return null; } });
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /role="alert">Not released: Only a signed-in operator can release a HOLD or STOP\./);
  });

  it('a lane no longer held at the fresh read is not released', async () => {
    const m = mountChat();
    await m.settle();
    m.map['/api/control/assignments/asg-1'] = { assignment: assignment({ state: 'stopped' }) };
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHoldConfirm').dispatch('click');
    await m.settle();
    assert.equal(m.mutateCalls.length, 0);
    assert.match(m.root.innerHTML, /Not released: this lane is no longer held \(stopped\)\./);
  });

  it('while a release is in flight a second confirm or cancel does nothing', async () => {
    let resolve;
    const m = mountChat({ mutate: () => new Promise((r) => { resolve = r; }) });
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    await m.settle();
    const first = m.live.releaseHold('confirm');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.match(m.root.innerHTML, /id="v6ChatReleaseHoldConfirm" class="btn btn-primary btn-small" disabled aria-busy="true">Releasing…/);
    // Fired, not awaited: with no in-flight guard they would issue a second
    // release that never resolves, and the count below is what catches it.
    const second = m.live.releaseHold('confirm');
    const third = m.live.releaseHold('cancel');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(m.mutateCalls.length, 1, 'one release, however often it is clicked');
    resolve({ ok: true });
    await Promise.all([first, second, third]);
    await m.settle();
  });

  it('each click fires its callback once, however many renders came before it', async () => {
    const m = mountChat();
    await m.settle();
    await m.live.refresh();
    await m.settle();
    await m.live.refresh();
    await m.settle();
    m.doc.getElementById('v6ChatReleaseHold').dispatch('click');
    assert.deepEqual(m.releaseSteps, ['request']);
  });
});
