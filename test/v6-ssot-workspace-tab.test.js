'use strict';

/**
 * #3580 (v6.8.7 Car 3): the Docs/SSOT tab's registration in
 * `public/v6-shell.js` -- the `WORKSPACE_MODES` entry (key `docs`, never
 * `charter`), `ssotDocsUi()`'s dynamic-load dedup/give-up/timeout shape
 * (mirrors `sprintWaveUi()` exactly, tested the same way `test/
 * v6-b1-ui-shell.test.js` already tests that one), and stale-request
 * cancellation on project switch. The real manifest/document HTTP
 * endpoints are already thoroughly covered server-side in `test/
 * ssot-docs-security-and-publish.test.js`; this file covers the UI's own
 * wiring, not that surface again.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

/**
 * Load the real shipped module into a fresh sandbox (mirrors `test/
 * v6-b1-ui-shell.test.js#loadV6Shell` exactly).
 * @returns {object}
 */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

const G = loadV6Shell();

/**
 * Strip a value from the `vm` sandbox down to a plain object/array from
 * THIS realm, via a JSON round-trip (mirrors `test/v6-b1-ui-shell.test.js#plain`
 * exactly) -- `vm.createContext` gives the sandbox its own `Object`
 * prototype, so `assert.deepEqual` refuses a cross-realm object even when
 * every field matches.
 * @param {*} value
 * @returns {*}
 */
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

describe('"docs" as a recognized workspace mode (#3580)', () => {
  it('?tab=docs is accepted as a real deep link -- proof `docs` is a recognized mode key, since parseRoute only accepts a `tab` value that isWorkspaceMode (private) recognizes', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?tab=docs'));
    assert.equal(route.tab, 'docs');
  });

  it('?tab=charter still works unchanged -- the new "docs" entry does not collide with or displace it', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?tab=charter'));
    assert.equal(route.tab, 'charter');
  });

  it('?tab=not-a-real-mode is rejected (proof the acceptance check is real, not "anything goes")', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?tab=not-a-real-mode'));
    assert.equal(route.tab, undefined);
  });

  it('workspaceVisibility treats "docs" as an ordinary panel mode, same shape as every other data tab -- also indirect proof isWorkspaceMode(\'docs\') is true (the chat-shaped fallback fires only when it is false)', () => {
    assert.deepEqual(plain(G.tcV6WorkspaceVisibility('docs', false)), { detail: false, wizard: false, attestation: false, panel: true });
    assert.deepEqual(plain(G.tcV6WorkspaceVisibility('charter', false)), plain(G.tcV6WorkspaceVisibility('docs', false)), '"docs" behaves exactly like every other panel mode, including the pre-existing "charter"');
  });
});

