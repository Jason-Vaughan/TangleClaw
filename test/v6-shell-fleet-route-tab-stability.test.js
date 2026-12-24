'use strict';

/*
 * #3807 (v6.8.19 Wave 1 Car W1-A), PM Ruling (exchange b802c1ce): resolving
 * the -PM seat as a fleet's delegate is INTENTIONAL (an operator clicking a
 * Fleet wants its PM) -- resolveDelegateProject's PM-naming rule is NOT a
 * bug. The real question the ruling asked to verify directly: does the
 * ROUTE ITSELF (the fleet view, and its own `?tab=<x>`) ever get clobbered
 * -- reset away from `view: 'fleet'`, or silently dropped back to the
 * `chat` tab -- across the async `loadProjects()` / session-status polls
 * that resolve the delegate, while that delegate (TC-Lane-PM) is actively
 * Working? If it never does, QA's "hijack" read was the PM-naming
 * resolution working as designed, not a route bug.
 *
 * Traced EVERY `currentRoute`/hash write site in `public/v6-shell.js`
 * (`syncTabIntoUrl`, `render()`'s own `parseRoute(readHash())`, and the
 * generic `navigate()`) -- none of them fire from `loadConversation`,
 * `showChat`, or `setDetail`, which only ever touch `detail`/render, never
 * the route or the URL. Confirmed: the route/tab is never clobbered,
 * through the real module, for both repro shapes PM named (a Fleet-header
 * CLICK and a COLD direct `?tab=<x>` URL) -- PM Ruling point 1 checks out
 * clean.
 *
 * Point 2 (does the UI clearly identify the Fleet context) found a real,
 * fixed gap: `chatContext`'s own `nodeName`/`mode` were computed correctly
 * and threaded all the way into the markup, and the page's own `<h2>`
 * title already said "TC-Lane" -- but the ONE chip next to the prominent
 * bold "Talking to: <strong>TC-Lane-PM</strong>" line said only the
 * generic word "Delegate", never naming the Fleet itself. Fixed in
 * `public/v6-shell.js` to show "TC-Lane Fleet" there directly.
 *
 * Harness: the real `tcV6CreateLiveController` + `tcCreateV6Shell`, a real
 * `test/_mini-dom.js` document, `test/helpers/v6-shell.js#makeFakeWindow`
 * -- the same pattern `test/v6-shell-delegate-stability.test.js` already
 * uses for this exact fleet shape.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, makeFakeWindow, plain } = require('./helpers/v6-shell');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/**
 * TC-Lane fleet: two members sharing the "TC-Lane-" prefix (synthesizes to
 * logical/fleet id "tc-lane", matching the issue's own repro URL), with
 * TC-Lane-PM genuinely ACTIVE (Working), not idle -- resolveDelegateProject's
 * PM-naming rule picks it regardless, by design (this PM ruling).
 */
function fleetRows() {
  return [
    { id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } },
    { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: { active: true } }
  ];
}

function mountFleet(initialHash) {
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = makeFakeWindow(initialHash);
  const calls = [];
  const map = {
    '/api/projects': { projects: fleetRows() },
    '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 1200, idle: false },
    '/api/v6/projects/12/sessions/1200/conversation/events': { events: [] },
    '/api/v6/projects/12/sessions/1200/attestations': { attestations: [] },
    '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: ['⏺ Working on it.'] },
    '/api/sessions/TC-Lane-PM/medusa/status': { enabled: false },
    '/api/sessions/TC-Lane-PM/decisions': { requests: [] },
    '/api/v6/fleet-templates': { templates: [] },
    '/api/v6/projects/12/charter': { ok: true, charter: {} }
  };
  const api = async (url) => {
    calls.push(url);
    const v = map[url];
    const out = typeof v === 'function' ? v(url) : (v === undefined ? null : v);
    api.lastError = out ? null : 'not found';
    return out;
  };
  let shell = null;
  const pending = [];
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate: async () => ({ ok: true }), window: win,
    setInterval: () => 1, clearInterval: () => {}
  });
  shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
  pending.push(live.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); await flush(); };
  return { G, shell, root, doc, live, win, calls, settle };
}

