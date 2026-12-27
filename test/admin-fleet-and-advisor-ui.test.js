'use strict';

/*
 * Frontend tests for #3445 — the unified Admin Fleet pill switcher
 * (Admin-PM/Admin-Claude/Admin-Codex/Admin-AGY/Admin-Grok/Advisor), the
 * Advisor's own v6 chat workspace, and the Advisor (Morpheus) Discord
 * policy card in Global Settings.
 *
 * The pill-row click wiring (`renderMasterUtilitySeats`'s nested
 * `switchSeat`/`paint`) is lifted and run for real rather than pinned by
 * source regex alone — the `_mini-dom` id-parsing `innerHTML` stub cannot
 * see `class`/`data-seat` attributes (test/_mini-dom.js's own documented
 * limit: "a FLAT list of id-bearing elements... never attributes"), so this
 * file's own minimal regex-based row stub (`makeSeatRow` below) is the
 * narrowest thing that can actually click a rendered chip.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration, loadEsc } = require('./helpers/lift');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { setLevel } = require('../lib/logger');
require('../public/api-helper.js'); // the lifted Advisor card calls its helpers

setLevel('error');

const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
const ADVISOR_LIB_PATH = path.join(__dirname, '..', 'lib', 'advisor.js');
const esc = loadEsc();
const BRIDGE_SETTINGS_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'bridge-settings-ui.js'), 'utf8');

const masterSectionStart = UI_SRC.indexOf('── Project Master');
const masterSectionEnd = UI_SRC.indexOf('── Event Bindings ──');
assert.ok(masterSectionStart > -1 && masterSectionEnd > masterSectionStart, 'ui.js has a Project Master section before Event Bindings');
const masterSection = UI_SRC.slice(masterSectionStart, masterSectionEnd);
const eventBindingsSection = UI_SRC.slice(masterSectionEnd);

const ESC = (s) => String(s);

describe('Admin Fleet pill switcher — source wiring (#3445)', () => {
  it('the standalone top-bar Advisor trigger is hidden once mounted, not removed', () => {
    assert.match(eventBindingsSection, /\$\('advisorToggle'\)\.addEventListener\('click', toggleAdvisor\);/);
    assert.match(eventBindingsSection, /\$\('advisorToggle'\)\.classList\.add\('hidden'\);/);
  });

  it('both Admin Fleet rows are mounted before the first status paint', () => {
    assert.match(masterSection, /addAdvisorFleetRow\('advisorPanel'\);/);
    assert.match(masterSection, /addAdvisorChatWorkspace\(\);/);
    // The real CALL site (as opposed to the function's own declaration,
    // which the locked masterSection slice already covers) sits in the
    // mount sequence after `── Event Bindings ──`, outside masterSection —
    // search the whole file for the ordering.
    const advisorMountIdx = UI_SRC.indexOf("addAdvisorFleetRow('advisorPanel');");
    const refreshIdx = UI_SRC.lastIndexOf('refreshMasterDot();');
    assert.ok(advisorMountIdx > -1 && refreshIdx > advisorMountIdx,
      'addAdvisorFleetRow must run before the first refreshMasterDot() paint, or the advisor row will not exist yet to receive it');
  });

  it('switchSeat is mutually exclusive by construction, while toggleMaster/toggleAdvisor themselves stay independent (locked by test/v6-shell-v675-grok-and-forcesend.test.js)', () => {
    assert.match(masterSection, /if \(state\.advisorOpen\) toggleAdvisor\(\);\s*\n\s*if \(!state\.masterOpen\) toggleMaster\(\);/);
    assert.match(masterSection, /if \(state\.masterOpen\) toggleMaster\(\);\s*\n\s*if \(!state\.advisorOpen\) toggleAdvisor\(\);/);
  });
});

/**
 * A minimal row stub for `renderMasterUtilitySeats`'s own `document.
 * getElementById(rowId)` lookups: a settable `innerHTML` plus a
 * regex-based `querySelectorAll('.master-seat-chip-live')` that returns
 * clickable fakes carrying `dataset.seat` and `className` — the narrowest
 * thing that can drive the REAL render+click wiring without a full parser.
 * @returns {object}
 */
function makeSeatRow() {
  let html = '';
  // Cached PER SELECTOR, per `innerHTML` value (invalidated whenever it is
  // reassigned) so `paint()`'s own `querySelectorAll(...).forEach(chip =>
  // chip.addEventListener(...))` and a TEST's later
  // `querySelectorAll(...).find(...).click()` resolve to the SAME chip
  // objects — two independent calls would otherwise each build a fresh,
  // listener-less set, and a test's `.click()` would silently fire nothing.
  // Two caches (one per selector `paint()` actually queries:
  // `.master-seat-chip-live` and `.master-seat-chip-utility`) rather than
  // one, so a test driving BOTH kinds of chip in the same render sees both.
  const chipCache = new Map();
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = v; chipCache.clear(); },
    get _raw() { return html; },
    querySelectorAll(sel) {
      assert.match(sel, /^\.master-seat-chip-(live|utility)$/, 'this stub only knows the two classes paint() actually queries');
      if (chipCache.has(sel)) return chipCache.get(sel);
      const cls = sel.slice(1);
      const re = new RegExp(`<button[^>]*class="([^"]*${cls}[^"]*)"[^>]*data-seat="([^"]*)"[^>]*>`, 'g');
      const chips = [];
      let m;
      while ((m = re.exec(html)) !== null) {
        const listeners = [];
        chips.push({
          className: m[1],
          dataset: { seat: m[2] },
          disabled: false,
          title: '',
          addEventListener(type, fn) { listeners.push(fn); },
          // Returns the (single) listener's own return value so an async
          // handler's promise can be awaited — `openUtilitySeat` is async,
          // and a test that does not await it would race its own assertions.
          click() { return this.disabled ? undefined : Promise.all(listeners.map((fn) => fn())); }
        });
      }
      chipCache.set(sel, chips);
      return chips;
    }
  };
}

/**
 * Lift `renderMasterUtilitySeats` (and its nested `switchSeat`/`paint`) out
 * of `public/ui.js` and run it standalone against fake `document`/`state`
 * and spy `toggleMaster`/`toggleAdvisor` — the free variables its own body
 * reads are all outer/module-level in the real page, not specific to the
 * `refreshMasterDot` closure it is textually nested inside (same reasoning
 * test/master-pane-frontend.test.js's own header comment gives for why
 * `renderMasterUtilitySeats`/`setMasterLowContextBanner` are nested at all).
 * @param {{masterOpen?: boolean, advisorOpen?: boolean}} [initialState]
 * @param {{apiMutate?: Function, api?: object}} [fetchStubs] - Overrides for
 *   the `apiMutate`/`api` globals `openUtilitySeat` reads (#3443 follow-up,
 *   Architect Ruling A683-3477-R1 B2) — real free variables in the page,
 *   injected here the same way `toggleMaster`/`toggleAdvisor` already are.
 * @returns {{render: Function, rows: {master: object, advisor: object}, state: object, toggleMasterCalls: number, toggleAdvisorCalls: number, window: object}}
 */
function liftRenderMasterUtilitySeats(initialState, fetchStubs) {
  const masterRow = makeSeatRow();
  const advisorRow = makeSeatRow();
  const state = Object.assign({ masterOpen: false, advisorOpen: false }, initialState);
  const calls = { master: 0, advisor: 0 };
  const doc = {
    getElementById(id) {
      if (id === 'masterUtilitySeatsRow') return masterRow;
      if (id === 'advisorUtilitySeatsRow') return advisorRow;
      return null;
    },
    body: { contains() { return true; } }
  };
  const fakeWindow = { location: { href: '' } };
  const apiStub = Object.assign({ lastError: null }, fetchStubs && fetchStubs.api);
  const apiMutateStub = (fetchStubs && fetchStubs.apiMutate) || (async () => null);
  const fn = new Function('document', 'esc', 'state', 'toggleMaster', 'toggleAdvisor', 'apiMutate', 'api', 'window', `
    ${liftDeclaration(UI_SRC, 'function renderMasterUtilitySeats(seats, masterInfo)')}
    return renderMasterUtilitySeats;
  `)(
    doc, ESC, state,
    () => { state.masterOpen = !state.masterOpen; calls.master += 1; },
    () => { state.advisorOpen = !state.advisorOpen; calls.advisor += 1; },
    apiMutateStub, apiStub, fakeWindow
  );
  return { render: fn, rows: { master: masterRow, advisor: advisorRow }, state, calls, window: fakeWindow, api: apiStub };
}

const SEATS = [
  { key: 'admin-claude', name: 'Admin-Claude', wired: false, panel: null },
  { key: 'admin-codex', name: 'Admin-Codex', wired: false, panel: null },
  { key: 'admin-agy', name: 'Admin-AGY', wired: false, panel: null },
  { key: 'admin-grok', name: 'Admin-Grok', wired: false, panel: null },
  { key: 'admin-advisor', name: 'Admin-Advisor', wired: true, panel: 'advisor' }
];