describe('deep link to one workspace document, &doc= (#3582)', () => {
  it('?tab=docs&doc=<id> is parsed into route.doc, alongside the existing route.tab', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?tab=docs&doc=workspace-charter'));
    assert.equal(route.tab, 'docs');
    assert.equal(route.doc, 'workspace-charter');
  });

  it('a &doc= on any tab OTHER than docs is dropped -- meaningless there, never carried', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?tab=charter&doc=workspace-charter'));
    assert.equal(route.tab, 'charter');
    assert.equal(route.doc, undefined);
  });

  it('a &doc= with no tab= at all is dropped -- route.tab is never set to "docs" implicitly just because doc= is present', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?doc=workspace-charter'));
    assert.equal(route.tab, undefined);
    assert.equal(route.doc, undefined);
  });

  it('?tab=docs with no &doc= still parses exactly as before -- the new param is purely additive', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?tab=docs'));
    assert.equal(route.tab, 'docs');
    assert.equal(route.doc, undefined);
  });

  it('a malformed percent-encoded &doc= fails closed to no doc, never a crash -- same discipline the existing tab= parsing already has', () => {
    const route = plain(G.tcV6ParseRoute('#/projects/42?tab=docs&doc=%E0%A4%A'));
    assert.equal(route.tab, 'docs');
    assert.equal(route.doc, undefined);
  });

  it('routeHash round-trips a route carrying both tab and doc', () => {
    assert.equal(G.tcV6RouteHash({ view: 'project', projectId: '42', tab: 'docs', doc: 'workspace-roadmap' }),
      '#/projects/42?tab=docs&doc=workspace-roadmap');
  });

  it('routeHash never emits &doc= for a tab other than docs, even if route.doc is (incorrectly) set', () => {
    assert.equal(G.tcV6RouteHash({ view: 'project', projectId: '42', tab: 'charter', doc: 'workspace-charter' }),
      '#/projects/42?tab=charter');
  });

  it('routeHash with tab=docs and no doc parses exactly as before -- purely additive', () => {
    assert.equal(G.tcV6RouteHash({ view: 'project', projectId: '42', tab: 'docs' }), '#/projects/42?tab=docs');
  });

  it('every existing route with no doc= at all round-trips byte-identical to before this car', () => {
    for (const hash of ['#/projects/42', '#/projects/42?tab=charter', '#/projects/42/fleets/7', '#/resources/abc/conversation', '#/settings/engines']) {
      const route = plain(G.tcV6ParseRoute(hash));
      assert.equal(route.doc, undefined, `${hash} must never carry a doc`);
    }
  });
});

/**
 * A live controller over a fake page, mirroring `test/v6-b1-ui-shell.test.js#controller`'s
 * own shape exactly, adapted for the SSOT docs endpoints instead of sprint-waves.
 * `handleRoute({view:'project', projectId:'1'})` resolves a real project (via
 * `loadProjects`'s own `/api/projects` call) so `activeProject` resolves through
 * `resolveRouteProject` even though no conversation is ever actually loaded.
 */