describe('#3807: the fleet route (view=fleet, its own ?tab=<x>) survives async delegate resolution while the -PM delegate is Working', () => {
  it('a cold direct URL to .../fleets/tc-lane?tab=charter keeps view=fleet and tab=charter through loadProjects + the status poll, resolving to the Working PM delegate', async () => {
    const m = mountFleet('#/projects/tc-lane/fleets/tc-lane?tab=charter');
    const routeBeforeSettle = plain(m.shell.getRoute());
    assert.deepEqual(routeBeforeSettle, { view: 'fleet', projectId: 'tc-lane', fleetId: 'tc-lane', tab: 'charter' },
      'the route must already be exactly this BEFORE any async read resolves -- parseRoute reads the real hash synchronously');
    await m.settle();
    const routeAfterSettle = plain(m.shell.getRoute());
    assert.deepEqual(routeAfterSettle, { view: 'fleet', projectId: 'tc-lane', fleetId: 'tc-lane', tab: 'charter' },
      'unchanged after loadProjects/status/charter all resolved -- no clobber to view=project, no drop back to tab=chat');
    assert.equal(m.win.location.hash, '#/projects/tc-lane/fleets/tc-lane?tab=charter',
      'the real browser hash itself was never rewritten either');
    // The PM ruling's own point: TC-Lane-PM (Working) IS the resolved
    // delegate, by design -- confirm the real conversation loaded for it,
    // not that nothing loaded at all.
    assert.ok(m.calls.includes('/api/sessions/TC-Lane-PM/status'), 'the Working PM delegate\'s own conversation genuinely loaded');
  });

  it('clicking a Fleet-header link into the SAME route keeps view=fleet and the delegate Working, starting from a different route (Chat)', async () => {
    const m = mountFleet('#/overview');
    await m.settle();
    m.calls.length = 0;
    // The real Fleet-header/sidebar link shape (routeHash({view:'fleet', ...})),
    // simulated the same way test/v6-shell-delegate-stability.test.js already
    // drives a route change: write the hash, as a real click's href would.
    m.win.location.hash = '#/projects/tc-lane/fleets/tc-lane?tab=charter';
    await m.live.handleRoute(m.shell.getRoute());
    await m.settle();
    assert.deepEqual(plain(m.shell.getRoute()), { view: 'fleet', projectId: 'tc-lane', fleetId: 'tc-lane', tab: 'charter' },
      'clicking into the fleet route lands on, and stays on, view=fleet with tab=charter preserved');
    assert.ok(m.calls.includes('/api/sessions/TC-Lane-PM/status'), 'resolves to the Working PM delegate, same as the cold direct-URL case');
  });

  it('the chat header\'s mode chip names the FLEET itself ("TC-Lane Fleet"), not a bare "Delegate" word, next to the individual delegate\'s own name', async () => {
    // PM Ruling point 2's real finding: "Talking to: <strong>" always
    // names the resolved INDIVIDUAL delegate (TC-Lane-PM) -- that part is
    // correct and intentional, never meant to say "TC-Lane" there. What
    // WAS missing: the one chip meant to carry the Fleet/delegate
    // distinction (`.v6-chat-mode`) said only the generic word "Delegate"
    // (traced directly: chat.nodeName/mode both computed correctly by
    // chatContext and threaded into the markup function -- the H2 title
    // above already said "TC-Lane" -- but the chip next to the PROMINENT
    // bold name never named the fleet, so a QA sweep reasonably read
    // "Talking to: TC-Lane-PM [Delegate]" as an unexplained individual
    // jump). Fixed to name the fleet directly in that same chip.
    const m = mountFleet('#/projects/tc-lane/fleets/tc-lane?tab=chat');
    await m.settle();
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-PM<\/strong>/,
      'the individual delegate\'s own name is still correctly shown here -- this was never the bug');
    assert.match(m.root.innerHTML, /<span class="v6-chat-mode" aria-hidden="true">TC-Lane Fleet<\/span>/,
      'the mode chip now names the Fleet directly, making the delegate relationship unambiguous at a glance');
  });
});

