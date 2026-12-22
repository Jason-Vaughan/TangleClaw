'use strict';

/*
 * #3790 (v6.8.18 Wave 1 Car W1-A), live MagicDNS QA follow-up to #3782:
 * revisiting a fleet/logical-project route (e.g. by navigating back to it,
 * or — per the live report — simply having the sidebar tree re-render
 * while it is current) could silently land on a DIFFERENT Designated
 * Delegate (#3047) than before, because `resolveDelegateProject`'s own
 * last-resort tiebreaker ("the first member with a live session") is not
 * stable: a sibling member transitioning to Working between two visits to
 * the SAME route changes its answer, with nothing the operator did.
 *
 * Fix, both in `public/v6-shell.js`: `resolveDelegateProject` gains a new
 * tiebreaker tier, `state.recent` (consulted ahead of the live-session
 * one, behind the operator's configured delegate and the -PM/-Master
 * naming convention) — a non-persisted, session-only memory of each
 * node's last-resolved delegate; `resolveRouteProject` threads a shared
 * `recent` Map through and updates it on every resolution that reaches a
 * node; `createLiveController` owns that Map (`recentDelegates`) for its
 * whole lifetime and passes it to both call sites (`loadRouteDetail` and
 * `chatContext`'s own informational re-resolution).
 *
 * Harness: `test/helpers/v6-shell.js`'s shared fixtures for the pure
 * function tests; the real `vm.runInContext` + `test/_mini-dom.js`
 * end-to-end pattern (same as `test/v6-shell-decisions.test.js`) for the
 * real route-revisit regression.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadV6Shell, plain, LANE_ROWS } = require('./helpers/v6-shell');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

describe('tcV6ResolveDelegateProject: the new "recent" tiebreaker (#3790)', () => {
  const G = loadV6Shell();
  const nodeFor = (id, rows) => plain(G.tcV6SynthesizeTreeFromProjects(rows || LANE_ROWS)).find((n) => n.id === id);
  const pick = (id, state) => {
    const p = G.tcV6ResolveDelegateProject(nodeFor(id, state && state.rows), Object.assign({ projects: LANE_ROWS }, state || {}));
    return p ? p.id : null;
  };

  it('with no PM/Master naming, the live-session tiebreaker alone is unstable across the same two rows\' active flag flipping', () => {
    // Baseline (no #3790 fix engaged): confirms the instability this fix
    // addresses is real, not hypothetical, using the existing "medusa"
    // fixture (21 Medusa-INT, 22 Medusa-Ops, 22 live) from the #3047 suite.
    assert.equal(pick('medusa'), 22, 'Medusa-Ops (22) is the only live one at first');
    const flipped = LANE_ROWS.map((r) => (r.id === 22 ? { ...r, session: null } : (r.id === 21 ? { ...r, session: { active: true } } : r)));
    assert.equal(pick('medusa', { rows: flipped, projects: flipped }), 21, 'Medusa-INT (21) now, with no memory of the first pick');
  });

  it('a "recent" entry for this node wins over the live-session tiebreaker, as long as it is still a member', () => {
    const recent = new Map([['medusa', 22]]);
    const flipped = LANE_ROWS.map((r) => (r.id === 22 ? { ...r, session: null } : (r.id === 21 ? { ...r, session: { active: true } } : r)));
    assert.equal(pick('medusa', { rows: flipped, projects: flipped, recent }), 22, 'stays on the remembered delegate');
  });

  it('a plain object works the same as a Map (resolveRouteProject passes a Map; a caller may not)', () => {
    assert.equal(pick('medusa', { recent: { medusa: 22 } }), 22);
  });

  it('a remembered delegate that is no longer a member falls back to the live-session tiebreaker', () => {
    const recent = new Map([['medusa', 999]]);
    assert.equal(pick('medusa', { recent }), 22, 'falls through exactly as if there were no memory at all');
  });

  it('the configured delegate and the -PM/-Master naming convention both still outrank "recent"', () => {
    const recent = new Map([['tc-lane', 10]]);
    assert.equal(pick('tc-lane', { recent }), 12, '-PM still wins over a remembered 10');
    assert.equal(pick('tc-lane', { recent, delegates: { 'tc-lane': '10' } }), 10, 'an explicit configured delegate still wins over -PM');
  });

  it('with no "recent" entry for THIS node, a sibling node\'s memory never leaks across', () => {
    const recent = new Map([['tc-lane', 10]]);
    assert.equal(pick('medusa', { recent }), 22, 'unaffected — this node has no entry of its own');
  });
});

describe('tcV6ResolveRouteProject: records the delegate it resolves, for the next visit (#3790)', () => {
  const G = loadV6Shell();

  it('a second resolution of the SAME fleet route, after the tiebreaker would otherwise flip, stays on the first pick', () => {
    const recent = new Map();
    const route = { view: 'project', projectId: 'medusa' };
    const first = G.tcV6ResolveRouteProject(route, LANE_ROWS, {}, recent);
    assert.equal(first.id, 22, 'Medusa-Ops resolved first, same as the unpatched function would');
    const flipped = LANE_ROWS.map((r) => (r.id === 22 ? { ...r, session: null } : (r.id === 21 ? { ...r, session: { active: true } } : r)));
    const second = G.tcV6ResolveRouteProject(route, flipped, {}, recent);
    assert.equal(second.id, 22, 'still Medusa-Ops — recorded by the first call, read by the second');
  });

  it('a fresh Map (first-ever visit) behaves exactly as before #3790', () => {
    assert.equal(G.tcV6ResolveRouteProject({ view: 'project', projectId: 'medusa' }, LANE_ROWS, {}, new Map()).id, 22);
  });

  it('omitting "recent" entirely (existing 3-arg callers) is unaffected', () => {
    assert.equal(G.tcV6ResolveRouteProject({ view: 'project', projectId: 'medusa' }, LANE_ROWS).id, 22);
  });
});

describe('the real route-revisit scenario end to end (#3790, live runtime path)', () => {
  function loadShell() {
    const sandbox = { console };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    require('node:vm').createContext(sandbox);
    require('node:vm').runInContext(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8'), sandbox);
    return sandbox;
  }
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

  /**
   * Two "medusa" fleet members (21 no-PM-naming, 22 no-PM-naming — same
   * shape as LANE_ROWS' own "medusa" node), `active21`/`active22` driving
   * which one is live right now.
   */
  function mountMedusaFleet(active21, active22) {
    const G = loadShell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = { location: { hash: '#/projects/medusa' }, addEventListener() {}, removeEventListener() {} };
    const rows = () => [
      { id: 21, name: 'Medusa-INT', engine: { id: 'claude' }, session: { active: active21() } },
      { id: 22, name: 'Medusa-Ops', engine: { id: 'claude' }, session: { active: active22() } }
    ];
    const map = {
      '/api/projects': () => ({ projects: rows() }),
      '/api/sessions/Medusa-INT/status': () => (active21() ? { active: true, sessionId: 2100, idle: false } : { active: false, sessionId: null }),
      '/api/sessions/Medusa-Ops/status': () => (active22() ? { active: true, sessionId: 2200, idle: false } : { active: false, sessionId: null }),
      '/api/v6/projects/21/sessions/2100/conversation/events': { events: [] },
      '/api/v6/projects/21/sessions/2100/attestations': { attestations: [] },
      '/api/sessions/Medusa-INT/peek?lines=2000&composer=1': { lines: [] },
      '/api/sessions/Medusa-INT/medusa/status': { enabled: false },
      '/api/sessions/Medusa-INT/decisions': { requests: [] },
      '/api/v6/projects/22/sessions/2200/conversation/events': { events: [] },
      '/api/v6/projects/22/sessions/2200/attestations': { attestations: [] },
      '/api/sessions/Medusa-Ops/peek?lines=2000&composer=1': { lines: [] },
      '/api/sessions/Medusa-Ops/medusa/status': { enabled: false },
      '/api/sessions/Medusa-Ops/decisions': { requests: [] }
    };
    const api = async (url) => {
      const v = map[url];
      const out = typeof v === 'function' ? v(url) : (v === undefined ? null : v);
      return out;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate: async () => ({ ok: true }),
      setInterval: () => 1, clearInterval: () => {}
    });
    shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); await flush(); };
    return { G, shell, root, doc, live, settle, win };
  }

  it('resolves to the live member first, then stays there on revisit even after the OTHER member goes live instead', async () => {
    let a21 = false;
    let a22 = true;
    const m = mountMedusaFleet(() => a21, () => a22);
    await m.settle();
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>Medusa-Ops<\/strong>/, 'first resolution: Medusa-Ops, the only live one');
    // Navigate away (a distinct route key), then flip which member is
    // live, then navigate BACK to the same fleet route — the exact
    // "revisit after a sibling's Working transition" shape #3790 reports.
    m.win.location.hash = '#/overview';
    m.live.handleRoute({ view: 'overview' });
    await m.settle();
    a21 = true;
    a22 = false;
    m.win.location.hash = '#/projects/medusa';
    await m.live.handleRoute({ view: 'project', projectId: 'medusa' });
    await m.settle();
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>Medusa-Ops<\/strong>/, 'stays on Medusa-Ops — remembered, not re-derived from whoever is live now');
  });
});