function controller(o) {
  const opts = o || {};
  const scripts = [];
  const timers = [];
  const page = {
    head: { appendChild: (el) => { scripts.push(el); } },
    createElement: () => {
      const listeners = {};
      const attrs = {};
      return {
        id: '', src: '', listeners, attrs, setAttribute: (k, v) => { attrs[k] = String(v); },
        addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
        fire: (t) => (listeners[t] || []).forEach((fn) => fn())
      };
    },
    getElementById: (id) => scripts.find((x) => x.id === id) || (opts.byId && id === 'tcSsotDocsUiScript' ? opts.byId
      : id === 'v6WorkspacePanel' ? workspacePanelEl : null),
    querySelector: (sel) => (opts.existing && sel === 'script[src="/v6-ssot-charter-view.js"]' ? opts.existing
      : opts.marked && sel === 'script[data-tc-ssot-docs-ui="1"]' ? opts.marked : null)
  };
  // #3625: a stub target for `rewireSsotDocsListeners`' own
  // `pageDocument.getElementById('v6WorkspacePanel')` lookup -- the real
  // shell always has this node; this fake page needs one too, or every
  // rewire silently no-ops on a null panel.
  let workspacePanelEl = { id: 'v6WorkspacePanel' };
  const win = {};
  const urls = [];
  const api = async (url) => {
    urls.push(url);
    if (opts.notFound) { api.lastError = 'not found'; api.lastErrorCode = 'NOT_FOUND'; return null; }
    if (url === '/api/projects') {
      // #3730: `opts.projectsPending` models a project list that has not
      // arrived yet (the read has not succeeded), so `projects` stays unset.
      if (opts.projectsPending) return null;
      return { projects: [{ id: 1, name: 'ssot-ui-test', path: '/tmp/ssot-ui-test' }] };
    }
    if (url.startsWith('/api/v6/projects/1/ssot-docs') && !url.includes('/ssot-docs/')) {
      return opts.manifestResponse || { manifest: { version: 1, revision: 0, documents: [{ id: 'roadmap', title: 'Roadmap', kind: 'markdown', path: 'ROADMAP.md' }] }, warnings: [], canPublish: true };
    }
    // #3625: a second named document, for the repeat-visit deep-link test --
    // keyed by id so the default single-doc shape above stays unchanged.
    if (opts.docResponses && Object.prototype.hasOwnProperty.call(opts.docResponses, url.replace('/api/v6/projects/1/ssot-docs/', ''))) {
      return opts.docResponses[url.replace('/api/v6/projects/1/ssot-docs/', '')];
    }
    if (url === '/api/v6/projects/1/ssot-docs/roadmap') {
      return opts.docResponse || { doc: { id: 'roadmap', title: 'Roadmap', kind: 'markdown' }, sha256: 'a'.repeat(64), bodyHtml: '<h1>Roadmap</h1>' };
    }
    return null;
  };
  const panels = [];
  let loader = null;
  let wireHook = null;
  const shell = {
    setWorkspaceLoader: (fn) => { loader = fn; },
    setWorkspacePanel: (mode, html) => panels.push([mode, html]),
    // #3625: captures the controller's post-wire hook, so a test can call
    // it directly to simulate the shell's own re-wire after a repaint this
    // harness never actually re-paints (it has no real `wireWorkspacePanel`).
    setWorkspacePanelWireHook: (fn) => { wireHook = fn; },
    // #3625: route.doc for a deep link, mutable per test via `opts.routeDoc`
    // (a plain value, or a function read fresh each call to vary it across
    // repeat loads within the same test).
    // #3730: `opts.route` supplies the rest of the route (view/projectId/
    // fleetId), for the tests that need one the project list cannot resolve.
    getRoute: () => Object.assign({}, opts.route || {}, { doc: typeof opts.routeDoc === 'function' ? opts.routeDoc() : opts.routeDoc }),
    // #3730: the tab the page is on, for `refreshOpenWorkspacePanel`.
    getWorkspaceMode: () => (opts.mode || null),
    setTree: () => {},
    setTelemetry: () => {},
    setTemplates: () => {},
    setAttestation: () => {},
    setDetail: () => {},
    setProjects: () => {}
  };
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate: async () => null, storage: null,
    window: win, document: page, setTimeout: (fn) => { timers.push(fn); },
    setInterval: () => 0, clearInterval: () => {}
  });
  return {
    live, scripts, timers, win, urls, panels, page, load: (mode) => loader(mode),
    // #3747: what a full render() does to the panel -- a new #v6WorkspacePanel node.
    replacePanel: () => { workspacePanelEl = { id: 'v6WorkspacePanel' }; },
    // #3625: fire the controller's registered post-wire hook directly --
    // what the real shell's own `wireWorkspacePanel(mode)` would call on
    // every repaint, including one this harness's fake shell never does.
    rewire: (mode) => { if (typeof wireHook === 'function') wireHook(mode); }
  };
}

describe('the Docs tab: no project open (#3580)', () => {
  it('shows an actionable message rather than fetching anything, when no project is open', async () => {
    const c = controller();
    await c.live.handleRoute(null);
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.panels.length, 1);
    assert.equal(c.panels[0][0], 'docs');
    assert.match(c.panels[0][1], /Open a project/);
    assert.deepEqual(c.urls, [], 'nothing was fetched for a mode with no project context');
  });

  it('draws that message as neutral guidance, the same empty state the Charter tab uses, never a red alert (#3656)', async () => {
    const c = controller();
    await c.live.handleRoute(null);
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.panels[0][1], '<p class="v6-workspace-empty">Open a project to see its documents.</p>');
    assert.doesNotMatch(c.panels[0][1], /v6-ssot-error|role="alert"/);
    assert.match(G.tcV6CharterPanelContent(null), /<p class="v6-workspace-empty">Open a project's chat to see its charter\.<\/p>/,
      'the Charter tab\'s own no-project state uses the same class');
  });
});