describe('renderMasterUtilitySeats / switchSeat — run for real (#3445)', () => {
  it('renders an Admin-PM lead pill plus every seat, pending seats as inert disabled buttons', () => {
    const h = liftRenderMasterUtilitySeats();
    h.render(SEATS);
    const html = h.rows.master._raw;
    assert.match(html, /data-seat="admin-pm"[^>]*>Admin-PM<\/button>/);
    assert.match(html, /<button type="button" class="master-seat-chip master-seat-chip-pending" data-seat="admin-claude" disabled/);
    assert.match(html, /<button type="button" class="master-seat-chip master-seat-chip-pending" data-seat="admin-codex" disabled/);
    assert.match(html, /<button type="button" class="master-seat-chip master-seat-chip-pending" data-seat="admin-agy" disabled/);
    assert.match(html, /<button type="button" class="master-seat-chip master-seat-chip-pending" data-seat="admin-grok" disabled/);
    assert.match(html, /<button[^>]*class="[^"]*master-seat-chip-live[^"]*"[^>]*data-seat="admin-advisor"/);
  });

  it('PRR-A W1 regression: all six pills expose aria-pressed (not visual-only), correct on initial render', () => {
    const closed = liftRenderMasterUtilitySeats({ masterOpen: false, advisorOpen: false });
    closed.render(SEATS);
    const html = closed.rows.master._raw;
    const tag = (seatKey) => html.match(new RegExp(`<button[^>]*data-seat="${seatKey}"[^>]*>`))[0];
    for (const key of ['admin-pm', 'admin-claude', 'admin-codex', 'admin-agy', 'admin-grok', 'admin-advisor']) {
      assert.match(tag(key), /aria-pressed="(true|false)"/, `${key} must carry aria-pressed`);
    }
    // Neither panel open: nothing is pressed, including the lead.
    assert.match(tag('admin-pm'), /aria-pressed="false"/);
    assert.match(tag('admin-advisor'), /aria-pressed="false"/);
    // Pending seats are never pressed, disabled or not.
    for (const key of ['admin-claude', 'admin-codex', 'admin-agy', 'admin-grok']) {
      assert.match(tag(key), /aria-pressed="false"/);
    }

    const masterOpen = liftRenderMasterUtilitySeats({ masterOpen: true, advisorOpen: false });
    masterOpen.render(SEATS);
    const mHtml = masterOpen.rows.master._raw;
    assert.match(mHtml.match(/<button[^>]*data-seat="admin-pm"[^>]*>/)[0], /aria-pressed="true"/);
    assert.match(mHtml.match(/<button[^>]*data-seat="admin-advisor"[^>]*>/)[0], /aria-pressed="false"/);
  });

  it('PRR-A W1 regression: aria-pressed flips correctly when switching seats, on both mirrored rows', () => {
    const h = liftRenderMasterUtilitySeats({ masterOpen: true, advisorOpen: false });
    h.render(SEATS);
    assert.match(h.rows.master._raw.match(/<button[^>]*data-seat="admin-pm"[^>]*>/)[0], /aria-pressed="true"/);
    assert.match(h.rows.master._raw.match(/<button[^>]*data-seat="admin-advisor"[^>]*>/)[0], /aria-pressed="false"/);

    const advisorChip = h.rows.master.querySelectorAll('.master-seat-chip-live').find((c) => c.dataset.seat === 'admin-advisor');
    advisorChip.click();

    for (const rowHtml of [h.rows.master._raw, h.rows.advisor._raw]) {
      assert.match(rowHtml.match(/<button[^>]*data-seat="admin-pm"[^>]*>/)[0], /aria-pressed="false"/);
      assert.match(rowHtml.match(/<button[^>]*data-seat="admin-advisor"[^>]*>/)[0], /aria-pressed="true"/);
    }
  });

  it('paints the SAME markup into both the master and advisor rows', () => {
    const h = liftRenderMasterUtilitySeats();
    h.render(SEATS);
    assert.equal(h.rows.master._raw, h.rows.advisor._raw);
  });

  it('marks Admin-PM active when the master panel is open, Advisor active when the advisor panel is open, neither when both are closed', () => {
    const closed = liftRenderMasterUtilitySeats({ masterOpen: false, advisorOpen: false });
    closed.render(SEATS);
    assert.doesNotMatch(closed.rows.master._raw, /master-seat-chip-active/);

    const masterOpen = liftRenderMasterUtilitySeats({ masterOpen: true, advisorOpen: false });
    masterOpen.render(SEATS);
    assert.match(masterOpen.rows.master._raw, /data-seat="admin-pm"[^>]*>Admin-PM<\/button>/);
    assert.match(masterOpen.rows.master._raw.match(/<button[^>]*data-seat="admin-pm"[^>]*>/)[0], /master-seat-chip-active/);

    const advisorOpen = liftRenderMasterUtilitySeats({ masterOpen: false, advisorOpen: true });
    advisorOpen.render(SEATS);
    assert.match(advisorOpen.rows.master._raw.match(/<button[^>]*data-seat="admin-advisor"[^>]*>/)[0], /master-seat-chip-active/);
  });

  it('clicking the Advisor pill closes an open Master panel, then opens Advisor, and repaints both rows active', () => {
    const h = liftRenderMasterUtilitySeats({ masterOpen: true, advisorOpen: false });
    h.render(SEATS);
    const advisorChip = h.rows.master.querySelectorAll('.master-seat-chip-live').find((c) => c.dataset.seat === 'admin-advisor');
    advisorChip.click();
    assert.equal(h.state.masterOpen, false);
    assert.equal(h.state.advisorOpen, true);
    assert.equal(h.calls.master, 1, 'toggleMaster must fire exactly once to close it');
    assert.equal(h.calls.advisor, 1, 'toggleAdvisor must fire exactly once to open it');
    assert.match(h.rows.advisor._raw.match(/<button[^>]*data-seat="admin-advisor"[^>]*>/)[0], /master-seat-chip-active/);
  });

  it('clicking the Admin-PM pill closes an open Advisor panel, then opens Master', () => {
    const h = liftRenderMasterUtilitySeats({ masterOpen: false, advisorOpen: true });
    h.render(SEATS);
    const pmChip = h.rows.advisor.querySelectorAll('.master-seat-chip-live').find((c) => c.dataset.seat === 'admin-pm');
    pmChip.click();
    assert.equal(h.state.advisorOpen, false);
    assert.equal(h.state.masterOpen, true);
    assert.equal(h.calls.master, 1);
    assert.equal(h.calls.advisor, 1);
  });

  it('clicking the already-active pill is a no-op (no second toggle call)', () => {
    const h = liftRenderMasterUtilitySeats({ masterOpen: true, advisorOpen: false });
    h.render(SEATS);
    const pmChip = h.rows.master.querySelectorAll('.master-seat-chip-live').find((c) => c.dataset.seat === 'admin-pm');
    pmChip.click();
    assert.equal(h.state.masterOpen, true);
    assert.equal(h.calls.master, 0);
    assert.equal(h.calls.advisor, 0);
  });

  it('a pending seat renders as an inert disabled button, never a clickable live chip', () => {
    const h = liftRenderMasterUtilitySeats();
    h.render(SEATS);
    const liveKeys = h.rows.master.querySelectorAll('.master-seat-chip-live').map((c) => c.dataset.seat);
    assert.deepEqual(liveKeys.sort(), ['admin-advisor', 'admin-pm']);
  });
});

// The real current production shape (#3443/#3467): the four utility seats
// are `wired: true` with no panel of their own, now that
// `lib/admin-utility-seats.js` gives each a real backing mechanism.
const WIRED_SEATS = [
  { key: 'admin-claude', name: 'Admin-Claude', wired: true, panel: null },
  { key: 'admin-codex', name: 'Admin-Codex', wired: true, panel: null },
  { key: 'admin-agy', name: 'Admin-AGY', wired: true, panel: null },
  { key: 'admin-grok', name: 'Admin-Grok', wired: true, panel: null },
  { key: 'admin-advisor', name: 'Admin-Advisor', wired: true, panel: 'advisor' }
];

describe('renderMasterUtilitySeats — real utility seats, click-to-open (#3443 follow-up, Architect Ruling A683-3477-R1 B2)', () => {
  it('all four utility seats render as real, interactive buttons — never disabled, never the old pending class', () => {
    const h = liftRenderMasterUtilitySeats();
    h.render(WIRED_SEATS);
    const html = h.rows.master._raw;
    for (const key of ['admin-claude', 'admin-codex', 'admin-agy', 'admin-grok']) {
      const tag = html.match(new RegExp(`<button[^>]*data-seat="${key}"[^>]*>`))[0];
      assert.doesNotMatch(tag, /disabled/, `${key} must not be disabled`);
      assert.doesNotMatch(tag, /master-seat-chip-pending/, `${key} must not render as the old pending class`);
      assert.match(tag, /master-seat-chip-utility/, `${key} must carry the utility-seat class`);
    }
    const utilityChips = h.rows.master.querySelectorAll('.master-seat-chip-utility');
    assert.deepEqual(utilityChips.map((c) => c.dataset.seat).sort(), ['admin-agy', 'admin-claude', 'admin-codex', 'admin-grok'],
      'all four, and only those four, must be queryable/clickable as utility chips');
  });

  it('clicking a seat ensures ONLY that seat — selected-key isolation', async () => {
    const calls = [];
    const h = liftRenderMasterUtilitySeats({}, {
      apiMutate: async (url) => { calls.push(url); return { ok: true, project: 'Admin-Codex' }; }
    });
    h.render(WIRED_SEATS);
    const codexChip = h.rows.master.querySelectorAll('.master-seat-chip-utility').find((c) => c.dataset.seat === 'admin-codex');
    await codexChip.click();
    assert.deepEqual(calls, ['/api/master/utility-seats/admin-codex/ensure'], 'must call the one selected seat\'s own route, never the others, never the bulk /ensure route');
  });

  it('on success, navigates to the real session the server names — no second session-opening mechanism invented', async () => {
    const h = liftRenderMasterUtilitySeats({}, {
      apiMutate: async () => ({ ok: true, project: 'Admin-Grok' })
    });
    h.render(WIRED_SEATS);
    const chip = h.rows.master.querySelectorAll('.master-seat-chip-utility').find((c) => c.dataset.seat === 'admin-grok');
    await chip.click();
    assert.equal(h.window.location.href, '/session/Admin-Grok');
  });

  it('on failure, shows the error on the chip and does NOT navigate — failure retention', async () => {
    const h = liftRenderMasterUtilitySeats({}, {
      apiMutate: async () => null,
      api: { lastError: 'Engine "claude" not available (binary not found)' }
    });
    h.render(WIRED_SEATS);
    const chip = h.rows.master.querySelectorAll('.master-seat-chip-utility').find((c) => c.dataset.seat === 'admin-claude');
    await chip.click();
    assert.equal(h.window.location.href, '', 'a failure must never navigate');
    assert.equal(chip.title, 'Engine "claude" not available (binary not found)');
    assert.equal(chip.disabled, false, 'the chip must be re-enabled after a failure, so the operator can retry');
  });

  it('is disabled (and shows a pending title) for the duration of an in-flight request, so a double-click cannot fire two ensures', async () => {
    let resolveFetch;
    const h = liftRenderMasterUtilitySeats({}, {
      apiMutate: async () => new Promise((resolve) => { resolveFetch = resolve; })
    });
    h.render(WIRED_SEATS);
    const chip = h.rows.master.querySelectorAll('.master-seat-chip-utility').find((c) => c.dataset.seat === 'admin-agy');
    const clickPromise = chip.click();
    assert.equal(chip.disabled, true);
    assert.equal(chip.title, 'Starting…');
    const second = chip.click(); // the stub's own click() no-ops while disabled
    resolveFetch({ ok: true, project: 'Admin-AGY' });
    await Promise.all([clickPromise, second]);
    assert.equal(h.window.location.href, '/session/Admin-AGY', 'exactly one ensure must have gone through, and it succeeded');
  });

  it('never routes a utility seat into switchSeat/Advisor — admin-advisor stays on its own switchSeat path, unaffected', async () => {
    const calls = [];
    const h = liftRenderMasterUtilitySeats({ masterOpen: true, advisorOpen: false }, {
      apiMutate: async (url) => { calls.push(url); return { ok: true, project: 'should-never-be-called' }; }
    });
    h.render(WIRED_SEATS);
    const advisorChip = h.rows.master.querySelectorAll('.master-seat-chip-live').find((c) => c.dataset.seat === 'admin-advisor');
    advisorChip.click();
    assert.equal(h.state.advisorOpen, true, 'Advisor\'s existing switchSeat behavior must be unchanged');
    assert.equal(calls.length, 0, 'opening Advisor must never call a utility-seat ensure route');
    assert.equal(h.window.location.href, '', 'switchSeat never navigates');
  });
});

// ── Advisor's own v6 chat workspace (#3445) ──

/**
 * Resolve a selector of `.class` or tag steps against a mini-dom root —
 * same technique test/v6-shell-v675-grok-and-forcesend.test.js's own
 * `querySimple` uses for `addMasterChatWorkspace`'s `#panel .frame-wrap`
 * lookup, needed here for `addAdvisorChatWorkspace`'s identical one.
 * @param {object} root
 * @param {string} sel
 * @returns {object|null}
 */
function querySimple(root, sel) {
  let nodes = [root];
  for (const step of String(sel).trim().split(/\s+/)) {
    const next = [];
    for (const node of nodes) {
      if (typeof node.querySelectorAll === 'function') next.push(...node.querySelectorAll(step));
    }
    nodes = next;
    if (!nodes.length) return null;
  }
  return nodes[0];
}

/**
 * Detach a child from whatever mini-dom parent currently holds it.
 * @param {object} child
 * @returns {void}
 */
function detachFromParent(child) {
  const parent = child.parentNode;
  if (!parent) return;
  const at = parent.childNodes.indexOf(child);
  if (at !== -1) parent.childNodes.splice(at, 1);
  child.parentNode = null;
}

/**
 * Give a mini-dom document the `insertBefore`/`querySelector`/id-parsing
 * `innerHTML` that `addAdvisorChatWorkspace` needs.
 * @param {object} doc
 * @param {object} ids
 * @returns {void}
 */