describe('the top bar keeps the chat header\'s room while the next chat loads (#3834)', () => {
  /**
   * A mounted shell whose document has a dashboard bar holding `header`.
   * @param {object} header - The docked chat header.
   * @param {number} [innerWidth]
   * @returns {object}
   */
  function mountWithBar(header, innerWidth = 1280) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = Object.assign(makeFakeWindow('#/projects/12'), { innerWidth });
    const slot = { header };
    const bar = { querySelector: (sel) => (sel === '.v6-chat-header' ? slot.header : null) };
    doc.querySelector = (sel) => (sel === '.dash-bar' ? bar : null);
    const data = {};
    const storage = { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); } };
    const shell = G.tcCreateV6Shell(doc, { root, window: win, storage });
    return { shell, root, win, slot, storage };
  }
  const header = () => ({ offsetHeight: 94, offsetWidth: 1330, style: {}, removed: false, remove() { this.removed = true; } });

  it('draws an empty header of the last one\'s size, holding none of its buttons', () => {
    const h = header();
    const m = mountWithBar(h);
    h.removed = false;
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.equal(h.removed, true, 'the last chat\'s own header is gone, so nothing on it can be pressed');
    assert.match(m.root.innerHTML, /<div class="v6-chat-header is-held" aria-hidden="true" style="height:94px;width:1330px"><\/div>/);
  });

  it('copies no size measured at another width (#3877: the stand-in is still drawn, sized by the stylesheet), and holds nothing for the Settings loading view', () => {
    const m = mountWithBar(header());
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    m.slot.header = null;
    m.win.innerWidth = 900;
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(m.root.innerHTML, /<div class="v6-chat-header is-held" aria-hidden="true"><\/div>/, 'a bare stand-in: the 1280px measurement is not a 900px window\'s');
    assert.doesNotMatch(m.root.innerHTML, /is-held" aria-hidden="true" style=/);
    m.win.innerWidth = 1280;
    m.win.location.hash = '#/settings';
    m.shell.setDetail({ kind: 'loading', label: 'Loading settings' });
    assert.doesNotMatch(m.root.innerHTML, /is-held/);
  });
});