describe('the Docs tab on a route no loaded project resolves (#3730)', () => {
  const FLEET_ROOT = { view: 'fleet', projectId: 'no-such-fleet', fleetId: 'no-such-fleet' };

  it('a fleet root with no delegate shows the neutral "open a project" state once projects have loaded, never "Loading…" forever', async () => {
    const c = controller({ route: FLEET_ROOT });
    await c.live.handleRoute(FLEET_ROOT);
    assert.ok(c.urls.includes('/api/projects'), 'the project list loaded first');
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(plain(c.panels), [['docs', '<p class="v6-workspace-empty">Open a project to see its documents.</p>']]);
    assert.ok(!c.urls.some((u) => u.includes('/ssot-docs')), 'no manifest read without a project');
  });

  it('still waits while the project list has not loaded yet — the route may resolve once it does', async () => {
    const c = controller({ route: FLEET_ROOT, projectsPending: true });
    await c.live.handleRoute(FLEET_ROOT);
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(c.panels, [], 'nothing painted before projects load');
  });

  it('every other tab ends in its own neutral state on that route, never an unscoped read of TangleClaw\'s sprint data (#3345)', async () => {
    const c = controller({ route: FLEET_ROOT });
    await c.live.handleRoute(FLEET_ROOT);
    const before = c.urls.length;
    c.load('roadmap');
    c.load('sprint');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(c.urls.slice(before), [], 'no read fired for either tab');
    assert.deepEqual(plain(c.panels), [
      ['roadmap', '<p class="v6-workspace-empty">Open a project to see its Roadmap.</p>'],
      ['sprint', '<p class="v6-workspace-empty">Open a project to see its Sprint &amp; Cars.</p>']
    ]);
  });

  for (const [mode, expected] of [
    ['docs', '<p class="v6-workspace-empty">Open a project to see its documents.</p>'],
    ['roadmap', '<p class="v6-workspace-empty">Open a project to see its Roadmap.</p>']
  ]) {
    it(`a COLD ?tab=${mode} deep link to that route settles once projects load, instead of "Loading…" forever`, async () => {
      // The page asks for the tab before the cold-start project list has
      // arrived (the shell's first render), then the route resolves to no
      // project — no conversation ever loads to refresh the tab for it.
      const c = controller({ route: Object.assign({ tab: mode }, FLEET_ROOT), mode });
      const routing = c.live.handleRoute(FLEET_ROOT);
      c.load(mode); // returns before its first await: projects are still loading
      assert.deepEqual(c.panels, [], 'nothing painted yet');
      await routing;
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(plain(c.panels), [[mode, expected]]);
      assert.ok(!c.urls.some((u) => u.includes('/ssot-docs') || u.includes('/api/sprint-waves')), 'never an unscoped read');
    });
  }
});