function prepareAdvisorDocument(doc, ids) {
  function addInsertBefore(el) {
    el.insertBefore = (newNode, referenceNode) => {
      detachFromParent(newNode);
      newNode.parentNode = el;
      const idx = referenceNode ? el.childNodes.indexOf(referenceNode) : -1;
      if (idx === -1) el.childNodes.push(newNode);
      else el.childNodes.splice(idx, 0, newNode);
      return newNode;
    };
  }
  addInsertBefore(doc.body);
  doc.querySelector = (sel) => querySimple(doc.body, sel);
  for (const el of Object.values(ids || {})) addInsertBefore(el);
  const realCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = realCreateElement(tag);
    addInsertBefore(el);
    withIdParsingInnerHTML(el, doc);
    return el;
  };
}

/**
 * Mount the Advisor chat workspace against a fresh mini-dom, with
 * `toggleAdvisor`/`state` stubbed the same way
 * test/v6-shell-v675-grok-and-forcesend.test.js stubs them for Master's.
 * @param {{advisorOpen?: boolean}} [opts]
 * @returns {{doc: object, ids: object, api: object}}
 */
function mountAdvisorChatWorkspace(opts) {
  const { doc, ids } = makeDocument(['advisorPanel', 'advisorFrame']);
  prepareAdvisorDocument(doc, ids);
  const introStart = UI_SRC.indexOf('const ADVISOR_CHAT_INTRO = ');
  const intro = UI_SRC.slice(introStart, UI_SRC.indexOf(';\n', introStart) + 1);
  // #3470: the panel talks through the shared chat stream. The stream itself
  // is v6-shell.js's (tested for real in test/advisor-chat-stream.test.js);
  // here a recording stand-in proves the panel wires it, and only it.
  const streams = [];
  const win = {
    tcV6CreateChatStream: (o) => {
      const stream = { opts: o, started: 0, sent: [], start() { stream.started += 1; },
        send: async (text) => { stream.sent.push(text); return (opts && opts.sendResult) || { ok: true }; } };
      streams.push(stream);
      return stream;
    },
    tcV6ChatStreamMarkup: (view) => `<li>${(view && view.turns ? view.turns.map((t) => t.text).join('|') : '')}${view && view.error ? `ERR:${view.error}` : ''}</li>`
  };
  if (opts && opts.noShell) { delete win.tcV6CreateChatStream; delete win.tcV6ChatStreamMarkup; }
  const calls = [];
  const fakeApi = async (url) => { calls.push(['GET', url]); return (opts && opts.peekResult) || null; };
  fakeApi.lastError = 'boom';
  const fakeMutate = async (url, method, body) => { calls.push([method, url, body]); return (opts && opts.mutateResult) || null; };
  const source = [
    `const state = { advisorOpen: ${Boolean(opts && opts.advisorOpen)} };`,
    'let advisorToggles = 0;',
    'function toggleAdvisor() { state.advisorOpen = !state.advisorOpen; advisorToggles += 1; }',
    'const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;");',
    'let advisorChatStream = null;',
    intro,
    liftDeclaration(UI_SRC, 'function renderAdvisorChat(view)'),
    liftDeclaration(UI_SRC, 'function startAdvisorChat()'),
    liftDeclaration(UI_SRC, 'async function sendAdvisorChatMessage()'),
    liftDeclaration(UI_SRC, 'function addAdvisorChatWorkspace()'),
    'return { state, addAdvisorChatWorkspace, sendAdvisorChatMessage, startAdvisorChat, renderAdvisorChat, advisorToggleCount: function () { return advisorToggles; } };'
  ].join('\n');
  const api = new Function('document', 'window', 'api', 'apiMutate', source)(doc, win, fakeApi, fakeMutate);
  return { doc, ids, api, streams, calls };
}

/**
 * Mount Admin-PM's own chat workspace against a fresh mini-dom — just
 * enough of `addMasterChatWorkspace`'s free variables to exercise the
 * collapsed-by-default correction (Arc, 2026-12-02: PM Ruling
 * `PM-V683-3445-SLICE1`'s "CLI collapsed by default" covers every seat,
 * Admin-PM included, overriding this function's own previously-shipped
 * expanded default from #3218). `sendMasterChatMessage`/`toggleMaster` are
 * referenced only inside click closures this test never fires, so they are
 * stubbed as no-ops rather than lifted.
 * @returns {{doc: object, ids: object, api: object}}
 */
function mountMasterChatWorkspace() {
  const { doc, ids } = makeDocument(['masterPanel', 'masterAttachmentStrip', 'masterFrame']);
  prepareAdvisorDocument(doc, ids);
  const source = [
    'const state = { masterOpen: false };',
    'function toggleMaster() {}',
    'function sendMasterChatMessage() {}',
    liftDeclaration(UI_SRC, 'function addMasterChatWorkspace()'),
    'return { addMasterChatWorkspace };'
  ].join('\n');
  return { doc, ids, api: new Function('document', source)(doc) };
}

describe('Admin-PM chat workspace — collapsed-by-default correction (#3445)', () => {
  it('mounts with the Under the Hood toggle collapsed by default, overriding the #3218 expanded default', () => {
    const { doc, ids, api } = mountMasterChatWorkspace();
    api.addMasterChatWorkspace();
    assert.ok(doc.getElementById('masterUnderHoodToggle'));
    // Baked into the markup string, not a real `.setAttribute` call -- see
    // the identical note on the Advisor version of this test above for why
    // mini-dom cannot observe it via `getAttribute`.
    assert.match(UI_SRC, /id="masterUnderHoodToggle" class="banner-btn" aria-expanded="false"/);
    assert.equal(ids.masterFrame.classList.contains('hidden'), true, 'the real CLI terminal starts collapsed, matching the Advisor seat');
  });

  it('the toggle still shows/hides the real master frame after the default flip', () => {
    const { doc, ids, api } = mountMasterChatWorkspace();
    api.addMasterChatWorkspace();
    const toggle = doc.getElementById('masterUnderHoodToggle');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.dispatch('click');
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(ids.masterFrame.classList.contains('hidden'), false);
  });
});

describe('Advisor v6 chat workspace (#3445)', () => {
  it('mounts a composer, stream, and an Under the Hood toggle collapsed by default', () => {
    const { doc, ids, api } = mountAdvisorChatWorkspace();
    api.addAdvisorChatWorkspace();
    assert.ok(doc.getElementById('advisorChatStream'));
    assert.ok(doc.getElementById('advisorChatInput'));
    assert.ok(doc.getElementById('advisorChatSendBtn'));
    assert.ok(doc.getElementById('advisorUnderHoodToggle'));
    // The toggle's initial `aria-expanded="false"` is baked into the markup
    // STRING, not set via a real `.setAttribute` call -- mini-dom's
    // `withIdParsingInnerHTML` parses out ids only, never attributes
    // (test/_mini-dom.js's own documented limit), so it is checked against
    // the source here rather than a `getAttribute` read that cannot see it.
    assert.match(UI_SRC, /id="advisorUnderHoodToggle" class="banner-btn" aria-expanded="false"/);
    assert.equal(ids.advisorFrame.classList.contains('hidden'), true, 'the real CLI terminal starts collapsed');
  });

  it('the Under the Hood toggle shows/hides the real advisor frame', () => {
    const { doc, ids, api } = mountAdvisorChatWorkspace();
    api.addAdvisorChatWorkspace();
    const toggle = doc.getElementById('advisorUnderHoodToggle');
    // Seed the real initial attribute a browser's own HTML parser would
    // already have set from the markup string (see the test above for why
    // mini-dom cannot do this itself) before driving clicks against it.
    toggle.setAttribute('aria-expanded', 'false');
    toggle.dispatch('click');
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(ids.advisorFrame.classList.contains('hidden'), false);
    toggle.dispatch('click');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(ids.advisorFrame.classList.contains('hidden'), true);
  });

  it('the close button closes the Advisor panel via toggleAdvisor, only while it is open', () => {
    const { doc, api } = mountAdvisorChatWorkspace({ advisorOpen: true });
    api.addAdvisorChatWorkspace();
    doc.getElementById('advisorChatCloseBtn').dispatch('click');
    assert.equal(api.state.advisorOpen, false);
    assert.equal(api.advisorToggleCount(), 1);
  });

  it('sending goes through the chat stream\'s single sender, never the terminal frame (#3470)', async () => {
    const { doc, ids, api, streams } = mountAdvisorChatWorkspace({ advisorOpen: true });
    api.addAdvisorChatWorkspace();
    const pasted = [];
    ids.advisorFrame.contentWindow = { term: { paste: (t) => pasted.push(t) } };
    const input = doc.getElementById('advisorChatInput');
    input.value = '  hello advisor  ';
    await api.sendAdvisorChatMessage();
    assert.equal(streams.length, 1, 'one stream, created on demand');
    assert.deepEqual(streams[0].sent, ['hello advisor']);
    assert.deepEqual(pasted, [], 'nothing is typed into the terminal frame: one send is one message');
    assert.equal(input.value, '');
  });

  it('Enter sends, Shift+Enter does not', async () => {
    const { doc, api, streams } = mountAdvisorChatWorkspace({ advisorOpen: true });
    // Capture `#advisorChatInput`'s own 'keydown' listener the moment it is
    // registered: mini-dom creates id-bearing elements from the markup
    // string, and `doc._register` runs before the real listener binds.
    // `dispatch(type)` cannot stand in here, since it carries no key fields.
    const keydownListeners = [];
    const realRegister = doc._register.bind(doc);
    doc._register = (el) => {
      if (el.id === 'advisorChatInput') {
        const realAdd = el.addEventListener.bind(el);
        el.addEventListener = (type, fn) => { if (type === 'keydown') keydownListeners.push(fn); realAdd(type, fn); };
      }
      return realRegister(el);
    };
    api.addAdvisorChatWorkspace();
    const input = doc.getElementById('advisorChatInput');
    input.value = 'shift test';
    keydownListeners.forEach((fn) => fn({ key: 'Enter', shiftKey: true, preventDefault() {} }));
    assert.equal(input.value, 'shift test', 'Shift+Enter must not send');
    keydownListeners.forEach((fn) => fn({ key: 'Enter', shiftKey: false, preventDefault() {} }));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(streams[0].sent, ['shift test']);
  });

  it('a failed send keeps the message in the composer so it is not lost', async () => {
    const { doc, api } = mountAdvisorChatWorkspace({ advisorOpen: true, sendResult: { ok: false, error: 'not running' } });
    api.addAdvisorChatWorkspace();
    const input = doc.getElementById('advisorChatInput');
    input.value = 'keep me';
    await api.sendAdvisorChatMessage();
    assert.equal(input.value, 'keep me');
  });

  it('without the shared stream helper, the send shows an inline notice instead of silently dropping the message', async () => {
    const { doc, api } = mountAdvisorChatWorkspace({ noShell: true });
    api.addAdvisorChatWorkspace();
    const input = doc.getElementById('advisorChatInput');
    input.value = 'nobody home';
    await api.sendAdvisorChatMessage();
    assert.match(doc.getElementById('advisorChatStream').innerHTML, /The Advisor chat is not available on this page\./);
    assert.equal(input.value, 'nobody home', 'the message stays in the composer');
  });

  it('the stream reads through GET /api/advisor/peek and sends through POST /api/advisor/send, the Advisor routes (#3470)', async () => {
    const { api, streams, calls } = mountAdvisorChatWorkspace({ advisorOpen: true, peekResult: { lines: ['x'] }, mutateResult: { ok: true } });
    api.startAdvisorChat();
    const o = streams[0].opts;
    assert.deepEqual(await o.peek(), { lines: ['x'] });
    assert.deepEqual(await o.send('hi'), { ok: true });
    assert.deepEqual(calls, [['GET', '/api/advisor/peek?lines=2000'], ['POST', '/api/advisor/send', { text: 'hi' }]]);
  });

  it('a failed peek or send carries the API error into the stream', async () => {
    const { api, streams } = mountAdvisorChatWorkspace({ advisorOpen: true });
    api.startAdvisorChat();
    const o = streams[0].opts;
    assert.deepEqual(await o.peek(), { error: 'boom' });
    assert.deepEqual(await o.send('hi'), { ok: false, error: 'boom' });
  });

  it('polling follows the panel: active() reads whether it is open, and starting again restarts the same stream', () => {
    const { api, streams } = mountAdvisorChatWorkspace({ advisorOpen: true });
    api.startAdvisorChat();
    assert.equal(streams[0].opts.active(), true);
    api.state.advisorOpen = false;
    assert.equal(streams[0].opts.active(), false);
    api.state.advisorOpen = true;
    api.startAdvisorChat();
    assert.equal(streams.length, 1, 'reopening reuses the stream');
    assert.equal(streams[0].started, 2);
  });

  it('draws each stream view under the fixed intro line', () => {
    const { doc, api, streams } = mountAdvisorChatWorkspace({ advisorOpen: true });
    api.addAdvisorChatWorkspace();
    api.startAdvisorChat();
    streams[0].opts.onUpdate({ turns: [{ role: 'assistant', text: 'native reply' }], pending: [] });
    const html = doc.getElementById('advisorChatStream').innerHTML;
    assert.match(html, /^<li class="v6-conversation-event is-assistant"><span class="v6-conversation-content">Admin Fleet — Advisor \(Morpheus\)/);
    assert.match(html, /native reply/);
  });
});

