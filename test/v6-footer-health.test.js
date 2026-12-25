'use strict';

/*
 * The footer's Health in the Fleet View (#3973): it is asked for again with
 * the sidebar, it stands out when it is anything but healthy, and it names
 * what the System health panel has found, since only the classic view shows
 * that panel. The real shell and live controller run on the mini-DOM.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { liftDeclaration } = require('./helpers/lift');
const { loadV6Shell, makeFakeWindow, LANE_ROWS } = require('./helpers/v6-shell');

const UI = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
const LANDING = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');

const URL = '/api/v6/projects/tc-lane/telemetry?scope=global';

/**
 * A shell and its live controller, wired as public/ui.js wires them, on the
 * Classic View. No project has a live session.
 * @param {function(): *} telemetry - Answers each request for the readings.
 * @param {{setInterval?: Function}} [timers]
 */
function mount(telemetry, timers) {
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = makeFakeWindow('');
  const calls = [];
  const api = async (url) => {
    calls.push(url);
    if (url === URL) return telemetry();
    if (url === '/api/projects') return { projects: LANE_ROWS };
    return /\/status$/.test(url) ? { active: false } : null;
  };
  let shell = null;
  const pending = [];
  const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, ...timers });
  shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
  const settle = async () => { while (pending.length) await pending.shift(); };
  return { root, doc, win, live, calls, settle };
}

describe('the footer keeps its readings current (#3973)', () => {
  const reading = (health) => ({ scope: 'global', metrics: { health: { value: health, confidence: 'observed' } } });
  const fired = (id, title) => ({ conditions: [{ id, title, state: 'fired' }] });
  /** The footer's Health, as drawn: its words, and whether it asks for attention. */
  const drawn = (root) => {
    const [, attention, value] = /class="v6-telemetry-chip is-observed( is-attention)?" title="Health: ([^"]*) — /.exec(root.innerHTML) || [];
    return value === undefined ? null : [value, Boolean(attention)];
  };

  /** The Fleet View on a project with no live session, `state.health` being what the server says. */
  async function openFleetView(state) {
    const ticks = [];
    const m = mount(() => (state.health === null ? null : reading(state.health)),
      { setInterval: (fn) => { ticks.push(fn); return ticks.length; } });
    m.win.location.hash = '#/projects/tc-lane';
    await m.settle();
    // The chat's own poll refreshes the sidebar on every third tick.
    const refresh = async () => { for (let i = 0; i < 3; i++) await ticks[ticks.length - 1](); };
    return Object.assign(m, { refresh });
  }

  it('asks again with the sidebar, and redraws only when a reading changed', async () => {
    const state = { health: 'healthy' };
    const { root, doc, calls, refresh } = await openFleetView(state);
    assert.deepEqual(drawn(root), ['healthy', false]);
    const before = doc.getElementById('v6ShellStatusBar');
    const asked = () => calls.filter((c) => c === URL).length;
    const first = asked();
    await refresh();
    assert.equal(asked(), first + 1);
    assert.equal(doc.getElementById('v6ShellStatusBar'), before, 'the same readings leave the page alone');

    state.health = 'degraded (terminal)';
    await refresh();
    assert.deepEqual(drawn(root), ['degraded (terminal)', true]);

    state.health = null; // no answer
    await refresh();
    assert.deepEqual(drawn(root), ['degraded (terminal)', true], 'the last reading stays');
    state.health = 'healthy';
    await refresh();
    assert.deepEqual(drawn(root), ['healthy', false]);
  });

  it('shows a reading that arrives after the operator has moved on', async () => {
    let answer;
    const { root, win, settle } = mount(() => new Promise((resolve) => { answer = resolve; }));
    win.location.hash = '#/projects/tc-lane';
    await settle();
    win.location.hash = '#/resources/11/conversation';
    await settle();
    answer(reading('healthy'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(drawn(root), ['healthy', false]);
  });

  it('an older answer never replaces a newer one', async () => {
    const answers = [];
    const { root, win, settle } = mount(() => new Promise((resolve) => { answers.push(resolve); }));
    for (const hash of ['#/projects/tc-lane', '#/', '#/projects/tc-lane']) {
      win.location.hash = hash;
      await settle();
    }
    assert.equal(answers.length, 2);
    answers[1](reading('degraded (terminal)'));
    answers[0](reading('healthy'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(drawn(root), ['degraded (terminal)', true]);
  });

  it('names a condition of the System health panel that has fired, after a part that is down', async () => {
    const state = { health: 'healthy' };
    const { root, live, refresh } = await openFleetView(state);
    live.setSystemHealth({ conditions: [
      { id: 'disk-space', title: 'Host storage running low', state: 'fired' },
      { id: 'medusa-bridge', title: 'Medusa Bridge reachable', state: 'fired' },
      { id: 'stale-server', title: 'Server running old code', state: 'clear' },
      { id: 'full-disk-access', title: 'Full Disk Access missing', state: 'unknown' }
    ] });
    assert.deepEqual(drawn(root), ['degraded (low disk space, Medusa Bridge)', true]);

    live.setSystemHealth(fired('disk-space', 'Host storage running low'));
    state.health = 'degraded (terminal)';
    await refresh();
    assert.deepEqual(drawn(root), ['degraded (terminal, low disk space)', true]);
    state.health = 'server paused 2.6 s in the last minute';
    await refresh();
    assert.deepEqual(drawn(root), ['degraded (low disk space)', true], 'what is wrong now comes before a pause that is over');

    live.setSystemHealth({ conditions: [] });
    assert.deepEqual(drawn(root), ['server paused 2.6 s in the last minute', true]);
    live.setSystemHealth(fired('new-check', 'A new check'));
    assert.deepEqual(drawn(root), ['degraded (A new check)', true], 'one without a short name goes by its title');
  });

  it('gets the System health answer the page asks for (landing.js, ui.js)', async () => {
    const { root, live } = await openFleetView({ health: 'healthy' });
    const page = vm.createContext({
      window: new EventTarget(),
      CustomEvent,
      document: { getElementById: () => null },
      api: async (url) => (url === '/api/system/health' ? fired('disk-space', 'Host storage running low') : null),
      v6Live: live
    });
    vm.runInContext(`${liftDeclaration(UI, "window.addEventListener('tc-system-health'")})`, page);
    vm.runInContext(liftDeclaration(LANDING, 'async function loadSystemHealth'), page);
    await page.loadSystemHealth();
    assert.deepEqual(drawn(root), ['degraded (low disk space)', true]);
  });
});