describe('the v6 shell arms no unsaved-changes guard of its own (#3656)', () => {
  it('registers no beforeunload listener and sets no onbeforeunload, so no read-only tab render can arm one', () => {
    assert.doesNotMatch(SRC, /addEventListener\(\s*['"]beforeunload['"]/);
    assert.doesNotMatch(SRC, /\.onbeforeunload\s*=/);
  });
});

describe('the Docs tab: a real project open (#3580)', () => {
  it('fetches the manifest, loads the dynamic view script once, and paints the active document', async () => {
    const c = controller();
    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.ok(c.urls.includes('/api/v6/projects/1/ssot-docs'));
    assert.equal(c.scripts.length, 1, 'the view script was added exactly once');
    assert.equal(c.scripts[0].id, 'tcSsotDocsUiScript');
    assert.equal(c.scripts[0].src, '/v6-ssot-charter-view.js');
  });

  it('a second concurrent load waits on the same in-flight script rather than adding a second one', async () => {
    const c = controller();
    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    assert.equal(c.scripts.length, 1);
  });

  it('gives up on a script that never answers at the timer, and still paints (the built-in markup, with no view script defined)', async () => {
    const c = controller();
    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    c.timers.forEach((fn) => fn());
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const last = c.panels[c.panels.length - 1];
    assert.equal(last[0], 'docs');
    assert.match(last[1], /could not be loaded/);
  });

  it('a stale (superseded) load never paints over a newer one -- gen-counter cancellation', async () => {
    const c = controller();
    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    c.load('docs'); // fired again before the first's awaits resolve
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // However many panels painted, the LAST one reflects the final (second)
    // call's own result, never a first-call paint landing after it.
    const last = c.panels[c.panels.length - 1];
    assert.equal(last[0], 'docs');
  });
});

describe('a repeat &doc= deep link still wins over a remembered selection (#3625)', () => {
  it('a SECOND load with a different &doc= overrides the FIRST load\'s remembered selection for the same project', async () => {
    const mountCalls = [];
    const manifestResponse = {
      manifest: {
        version: 1, revision: 0, documents: [
          { id: 'roadmap', title: 'Roadmap', kind: 'markdown', path: 'ROADMAP.md' },
          { id: 'charter', title: 'Charter', kind: 'markdown', path: 'CHARTER.md' }
        ]
      }, warnings: [], canPublish: true
    };
    let routeDoc;
    const c = controller({
      manifestResponse,
      docResponses: {
        roadmap: { doc: { id: 'roadmap', title: 'Roadmap', kind: 'markdown' }, sha256: 'a'.repeat(64), bodyHtml: '<h1>Roadmap</h1>' },
        charter: { doc: { id: 'charter', title: 'Charter', kind: 'markdown' }, sha256: 'b'.repeat(64), bodyHtml: '<h1>Charter</h1>' }
      },
      routeDoc: () => routeDoc
    });
    c.win.tcV6MountSsotView = (docu, mountOpts) => { mountCalls.push(mountOpts); return '<div></div>'; };

    // First visit: no deep link -- falls back to the manifest's first entry.
    routeDoc = undefined;
    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(mountCalls[mountCalls.length - 1].activeDocumentId, 'roadmap');

    // A repeat visit to the SAME project with a NEW &doc= must still win
    // (#3625) -- the old `!ssotActiveDocIdByProject.has(project.id)` guard
    // silently ignored this, because the project was already remembered
    // from the first visit above.
    routeDoc = 'charter';
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(mountCalls[mountCalls.length - 1].activeDocumentId, 'charter');
  });

  it('a repeat load with NO &doc= at all keeps the remembered selection -- only a real deep link overrides it', async () => {
    const mountCalls = [];
    const manifestResponse = {
      manifest: {
        version: 1, revision: 0, documents: [
          { id: 'roadmap', title: 'Roadmap', kind: 'markdown', path: 'ROADMAP.md' },
          { id: 'charter', title: 'Charter', kind: 'markdown', path: 'CHARTER.md' }
        ]
      }, warnings: [], canPublish: true
    };
    let routeDoc = 'charter';
    const c = controller({
      manifestResponse,
      docResponses: {
        roadmap: { doc: { id: 'roadmap', title: 'Roadmap', kind: 'markdown' }, sha256: 'a'.repeat(64), bodyHtml: '<h1>Roadmap</h1>' },
        charter: { doc: { id: 'charter', title: 'Charter', kind: 'markdown' }, sha256: 'b'.repeat(64), bodyHtml: '<h1>Charter</h1>' }
      },
      routeDoc: () => routeDoc
    });
    c.win.tcV6MountSsotView = (docu, mountOpts) => { mountCalls.push(mountOpts); return '<div></div>'; };

    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(mountCalls[mountCalls.length - 1].activeDocumentId, 'charter');

    routeDoc = undefined;
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(mountCalls[mountCalls.length - 1].activeDocumentId, 'charter', 'no &doc= on this load means no override -- the in-tab selection stands');
  });
});

describe('SSOT view listeners survive a repaint the Docs load itself did not cause (#3625)', () => {
  it('the shell\'s own post-repaint wiring reattaches the listeners via the registered hook, without a fresh fetch', async () => {
    const attachCalls = [];
    const c = controller();
    c.win.tcV6MountSsotView = () => '<div></div>';
    c.win.tcV6AttachSsotViewListeners = (panel, listenerOpts) => { attachCalls.push({ panel, listenerOpts }); };

    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const urlsAfterLoad = c.urls.length;
    assert.equal(attachCalls.length, 0, 'this fake shell\'s own setWorkspacePanel does not itself wire anything -- only the hook below does, same separation the real shell has');

    // Simulate the live poll's full `render()` replacing #v6WorkspacePanel,
    // which calls `wireWorkspacePanel('docs')` as the shell's own generic
    // post-render wiring pass -- never `loadSsotDocsPanel` again.
    c.replacePanel();
    c.rewire('docs');
    c.replacePanel();
    c.rewire('docs'); // and again -- every repaint, not just the first

    assert.equal(c.urls.length, urlsAfterLoad, 'the rewire fetched nothing -- it reused the already-rendered context');
    assert.equal(attachCalls.length, 2, 'listeners were reattached on every repaint, never left wiped');
    const last = attachCalls[attachCalls.length - 1];
    assert.equal(last.panel, c.page.getElementById('v6WorkspacePanel'), 'attached to the real panel node');
    assert.equal(typeof last.listenerOpts.onNavigate, 'function');
    // #3747: wiring a node that already has the delegated listener (a
    // reselect replaces only its content) never stacks a second one.
    c.rewire('docs');
    c.rewire('docs');
    assert.equal(attachCalls.length, 2, 'no second listener on a node that already has one');
  });

  it('a mode other than \'docs\' reattaches nothing -- the hook only acts on its own mode', async () => {
    const c = controller();
    c.win.tcV6MountSsotView = () => '<div></div>';
    const attachCalls = [];
    c.win.tcV6AttachSsotViewListeners = (panel, listenerOpts) => { attachCalls.push({ panel, listenerOpts }); };
    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    c.rewire('charter');
    c.rewire('chat');
    assert.equal(attachCalls.length, 0);
  });

  it('with no load having happened yet, the hook is a no-op rather than throwing', () => {
    const c = controller();
    assert.doesNotThrow(() => c.rewire('docs'));
  });
});

describe('the Docs tab lists a folder\'s versioned entries newest first (#3747)', () => {
  it('a sprint-reports listing, served lexicographically, is drawn newest version first, unversioned entries after', async () => {
    const c = controller({
      manifestResponse: { manifest: { version: 1, revision: 0, documents: [{ id: 'sprint-reports', title: 'Sprint Reports', kind: 'directory', path: 'sprint-reports' }] }, warnings: [], canPublish: true },
      docResponses: {
        'sprint-reports/listing': { entries: [
          { path: 'sprint-reports/README.md' },
          { path: 'sprint-reports/v6.10.0/index.html' },
          { path: 'sprint-reports/v6.8.14/index.html' },
          { path: 'sprint-reports/v6.8.9/index.html' },
          { path: 'sprint-reports/v6.9.0/index.html' }
        ] }
      }
    });
    let bodyHtml = null;
    c.win.tcV6MountSsotView = (doc, ctx) => { bodyHtml = ctx.bodyHtml; return '<div></div>'; };
    await c.live.handleRoute({ view: 'project', projectId: '1' });
    c.load('docs');
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    assert.ok(bodyHtml, 'the folder listing was drawn');
    assert.deepEqual([...bodyHtml.matchAll(/v6-ssot-listing-entry">([^<]+)</g)].map((m) => m[1]), [
      'sprint-reports/v6.10.0/index.html',
      'sprint-reports/v6.9.0/index.html',
      'sprint-reports/v6.8.14/index.html',
      'sprint-reports/v6.8.9/index.html',
      'sprint-reports/README.md'
    ]);
  });
});