// ── Advisor (Morpheus) Discord policy card (#3445) ──

/** @returns {object} The published globals of public/bridge-settings-ui.js. */
function loadBridgeSettingsUiGlobal() {
  const sandbox = { console, setTimeout, clearTimeout };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(BRIDGE_SETTINGS_SRC, sandbox);
  return sandbox;
}

let G;
beforeEach(() => { G = loadBridgeSettingsUiGlobal(); });

/**
 * Mount the Advisor policy card against a fresh mini-dom.
 * @param {object} [extraDeps]
 * @returns {{doc: object, ui: object}}
 */
function mountedAdvisoryPolicy(extraDeps) {
  const { doc, ids } = makeDocument(['root']);
  withIdParsingInnerHTML(ids.root, doc);
  const ui = G.tcCreateAdvisoryPolicyUi(Object.assign({ doc, rootId: 'root', prefix: 'ap' }, extraDeps));
  return { doc, ui };
}

/** A complete `GET /api/bridge/operator/status` body, advisory surface ON. */
function statusBody(overrides) {
  return {
    advisoryLoopPaused: false,
    allowlist: Object.assign({
      advisoryChannelId: 'chan-1',
      advisoryAuthorIds: ['peer-a', 'peer-b'],
      advisoryEnabled: true,
      advisoryRequireMention: false,
      advisoryMaxConsecutiveTurns: 4,
      advisoryAuthorHourlyCap: 11,
      advisoryGlobalHourlyCap: 33,
      advisoryReplyCooldownSeconds: 0,
      advisoryMaxReplyLength: 1500,
      advisoryProtectedTopics: ['pack rules', 'charter templates']
    }, overrides || {})
  };
}

/** A `deps.api` stub that records calls and answers with `answer()`. */
function recordingApi(answer, lastError) {
  const calls = [];
  const api = Object.assign(async (url) => { calls.push(url); return answer(url); }, { lastError: lastError || null });
  return { api, calls };
}

/**
 * Fill every card control with a value the client checks accept, so only
 * the load gate itself can be what stops a save.
 * @param {object} doc
 * @returns {void}
 */
function fillValidForm(doc) {
  const set = (id, value) => { doc.getElementById('ap' + id).value = value; };
  set('AdvisoryChannelId', 'chan-1');
  set('AdvisoryAuthorIds', 'peer-a');
  for (const id of ['AdvisoryMaxTurns', 'AdvisoryAuthorHourlyCap', 'AdvisoryGlobalHourlyCap', 'AdvisoryReplyCooldown', 'AdvisoryMaxReplyLength']) set(id, '5');
  set('AdvisoryProtectedTopics', '');
}

/** Let every already-settled promise continuation run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The body the card sends for `statusBody()` untouched. */
const UNTOUCHED_BODY = {
  advisoryChannelId: 'chan-1',
  advisoryAuthorIds: ['peer-a', 'peer-b'],
  advisoryEnabled: true,
  advisoryRequireMention: false,
  advisoryMaxConsecutiveTurns: 4,
  advisoryAuthorHourlyCap: 11,
  advisoryGlobalHourlyCap: 33,
  advisoryReplyCooldownSeconds: 0,
  advisoryMaxReplyLength: 1500,
  advisoryProtectedTopics: ['pack rules', 'charter templates']
};

