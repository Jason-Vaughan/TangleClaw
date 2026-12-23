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

  it('holds nothing once the window is another width, nor for the Settings loading view', () => {
    const m = mountWithBar(header());
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    m.slot.header = null;
    m.win.innerWidth = 900;
    m.shell.setDetail({ kind: 'loading', label: 'Loading chat' });
    assert.doesNotMatch(m.root.innerHTML, /is-held/);
    m.win.innerWidth = 1280;
    m.win.location.hash = '#/settings';
    m.shell.setDetail({ kind: 'loading', label: 'Loading settings' });
    assert.doesNotMatch(m.root.innerHTML, /is-held/);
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
