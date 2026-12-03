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
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { setLevel } = require('../lib/logger');

setLevel('error');

const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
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
    ${liftDeclaration(UI_SRC, 'function renderMasterUtilitySeats(seats)')}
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

describe('Advisor (Morpheus) Discord policy card — only real-route fields (#3445)', () => {
  it('builds only controls the real routes support, and says so for the rest', () => {
    const html = G.tcAdvisoryPolicyMarkup('ap');
    assert.match(html, /apAdvisoryChannelId/);
    assert.match(html, /apAdvisoryAuthorIds/);
    assert.match(html, /apAdvisoryRequireMention/);
    assert.match(html, /apAdvisoryMaxTurns/);
    assert.match(html, /apAdvisoryEnabled/);
    assert.match(html, /apAdvisorySaveBtn/);
    assert.match(html, /apAdvisoryLoopResetBtn/);
    // The hint names what's missing in prose, but there must be no actual
    // INPUT/control for any of it -- an id is what a save() could read from,
    // prose is not.
    assert.doesNotMatch(html, /id="[^"]*(rateLimit|Cooldown|ProtectedTopic|MaxLength|FleetPackIp)[^"]*"/i);
    assert.match(html, /no backing\s*\n?\s*route yet/);
  });

  it('REGRESSION (PRR-B, PR #3472 head 0eb9aa6e5): mount() never calls apiMutate -- opening Global Settings must not be able to reach a route that can silently disable the Advisor', () => {
    const posts = [];
    const { doc, ui } = mountedAdvisoryPolicy({
      api: Object.assign(() => null, { lastError: null }),
      apiMutate: async (url, method, body) => { posts.push({ url, method, body }); return { allowlist: {} }; }
    });
    ui.mount();
    assert.deepEqual(posts, [], 'mount() must make zero network calls');
    assert.ok(!('load' in ui), 'the unsafe load() method must not exist on the returned object at all');
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /no safe way to read it/);
  });

  it("the REAL save()'s body always carries advisoryEnabled explicitly (true AND false), never omitted", async () => {
    // operatorAdvisoryAllowlist defaults a MISSING advisoryEnabled to
    // false and persists/audits it (see the route-level characterization
    // describe block below) -- the only guarantee that matters for a
    // caller is that it is never missing, checked here against the real
    // `save()` function itself (not a copy of its logic), both checkbox
    // states, including the one the sibling test above doesn't cover.
    const posts = [];
    const { doc, ui } = mountedAdvisoryPolicy({
      apiMutate: async (url, method, body) => { posts.push(body); return { allowlist: {} }; }
    });
    ui.mount();
    doc.getElementById('apAdvisoryChannelId').value = '';
    doc.getElementById('apAdvisoryAuthorIds').value = '';
    for (const checked of [true, false]) {
      doc.getElementById('apAdvisoryEnabled').checked = checked;
      doc.getElementById('apAdvisorySaveBtn').dispatch('click');
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.equal(posts.length, 2);
    for (const body of posts) assert.equal(Object.prototype.hasOwnProperty.call(body, 'advisoryEnabled'), true);
    assert.deepEqual(posts.map((b) => b.advisoryEnabled), [true, false]);
  });

  it('save() assembles the body from the form, splitting author ids on newlines AND commas', async () => {
    const posts = [];
    const { doc, ui } = mountedAdvisoryPolicy({
      api: Object.assign(() => null, { lastError: null }),
      apiMutate: async (url, method, body) => {
        posts.push({ url, method, body });
        return { allowlist: Object.assign({ advisoryChannelId: body.advisoryChannelId }, body) };
      }
    });
    ui.mount();
    doc.getElementById('apAdvisoryChannelId').value = ' chan-9 ';
    doc.getElementById('apAdvisoryAuthorIds').value = 'peer-a\npeer-b, peer-c\n';
    doc.getElementById('apAdvisoryRequireMention').checked = true;
    doc.getElementById('apAdvisoryEnabled').checked = true;
    doc.getElementById('apAdvisoryMaxTurns').value = '9';
    doc.getElementById('apAdvisorySaveBtn').dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(posts.length, 1);
    // See the `load()` test above for why this round-trips through JSON
    // (the body was built inside the vm-sandboxed realm).
    assert.deepEqual(JSON.parse(JSON.stringify(posts[0].body)), {
      advisoryChannelId: 'chan-9',
      advisoryAuthorIds: ['peer-a', 'peer-b', 'peer-c'],
      advisoryEnabled: true,
      advisoryRequireMention: true,
      advisoryMaxConsecutiveTurns: 9
    });
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /saved\.$/);
  });

  it('the Reset Loop Pause button POSTs to advisory-loop-reset and repaints from its response', async () => {
    const posts = [];
    const { doc, ui } = mountedAdvisoryPolicy({
      api: Object.assign(() => null, { lastError: null }),
      apiMutate: async (url, method, body) => {
        posts.push({ url, method, body });
        return { allowlist: { advisoryChannelId: 'chan-1', advisoryEnabled: true, advisoryAuthorIds: [] } };
      }
    });
    ui.mount();
    doc.getElementById('apAdvisoryLoopResetBtn').dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(JSON.parse(JSON.stringify(posts)), [{ url: '/api/bridge/operator/advisory-loop-reset', method: 'POST', body: {} }]);
    assert.match(doc.getElementById('apAdvisoryStatus').textContent, /loop pause reset\.$/);
  });

  it('a failed save reports api.lastError rather than silently doing nothing', async () => {
    const { doc, ui } = mountedAdvisoryPolicy({
      api: Object.assign(() => null, { lastError: 'network down' }),
      apiMutate: async () => null
    });
    ui.mount();
    // A real browser gives every <input>/<textarea> a '' default `.value`;
    // this mini-dom does not (test/_mini-dom.js carries no `value` field at
    // all), so set it explicitly rather than let `.trim()` throw on `undefined`.
    doc.getElementById('apAdvisoryChannelId').value = '';
    doc.getElementById('apAdvisoryAuthorIds').value = '';
    doc.getElementById('apAdvisorySaveBtn').dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(doc.getElementById('apAdvisoryStatus').textContent, 'network down');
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
// uses for lighter route tests. PRR-B's finding on this car's first PR head
// (0eb9aa6e5): this is the ONLY route anywhere that could answer "what is
// the Advisor's current Discord policy", and it is NOT safe to call for
// that purpose, which is why the card above never calls it except on an
// explicit Save (full body, `advisoryEnabled` always present).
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
});