describe('Advisor (Morpheus) Discord policy card — read-before-write (#3473, Ruling A)', () => {
  it('builds a control for every backed field, including the five Slice-2 ones, with Save disabled in the markup', () => {
    const html = G.tcAdvisoryPolicyMarkup('ap');
    for (const id of ['AdvisoryChannelId', 'AdvisoryAuthorIds', 'AdvisoryRequireMention', 'AdvisoryMaxTurns',
      'AdvisoryAuthorHourlyCap', 'AdvisoryGlobalHourlyCap', 'AdvisoryReplyCooldown', 'AdvisoryMaxReplyLength',
      'AdvisoryProtectedTopics', 'AdvisoryEnabled', 'AdvisorySaveBtn', 'AdvisoryReloadBtn', 'AdvisoryLoopResetBtn']) {
      assert.match(html, new RegExp(`id="ap${id}"`), id);
    }
    assert.match(html, /id="apAdvisorySaveBtn" disabled/);
    assert.match(html, /id="apAdvisoryMaxReplyLength" min="1"/, 'the reply length floor is 1, unlike the caps');
    assert.doesNotMatch(html, /no backing\s+route yet/, 'Slice 1\'s "not backed yet" hint is gone now that the route backs them');
  });

  it('mount() reads GET /api/bridge/operator/status exactly once, never mutates, and paints every field', async () => {
    const posts = [];
    const { api, calls } = recordingApi(() => statusBody());
    const { doc, ui } = mountedAdvisoryPolicy({
      api, apiMutate: async (url, method, body) => { posts.push({ url, method, body }); return { allowlist: {} }; }
    });
    ui.mount();
    await tick();
    assert.deepEqual(calls, ['/api/bridge/operator/status']);
    assert.deepEqual(posts, [], 'mount/load must make zero mutating calls');
    const v = (id) => doc.getElementById('ap' + id);
    assert.equal(v('AdvisoryChannelId').value, 'chan-1');
    assert.equal(v('AdvisoryAuthorIds').value, 'peer-a\npeer-b');
    assert.equal(v('AdvisoryRequireMention').checked, false);
    assert.equal(v('AdvisoryMaxTurns').value, '4');
    assert.equal(v('AdvisoryAuthorHourlyCap').value, '11');
    assert.equal(v('AdvisoryGlobalHourlyCap').value, '33');
    assert.equal(v('AdvisoryReplyCooldown').value, '0', 'a stored 0 (no cooldown) paints as 0, not the default');
    assert.equal(v('AdvisoryMaxReplyLength').value, '1500');
    assert.equal(v('AdvisoryProtectedTopics').value, 'pack rules\ncharter templates');
    assert.equal(v('AdvisoryEnabled').checked, true);
    assert.equal(v('AdvisorySaveBtn').disabled, false);
    assert.equal(ui.loadState(), 'ok');
    assert.match(v('AdvisoryStatus').textContent, /Advisory surface on \(channel chan-1\)/);
  });

  it('a failed read leaves Save and every control disabled, names the error, and save() refuses to POST', async () => {
    const posts = [];
    const { api } = recordingApi(() => null, 'network down');
    const { doc, ui } = mountedAdvisoryPolicy({
      api, apiMutate: async (url, method, body) => { posts.push(body); return { allowlist: {} }; }
    });
    ui.mount();
    await tick();
    assert.equal(ui.loadState(), 'failed');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, true);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').disabled, true);
    assert.equal(doc.getElementById('apAdvisoryEnabled').disabled, true);
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /Could not read the current policy: network down/);
    fillValidForm(doc);
    assert.equal(await ui.save(), false, 'refused in code, not only by the disabled button');
    assert.deepEqual(posts, []);
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /Save is off/);
  });

  it('a read whose allowlist is null (bridge allowlist not pinned) is NOT a successful read: Save stays off', async () => {
    // gateway.allowlist() answers null until allow.author/space/channel are
    // set, even when advisory values are stored -- painting defaults and
    // saving them would overwrite those values unseen.
    const posts = [];
    const { api } = recordingApi(() => ({ allowlist: null, advisoryLoopPaused: false }));
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async (u, m, body) => { posts.push(body); return { allowlist: body }; } });
    ui.mount();
    await tick();
    assert.equal(ui.loadState(), 'failed');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, true);
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /cannot be read back until the bridge's own allowlist/);
    fillValidForm(doc);
    assert.equal(await ui.save(), false);
    assert.deepEqual(posts, []);
  });

  it('a write whose response carries a null allowlist leaves the card failed-closed, not painted with defaults', async () => {
    const { api } = recordingApi(() => statusBody());
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => ({ allowlist: null }) });
    ui.mount();
    await tick();
    assert.equal(await ui.save(), true, 'the write itself succeeded');
    assert.equal(ui.loadState(), 'failed');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, true);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '11', 'the form is not repainted with defaults');
  });

  // ── PRR-A B1 on #3523: a truthy but partial/malformed allowlist is not a read ──

  /** Malformed `allowlist` values, each with what makes it invalid. */
  const MALFORMED_ALLOWLISTS = [
    ['empty object', {}],
    ['an array', []],
    ['a string', 'allowlist'],
    ['partial: no advisoryMaxReplyLength', (() => { const a = statusBody().allowlist; delete a.advisoryMaxReplyLength; return a; })()],
    ['partial: no advisoryChannelId key', (() => { const a = statusBody().allowlist; delete a.advisoryChannelId; return a; })()],
    ['partial: no advisoryProtectedTopics', (() => { const a = statusBody().allowlist; delete a.advisoryProtectedTopics; return a; })()],
    ['wrong type: advisoryEnabled as a string', statusBody({ advisoryEnabled: 'true' }).allowlist],
    ['wrong type: advisoryRequireMention as a number', statusBody({ advisoryRequireMention: 1 }).allowlist],
    ['wrong type: a cap as a string', statusBody({ advisoryAuthorHourlyCap: '20' }).allowlist],
    ['wrong type: a non-integer cooldown', statusBody({ advisoryReplyCooldownSeconds: 2.5 }).allowlist],
    ['out of range: max reply length 0', statusBody({ advisoryMaxReplyLength: 0 }).allowlist],
    ['out of range: negative global cap', statusBody({ advisoryGlobalHourlyCap: -1 }).allowlist],
    ['malformed id: channel with a space', statusBody({ advisoryChannelId: 'chan 1' }).allowlist],
    ['malformed array: authors not an array', statusBody({ advisoryAuthorIds: 'peer-a' }).allowlist],
    ['malformed array: an author id that is not a string', statusBody({ advisoryAuthorIds: ['peer-a', 7] }).allowlist],
    ['malformed array: a topic with a comma', statusBody({ advisoryProtectedTopics: ['a, b'] }).allowlist],
    ['malformed array: an empty topic', statusBody({ advisoryProtectedTopics: ['  '] }).allowlist],
    ['malformed array: topics over 200 joined characters', statusBody({ advisoryProtectedTopics: ['x'.repeat(100), 'y'.repeat(100)] }).allowlist]
  ];

  it('tcAdvisoryAllowlistProblem accepts a complete valid allowlist (channel null included) and names every malformed case', () => {
    assert.equal(G.tcAdvisoryAllowlistProblem(statusBody().allowlist), null);
    assert.equal(G.tcAdvisoryAllowlistProblem(statusBody({ advisoryChannelId: null, advisoryAuthorIds: [], advisoryProtectedTopics: [] }).allowlist), null);
    assert.equal(G.tcAdvisoryAllowlistProblem(statusBody({ advisoryProtectedTopics: ['x'.repeat(100), 'y'.repeat(99)] }).allowlist), null,
      '200 joined characters is the inclusive ceiling');
    for (const [name, allowlist] of MALFORMED_ALLOWLISTS) {
      assert.equal(typeof G.tcAdvisoryAllowlistProblem(allowlist), 'string', name);
    }
    // An array is refused for being an array, even one carrying every valid
    // field -- not merely because a bare [] lacks the keys.
    assert.equal(G.tcAdvisoryAllowlistProblem(Object.assign([], statusBody().allowlist)), 'allowlist is not an object');
  });

  it('a GET whose allowlist is partial or malformed paints nothing, keeps Save and the form locked, and leaves Reload available', async () => {
    for (const [name, allowlist] of MALFORMED_ALLOWLISTS) {
      const posts = [];
      const { api } = recordingApi(() => ({ allowlist, advisoryLoopPaused: false }));
      const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async (u, m, body) => { posts.push(body); return { allowlist: body }; } });
      ui.mount();
      await tick();
      const byId = (id) => doc.getElementById('ap' + id);
      assert.equal(ui.loadState(), 'failed', name);
      assert.equal(byId('AdvisorySaveBtn').disabled, true, name);
      assert.equal(byId('AdvisoryAuthorHourlyCap').disabled, true, name);
      assert.equal(byId('AdvisoryReloadBtn').disabled, false, `${name}: Reload stays available`);
      // Nothing was painted from it -- no default, and no partially-valid field either.
      for (const id of ['AdvisoryAuthorHourlyCap', 'AdvisoryGlobalHourlyCap', 'AdvisoryReplyCooldown', 'AdvisoryMaxReplyLength',
        'AdvisoryMaxTurns', 'AdvisoryChannelId', 'AdvisoryAuthorIds', 'AdvisoryProtectedTopics']) {
        assert.equal(byId(id).value, undefined, `${name}: ${id} must not be painted`);
      }
      assert.match(byId('AdvisoryStatus').textContent, /did not carry a complete advisory policy/, name);
      fillValidForm(doc);
      assert.equal(await ui.save(), false, name);
      assert.deepEqual(posts, [], `${name}: no write`);
    }
  });

  it('a SUCCESSFUL save whose response allowlist is partial or malformed paints nothing, keeps the draft, and locks Save until Reload', async () => {
    for (const [name, allowlist] of MALFORMED_ALLOWLISTS) {
      const posts = [];
      let reads = 0;
      const { api } = recordingApi(() => { reads++; return statusBody(); });
      const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async (u, m, body) => { posts.push(body); return { allowlist }; } });
      ui.mount();
      await tick();
      const byId = (id) => doc.getElementById('ap' + id);
      byId('AdvisoryAuthorHourlyCap').value = '13';
      byId('AdvisoryAuthorHourlyCap').dispatch('input');
      assert.equal(await ui.save(), true, `${name}: the write itself succeeded`);
      assert.equal(posts.length, 1, name);
      assert.equal(ui.loadState(), 'failed', name);
      assert.equal(byId('AdvisoryAuthorHourlyCap').value, '13', `${name}: the draft is not repainted or defaulted`);
      assert.equal(byId('AdvisoryGlobalHourlyCap').value, '33', `${name}: untouched fields keep the last valid read`);
      assert.equal(byId('AdvisorySaveBtn').disabled, true, name);
      assert.equal(byId('AdvisoryReloadBtn').disabled, false, name);
      assert.match(byId('AdvisoryStatus').textContent, /did not carry a complete advisory policy/, name);
      assert.equal(await ui.save(), false, `${name}: no second write from an unconfirmed form`);
      assert.equal(posts.length, 1, name);
      // Reload recovers from a fresh valid read.
      byId('AdvisoryReloadBtn').dispatch('click');
      await tick();
      assert.equal(reads, 2, name);
      assert.equal(ui.loadState(), 'ok', name);
      assert.equal(byId('AdvisoryAuthorHourlyCap').value, '11', name);
      assert.equal(byId('AdvisorySaveBtn').disabled, false, name);
    }
  });

  it('a Reset Loop Pause response with a malformed allowlist paints nothing and locks Save', async () => {
    const { api } = recordingApi(() => statusBody());
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => ({ allowlist: {} }) });
    ui.mount();
    await tick();
    assert.equal(await ui.resetLoopPause(), true);
    assert.equal(ui.loadState(), 'failed');
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '11', 'the last valid read is not replaced by defaults');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, true);
    assert.equal(doc.getElementById('apAdvisoryReloadBtn').disabled, false);
  });

  it('Save is refused while the first read is still pending', async () => {
    const posts = [];
    let release;
    const api = Object.assign(() => new Promise((resolve) => { release = resolve; }), { lastError: null });
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async (u, m, b) => { posts.push(b); return { allowlist: {} }; } });
    ui.mount();
    assert.equal(ui.loadState(), 'pending');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, true);
    fillValidForm(doc);
    assert.equal(await ui.save(), false);
    assert.deepEqual(posts, []);
    release(statusBody());
    await tick();
    assert.equal(ui.loadState(), 'ok');
  });

  // ── Serialized operations (PRR-A B1/W1 on #3523): one read, save or reset at a time ──

  /** Every control the card locks while an operation is in flight. */
  const ALL_CONTROLS = ['AdvisoryChannelId', 'AdvisoryAuthorIds', 'AdvisoryRequireMention', 'AdvisoryMaxTurns',
    'AdvisoryAuthorHourlyCap', 'AdvisoryGlobalHourlyCap', 'AdvisoryReplyCooldown', 'AdvisoryMaxReplyLength',
    'AdvisoryProtectedTopics', 'AdvisoryEnabled', 'AdvisorySaveBtn', 'AdvisoryReloadBtn', 'AdvisoryLoopResetBtn'];

  it('a second read while one is in flight is refused with no request; the first then settles and unlocks', async () => {
    const pending = [];
    const api = Object.assign(() => new Promise((resolve) => pending.push(resolve)), { lastError: null });
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => ({ allowlist: {} }) });
    ui.mount();
    assert.equal(ui.busy(), 'load');
    assert.equal(await ui.load({ discardEdits: true }), false);
    assert.equal(pending.length, 1, 'no second read was issued');
    pending[0](statusBody({ advisoryAuthorHourlyCap: 9 }));
    await tick();
    assert.equal(ui.busy(), null);
    assert.equal(ui.loadState(), 'ok');
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '9');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, false);
  });

  it('no read and no reset can start while a save is in flight; the save response then applies', async () => {
    let reads = 0;
    const { api } = recordingApi(() => { reads++; return statusBody(); });
    const posts = [];
    let releaseSave;
    const { doc, ui } = mountedAdvisoryPolicy({
      api, apiMutate: (url, method, body) => { posts.push(url); return new Promise((resolve) => { releaseSave = resolve; }); }
    });
    ui.mount();
    await tick();
    doc.getElementById('apAdvisoryGlobalHourlyCap').value = '45';
    doc.getElementById('apAdvisoryGlobalHourlyCap').dispatch('input');
    const saving = ui.save();
    assert.equal(ui.busy(), 'save');
    assert.equal(await ui.load({ discardEdits: true }), false);
    assert.equal(await ui.resetLoopPause(), false);
    assert.equal(reads, 1, 'no read was issued mid-save');
    assert.deepEqual(posts, ['/api/bridge/operator/advisory-allowlist'], 'no reset was issued mid-save');
    releaseSave({ allowlist: statusBody({ advisoryGlobalHourlyCap: 45 }).allowlist });
    assert.equal(await saving, true);
    assert.equal(doc.getElementById('apAdvisoryGlobalHourlyCap').value, '45');
    assert.equal(ui.busy(), null);
    assert.equal(ui.loadState(), 'ok');
  });

  it('a refused save releases the lock with the draft intact, and Reload can then read', async () => {
    let cap = 11;
    let reads = 0;
    const { api } = recordingApi(() => { reads++; return statusBody({ advisoryAuthorHourlyCap: cap }); });
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => { api.lastError = 'refused'; return null; } });
    ui.mount();
    await tick();
    doc.getElementById('apAdvisoryAuthorHourlyCap').value = '13';
    doc.getElementById('apAdvisoryAuthorHourlyCap').dispatch('input');
    assert.equal(await ui.save(), false);
    assert.equal(ui.busy(), null);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '13');
    cap = 12;
    doc.getElementById('apAdvisoryReloadBtn').dispatch('click');
    await tick();
    assert.equal(reads, 2);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '12');
  });

  it('REGRESSION (PRR-A W1, PR #3523): a pending Reset locks every control and refuses save, a second reset and Reload; its response then applies', async () => {
    let reads = 0;
    const { api } = recordingApi(() => { reads++; return statusBody(); });
    const posts = [];
    let releaseReset;
    const { doc, ui } = mountedAdvisoryPolicy({
      api, apiMutate: (url) => { posts.push(url); return new Promise((resolve) => { releaseReset = resolve; }); }
    });
    ui.mount();
    await tick();
    const byId = (id) => doc.getElementById('ap' + id);
    const resetting = ui.resetLoopPause();
    assert.equal(ui.busy(), 'reset');
    for (const id of ALL_CONTROLS) assert.equal(byId(id).disabled, true, `${id} must be disabled while a reset is pending`);
    assert.equal(doc.getElementById('root').getAttribute('aria-busy'), 'true');
    fillValidForm(doc);
    assert.equal(await ui.save(), false, 'save refused mid-reset');
    // Refused before it even reads the form: an invalid draft must not
    // replace the status line while the reset is still pending.
    const statusMidReset = byId('AdvisoryStatus').textContent;
    byId('AdvisoryAuthorHourlyCap').value = 'x';
    assert.equal(await ui.save(), false);
    assert.equal(byId('AdvisoryStatus').textContent, statusMidReset, 'no validation message mid-reset');
    fillValidForm(doc);
    assert.equal(await ui.resetLoopPause(), false, 'duplicate reset refused');
    assert.equal(await ui.load({ discardEdits: true }), false, 'reload refused mid-reset');
    assert.deepEqual(posts, ['/api/bridge/operator/advisory-loop-reset'], 'exactly one request');
    assert.equal(reads, 1);
    releaseReset(statusBody({ advisoryAuthorHourlyCap: 5 }));
    assert.equal(await resetting, true);
    for (const id of ALL_CONTROLS) assert.equal(byId(id).disabled, false, `${id} usable after the reset`);
    assert.equal(doc.getElementById('root').getAttribute('aria-busy'), 'false');
    assert.equal(byId('AdvisoryAuthorHourlyCap').value, '5');
    assert.match(byId('AdvisoryStatus').textContent, /loop pause reset\.$/);
  });

  it('REGRESSION (PRR-A W1): reset M1 in flight, then save M2 -- M2 cannot start until M1 is done, so a delayed M1 can never land over M2', async () => {
    const { api } = recordingApi(() => statusBody());
    const posts = [];
    const releases = [];
    const { doc, ui } = mountedAdvisoryPolicy({
      api, apiMutate: (url, method, body) => { posts.push(url); return new Promise((resolve) => releases.push(resolve)); }
    });
    ui.mount();
    await tick();
    const byId = (id) => doc.getElementById('ap' + id);
    const m1 = ui.resetLoopPause();
    assert.equal(await ui.save(), false, 'M2 refused while M1 is in flight');
    assert.equal(posts.length, 1);
    // M1 completes (its pre-save allowlist), then M2 is made and completes.
    releases[0](statusBody({ advisoryGlobalHourlyCap: 1 }));
    assert.equal(await m1, true);
    byId('AdvisoryGlobalHourlyCap').value = '45';
    byId('AdvisoryGlobalHourlyCap').dispatch('input');
    const m2 = ui.save();
    assert.equal(posts.length, 2);
    releases[1]({ allowlist: statusBody({ advisoryGlobalHourlyCap: 45 }).allowlist });
    assert.equal(await m2, true);
    await tick();
    assert.equal(byId('AdvisoryGlobalHourlyCap').value, '45', 'M2 is the final state');
    assert.equal(byId('AdvisorySaveBtn').disabled, false);
  });

  // ── The operation gate itself (PRR-A B1 on #3523: no token-only mutator) ──

  it('tcAdvisoryOperationGate: one slot, refused while held, released only by its own token and only once', () => {
    const gate = G.tcAdvisoryOperationGate();
    assert.deepEqual(Object.keys(gate).sort(), ['begin', 'busy', 'finish'], 'no other way to move the slot or the token');
    assert.equal(gate.busy(), null);
    const t1 = gate.begin('save');
    assert.ok(t1 > 0);
    assert.equal(gate.busy(), 'save');
    assert.equal(gate.begin('reset'), 0, 'refused while held');
    assert.equal(gate.busy(), 'save', 'a refused begin changes nothing');
    assert.equal(gate.finish(t1 + 1), false, 'a token that does not own the slot cannot release it');
    assert.equal(gate.finish(0), false);
    assert.equal(gate.busy(), 'save');
    assert.equal(gate.finish(t1), true);
    assert.equal(gate.busy(), null);
    assert.equal(gate.finish(t1), false, 'released exactly once');
    const t2 = gate.begin('load');
    assert.ok(t2 > t1, 'every operation gets a newer token');
    assert.equal(gate.finish(t1), false, 'an older token cannot release a newer operation');
    assert.equal(gate.busy(), 'load');
    assert.equal(gate.finish(t2), true);
    assert.equal(gate.busy(), null);
  });

  it('the controller exposes no token or slot mutator: its public surface is exactly mount/load/save/resetLoopPause/loadState/busy', () => {
    const { ui } = mountedAdvisoryPolicy({ api: Object.assign(async () => statusBody(), { lastError: null }), apiMutate: async () => null });
    assert.deepEqual(Object.keys(ui).sort(), ['busy', 'load', 'loadState', 'mount', 'resetLoopPause', 'save']);
  });

  it('no public controller method can strand the card busy: every read, save and reset settles and unlocks on success, malformed, failure and throw', async () => {
    const outcomes = {
      success: () => Promise.resolve(statusBody()),
      malformed: () => Promise.resolve({ allowlist: {} }),
      failure: () => Promise.resolve(null),
      throw: () => Promise.reject(new Error('boom'))
    };
    for (const [name, outcome] of Object.entries(outcomes)) {
      for (const op of ['reload', 'save', 'reset']) {
        const label = `${op}/${name}`;
        let release = null;
        let requests = 0;
        // The operation under test is held until released, so the
        // mid-flight calls below really do happen mid-flight.
        const held = () => { requests++; return new Promise((resolve, reject) => { release = () => outcome().then(resolve, reject); }); };
        let reads = 0;
        const api = Object.assign(() => (++reads === 1 ? Promise.resolve(statusBody()) : held()), { lastError: null });
        const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: held });
        ui.mount();
        await tick();
        let pending;
        if (op === 'reload') pending = ui.load({ discardEdits: true });
        if (op === 'save') pending = ui.save();
        if (op === 'reset') pending = ui.resetLoopPause();
        assert.notEqual(ui.busy(), null, `${label}: in flight`);
        // Every public method, called while it is in flight: refused or inert.
        const refused = [ui.load({ discardEdits: true }), ui.save(), ui.resetLoopPause()];
        ui.loadState();
        ui.busy();
        ui.mount();
        assert.deepEqual(await Promise.all(refused), [false, false, false], `${label}: no concurrent start`);
        assert.equal(requests, 1, `${label}: exactly one request`);
        release();
        await pending;
        await tick();
        assert.equal(ui.busy(), null, `${label}: settled and unlocked`);
        assert.equal(doc.getElementById('root').getAttribute('aria-busy'), 'false', label);
        assert.equal(doc.getElementById('apAdvisoryReloadBtn').disabled, false, `${label}: Reload available`);
        assert.equal(doc.getElementById('apAdvisoryLoopResetBtn').disabled, false, `${label}: Reset available`);
        assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, ui.loadState() !== 'ok', `${label}: Save follows loadState`);
      }
    }
  });

  it('a failed reset releases the lock and keeps unsaved edits and Save', async () => {
    const { api } = recordingApi(() => statusBody());
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => { api.lastError = 'reset refused'; return null; } });
    ui.mount();
    await tick();
    doc.getElementById('apAdvisoryAuthorHourlyCap').value = '8';
    doc.getElementById('apAdvisoryAuthorHourlyCap').dispatch('input');
    assert.equal(await ui.resetLoopPause(), false);
    assert.equal(ui.busy(), null);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '8');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, false);
    assert.equal(doc.getElementById('apAdvisoryStatus').textContent, 'reset refused');
  });

  it('a request helper that throws still releases the lock (read, save and reset)', async () => {
    const throwingApi = Object.assign(async () => { throw new Error('socket hang up'); }, { lastError: null });
    let card = mountedAdvisoryPolicy({ api: throwingApi, apiMutate: async () => ({}) });
    card.ui.mount();
    await tick();
    assert.equal(card.ui.busy(), null);
    assert.equal(card.ui.loadState(), 'failed');
    assert.match(card.doc.getElementById('apAdvisoryStatus').textContent, /socket hang up/);
    assert.equal(card.doc.getElementById('apAdvisoryReloadBtn').disabled, false);

    const { api } = recordingApi(() => statusBody());
    card = mountedAdvisoryPolicy({ api, apiMutate: async () => { throw new Error('network gone'); } });
    card.ui.mount();
    await tick();
    assert.equal(await card.ui.save(), false);
    assert.equal(card.ui.busy(), null);
    assert.match(card.doc.getElementById('apAdvisoryStatus').textContent, /network gone/);
    assert.equal(card.doc.getElementById('apAdvisorySaveBtn').disabled, false);
    assert.equal(await card.ui.resetLoopPause(), false);
    assert.equal(card.ui.busy(), null);
  });

  it('REGRESSION (PRR-B B1, PR #3523): a pending save disables EVERY control, issues no second save, and restores editability with the attempted values on failure', async () => {
    const ALL = ['AdvisoryChannelId', 'AdvisoryAuthorIds', 'AdvisoryRequireMention', 'AdvisoryMaxTurns',
      'AdvisoryAuthorHourlyCap', 'AdvisoryGlobalHourlyCap', 'AdvisoryReplyCooldown', 'AdvisoryMaxReplyLength',
      'AdvisoryProtectedTopics', 'AdvisoryEnabled', 'AdvisorySaveBtn', 'AdvisoryReloadBtn', 'AdvisoryLoopResetBtn'];
    const { api } = recordingApi(() => statusBody());
    const posts = [];
    let releaseSave;
    const { doc, ui } = mountedAdvisoryPolicy({
      api, apiMutate: (url, method, body) => { posts.push(body); return new Promise((resolve) => { releaseSave = resolve; }); }
    });
    ui.mount();
    await tick();
    const byId = (id) => doc.getElementById('ap' + id);
    const root = doc.getElementById('root');
    byId('AdvisoryAuthorHourlyCap').value = '13';
    byId('AdvisoryAuthorHourlyCap').dispatch('input');

    // 1. Pending: every control disabled, the root busy, and no second save.
    const first = ui.save();
    for (const id of ALL) assert.equal(byId(id).disabled, true, `${id} must be disabled while a save is pending`);
    assert.equal(root.getAttribute('aria-busy'), 'true');
    assert.equal(await ui.save(), false, 'a second save while one is pending is refused');
    byId('AdvisorySaveBtn').dispatch('click');
    await tick();
    assert.equal(posts.length, 1, 'exactly one POST was issued');

    // 2. Failure: editable again, nothing repainted, the attempted value kept.
    api.lastError = 'network down';
    releaseSave(null);
    assert.equal(await first, false);
    for (const id of ALL) assert.equal(byId(id).disabled, false, `${id} must be usable again after a failed save`);
    assert.equal(root.getAttribute('aria-busy'), 'false');
    assert.equal(byId('AdvisoryAuthorHourlyCap').value, '13', 'the attempted value survives for a retry');
    assert.equal(byId('AdvisoryStatus').textContent, 'network down');

    // 3. Retry succeeds: controls stay locked until the response is applied,
    // then the authoritative response is painted and the form unlocks.
    const retry = ui.save();
    assert.equal(posts.length, 2);
    assert.equal(byId('AdvisoryAuthorHourlyCap').disabled, true);
    releaseSave({ allowlist: Object.assign({}, statusBody().allowlist, { advisoryAuthorHourlyCap: 13 }) });
    assert.equal(await retry, true);
    for (const id of ALL) assert.equal(byId(id).disabled, false, `${id} must be usable after a successful save`);
    assert.equal(byId('AdvisoryAuthorHourlyCap').value, '13');
    assert.equal(root.getAttribute('aria-busy'), 'false');
  });

  it('a successful save whose response carries no allowlist stays locked rather than re-enabling the form', async () => {
    const { api } = recordingApi(() => statusBody());
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => ({ allowlist: null }) });
    ui.mount();
    await tick();
    assert.equal(await ui.save(), true);
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, true);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').disabled, true);
    assert.equal(doc.getElementById('apAdvisoryReloadBtn').disabled, false, 'Reload stays available to recover');
  });

  it('an automatic read never paints over edits made while it was in flight', async () => {
    let release;
    let n = 0;
    const api = Object.assign(() => {
      n++;
      return n === 1 ? Promise.resolve(statusBody()) : new Promise((resolve) => { release = resolve; });
    }, { lastError: null });
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => ({ allowlist: {} }) });
    ui.mount();
    await tick();
    // A second, automatic (non-discarding) read starts from a clean form...
    const reading = ui.load();
    // ...and the operator edits before it resolves.
    doc.getElementById('apAdvisoryReplyCooldown').value = '30';
    doc.getElementById('apAdvisoryReplyCooldown').dispatch('input');
    release(statusBody({ advisoryReplyCooldownSeconds: 9 }));
    assert.equal(await reading, false);
    assert.equal(doc.getElementById('apAdvisoryReplyCooldown').value, '30');
    assert.equal(ui.loadState(), 'ok', 'the form still holds the earlier successful read plus the edit');
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /Kept your unsaved edits/);
    // And with unsaved edits, an automatic read does not even start.
    const before = n;
    assert.equal(await ui.load(), false);
    assert.equal(n, before);
  });

  it('save() sends every field, preserving the loaded advisoryEnabled explicitly (on AND off)', async () => {
    for (const enabled of [true, false]) {
      const posts = [];
      const { api } = recordingApi(() => statusBody({ advisoryEnabled: enabled }));
      const { doc, ui } = mountedAdvisoryPolicy({
        api, apiMutate: async (url, method, body) => { posts.push({ url, method, body }); return { allowlist: body }; }
      });
      ui.mount();
      await tick();
      doc.getElementById('apAdvisorySaveBtn').dispatch('click');
      await tick();
      assert.equal(posts.length, 1);
      assert.equal(posts[0].url, '/api/bridge/operator/advisory-allowlist');
      assert.equal(posts[0].method, 'POST');
      assert.deepEqual(JSON.parse(JSON.stringify(posts[0].body)), Object.assign({}, UNTOUCHED_BODY, { advisoryEnabled: enabled }));
      assert.match(doc.getElementById('apAdvisoryStatus').textContent, /saved\.$/);
    }
  });

  it('save() reads edits from the form, splitting author ids on newlines AND commas and topics on newlines', async () => {
    const posts = [];
    const { api } = recordingApi(() => statusBody());
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async (u, m, body) => { posts.push(body); return { allowlist: body }; } });
    ui.mount();
    await tick();
    const set = (id, value) => { doc.getElementById('ap' + id).value = value; };
    set('AdvisoryChannelId', ' chan-9 ');
    set('AdvisoryAuthorIds', 'peer-a\npeer-b, peer-c\n');
    set('AdvisoryAuthorHourlyCap', '0');
    set('AdvisoryGlobalHourlyCap', ' 120 ');
    set('AdvisoryReplyCooldown', '15');
    set('AdvisoryMaxReplyLength', '1');
    set('AdvisoryProtectedTopics', '  enforcement mechanics \n\nprompt packs\n');
    doc.getElementById('apAdvisoryEnabled').checked = false;
    assert.equal(await ui.save(), true);
    assert.deepEqual(JSON.parse(JSON.stringify(posts[0])), Object.assign({}, UNTOUCHED_BODY, {
      advisoryChannelId: 'chan-9',
      advisoryAuthorIds: ['peer-a', 'peer-b', 'peer-c'],
      advisoryEnabled: false,
      advisoryAuthorHourlyCap: 0,
      advisoryGlobalHourlyCap: 120,
      advisoryReplyCooldownSeconds: 15,
      advisoryMaxReplyLength: 1,
      advisoryProtectedTopics: ['enforcement mechanics', 'prompt packs']
    }));
  });

  it('client-side checks mirror the route and stop the POST', async () => {
    const cases = [
      ['AdvisoryAuthorHourlyCap', '-1', /Per-author hourly reply cap must be a whole number of at least 0/],
      ['AdvisoryGlobalHourlyCap', '2.5', /Global hourly reply cap must be a whole number/],
      ['AdvisoryReplyCooldown', '', /Reply cooldown \(seconds\) must be a whole number/],
      ['AdvisoryMaxReplyLength', '0', /Max reply length \(characters\) must be a whole number of at least 1/],
      ['AdvisoryMaxTurns', 'abc', /Consecutive AI-to-AI turn cap must be a whole number/],
      ['AdvisoryProtectedTopics', 'a, b', /may not contain a comma/],
      ['AdvisoryProtectedTopics', ['x'.repeat(100), 'y'.repeat(100)].join('\n'), /at most 200 characters/]
    ];
    for (const [id, value, message] of cases) {
      const posts = [];
      const { api } = recordingApi(() => statusBody());
      const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async (u, m, body) => { posts.push(body); return { allowlist: body }; } });
      ui.mount();
      await tick();
      doc.getElementById('ap' + id).value = value;
      assert.equal(await ui.save(), false, `${id}=${JSON.stringify(value)}`);
      assert.deepEqual(posts, [], `${id}=${JSON.stringify(value)} must not POST`);
      assert.match(doc.getElementById('apAdvisoryStatus').textContent, message);
    }
  });

  it('tcAdvisoryPolicyBody: exactly 200 joined topic characters is accepted (the route\'s own ceiling is inclusive)', () => {
    const numbers = { advisoryMaxConsecutiveTurns: '6', advisoryAuthorHourlyCap: '20', advisoryGlobalHourlyCap: '60',
      advisoryReplyCooldownSeconds: '5', advisoryMaxReplyLength: '2000' };
    const ok = G.tcAdvisoryPolicyBody({ numbers, protectedTopics: ['x'.repeat(100), 'y'.repeat(99)].join('\n') });
    assert.ok(ok.body, JSON.stringify(ok));
    assert.equal(ok.body.advisoryProtectedTopics.join(',').length, 200);
    const over = G.tcAdvisoryPolicyBody({ numbers, protectedTopics: ['x'.repeat(100), 'y'.repeat(100)].join('\n') });
    assert.match(over.error, /at most 200/);
  });

  it("a server refusal surfaces the route's own 400 message", async () => {
    const { api } = recordingApi(() => statusBody());
    const { doc, ui } = mountedAdvisoryPolicy({
      api,
      apiMutate: async () => { api.lastError = 'advisoryEnabled needs a pinned advisoryChannelId and at least one advisoryAuthorId.'; return null; }
    });
    ui.mount();
    await tick();
    assert.equal(await ui.save(), false);
    assert.equal(doc.getElementById('apAdvisoryStatus').textContent,
      'advisoryEnabled needs a pinned advisoryChannelId and at least one advisoryAuthorId.');
    assert.equal(doc.getElementById('apAdvisorySaveBtn').disabled, false, 'a refused save leaves the form usable for a correction');
  });

  it('Reset Loop Pause POSTs an empty body, needs no successful read, and repaints only without unsaved edits', async () => {
    const posts = [];
    const { api } = recordingApi(() => null, 'network down');
    const { doc, ui } = mountedAdvisoryPolicy({
      api,
      apiMutate: async (url, method, body) => { posts.push({ url, method, body }); return statusBody({ advisoryAuthorHourlyCap: 5 }); }
    });
    ui.mount();
    await tick();
    assert.equal(ui.loadState(), 'failed');
    doc.getElementById('apAdvisoryLoopResetBtn').dispatch('click');
    await tick();
    assert.deepEqual(JSON.parse(JSON.stringify(posts)), [{ url: '/api/bridge/operator/advisory-loop-reset', method: 'POST', body: {} }]);
    assert.equal(ui.loadState(), 'ok', 'the reset response is a complete, fresh read');
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '5');
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /loop pause reset\.$/);

    doc.getElementById('apAdvisoryAuthorHourlyCap').value = '8';
    doc.getElementById('apAdvisoryAuthorHourlyCap').dispatch('input');
    assert.equal(await ui.resetLoopPause(), true);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '8', 'unsaved edits survive a reset');
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /Your unsaved edits were kept/);
  });

  it('Reload discards unsaved edits and repaints from a fresh read', async () => {
    let cap = 11;
    const { api, calls } = recordingApi(() => statusBody({ advisoryAuthorHourlyCap: cap }));
    const { doc, ui } = mountedAdvisoryPolicy({ api, apiMutate: async () => ({ allowlist: {} }) });
    ui.mount();
    await tick();
    doc.getElementById('apAdvisoryAuthorHourlyCap').value = '99';
    doc.getElementById('apAdvisoryAuthorHourlyCap').dispatch('input');
    cap = 12;
    doc.getElementById('apAdvisoryReloadBtn').dispatch('click');
    await tick();
    assert.equal(calls.length, 2);
    assert.equal(doc.getElementById('apAdvisoryAuthorHourlyCap').value, '12');
  });
});