describe('#3877: the top bar keeps one header row across fleet <-> member chats and the first load', () => {
  const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  /**
   * Every `@media (<query>) { ... }` block in the stylesheet, by its query
   * text. The blocks this file reads hold plain rules one level deep, so one
   * expression captures a whole block: the brace-matcher in
   * `test/helpers/lift.js` is for JavaScript declarations, not for this.
   * @param {string} query - e.g. `min-width: 1181px`
   * @returns {string[]} The blocks' inner text.
   */
  function mediaBlocks(query) {
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = new RegExp(`@media \\(${literal}\\) \\{((?:[^{}]*\\{[^{}]*\\})*)\\s*\\}`, 'g');
    return [...CSS.matchAll(block)].map((m) => m[1]);
  }

  /**
   * The declarations for `selector` across every block of one media query,
   * keyed by property; a later declaration of a property wins. `null` when
   * no rule names the selector there.
   * @param {string} query
   * @param {string} selector
   * @returns {Object<string, string>|null}
   */
  function ruleIn(query, selector) {
    let decls = null;
    for (const block of mediaBlocks(query)) {
      for (const m of block.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
        if (!m[1].split(',').map((x) => x.trim()).includes(selector)) continue;
        decls = decls || {};
        for (const d of m[2].split(';')) {
          const [prop, ...rest] = d.split(':');
          if (rest.length) decls[prop.trim()] = rest.join(':').trim();
        }
      }
    }
    return decls;
  }
  const HEADER = 'body.v6-shell-active .dash-bar > .v6-chat-header';

  it('from 761px the stylesheet puts the header last, on a row of its own, with the shared floor (A6820-G4 C2)', () => {
    const header = ruleIn('min-width: 761px', HEADER);
    assert.equal(header.order, '2');
    assert.equal(header.flex, '1 1 100%', 'its own row: the pills never move with the header\'s content width');
    assert.equal(header['min-height'], 'var(--v6-docked-chat-header-min)');
    assert.equal(ruleIn('min-width: 761px', 'body.v6-shell-active .dash-bar')['--v6-docked-chat-header-min'], '44px', 'the project\'s 44px control height, .btn-small\'s floor');
    assert.equal(ruleIn('min-width: 761px', 'body.v6-shell-active .dash-bar > .dash-actions').order, '1');
    assert.equal(ruleIn('min-width: 761px', 'body.v6-shell-active .dash-bar > .dash-brand').order, '0');
    // #3843 is untouched: the hidden header still keeps its room.
    assert.match(CSS, /\.dash-bar \.v6-chat-header\[hidden\] \{\s*visibility: hidden;\s*\}/);
  });

  it('only above 1180px does the identity give way to keep one row, and the actions may still shrink and wrap rather than clip (PRR-A R1 B1/B2/W1)', () => {
    const identity = ruleIn('min-width: 1181px', `${HEADER} > .v6-chat-identity`);
    assert.equal(identity.flex, '1 1 200px', 'the name and status keep 200px before anything wraps; never a zero basis');
    assert.equal(identity['min-width'], '0');
    assert.equal(identity['flex-wrap'], 'nowrap');
    assert.equal(identity.overflow, undefined, '#3914: the identity clips nothing, so Show Fleet, the rename pencil, Save and Cancel keep their focus rings whole');
    assert.ok(!Object.keys(identity).some((k) => k.startsWith('overflow')), 'no overflow declaration of any kind on the identity');
    assert.equal(ruleIn('min-width: 1181px', `${HEADER} > .v6-telemetry-header`).flex, '0 1 auto', 'telemetry chips take their own width, nothing more');
    const talkingTo = ruleIn('min-width: 1181px', `${HEADER} .v6-chat-talking-to`);
    assert.equal(talkingTo['white-space'], 'nowrap');
    assert.equal(talkingTo.overflow, 'hidden', 'the text alone is what gives way');
    assert.equal(talkingTo['text-overflow'], 'ellipsis');
    assert.equal(ruleIn('min-width: 1181px', `${HEADER} > .v6-chat-actions`).flex, '0 1 auto', 'a set of buttons wider than the row wraps inside itself instead of running off the edge');
    // The 761-1180px Galaxy Fold tier (#3117) keeps its own identity/actions layout: nothing here reaches into it.
    for (const sel of [`${HEADER} > .v6-chat-identity`, `${HEADER} > .v6-chat-actions`, `${HEADER} > .v6-telemetry-header`, `${HEADER} .v6-chat-talking-to`]) {
      assert.equal(ruleIn('min-width: 761px', sel), null, `${sel} is not restyled from 761px`);
    }
  });

  /**
   * A mounted shell on a chat route whose top bar holds `header` (or nothing).
   * @param {object|null} header
   * @param {string} [hash]
   * @returns {object}
   */
  function mount(header, hash = '#/projects/12', seed = {}) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = Object.assign(makeFakeWindow(hash), { innerWidth: 1280 });
    const slot = { header };
    const bar = { querySelector: (sel) => (sel === '.v6-chat-header' ? slot.header : null) };
    doc.querySelector = (sel) => (sel === '.dash-bar' ? bar : null);
    const data = Object.assign({}, seed);
    const storage = { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); } };
    const shell = G.tcCreateV6Shell(doc, { root, window: win, storage });
    return { shell, root, win, slot, data };
  }
  const BARE = /<div class="v6-chat-header is-held" aria-hidden="true"><\/div>/;

  it('the first chat after a page load reserves its row from the very first render, with nothing measured yet', () => {
    const m = mount(null);
    assert.match(m.root.innerHTML, BARE, 'the chat route\'s first render, before any detail, already docks a stand-in');
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(m.root.innerHTML, BARE, 'and so does the loading view');
    m.shell.setDetail({ kind: 'error', message: 'nope' });
    assert.doesNotMatch(m.root.innerHTML, /is-held/, 'a chat that is not loading holds nothing');
  });

  for (const [label, hash] of [['a fleet route', '#/projects/demo/fleets/demo'], ['a conversation route', '#/resources/9/conversation']]) {
    it(`${label} reserves the row too; Settings and the overview do not`, () => {
      assert.match(mount(null, hash).root.innerHTML, BARE);
    });
  }
  it('Settings and the overview dock no stand-in', () => {
    assert.doesNotMatch(mount(null, '#/settings').root.innerHTML, /is-held/);
    assert.doesNotMatch(mount(null, '#/overview').root.innerHTML, /is-held/);
  });

  it('a fleet header and a member header leave the same single-row stand-in behind, so the next chat docks into the same room', () => {
    // On a desktop both headers measure the one row the stylesheet gives
    // them; the stand-in copies that row, never a taller one.
    const row = () => ({ offsetHeight: 44, offsetWidth: 1248, style: {}, removed: false, remove() { this.removed = true; } });
    const m = mount(row());
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(m.root.innerHTML, /is-held" aria-hidden="true" style="height:44px;width:1248px"/);
    // The member chat arrives; then a fleet chat is asked for: its stand-in is the same 44px row.
    m.slot.header = row();
    m.win.location.hash = '#/projects/demo/fleets/demo';
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(m.root.innerHTML, /is-held" aria-hidden="true" style="height:44px;width:1248px"/);
    assert.equal(m.slot.header.removed, true);
  });

  it('a route that resolved to no project holds nothing: the stand-in is for a header on its way, not an empty strip (PRR-A R1 N1)', () => {
    const m = mount(null, '#/projects/no-such-fleet');
    assert.match(m.root.innerHTML, BARE, 'pending: the projects have not loaded yet');
    m.shell.setDetail(null);
    assert.doesNotMatch(m.root.innerHTML, /is-held/, 'resolved to nothing: no header is coming');
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(m.root.innerHTML, BARE, 'a later load holds the row again');
  });

  it('below 1181px the stand-in still copies a measured two-row header, so a tier that wraps keeps its own room', () => {
    const tall = { offsetHeight: 94, offsetWidth: 1000, style: {}, removed: false, remove() { this.removed = true; } };
    const m = mount(tall);
    m.win.innerWidth = 1024;
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(m.root.innerHTML, /is-held" aria-hidden="true" style="height:94px;width:1000px"/);
    assert.deepEqual(JSON.parse(m.data.tc_v6_chat_header_box_v2), { at: 1024, height: 94, width: 1000 });
  });

  it('a measurement from before this change is not reused: the v6.8.20 key is left unread and the new key starts empty (PRR-A R1 W2)', () => {
    const stale = JSON.stringify({ at: 1280, height: 94, width: 1330 });
    const m = mount(null, '#/projects/12', { tc_v6_chat_header_box: stale });
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.match(m.root.innerHTML, BARE, 'the old two-row measurement is not copied');
    assert.doesNotMatch(m.root.innerHTML, /height:94px/);
    assert.equal(m.data.tc_v6_chat_header_box, stale, 'the old key is neither read nor rewritten');
    assert.ok(!('tc_v6_chat_header_box_v2' in m.data), 'nothing measured yet');
  });
});

describe('#3957: a redraw leaves the chat header\'s button row where the operator scrolled it', () => {
  /**
   * A mounted shell over a page that scrolls as a phone's browser does: each
   * drawing makes a new header, its button row scrolls only inside the top
   * bar, moving the header resets the row, and so does stretching the header
   * to measure it (`rememberChatHeaderBox`). The row's last button, given the
   * focus, scrolls the row to itself unless told not to.
   * @returns {object}
   */
  function mountPhone() {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const bar = doc.createElement('header');
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    const drawn = Object.getOwnPropertyDescriptor(root, 'innerHTML');
    const MAX = 74;
    const header = (withRow) => {
      const el = doc.createElement('header');
      let left = 0;
      el.className = 'v6-chat-header';
      Object.assign(el, { offsetHeight: 44, offsetWidth: 465, moved() { left = 0; }, style: { set width(v) { left = 0; } } });
      if (withRow) {
        const row = el.appendChild(doc.createElement('div'));
        row.className = 'v6-chat-actions';
        Object.defineProperty(row, 'scrollLeft', { get: () => left, set(v) { left = el.parentNode === bar ? Math.min(Math.max(v, 0), MAX) : 0; } });
        const button = row.appendChild(doc.createElement('button'));
        button.id = 'v6ChatSettings';
        doc._register(button);
        button.focus = (opts) => { doc.activeElement = button; if (!opts || !opts.preventScroll) row.scrollLeft = MAX; };
        el.contains = (other) => other === button;
      }
      return el;
    };
    Object.defineProperty(root, 'innerHTML', {
      get: drawn.get,
      set(html) {
        drawn.set.call(root, html);
        if (html.includes('class="v6-chat-header')) doc.getElementById('v6ShellMain').appendChild(header(html.includes('class="v6-chat-actions"')));
      }
    });
    const append = bar.appendChild;
    bar.appendChild = (el) => { append(el); if (el.moved) el.moved(); return el; };
    doc.querySelector = (sel) => (sel === '.dash-bar' ? bar : null);
    const page = { redrawWhileDocking: false };
    page.shell = G.tcCreateV6Shell(doc, {
      root, window: Object.assign(makeFakeWindow('#/projects/12'), { innerWidth: 465 }), storage: null,
      onRender() {
        G.tcV6TuckAdminControls(doc, true);
        if (!page.redrawWhileDocking) return;
        page.redrawWhileDocking = false;
        page.redraw();
      }
    });
    page.redraw = () => page.shell.setTelemetry(null);
    page.load = () => page.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    page.chat = (id) => page.shell.setDetail({ kind: 'conversation', view: { project: { id, name: `TC-Lane-${id}` }, sessionId: 1, events: [], chat: { draft: '' } } });
    page.row = () => bar.querySelector('.v6-chat-actions');
    page.editSession = () => doc.getElementById('v6ChatSettings');
    page.focused = () => doc.activeElement;
    return page;
  }

  it('through any number of background redraws of the same chat', () => {
    const page = mountPhone();
    page.chat(12);
    const first = page.row();
    assert.equal(first.scrollLeft, 0, 'a chat opens at its first button');
    first.scrollLeft = 26;
    for (let i = 0; i < 3; i++) page.redraw();
    assert.notEqual(page.row(), first, 'the redraws made a new row');
    assert.equal(page.row().scrollLeft, 26);
  });

  it('through a redraw that hands the focus back to a button scrolled out of sight', () => {
    const page = mountPhone();
    page.chat(12);
    page.editSession().focus({ preventScroll: true });
    page.redraw();
    assert.equal(page.focused(), page.editSession(), 'the new row\'s button has the focus');
    assert.equal(page.row().scrollLeft, 0);
  });

  it('through a reload of the same chat, which passes through a loading view with no buttons', () => {
    const page = mountPhone();
    page.chat(12);
    page.row().scrollLeft = 26;
    page.load();
    assert.equal(page.row(), null);
    page.chat(12);
    assert.equal(page.row().scrollLeft, 26);
  });

  it('through a second redraw that starts while the first is still docking its header, as a route change makes', () => {
    const page = mountPhone();
    page.chat(12);
    page.row().scrollLeft = 26;
    page.redrawWhileDocking = true;
    page.redraw();
    assert.equal(page.redrawWhileDocking, false, 'the second redraw ran');
    assert.equal(page.row().scrollLeft, 26);
  });

  it('but another chat starts at its first button', () => {
    const page = mountPhone();
    page.chat(12);
    page.row().scrollLeft = 26;
    page.load();
    page.chat(14);
    assert.equal(page.row().scrollLeft, 0);
    page.redraw();
    assert.equal(page.row().scrollLeft, 0);
  });
});

describe('Admin Fleet utility seats stay out of the shell\'s lists but still open directly (#3545)', () => {
  const G = loadV6Shell();
  const rows = [
    { id: 11, name: 'TC-Lane-A', engine: { id: 'claude' }, tags: [] },
    { id: 5, name: 'Admin-Notes', engine: { id: 'claude' }, tags: [] },
    { id: 91, name: 'Admin-Claude', engine: { id: 'claude' }, tags: ['admin-fleet-utility-seat'] },
    { id: 92, name: 'Admin-Codex', engine: { id: 'codex' }, tags: ['admin-fleet-utility-seat'] }
  ];

  it('the sidebar tree, which the Convert and Fleet Spec pickers list from, has the ordinary Admin-* project and no seat', () => {
    const tree = G.tcV6SynthesizeTreeFromProjects(rows);
    const text = JSON.stringify(tree);
    assert.match(text, /Admin-Notes/);
    assert.doesNotMatch(text, /Admin-Claude|Admin-Codex/);
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/overview?tab=wizard'), storage: null });
    shell.setTree(tree);
    assert.doesNotMatch(root.innerHTML, /Admin-Claude|Admin-Codex/);
  });

  it('a direct link to a seat still resolves to it', () => {
    const got = G.tcV6ResolveRouteProject({ view: 'conversation', resourceId: '91' }, rows, {}, []);
    assert.equal(got && got.name, 'Admin-Claude');
  });
});