// ── Route-level characterization: the real hazard the card above avoids ──
//
// `lib/bridge-api.js`/`lib/bridge-gateway.js`/`lib/bridge-store.js` are C's
// exclusive files (v683-W1-C, held) -- read-only here, never edited. This
// drives the REAL `operatorAdvisoryAllowlist` route handler directly
// (`bridgeApi.routeFor(...).handler`, bypassing the server's auth/rate-limit
// layer, which this characterization has no need of) against a throwaway
// sqlite store, the same minimal harness test/bridge-gateway.test.js already
// uses for lighter route tests. PRR-B's finding on #3445's first PR head
// (0eb9aa6e5): this WRITE route is not safe to call as a read -- an omitted
// `advisoryEnabled` turns the surface off. The card reads from
// `GET /api/bridge/operator/status` instead (#3473, Ruling A; that route
// returns `gateway.allowlist()` verbatim) and calls this one only on an
// explicit Save, with every field present.
describe('operatorAdvisoryAllowlist — real route-level characterization (#3445 PRR-B)', () => {
  let store;
  let bridgeStore;
  let bridgeApi;
  let entry;
  let tmpDir;

  beforeEach(() => {
    delete require.cache[require.resolve('../lib/store')];
    delete require.cache[require.resolve('../lib/bridge-store')];
    delete require.cache[require.resolve('../lib/bridge-gateway')];
    delete require.cache[require.resolve('../lib/bridge-api')];
    store = require('../lib/store');
    bridgeStore = require('../lib/bridge-store');
    bridgeApi = require('../lib/bridge-api');
    entry = bridgeApi.routeFor('POST', '/api/bridge/operator/advisory-allowlist');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-adv-char-'));
    store._setBasePath(tmpDir);
    store.init();
    bridgeStore.settings.set('enabled', 'true');
    bridgeStore.settings.set('allow.author', 'author1');
    bridgeStore.settings.set('allow.space', 'space1');
    bridgeStore.settings.set('allow.channel', 'chan1');
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('REGRESSION: an omitted-body call defaults advisoryEnabled to false and PERSISTS it, even when currently enabled -- this is exactly why the card never "loads" this way', () => {
    const on = entry.handler(
      { body: { advisoryChannelId: 'advisory-chan-x', advisoryAuthorIds: ['peer-x'], advisoryEnabled: true, advisoryRequireMention: false } },
      { user: 'test-op' }
    );
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.allowlist.advisoryEnabled, true);

    const omitted = entry.handler({ body: {} }, { user: 'test-op' });
    assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
    assert.equal(omitted.body.allowlist.advisoryEnabled, false, 'the real hazard: an empty body silently turns it off');
    // Every OTHER field really does fall back to its stored value -- only
    // advisoryEnabled is special-cased. Confirms the card's save() must
    // always send it explicitly; nothing less, specific to this one field,
    // would be safe.
    assert.equal(omitted.body.allowlist.advisoryChannelId, 'advisory-chan-x');
    assert.deepEqual(omitted.body.allowlist.advisoryAuthorIds, ['peer-x']);
    assert.equal(omitted.body.allowlist.advisoryRequireMention, false);
  });

  it('a full body with advisoryEnabled explicitly true preserves the enabled state across a repeated call -- what the card\'s real save() always sends', () => {
    entry.handler(
      { body: { advisoryChannelId: 'advisory-chan-y', advisoryAuthorIds: ['peer-y'], advisoryEnabled: true, advisoryRequireMention: true } },
      { user: 'test-op' }
    );
    const again = entry.handler(
      { body: { advisoryChannelId: 'advisory-chan-y', advisoryAuthorIds: ['peer-y'], advisoryEnabled: true, advisoryRequireMention: true, advisoryMaxConsecutiveTurns: 6 } },
      { user: 'test-op' }
    );
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.allowlist.advisoryEnabled, true, 'a save() that always names advisoryEnabled never hits the omitted-field default');
  });
  // ── #3473: the Slice-2 fields, through the same real handlers ──

  it('the card\'s own body (tcAdvisoryPolicyBody) round-trips every Slice-2 field through the real write and read routes', () => {
    const built = G.tcAdvisoryPolicyBody({
      channelId: 'advisory-chan-z', authorIds: 'peer-z', enabled: true, requireMention: true,
      protectedTopics: 'pack rules\nenforcement mechanics',
      numbers: { advisoryMaxConsecutiveTurns: '3', advisoryAuthorHourlyCap: '0', advisoryGlobalHourlyCap: '90',
        advisoryReplyCooldownSeconds: '12', advisoryMaxReplyLength: '700' }
    });
    assert.ok(built.body, JSON.stringify(built));
    // Through JSON, as the real apiMutate sends it (the body was built in the vm realm).
    const saved = entry.handler({ body: JSON.parse(JSON.stringify(built.body)) }, { user: 'test-op' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    // `GET operator/status` returns `gateway.allowlist()` verbatim as its
    // `allowlist`; read through that same function (the full status handler
    // also reaches bridge-reach, whose store module this harness does not reset).
    const a = require('../lib/bridge-gateway').allowlist();
    assert.equal(a.advisoryEnabled, true);
    assert.equal(a.advisoryMaxConsecutiveTurns, 3);
    assert.equal(a.advisoryAuthorHourlyCap, 0);
    assert.equal(a.advisoryGlobalHourlyCap, 90);
    assert.equal(a.advisoryReplyCooldownSeconds, 12);
    assert.equal(a.advisoryMaxReplyLength, 700);
    assert.deepEqual(a.advisoryProtectedTopics, ['pack rules', 'enforcement mechanics']);
  });

  it('a body that omits the Slice-2 fields (the Advisor control bar\'s) keeps their stored values', () => {
    entry.handler({ body: { advisoryChannelId: 'advisory-chan-w', advisoryAuthorIds: ['peer-w'], advisoryEnabled: true,
      advisoryAuthorHourlyCap: 2, advisoryGlobalHourlyCap: 3, advisoryReplyCooldownSeconds: 4, advisoryMaxReplyLength: 5,
      advisoryProtectedTopics: ['kept'] } }, { user: 'test-op' });
    const again = entry.handler({ body: { advisoryChannelId: 'advisory-chan-w', advisoryAuthorIds: ['peer-w'], advisoryEnabled: true,
      advisoryRequireMention: true, advisoryMaxConsecutiveTurns: 6 } }, { user: 'test-op' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    const a = again.body.allowlist;
    assert.deepEqual([a.advisoryAuthorHourlyCap, a.advisoryGlobalHourlyCap, a.advisoryReplyCooldownSeconds, a.advisoryMaxReplyLength],
      [2, 3, 4, 5]);
    assert.deepEqual(a.advisoryProtectedTopics, ['kept']);
  });

  it('the route refuses exactly what the card\'s client checks refuse (comma topic, >200 joined, reply length 0)', () => {
    const base = { advisoryChannelId: 'advisory-chan-v', advisoryAuthorIds: ['peer-v'], advisoryEnabled: false };
    for (const extra of [
      { advisoryProtectedTopics: ['a, b'] },
      { advisoryProtectedTopics: ['x'.repeat(100), 'y'.repeat(100)] },
      { advisoryMaxReplyLength: 0 },
      { advisoryAuthorHourlyCap: -1 }
    ]) {
      const res = entry.handler({ body: Object.assign({}, base, extra) }, { user: 'test-op' });
      assert.equal(res.status, 400, JSON.stringify(extra));
      const client = G.tcAdvisoryPolicyBody({
        protectedTopics: (extra.advisoryProtectedTopics || []).join('\n'),
        numbers: { advisoryMaxConsecutiveTurns: '6', advisoryAuthorHourlyCap: String(extra.advisoryAuthorHourlyCap ?? 20),
          advisoryGlobalHourlyCap: '60', advisoryReplyCooldownSeconds: '5', advisoryMaxReplyLength: String(extra.advisoryMaxReplyLength ?? 2000) }
      });
      assert.ok(client.error, `client must refuse ${JSON.stringify(extra)} too`);
    }
    const edge = entry.handler({ body: Object.assign({}, base, { advisoryProtectedTopics: ['x'.repeat(100), 'y'.repeat(99)] }) }, { user: 'test-op' });
    assert.equal(edge.status, 200, '200 joined characters is the inclusive ceiling, matching the client');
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
    // #3518: `_renderModelEffortPicker`/`_renderEffortSelect` now close over
    // a module-level generation map and two helper functions -- free
    // FUNCTION/variable references this lift must supply too, the same
    // discipline this describe block's own comment already names above.
    liftDeclaration(UI_SRC, 'const modelEffortRenderGeneration'),
    liftDeclaration(UI_SRC, 'function _claimModelEffortGeneration('),
    liftDeclaration(UI_SRC, 'function _modelEffortStillCurrent('),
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

describe('Admin Fleet utility seats open from the pills, not the project lists (#3545)', () => {
  const { loadV6Shell, plain } = require('./helpers/v6-shell');
  const SHELL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
  const ADMIN_FLEET_SEAT_TAG = /ADMIN_SEAT_TAG = '([^']+)'/.exec(SHELL_SRC)[1];

  it('the tag the page filters on is the one the server writes on a seat', () => {
    const lib = path.join(__dirname, '..', 'lib');
    assert.ok(fs.readdirSync(lib).some((f) => f.endsWith('.js') && fs.readFileSync(path.join(lib, f), 'utf8').includes(`'${ADMIN_FLEET_SEAT_TAG}'`)));
  });

  it('decides by the tag alone: an untagged Admin-* project stays, a tagged seat of any name goes, bad rows are tolerated', () => {
    const G = loadV6Shell();
    const rows = [{ name: 'Admin-Notes', tags: [] }, { name: 'Admin-Old' }, { name: 'Renamed', tags: ['x', ADMIN_FLEET_SEAT_TAG] }];
    assert.deepEqual(plain(G.tcListableProjects(rows)).map((p) => p.name), ['Admin-Notes', 'Admin-Old']);
    assert.deepEqual(plain(G.tcListableProjects(null)), []);
  });
});

describe('the docked chat header hides by one rule (#3843)', () => {
  const V6_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

  it('makes [hidden] on the docked header take its buttons away but keep its room, at every width (#3843, #3834)', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // Every rule whose subject is the chat header itself, media queries included.
    const rules = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
      .flatMap((m) => m[1].split(',').map((sel) => ({ sel: sel.trim(), body: m[2] })))
      .filter((r) => /\.v6-chat-header(?:\[hidden\]|\.[\w-]+)*$/.test(r.sel));
    const hiddenRules = rules.filter((r) => r.sel.includes('[hidden]'));
    assert.deepEqual(hiddenRules.map((r) => [r.sel, r.body.trim()]), [['.dash-bar .v6-chat-header[hidden]', 'visibility: hidden;']],
      'one rule, and it neither collapses the header (display) nor resizes it');
    assert.ok(rules.some((r) => r.sel === 'body.v6-shell-active .dash-bar > .v6-chat-header'), 'the narrow-screen rules are among those read');
    for (const r of rules.filter((x) => !x.sel.includes('[hidden]'))) {
      assert.doesNotMatch(r.body, /(?:^|[;\s])visibility\s*:|display\s*:\s*none/, `${r.sel} does not undo or collapse it`);
    }
    // `visibility` is inherited, so one control inside setting it back would show and take clicks and Tab again.
    assert.doesNotMatch(css, /visibility\s*:\s*visible/);
  });

  it('every place that sets the docked header\'s visibility asks the one rule', () => {
    const callers = [
      [V6_SRC, 'function syncDockedHeader()', /header\.hidden = dockedChatHeaderHidden\(doc\);/],
      [V6_SRC, 'function dockChatHeader(doc, active)', /drawn\.hidden = dockedChatHeaderHidden\(doc\);/],
      [UI_SRC, 'function syncV6DockedChatHeader()', /docked\.hidden = tcV6DockedChatHeaderHidden\(document\);/]
    ];
    for (const [src, decl, call] of callers) {
      const body = liftDeclaration(src, decl);
      assert.match(body, call, decl);
      assert.equal(body.match(/\.hidden = /g).length, 1, `${decl} sets it once`);
    }
    assert.match(V6_SRC, /global\.tcV6DockedChatHeaderHidden = dockedChatHeaderHidden;/, 'ui.js reaches the same function');
  });
});

describe('Edit Session takes focus, so the first Escape closes it (#3834)', () => {
  const API_HELPER = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');

  it('opening moves focus into the dialog; Escape then closes it and returns focus, to a redrawn opener too', () => {
    const start = UI_SRC.indexOf("const dialogEl = typeof modal.querySelector === 'function'");
    const open = UI_SRC.slice(start, UI_SRC.indexOf('\n}\n', start));
    const doc = { activeElement: null };
    const el = (id) => ({ id, isConnected: true, focus() { doc.activeElement = this; }, setAttribute(k, v) { this[k] = v; } });
    const opener = el('v6ChatSettings');
    const redrawn = el('v6ChatSettings');
    const dialog = Object.assign(el(''), { contains: (n) => n === dialog });
    const classes = new Set();
    let ctx = null;
    const modal = {
      id: 'settingsModal', classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      matches: () => false, querySelector: () => dialog, click() { vm.runInContext('closeSettings()', ctx); }
    };
    doc.getElementById = (id) => (id === 'settingsModal' ? modal : id === 'v6ChatSettings' ? redrawn : { classList: { add() {} } });
    doc.querySelectorAll = () => (classes.has('open') ? [modal] : []);
    ctx = vm.createContext({ document: doc, modal, settingsTarget: 'x' });
    ctx.global = ctx;
    vm.runInContext(`${liftDeclaration(UI_SRC, 'function closeSettings()')}
      ${liftDeclaration(API_HELPER, 'function _tcModalBackdropKeydown(e)')}
      function open() { ${open} }`, ctx);

    doc.activeElement = opener;
    vm.runInContext('open()', ctx);
    assert.equal(doc.activeElement, dialog, 'focus is in the dialog as soon as it opens');
    assert.equal(dialog.tabindex, '-1');
    opener.isConnected = false; // the chat behind redrew its header meanwhile
    vm.runInContext("_tcModalBackdropKeydown({ key: 'Escape', preventDefault() {} })", ctx);
    assert.equal(classes.has('open'), false, 'one Escape closed it');
    assert.equal(doc.activeElement, redrawn);
  });
});

describe('the app says Admin Fleet and Admin-PM, never Master (#4016)', () => {
  // Read as text on purpose: many of these show only after a failure or in a
  // dialog. Comments may keep the old name; ids, classes and routes keep it too.
  const PUBLIC = path.join(__dirname, '..', 'public');
  /** What a line may still say, by file: a match against names people chose, not a text shown. */
  const ALLOWED = { 'v6-shell.js': ['/-Master$/i'] };
  const OLD = /\b(?:Master|Admin-Master)\b|\b(?:[Pp]roject|[Tt]he|[Aa]|[Oo]ne|[Nn]ext|[Rr]unning|[Yy]our|[Tt]his|[Rr]elaunch|[Ff]leet) [Mm]aster\b|\b[Mm]aster (?:session|terminal|settings|start)\b/;

  /**
   * The lines of a page or script that still use an old name outside comments.
   * @param {string} file - A file name in `public/`.
   * @returns {string[]}
   */
  function oldNames(file) {
    const text = fs.readFileSync(path.join(PUBLIC, file), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    return text.split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .map((line) => (ALLOWED[file] || []).reduce((left, allowed) => left.replace(allowed, ''), line))
      .filter((line) => OLD.test(line)).map((line) => line.trim());
  }

  it('in no page and no script', () => {
    const files = fs.readdirSync(PUBLIC).filter((name) => /\.(js|html)$/.test(name));
    assert.ok(files.includes('ui.js') && files.includes('session.html'), 'the scan reads the app');
    assert.deepEqual(files.flatMap((file) => oldNames(file).map((line) => `${file}: ${line}`)), []);
  });

  it('and the scan knows an old name from an id, a class, a route or a tmux name', () => {
    for (const shown of ['Master Settings', 'Stop the Project Master?', 'Admin-Master', 'the master session', 'on next master start', 'Open the Master’s pane', 'Project master', 'Relaunch master', 'your master', 'this master', 'Fleet master stopped']) assert.match(shown, OLD);
    for (const internal of ['masterToggle', 'toggleMaster()', 'class="master-drawer"', '/api/master/ensure', 'tangleclaw-master', "role === 'master'"]) assert.doesNotMatch(internal, OLD);
  });
});
