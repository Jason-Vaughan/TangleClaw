'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell, TWO_GROUP_TREE, PANES } = require('./helpers/v6-shell');

describe('Car V659-W2-D: one-click fleet start (#3215)', () => {
  it('renders ▶ Start Fleet (N) when every member is offline', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([{ id: 11, name: 'TC-Lane-A', session: null }, { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }]);
    assert.match(root.innerHTML, /id="v6TreeStartFleet-f0-0" class="btn btn-primary btn-small v6-tree-start-fleet-btn"\s+data-start-fleet="f:tc-lane\/tc-lane">▶ Start Fleet \(2\)<\/button>/);
  });

  it('renders ▶ Start Offline (N) when some members are already running, and never touches them', () => {
    const settingsCalls = [];
    const startFleetCalls = [];
    const { doc, root, shell } = mountShell({
      tree: TWO_GROUP_TREE, storage: null,
      onStartFleet: (names) => startFleetCalls.push(names)
    });
    shell.setProjects([{ id: 11, name: 'TC-Lane-A', session: { active: true } }, { id: 12, name: 'TC-Lane-PM', session: null }, { id: 21, name: 'Medusa-PM', session: null }]);
    assert.match(root.innerHTML, /id="v6TreeStartFleet-f0-0"[^>]*>▶ Start Offline \(1\)<\/button>/);
    doc.getElementById('v6TreeStartFleet-f0-0').dispatch('click');
    assert.deepEqual(startFleetCalls, [['TC-Lane-PM']], 'TC-Lane-A (already live) is never included');
    void settingsCalls;
  });

  it('shows no Start Fleet button when every member of the fleet is already running', () => {
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    shell.setProjects([{ id: 11, name: 'TC-Lane-A', session: { active: true } }, { id: 12, name: 'TC-Lane-PM', session: { active: true } }, { id: 21, name: 'Medusa-PM', session: null }]);
    assert.doesNotMatch(root.innerHTML, /id="v6TreeStartFleet-f0-0"/);
    assert.match(root.innerHTML, /id="v6TreeStartFleet-f1-0"[^>]*>▶ Start Fleet \(1\)<\/button>/, 'Medusa Fleet, still offline, keeps its own button');
  });

  it('a flattened single-fleet project (its own row never separately shown, #3117) still gets its Start Fleet button, on the project row', () => {
    const tree = [{ id: 'solo', displayName: 'Solo Fleet', fleets: [{ id: 'solo', displayName: 'Solo Fleet',
      members: [{ seatId: '31', role: 'Solo-A' }, { seatId: '32', role: 'Solo-B' }] }] }];
    const { doc, root, shell } = mountShell({ tree, storage: null });
    shell.setProjects([{ id: 31, name: 'Solo-A', session: null }, { id: 32, name: 'Solo-B', session: null }]);
    assert.doesNotMatch(root.innerHTML, /id="v6TreeStartFleet-f0-0"/, 'no separate fleet row to put it on');
    assert.match(root.innerHTML, /id="v6TreeStartFleet-p0"[^>]*>▶ Start Fleet \(2\)<\/button>/);
  });

  it('the catch-all "Workspace Projects" bucket (not a fleet the operator made) gets no Start Fleet button', () => {
    const tree = [{ id: 'workspace', displayName: 'Workspace Projects', fleets: [{ id: 'workspace', displayName: 'Workspace Projects',
      members: [{ seatId: '41', role: 'Solo-One' }] }] }];
    const { doc, root, shell } = mountShell({ tree, storage: null });
    shell.setProjects([{ id: 41, name: 'Solo-One', session: null }]);
    assert.doesNotMatch(root.innerHTML, /v6-tree-start-fleet-btn/);
  });

  it('end-to-end: startFleetMembers launches sequentially, continuing past one member\'s refusal', async () => {
    const rows = [{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } }, { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }];
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/overview');
    const api = async (url) => (url === '/api/projects' ? { projects: rows } : null);
    const outcomes = { 'TC-Lane-A': false, 'TC-Lane-PM': true };
    const mutateCalls = [];
    const apiMutate = async (url) => {
      mutateCalls.push(url);
      const name = decodeURIComponent(url.replace('/api/sessions/', ''));
      if (!outcomes[name]) { api.lastError = `${name} refused`; api.lastBody = { error: api.lastError }; return null; }
      return { ok: true };
    };
    let shell = null;
    const pending = [];
    const G = loadV6Shell();
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      onStartFleet: (names) => pending.push(live.startFleetMembers(names))
    });
    pending.push(live.handleRoute(shell.getRoute()));
    await Promise.all(pending.splice(0));
    doc.getElementById('v6TreeStartFleet-f0-0').dispatch('click');
    await Promise.all(pending.splice(0));
    assert.deepEqual(mutateCalls, ['/api/sessions/TC-Lane-A', '/api/sessions/TC-Lane-PM'], 'both attempted, in order, despite the first failing');
    const aRow = /<li class="v6-shell-member"><a class="v6-shell-member-link is-failed"[\s\S]*?<\/li>/.exec(root.innerHTML);
    assert.ok(aRow, root.innerHTML);
    assert.match(aRow[0], /<span class="v6-status-pill--failed" title="Not started: TC-Lane-A refused">failed<\/span>/);
    const pmRow = /<li class="v6-shell-member"><a class="v6-shell-member-link is-offline"[\s\S]*?id="v6TreeLink-m0-0-1"[\s\S]*?<\/li>/.exec(root.innerHTML);
    assert.ok(pmRow, root.innerHTML);
    assert.doesNotMatch(pmRow[0], /v6-status-pill--failed/, 'TC-Lane-PM launched successfully, no failure recorded for it');
  });

  it('regression (#3215 R2 BLOCKING 1): works with the real zero-arg production wiring onStartFleet() { v6Live.startFleet(); } (public/ui.js), both from the sidebar and the Overview screen', async () => {
    const rows = [{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } }, { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }];
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/overview');
    const api = async (url) => (url === '/api/projects' ? { projects: rows } : null);
    const mutateCalls = [];
    const apiMutate = async (url) => { mutateCalls.push(url); return { ok: true }; };
    let shell = null;
    const pending = [];
    const G = loadV6Shell();
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      // The EXACT real wiring (public/ui.js:8756) -- no chat on screen,
      // no argument forwarded at all.
      onStartFleet() { pending.push(live.startFleet()); }
    });
    pending.push(live.handleRoute(shell.getRoute()));
    await Promise.all(pending.splice(0));
    doc.getElementById('v6TreeStartFleet-f0-0').dispatch('click');
    await Promise.all(pending.splice(0));
    assert.deepEqual(mutateCalls, ['/api/sessions/TC-Lane-A', '/api/sessions/TC-Lane-PM'], 'the sidebar button, via the zero-arg wiring');
    mutateCalls.length = 0;
    doc.getElementById('v6OverviewStartFleet-tc-lane').dispatch('click');
    await Promise.all(pending.splice(0));
    assert.deepEqual(mutateCalls, ['/api/sessions/TC-Lane-A', '/api/sessions/TC-Lane-PM'], 'the Overview button, via the SAME zero-arg wiring');
  });
});

describe('staggered fleet launch (#3352)', () => {
  const G = loadV6Shell();

  const makeController = (names, extraDeps) => {
    // `startFleetMembers` ends with `refresh()`, which reads `shell.getRoute()`
    // first and no-ops on a view-less route -- `{ view: null }` is enough to
    // let it return early without needing this stub to model a real route.
    const shell = { setWorkspaceLoader: () => {}, _consumePendingStartFleetMembers: () => null, getRoute: () => ({ view: null }) };
    const started = [];
    const mutateCalls = [];
    const api = async () => null;
    const apiMutate = async (url) => { mutateCalls.push(url); return { ok: true }; };
    const live = G.tcV6CreateLiveController(Object.assign({
      getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {}
    }, extraDeps));
    return { live, mutateCalls, started };
  };

  it('startFleetMembers pauses fleetStartDelayMs between launches, but never after the last one, when explicitly given', async () => {
    const sleeps = [];
    const { live, mutateCalls } = makeController(null, {
      fleetStartDelayMs: 2500,
      sleep: async (ms) => { sleeps.push(ms); }
    });
    await live.startFleetMembers(['TC-Lane-A', 'TC-Lane-PM', 'TC-Lane-B']);
    assert.deepEqual(mutateCalls, ['/api/sessions/TC-Lane-A', '/api/sessions/TC-Lane-PM', '/api/sessions/TC-Lane-B']);
    assert.deepEqual(sleeps, [2500, 2500], 'paused between launches 1->2 and 2->3, never after the last launch');
  });

  it('startFleetMembers never sleeps at all when fleetStartDelayMs is not given (old tests keep their old, instant speed)', async () => {
    let sleepCalls = 0;
    const { live, mutateCalls } = makeController(null, { sleep: async () => { sleepCalls++; } });
    await live.startFleetMembers(['TC-Lane-A', 'TC-Lane-PM']);
    assert.deepEqual(mutateCalls, ['/api/sessions/TC-Lane-A', '/api/sessions/TC-Lane-PM']);
    assert.equal(sleepCalls, 0, 'fleetStartDelayMs defaults to 0 unless explicitly given, regardless of deps.sleep being injected');
  });

  it('startFleetMembers never sleeps for a single-member batch (no "between launches" to pause for)', async () => {
    const sleeps = [];
    const { live } = makeController(null, { fleetStartDelayMs: 2500, sleep: async (ms) => { sleeps.push(ms); } });
    await live.startFleetMembers(['TC-Lane-A']);
    assert.deepEqual(sleeps, []);
  });

  it('startFleet\'s own direct member-loop (an open chat\'s "Start Fleet" button, not the sidebar bulk path) also staggers', async () => {
    // Mirrors `describe('chat start controls and delegate recognition
    // markup (#3053)')`'s own `mountStart`-style open-chat setup above,
    // but with `fleetStartDelayMs`/`sleep` injected directly so this test
    // stays self-contained rather than widening the shared helper's own
    // signature just for this one case.
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/projects/tc-lane');
    const liveStatus = { 10: true, 12: false, 14: false };
    const byName = { 'TC-Lane-A': 10, 'TC-Lane-PM': 12, 'TC-Lane-B': 14 };
    const rows = () => [
      { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: liveStatus[10] ? { active: true } : null },
      { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: liveStatus[12] ? { active: true } : null },
      { id: 14, name: 'TC-Lane-B', engine: { id: 'claude' }, session: liveStatus[14] ? { active: true } : null }
    ];
    const mutateCalls = [];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: rows() };
      const st = /^\/api\/sessions\/([^/]+)\/status$/.exec(url);
      if (st) { const id = byName[decodeURIComponent(st[1])]; return liveStatus[id] ? { active: true, sessionId: id * 100 } : { active: false }; }
      if (/conversation\/events/.test(url)) return { events: [] };
      return null;
    };
    const apiMutate = async (url) => {
      mutateCalls.push(url);
      const m = /^\/api\/sessions\/([^/]+)$/.exec(url);
      if (m) liveStatus[byName[decodeURIComponent(m[1])]] = true;
      return { ok: true };
    };
    const sleeps = [];
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {},
      fleetStartDelayMs: 2500, sleep: async (ms) => { sleeps.push(ms); }
    });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      onStartFleet: () => pending.push(live.startFleet())
    });
    pending.push(live.handleRoute(shell.getRoute()));
    while (pending.length) await pending.shift();
    doc.getElementById('v6ChatStartFleet').dispatch('click');
    while (pending.length) await pending.shift();
    doc.getElementById('v6ChatStartFleet').dispatch('click');
    while (pending.length) await pending.shift();
    assert.deepEqual(mutateCalls.slice().sort(), ['/api/sessions/TC-Lane-B', '/api/sessions/TC-Lane-PM'], 'both offline members started, TC-Lane-A (already live) skipped');
    assert.equal(mutateCalls.length, 2);
    assert.deepEqual(sleeps, [2500], 'one pause between the two members, none after the last');
  });
});

describe('the live controller renames the chat\'s target (#3071)', () => {
  /**
   * A controller over one offline project, with a scripted PATCH outcome.
   * @param {object|null} patchResult - What apiMutate resolves for the PATCH.
   * @param {string} [lastError]
   */
  function mountRename(patchResult, lastError) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    let rows = [{ id: 12, name: 'TC-Lane-A', engine: { id: 'claude' } }];
    const calls = [];
    const api = async (url) => {
      calls.push(`GET ${url}`);
      if (url === '/api/projects') return { projects: rows };
      if (/\/status$/.test(url)) return { active: false };
      return null;
    };
    api.lastError = null;
    const apiMutate = async (url, method, body) => {
      calls.push(`${method} ${url} ${JSON.stringify(body)}`);
      if (patchResult) rows = [{ id: 12, name: body.name, engine: { id: 'claude' } }];
      else api.lastError = lastError || null;
      return patchResult;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)), onRenameProject: (a, b) => pending.push(live.renameProject(a, b)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    const submit = async (value) => {
      doc.getElementById('v6ChatRename').dispatch('click');
      doc.getElementById('v6ChatRenameInput').value = value;
      doc.getElementById('v6ChatRenameForm').dispatch('submit');
      await settle();
    };
    return { root, calls, settle, submit };
  }
  const patches = (calls) => calls.filter((c) => c.startsWith('PATCH'));
  const status = (root) => (/<p id="v6ChatStatus" class="v6-chat-send-status is-(\w+)"[^>]*>([^<]*)</.exec(root.innerHTML) || []).slice(1);

  it('renames through PATCH /api/projects/<old>, then reloads so the header and sidebar show the new name', async () => {
    const m = mountRename({ project: { name: 'TC-Lane-Alpha' }, warnings: [] });
    await m.settle();
    const before = m.calls.filter((c) => c === 'GET /api/projects').length;
    await m.submit('TC-Lane-Alpha');
    assert.deepEqual(patches(m.calls), ['PATCH /api/projects/TC-Lane-A {"name":"TC-Lane-Alpha"}']);
    assert.ok(m.calls.filter((c) => c === 'GET /api/projects').length > before, 'the rows were reloaded');
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-Alpha<\/strong>/);
    assert.match(m.root.innerHTML, /TC-Lane-Alpha \(12\)/, 'the sidebar row too');
    assert.deepEqual(status(m.root), ['ok', 'Renamed TC-Lane-A to TC-Lane-Alpha.']);
  });

  it('reports the server\'s warnings with the rename', async () => {
    const m = mountRename({ project: { name: 'B' }, warnings: ['Update your scripts that name the old folder.'] });
    await m.settle();
    await m.submit('B');
    assert.deepEqual(status(m.root), ['warning', 'Renamed TC-Lane-A to B. Update your scripts that name the old folder.']);
  });

  it('a refusal shows the server\'s reason and changes nothing', async () => {
    const m = mountRename(null, 'Project "B" already exists');
    await m.settle();
    await m.submit('B');
    assert.equal(patches(m.calls).length, 1);
    assert.deepEqual(status(m.root), ['error', 'Not renamed: Project &quot;B&quot; already exists']);
    assert.match(m.root.innerHTML, /<strong>TC-Lane-A<\/strong>/);
  });

  it('an empty, unchanged or out-of-set name is refused here, with no request', async () => {
    const m = mountRename({ project: {}, warnings: [] });
    await m.settle();
    await m.submit('   ');
    assert.deepEqual(status(m.root), ['error', 'Not renamed: give TC-Lane-A a different name.']);
    await m.submit('TC-Lane-A');
    assert.deepEqual(status(m.root), ['error', 'Not renamed: give TC-Lane-A a different name.']);
    await m.submit('bad/name');
    assert.deepEqual(status(m.root), ['error', 'Not renamed: use only letters, digits, spaces, dashes and underscores.']);
    assert.deepEqual(patches(m.calls), []);
  });
});

describe('the controller asks before a rename that would orphan engine state (#3071, cumulative review R2)', () => {
  it('a refusal carrying the server\'s orphan-risk warning asks; Rename anyway resends with confirmOrphanRisk and completes', async () => {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    let rows = [{ id: 12, name: 'TC-Lane-A', engine: { id: 'claude' } }];
    const bodies = [];
    const api = async (url) => (url === '/api/projects' ? { projects: rows } : (/\/status$/.test(url) ? { active: false } : null));
    // Built by the server's own function, so a change to its wording fails here (cumulative review W4).
    const warning = require('../lib/workspace-rename-check').renameWarningFor(
      { hasOrphanRisk: true, affectedEngines: ['claude'], migrationSteps: ['mv ~/.claude/projects/-p-TC-Lane-A ~/.claude/projects/-p-B'] },
      '/p/TC-Lane-A', '/p/B');
    const apiMutate = async (url, method, body) => {
      bodies.push(JSON.parse(JSON.stringify(body)));
      if (!body.confirmOrphanRisk) { api.lastError = warning; return null; }
      rows = [{ id: 12, name: body.name, engine: { id: 'claude' } }];
      return { project: { name: body.name }, warnings: [] };
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null, setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)), onRenameProject: (a, b, o) => pending.push(live.renameProject(a, b, o)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    await settle();
    doc.getElementById('v6ChatRename').dispatch('click');
    doc.getElementById('v6ChatRenameInput').value = 'B';
    doc.getElementById('v6ChatRenameForm').dispatch('submit');
    await settle();
    assert.deepEqual(bodies, [{ name: 'B' }], 'the first try asks without confirmation');
    assert.match(root.innerHTML, /id="v6ChatRenameWarning"[^>]*>WARNING: renaming/);
    assert.match(root.innerHTML, /is-warning[^>]*>TC-Lane-A has engine state its rename would leave behind/);
    assert.match(root.innerHTML, /<input id="v6ChatRenameInput"[^>]*value="B"/);
    doc.getElementById('v6ChatRenameConfirm').dispatch('click');
    await settle();
    assert.deepEqual(bodies[1], { name: 'B', confirmOrphanRisk: true });
    assert.doesNotMatch(root.innerHTML, /id="v6ChatRenameForm"/);
    assert.match(root.innerHTML, /<strong>B<\/strong>/);
  });
});

describe('the history panel markup (#3066)', () => {
  const G = loadV6Shell();
  const hostile = '<img src=x onerror=alert(1)>';

  it('is reached from the sidebar clock, which is now live', () => {
    const { root, doc } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    assert.match(root.innerHTML, /id="v6SidebarFutureSlot"[^>]*aria-expanded="true" aria-pressed="true"[^>]*title="Hide chat history and recents"/);
    assert.match(root.innerHTML, /<section id="v6HistoryPanel"[^>]*>\s*<p class="v6-history-status" role="status">Open a chat to see its history\.<\/p>/);
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /id="v6HistoryPanel"/);
  });

  it('escapes every server value: member, session, date, hit location and line, sections and excerpts', () => {
    const chatView = { project: { id: 12, name: 'TC-Lane-A' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [] } };
    const { root, doc, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView }, onHistoryLoad: () => {} });
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    shell.setHistory({ status: 'ready', mode: 'search', q: hostile, member: hostile, fleet: { name: hostile, count: 2 },
      items: [{ member: hostile, sid: hostile, date: hostile, matchCount: 2, hits: [{ loc: hostile, line: hostile }] }],
      notes: [hostile],
      snapshot: { member: hostile, sid: hostile, date: hostile, sections: [{ name: hostile, body: hostile }], excerpts: [{ loc: hostile, snippet: hostile }], note: hostile } });
    const panel = root.innerHTML.slice(root.innerHTML.indexOf('<section id="v6HistoryPanel"'), root.innerHTML.indexOf('</section>', root.innerHTML.indexOf('<section id="v6HistoryPanel"')));
    assert.doesNotMatch(panel, /<img/);
    assert.ok((panel.match(/&lt;img src=x onerror=alert\(1\)&gt;/g) || []).length >= 12, 'every value shows escaped');
  });

  it('lists results by member and session, and says how many matched', () => {
    const chatView = { project: { id: 12, name: 'TC-Lane-A' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [] } };
    const { root, doc, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView }, onHistoryLoad: () => {} });
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    shell.setHistory({ status: 'ready', mode: 'search', q: 'deploy', member: 'TC-Lane-A', fleet: { name: 'TC-Lane', count: 2 },
      items: [{ member: 'TC-Lane-PM', sid: '1663', date: '2026-11-13', matchCount: 3, hits: [{ loc: 'Decisions', line: 'deploy on Friday' }] }] });
    assert.match(root.innerHTML, /<p class="v6-history-status" role="status">1 session match “deploy”<\/p>/);
    assert.match(root.innerHTML, /<button type="button" id="v6HistoryItem-0" class="v6-history-item">\s*<span class="v6-history-who">TC-Lane-PM<\/span> session #1663\s*<span class="v6-history-date">2026-11-13 · 3 hits<\/span><\/button><span class="v6-history-hit"><span class="v6-history-hit-loc">Decisions<\/span> deploy on Friday<\/span>/);
    assert.match(root.innerHTML, /<option value="fleet">Whole fleet \(TC-Lane\) · 2<\/option>/);
  });
});

describe('the history panel in the mounted shell (#3066)', () => {
  const chatView = { project: { id: 12, name: 'TC-Lane-A' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [] } };
  function mount(extra) {
    const loads = [];
    const opens = [];
    const m = mountShell(Object.assign({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView },
      onHistoryLoad: (f) => loads.push(plain(f)), onHistoryOpenSession: (p) => opens.push(plain(p)) }, extra || {}));
    return Object.assign(m, { loads, opens });
  }
  const snapshot = { member: 'TC-Lane-PM', sid: '1663', date: '2026-11-13', sections: [{ name: 'Decisions', body: 'Ship it on Friday.\nThen tag.' }], excerpts: [] };

  it('opening it loads the chat\'s recents (member scope, no query), and the form searches with what was set', () => {
    const m = mount();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    assert.deepEqual(m.loads, [{ scope: 'member', kind: 'summaries', q: '' }]);
    // #3207: context-specific animated ellipsis indicator, not static "Loading…" text.
    assert.match(m.root.innerHTML, /role="status"><span class="v6-loading-indicator" data-ellipsis-loading="true"><span class="v6-chat-activity-label">Retrieving history<\/span><span class="v6-chat-activity-dots" aria-hidden="true"><\/span><\/span><\/p>/);
    m.doc.getElementById('v6HistoryScope').value = 'fleet';
    m.doc.getElementById('v6HistoryKind').value = 'transcripts';
    m.doc.getElementById('v6HistorySearch').value = '  deploy ';
    m.doc.getElementById('v6HistoryForm').dispatch('submit');
    assert.deepEqual(m.loads[1], { scope: 'fleet', kind: 'transcripts', q: 'deploy' });
  });

  it('a result opens its session read-only, with the query', () => {
    const m = mount();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    m.shell.setHistory({ status: 'ready', mode: 'recents', member: 'TC-Lane-A', fleet: { name: 'TC-Lane', count: 2 },
      items: [{ member: 'TC-Lane-PM', sid: '1663', date: '2026-11-13', matchCount: 0, hits: [] }] });
    m.doc.getElementById('v6HistoryItem-0').dispatch('click');
    assert.deepEqual(m.opens, [{ member: 'TC-Lane-PM', sid: '1663', q: '', kind: 'summaries' }]);
  });

  it('Reference in chat adds the session\'s reference to this chat\'s message, after any text already typed', () => {
    const m = mount();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'Following up on';
    input.dispatch('input');
    m.shell.setHistory({ status: 'ready', mode: 'recents', member: 'TC-Lane-A', fleet: { name: 'TC-Lane', count: 2 }, items: [], snapshot });
    assert.match(m.root.innerHTML, /<div id="v6HistorySnapshot"[^>]*aria-label="TC-Lane-PM session 1663">/);
    m.doc.getElementById('v6HistoryReference').dispatch('click');
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*>Following up on\n\[TC-Lane-PM session #1663 · 2026-11-13\] Ship it on Friday\.<\/textarea>/);
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6ChatInput'));
  });

  it('a reference prefers the first transcript excerpt and is cut to 200 characters', () => {
    const m = mount();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    m.shell.setHistory({ status: 'ready', mode: 'search', q: 'x', member: 'A', fleet: { name: '', count: 1 }, items: [],
      snapshot: { member: 'A', sid: '7', sections: [{ name: 'S', body: 'summary' }], excerpts: [{ loc: 'user', snippet: 'y'.repeat(300) }] } });
    m.doc.getElementById('v6HistoryReference').dispatch('click');
    assert.match(m.root.innerHTML, new RegExp(`<textarea id="v6ChatInput"[^>]*>\\[A session #7\\] ${'y'.repeat(199)}…</textarea>`));
  });

  it('Close leaves the list and drops the snapshot', () => {
    const m = mount();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    m.shell.setHistory({ status: 'ready', mode: 'recents', member: 'A', fleet: { name: '', count: 1 },
      items: [{ member: 'A', sid: '7', date: '', matchCount: 0, hits: [] }], snapshot });
    m.doc.getElementById('v6HistorySnapshotClose').dispatch('click');
    assert.doesNotMatch(m.root.innerHTML, /id="v6HistorySnapshot"/);
    assert.match(m.root.innerHTML, /id="v6HistoryItem-0"/);
  });

  it('an open panel follows the chat to a new target and reloads its recents', () => {
    const m = mount();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    m.shell.setDetail({ kind: 'conversation', view: Object.assign({}, chatView, { project: { id: 21, name: 'Medusa-PM' } }) });
    assert.equal(m.loads.length, 2);
  });
});

describe('the live controller loads history (#3066)', () => {
  /**
   * A controller on TC-Lane-A, whose group also holds TC-Lane-PM.
   * @param {object} answers - URL -> response (null for a failure).
   */
  function mountHistory(answers) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const rows = [{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } }, { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }];
    const calls = [];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: rows };
      if (/\/api\/sessions\/[^/]+\/status$/.test(url)) return { active: false };
      if (url.startsWith('/api/continuity/')) {
        calls.push(url);
        const answer = answers[url];
        if (answer === null) { api.lastError = `refused ${url}`; return null; }
        return answer || { sessions: [] };
      }
      return null;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/11/conversation'), storage: null, setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)),
      onHistoryLoad: (f) => pending.push(live.loadHistory(f)), onHistoryOpenSession: (p) => pending.push(live.openHistorySession(p)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { root, doc, shell, calls, settle, live };
  }
  const rows = (root) => [...root.innerHTML.matchAll(/<span class="v6-history-who">([^<]*)<\/span> session #([^\s<]*)/g)].map((x) => `${x[1]}#${x[2]}`);

  it('member recents: one sessions read, newest first', async () => {
    const m = mountHistory({ '/api/continuity/TC-Lane-A/sessions': { sessions: [{ sid: '1', date: '2026-11-01' }, { sid: '2', date: '2026-11-09' }] } });
    await m.settle();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    await m.settle();
    assert.deepEqual(m.calls, ['/api/continuity/TC-Lane-A/sessions']);
    assert.deepEqual(rows(m.root), ['TC-Lane-A#2', 'TC-Lane-A#1']);
    assert.match(m.root.innerHTML, /2 recent sessions, newest first/);
  });

  it('a fleet search asks every member, merges the answers best match first, and names a member that failed', async () => {
    const m = mountHistory({
      '/api/continuity/TC-Lane-A/search?q=deploy&scope=transcripts': { sessions: [{ sid: '5', date: '2026-11-02', matchCount: 1, hits: [{ source: 'user', line: 'deploy?' }] }] },
      '/api/continuity/TC-Lane-PM/search?q=deploy&scope=transcripts': { sessions: [{ sid: '9', date: '2026-11-01', matchCount: 4, hits: [] }] }
    });
    await m.settle();
    await m.live.loadHistory({ scope: 'fleet', kind: 'transcripts', q: 'deploy' });
    assert.deepEqual(m.calls.sort(), ['/api/continuity/TC-Lane-A/search?q=deploy&scope=transcripts', '/api/continuity/TC-Lane-PM/search?q=deploy&scope=transcripts']);
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    await m.settle();
    await m.live.loadHistory({ scope: 'fleet', kind: 'transcripts', q: 'deploy' });
    assert.deepEqual(rows(m.root), ['TC-Lane-PM#9', 'TC-Lane-A#5'], 'four hits outrank one');
    const failing = mountHistory({ '/api/continuity/TC-Lane-PM/search?q=x': null, '/api/continuity/TC-Lane-A/search?q=x': { sessions: [{ sid: '1', date: '', matchCount: 1, hits: [] }] } });
    await failing.settle();
    failing.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    await failing.settle();
    await failing.live.loadHistory({ scope: 'fleet', kind: 'summaries', q: 'x' });
    assert.deepEqual(rows(failing.root), ['TC-Lane-A#1']);
    assert.match(failing.root.innerHTML, /<p class="v6-history-note">Could not read TC-Lane-PM&#39;s history: refused \/api\/continuity\/TC-Lane-PM\/search\?q=x<\/p>/);
  });

  it('opening a session shows its wrap summary and, for a query, the transcript lines that match', async () => {
    const m = mountHistory({
      '/api/continuity/TC-Lane-PM/sessions/9': { sid: '9', session: { date: '2026-11-01' }, summary: { meta: {}, sections: { Decisions: 'Ship Friday.', Delta: '' } } },
      '/api/continuity/TC-Lane-PM/sessions/9/transcript/search?q=ship': { available: true, excerpts: [{ role: 'assistant', timestamp: 't1', snippet: 'we ship' }] }
    });
    await m.settle();
    m.doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    await m.settle();
    await m.live.openHistorySession({ member: 'TC-Lane-PM', sid: '9', q: 'ship' });
    assert.match(m.root.innerHTML, /<strong>TC-Lane-PM · session #9<\/strong>\s*<span class="v6-history-date">2026-11-01<\/span>/);
    assert.match(m.root.innerHTML, /<strong>Decisions<\/strong><div>Ship Friday\.<\/div>/);
    assert.doesNotMatch(m.root.innerHTML, /<strong>Delta<\/strong>/, 'empty sections are left out');
    assert.match(m.root.innerHTML, /<span class="v6-history-hit-loc">assistant · t1<\/span> we ship/);
  });
});

describe('the history panel and rename warning are styled for the narrow sidebar (#3066, #3071)', () => {
  it('stacks the panel, gives results a 44px target, wraps long text, and keeps the rename warning\'s line breaks', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.v6-history \{\s*display: flex;\s*flex-direction: column;/);
    assert.match(css, /\.v6-history-item \{[^}]*min-height: 44px;[^}]*overflow-wrap: anywhere;/);
    assert.match(css, /\.v6-history-section > div \{\s*white-space: pre-wrap;/);
    assert.match(css, /\.v6-chat-rename-warning \{[^}]*white-space: pre-wrap;/);
  });
});

describe('history panel fixes from the cumulative review (#3066)', () => {
  const chatView = { project: { id: 12, name: 'TC-Lane-A' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [] } };

  it('W1: a transcript flagged for secrets is marked in the list and the snapshot, and its lines are never quoted into chat', () => {
    const loads = [];
    const { root, doc, shell } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView }, onHistoryLoad: (f) => loads.push(f) });
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    shell.setHistory({ status: 'ready', mode: 'search', q: 'k', member: 'A', fleet: { name: '', count: 1 },
      items: [{ member: 'A', sid: '7', date: '', matchCount: 1, secretsFlagged: true, hits: [] }],
      snapshot: { member: 'A', sid: '7', secretsFlagged: true, secretTypes: ['<aws>'], sections: [{ name: 'Decisions', body: 'Rotate the key.' }],
        excerpts: [{ loc: 'user', snippet: 'AKIA-SECRET-VALUE' }] } });
    assert.match(root.innerHTML, /<span class="v6-history-secret" title="Transcript flagged for possible secrets">⚠ secrets<\/span>/);
    assert.match(root.innerHTML, /<p class="v6-history-secret" role="note">⚠ This transcript was flagged for possible secrets \(&lt;aws&gt;\)\./);
    doc.getElementById('v6HistoryReference').dispatch('click');
    assert.match(root.innerHTML, /<textarea id="v6ChatInput"[^>]*>\[A session #7\] Rotate the key\.<\/textarea>/);
    assert.doesNotMatch(root.innerHTML.slice(root.innerHTML.indexOf('<textarea id="v6ChatInput"')), /AKIA-SECRET-VALUE<\/textarea>/);
  });

  it('W3: a refresh of the same chat keeps the panel and its snapshot; a rename of the member reloads it', () => {
    const loads = [];
    const { doc, shell, root } = mountShell({ tree: TWO_GROUP_TREE, storage: null, detail: { kind: 'conversation', view: chatView }, onHistoryLoad: (f) => loads.push(f) });
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    assert.equal(loads.length, 1);
    shell.setHistory({ status: 'ready', mode: 'recents', member: 'TC-Lane-A', fleet: { name: '', count: 1 }, items: [],
      snapshot: { member: 'TC-Lane-A', sid: '3', sections: [], excerpts: [] } });
    shell.setDetail({ kind: 'loading' });
    shell.setDetail({ kind: 'conversation', view: chatView });
    assert.equal(loads.length, 1, 'no reload for the same chat');
    assert.match(root.innerHTML, /id="v6HistorySnapshot"/, 'the snapshot survived the refresh');
    shell.setDetail({ kind: 'conversation', view: Object.assign({}, chatView, { project: { id: 12, name: 'TC-Lane-Alpha' } }) });
    assert.equal(loads.length, 2, 'a rename reloads');
  });
});

describe('the controller drops history answers that a newer request overtook (#3066, cumulative review W2)', () => {
  it('a slow earlier search never overwrites a newer one, and a late list never closes a snapshot opened after it', async () => {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const rows = [{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } }];
    const gates = {};
    const hold = (url) => new Promise((resolve) => { gates[url] = resolve; });
    const api = async (url) => {
      if (url === '/api/projects') return { projects: rows };
      if (/\/status$/.test(url)) return { active: false };
      if (url.startsWith('/api/continuity/')) return hold(url);
      return null;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/11/conversation'), storage: null, setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    while (pending.length) await pending.shift();
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    const tick = () => new Promise((r) => setImmediate(r));
    const slow = live.loadHistory({ scope: 'member', kind: 'summaries', q: 'old' });
    await tick();
    const fast = live.loadHistory({ scope: 'member', kind: 'summaries', q: 'new' });
    await tick();
    gates['/api/continuity/TC-Lane-A/search?q=new']({ sessions: [{ sid: '2', date: '', matchCount: 1, hits: [] }] });
    await fast;
    gates['/api/continuity/TC-Lane-A/search?q=old']({ sessions: [{ sid: '1', date: '', matchCount: 1, hits: [] }] });
    await slow;
    assert.match(root.innerHTML, /session #2/);
    assert.doesNotMatch(root.innerHTML, /session #1/, 'the overtaken answer was dropped');
    const list = live.loadHistory({ scope: 'member', kind: 'summaries', q: '' });
    await tick();
    const open = live.openHistorySession({ member: 'TC-Lane-A', sid: '2', q: '' });
    await tick();
    gates['/api/continuity/TC-Lane-A/sessions/2']({ sid: '2', session: {}, summary: { sections: { Decisions: 'kept' } } });
    await open;
    gates['/api/continuity/TC-Lane-A/sessions']({ sessions: [] });
    await list;
    assert.match(root.innerHTML, /id="v6HistorySnapshot"/, 'the late list did not close the snapshot');
    const slowOpen = live.openHistorySession({ member: 'TC-Lane-A', sid: '8', q: '' });
    await tick();
    const fastOpen = live.openHistorySession({ member: 'TC-Lane-A', sid: '9', q: '' });
    await tick();
    gates['/api/continuity/TC-Lane-A/sessions/9']({ sid: '9', session: {}, summary: { sections: { Decisions: 'nine' } } });
    await fastOpen;
    gates['/api/continuity/TC-Lane-A/sessions/8']({ sid: '8', session: {}, summary: { sections: { Decisions: 'eight' } } });
    await slowOpen;
    assert.match(root.innerHTML, /TC-Lane-A · session #9/, 'the newer session stays open');
    assert.doesNotMatch(root.innerHTML, /TC-Lane-A · session #8/);
  });
});

describe('the chat\'s own history button and the Open Hood path (#3066, #3073)', () => {
  const G = loadV6Shell();
  const chatView = (name) => ({ project: { id: 12, name: name || 'TC-Lane-A' }, sessionId: 1, events: [], chat: { mode: 'direct', status: 'active', members: [] } });

  it('Open Hood links to /session/<name>, the path the server serves, URL-encoded (#3073)', () => {
    const html = G.tcV6ConversationViewMarkup(chatView('TiLT v2'));
    assert.match(html, /v6-open-hood" href="\/session\/TiLT%20v2"/);
    assert.doesNotMatch(html, /session\.html\?project=/);
  });

  it('the chat actions carry a clock for this member\'s history, its name escaped', () => {
    const html = G.tcV6ConversationViewMarkup(chatView('a"<b>'));
    assert.match(html, /<button type="button" id="v6ChatHistory" class="btn btn-secondary btn-small v6-chat-icon-btn" title="History and recents for a&quot;&lt;b&gt;" aria-label="History and recents for a&quot;&lt;b&gt;"><span aria-hidden="true">🕓<\/span><\/button>/);
  });

  it('it opens the member\'s history in the sidebar, revealing a hidden sidebar and opening the phone drawer', () => {
    const loads = [];
    const storage = makeStorage({ tc_v6_sidebar_collapsed: 'true' });
    const { doc, root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage, detail: { kind: 'conversation', view: chatView() }, onHistoryLoad: (f) => loads.push(plain(f)) });
    assert.equal(shell.isSidebarCollapsed(), true);
    doc.getElementById('v6ChatHistory').dispatch('click');
    assert.equal(shell.isSidebarCollapsed(), false);
    assert.equal(storage.data.tc_v6_sidebar_collapsed, 'false');
    assert.equal(shell.isDrawerOpen(), true);
    assert.equal(shell.isHistoryOpen(), true);
    assert.deepEqual(loads, [{ scope: 'member', kind: 'summaries', q: '' }]);
    assert.match(root.innerHTML, /id="v6HistoryPanel"/);
  });

  it('a session flagged only on its session record still shows the secrets warning (verify observation)', async () => {
    const H = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const api = async (url) => {
      if (url === '/api/projects') return { projects: [{ id: 11, name: 'A', engine: { id: 'claude' } }] };
      if (/\/status$/.test(url)) return { active: false };
      if (url === '/api/continuity/A/sessions/old-1') return { sid: 'old-1', session: { secretsFlagged: true }, transcript: null, summary: { sections: { Decisions: 'd' } } };
      return { sessions: [] };
    };
    let shell = null;
    const pending = [];
    const live = H.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = H.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/11/conversation'), storage: null, setInterval: () => 0, clearInterval: () => {},
      onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    while (pending.length) await pending.shift();
    doc.getElementById('v6SidebarFutureSlot').dispatch('click');
    await live.openHistorySession({ member: 'A', sid: 'old-1', q: '' });
    assert.match(root.innerHTML, /<p class="v6-history-secret" role="note">⚠ This transcript was flagged for possible secrets/);
  });
});

describe('switchboard traffic leaves the conversation (#3076)', () => {
  const G = loadV6Shell();
  const run = (lines, known) => plain(G.tcV6ExtractLiveTurns(lines, 'claude', known || []));

  it('a wake typed into the pane is switchboard traffic, not the operator, with its wrapped lines joined', () => {
    // The real wake's words (lib/medusa-wake.js), wrapped as the pane shows them.
    const out = run(['> fix it', '⏺ Fixed. Shall I push?', '> [TangleClaw Switchboard] You have 2 unread Medusa message(s): tc message read.',
      '  Reply where an answer is needed, BEFORE marking it handled: tc message send']);
    assert.deepEqual(out.turns.map((t) => t.role), ['user', 'assistant']);
    assert.deepEqual(out.switchboard, [{ dir: 'in', text: '[TangleClaw Switchboard] You have 2 unread Medusa message(s): tc message read. Reply where an answer is needed, BEFORE marking it handled: tc message send' }]);
    assert.deepEqual(out.questions, ['Fixed. Shall I push?'], 'a wake does not answer the question');
  });

  it('a bare wake or TangleClaw notice line is traffic too (the fixture pane)', () => {
    assert.deepEqual(run(PANES.claude).switchboard, [{ dir: 'in', text: '[TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.' }]);
    assert.deepEqual(run(['[TangleClaw] Your workload report has expired']).switchboard, [{ dir: 'in', text: '[TangleClaw] Your workload report has expired' }]);
  });

  it('a tc message send in a tool line or a shell line is outbound traffic; prose that mentions it is a reply', () => {
    const out = run(['> reply to PM', '⏺ Bash(tc message send --in-reply-to m1 tc-lane-pm "done")', '  ⎿  received',
      '$ tc message send tc-lane-int "ready"', '⏺ I used tc message send to tell them.']);
    assert.deepEqual(out.switchboard.map((x) => x.dir), ['out', 'out']);
    assert.match(out.switchboard[0].text, /^⏺ Bash\(tc message send --in-reply-to m1/);
    assert.deepEqual(out.turns[1], { role: 'assistant', text: 'I used tc message send to tell them.' });
  });

  // #3383: a collapsed/truncated tool-call summary line can still match
  // MEDUSA_SEND's own regex but hand medusaSendTarget a fragment of the
  // summary's own chrome, never a real recipient.
  it('never extracts a fake recipient from a collapsed tool-summary line\'s own chrome', () => {
    const ctrlO = run(['⏺ Ran 2 commands (tc message read · tc message send --in...) (ctrl+o to expand)']);
    assert.equal(ctrlO.switchboard[0].to, null, '"(ctrl+o" is chrome, not a recipient');
    const truncated = run(['⏺ Ran 7 commands (+1 · ... · tc message send tang...: failed) (ctrl+o to expand)']);
    assert.equal(truncated.switchboard[0].to, null, '"tang...:" is a truncated fragment, not a recipient');
  });

  it('never extracts a recipient immediately followed by ": failed" even when it is otherwise a clean token', () => {
    const out = run(['⏺ Bash(tc message send tc-lane-pm : failed)']);
    assert.equal(out.switchboard[0].to, null);
  });

  it('still extracts a real recipient with hyphens and underscores, unaffected by the new validation', () => {
    const out = run(['⏺ Bash(tc message send tc-lane-pm_04 "status?")']);
    assert.equal(out.switchboard[0].to, 'tc-lane-pm_04');
  });

  // Critic R1 BLOCKING: the two tests above both reject via the candidate's
  // own shape regex ("(ctrl+o" and "tang...:" each contain a disallowed
  // character outright) -- neither ever exercises the OTHER check: an
  // ellipsis in a token SKIPPED to reach an otherwise shape-valid candidate
  // (here, a --in-reply-to flag's own truncated VALUE, not the candidate
  // itself).
  it('never extracts a shape-valid recipient when a skipped flag value was itself truncated', () => {
    const out = run(['⏺ Bash(tc message send --in-reply-to msg-123... tc-lane-pm "reply")']);
    assert.equal(out.switchboard[0].to, null, 'the truncated --in-reply-to value, though skipped, still means something upstream was cut off');
  });

  // #3383: reading, acking or closing the Medusa inbox is inbound sync
  // traffic — proof the session moved past its inbox even with no raw
  // [TangleClaw Switchboard] wake banner in the pane.
  it('tc message read/ack/close and /medusa/read are inbound switchboard sync, same as a real wake', () => {
    const read = run(['⏺ Bash(tc message read)']);
    assert.deepEqual(read.switchboard, [{ dir: 'in', text: '⏺ Bash(tc message read)' }]);
    const ack = run(['$ tc message ack abc123']);
    assert.deepEqual(ack.switchboard, [{ dir: 'in', text: '$ tc message ack abc123' }]);
    const close = run(['⏺ Bash(tc message close exchange-1)']);
    assert.deepEqual(close.switchboard, [{ dir: 'in', text: '⏺ Bash(tc message close exchange-1)' }]);
    const curl = run(['$ curl .../medusa/read']);
    assert.deepEqual(curl.switchboard, [{ dir: 'in', text: '$ curl .../medusa/read' }]);
  });

  it('clears a prior outbound wait once a read/ack/close line follows it, with no raw wake banner needed', () => {
    const out = run(['⏺ Bash(tc message send tc-lane-pm "status?")', '⏺ Bash(tc message read)']);
    assert.deepEqual(out.switchboard, [
      { dir: 'out', text: '⏺ Bash(tc message send tc-lane-pm "status?")', to: 'tc-lane-pm' },
      { dir: 'in', text: '⏺ Bash(tc message read)' }
    ]);
    const model = plain(G.tcV6WaitingOnModel({ switchboard: out.switchboard, turns: [] }, {}));
    assert.deepEqual(model.fleet, [], 'fleetWaitingList already clears on any dir:in item following a send');
  });

  it('a recorded wake leaves the stream and is listed Under the Hood, escaped; a pane copy of it is not listed twice', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2,
      events: [{ seq: 1, role: 'user', content: 'real ask' }, { seq: 2, role: 'user', content: '[TangleClaw Switchboard] <b>1</b> unread' }],
      chat: { status: 'active', members: [], live: { turns: [], switchboard: [
        { dir: 'in', text: '[TangleClaw Switchboard] <b>1</b> unread' }, { dir: 'out', text: 'tc message send x "<i>hi</i>"' }] } } });
    const stream = html.slice(html.indexOf('id="v6ChatStream"'), html.indexOf('id="v6ChatActivityDetails"'));
    assert.match(stream, /real ask/);
    assert.doesNotMatch(stream, /TangleClaw Switchboard/);
    const hood = html.slice(html.indexOf('id="v6ChatSwitchboard"'), html.indexOf('id="v6ChatUnderHood"'));
    assert.equal((hood.match(/is-in/g) || []).length, 1, 'the pane copy of a recorded wake is not repeated');
    assert.match(hood, /<li class="v6-chat-switchboard-item is-in"><span class="v6-chat-switchboard-dir">← in<\/span> <span class="v6-chat-switchboard-text">\[TangleClaw Switchboard\] &lt;b&gt;1&lt;\/b&gt; unread<\/span><\/li>/);
    assert.match(hood, /is-out[\s\S]*tc message send x &quot;&lt;i&gt;hi&lt;\/i&gt;&quot;/);
    assert.doesNotMatch(hood, /<b>|<i>/);
  });

  it('with no traffic the list says so', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [], chat: { status: 'active', members: [] } });
    assert.match(html, /<ol id="v6ChatSwitchboard"[^>]*><li class="v6-chat-switchboard-empty">No switchboard traffic on screen\.<\/li><\/ol>/);
  });
});

describe('the Medusa indicator in the chat header (#3076)', () => {
  const G = loadV6Shell();

  it('draws nothing before a status answers or where Medusa is not turned on', () => {
    assert.equal(G.tcV6MedusaIndicatorMarkup(null), '');
    assert.equal(G.tcV6MedusaIndicatorMarkup(undefined), '');
    assert.equal(G.tcV6MedusaIndicatorMarkup({ state: 'listening', unread: 2, enabled: false }), '');
  });

  it('shows both heads around an @ badge, which becomes the unread count', () => {
    const idle = G.tcV6MedusaIndicatorMarkup({ state: 'listening', unread: 0, enabled: true, inbound: 1, outbound: 0 });
    assert.match(idle, /<button type="button" id="v6ChatMedusa" class="v6-chat-medusa is-listening" aria-controls="v6ChatActivityDetails"/);
    assert.match(idle, /<img class="v6-medusa-head v6-medusa-head--in" src="\/medusa-head-left\.webp" alt=""[\s\S]*<span id="v6ChatMedusaBadge" class="v6-chat-medusa-badge" aria-hidden="true">@<\/span>[\s\S]*<img class="v6-medusa-head v6-medusa-head--out" src="\/medusa-head-right\.webp" alt=""/);
    assert.match(idle, /title="Medusa: listening · 0 unread · on screen: 1 in, 0 out — open Chat activity for the traffic"/);
    const mail = G.tcV6MedusaIndicatorMarkup({ state: 'listening', unread: 3 });
    assert.match(mail, /<span id="v6ChatMedusaBadge" class="v6-chat-medusa-badge has-unread" aria-hidden="true">3<\/span>/);
  });

  it('blinks the head for the direction traffic moved, and an unknown state reads as off', () => {
    assert.match(G.tcV6MedusaIndicatorMarkup({ state: 'listening', flowIn: true }), /class="v6-chat-medusa is-listening is-flow-in"/);
    assert.match(G.tcV6MedusaIndicatorMarkup({ state: 'listening', flowOut: true }), /class="v6-chat-medusa is-listening is-flow-out"/);
    assert.match(G.tcV6MedusaIndicatorMarkup({ state: '"><x' }), /class="v6-chat-medusa is-off"/);
  });

  it('escapes the listener error in its tip and label', () => {
    const html = G.tcV6MedusaIndicatorMarkup({ state: 'error', lastError: '"><img src=x onerror=alert(1)>', unread: '<b>' });
    assert.match(html, /title="Medusa: error \(&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;\) · 0 unread/);
    assert.doesNotMatch(html, /<img src=x|<b>/);
    // The count is read as a number before it is drawn, so a non-number reads as no mail.
    assert.match(html, /<span id="v6ChatMedusaBadge" class="v6-chat-medusa-badge" aria-hidden="true">@<\/span>/);
  });

  it('sits in the chat actions only while the session is live', () => {
    const view = (status) => G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: status === 'offline' ? null : 2, events: [],
      chat: { status, members: [], medusa: { state: 'listening', unread: 1 } } });
    assert.match(view('active'), /<div class="v6-chat-actions">\s*<span id="v6ChatMedusaSlot" class="v6-chat-medusa-slot"><button type="button" id="v6ChatMedusa"/);
    assert.doesNotMatch(view('offline'), /v6ChatMedusa/);
  });
});

describe('the Waiting on you queue (#3079)', () => {
  const G = loadV6Shell();
  const run = (lines, known) => plain(G.tcV6ExtractLiveTurns(lines, 'claude', known || []));

  it('collects every question in the newest reply, list markers stripped, not only the last line', () => {
    const out = run(['> plan it', '⏺ Three things first:', '  1. Should I branch from main?', '  2) Is the 7-file scope final?',
      '  - Do you want a PR now?', '  Then I start.']);
    assert.deepEqual(out.questions, ['Should I branch from main?', 'Is the 7-file scope final?', 'Do you want a PR now?']);
    assert.equal(out.question, null, 'the single-question field still reads the last line only');
  });

  it('an answer clears the queue even when the pane echoes a prompt that is already recorded', () => {
    const lines = ['⏺ Ready?', '> yes go'];
    assert.deepEqual(run(lines, ['yes go']).questions, []);
    assert.deepEqual(run(lines, []).questions, []);
  });

  it('only the trailing paragraph of the reply is read for questions (#3131): an earlier one is superseded', () => {
    const out = run(['> go', '⏺ Does this seem right? Let me explain why.', '', '  Should I proceed with the merge?']);
    assert.deepEqual(out.questions, ['Should I proceed with the merge?']);
  });

  it('a question asked before a wake still counts in full (#3082), only the CURRENT reply is trimmed to its trailing paragraph', () => {
    const wake = '> [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.';
    const out = run(['> fix it', '⏺ Shall I push?', wake, '⏺ First, a rhetorical one: did that help?', '', '  Also, should I open the PR now?']);
    assert.deepEqual(out.questions, ['Shall I push?', 'Also, should I open the PR now?']);
  });

  // #4027: the CLIs draw a blank row between a finished reply and the
  // composer. It used to move the last paragraph's start past the last line,
  // so in a real pane the list was empty. Each engine's own composer is drawn
  // here, since what is under the reply is what lost the question.
  it('still lists the closing question when blank rows follow the reply, on every engine (#4027)', () => {
    const asked = 'Shall I publish it now?';
    const rule = '─'.repeat(40);
    const panes = {
      claude: { reply: ['> go', '', '⏺ All green.', '', `  ${asked}`], under: ['', '✻ Cooked for 12s', '', rule, '❯ ', rule] },
      codex: { reply: ['', '› go', '', '• All green.', '', `  ${asked}`], under: ['', '', '› Ask Codex to do anything'] },
      antigravity: { reply: ['> go', '', '  All green.', '', `  ${asked}`], under: ['', rule, '> ', rule, '? for shortcuts'] },
      grok: { reply: ['❯ go', '', '  All green.', '', `  ${asked}`], under: ['', '╭────────╮', '│ ❯      │', '╰────────╯'] },
      aider: { reply: ['> go', '', 'All green.', '', asked], under: ['', '> '] }
    };
    for (const [engine, { reply, under }] of Object.entries(panes)) {
      const questions = (lines) => plain(G.tcV6ExtractLiveTurns(lines, engine, ['go'])).questions;
      assert.deepEqual(questions([...reply, '', '', '']), [asked], `${engine}: blank rows alone`);
      assert.deepEqual(questions([...reply, ...under]), [asked], `${engine}: its composer under them`);
    }
  });

  it('a blank row after the reply brings back no earlier paragraph, and an answer still clears the list (#4027)', () => {
    assert.deepEqual(run(['> go', '⏺ Does this seem right? Let me explain.', '', '  I will proceed.', '']).questions, []);
    assert.deepEqual(run(['⏺ Ready?', '', '> yes go', '']).questions, []);
  });

  it('a closing paragraph with several questions is listed whole, blank rows on both sides (#4027)', () => {
    const out = run(['> plan it', '⏺ Two things first:', '', '  1. Should I branch from main?', '  2. Do you want a PR now?', '']);
    assert.deepEqual(out.questions, ['Should I branch from main?', 'Do you want a PR now?']);
  });

  it('a question with a blank row before the next wake keeps waiting (#4027, #3082)', () => {
    const wake = '> [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.';
    assert.deepEqual(run(['> fix it', '⏺ Shall I push?', '', wake, '', '⏺ Acked.', '']).questions, ['Shall I push?']);
  });

  it('a row glued back onto a cut URL across a blank row stays in that paragraph (#4027)', () => {
    const out = run(['> go', '⏺ See https://example.com/a/', '', '  files, shall I merge it?']);
    assert.deepEqual(out.questions, ['See https://example.com/a/files, shall I merge it?']);
  });

  it('never reads a markdown-blockquoted line as the assistant asking a question (#3131)', () => {
    const asked = run(['> Should I deploy to prod?', '⏺ > Should I deploy to prod?', '  Yes, go ahead.']);
    assert.deepEqual(asked.questions, []);
    const quoted = run(['> go', '⏺ > Should I branch from main?', '  No — branch from the sprint branch instead.']);
    assert.deepEqual(quoted.questions, []);
  });

  it('never reads the operator\'s own words, echoed back without blockquote formatting, as a NEW question (#3131)', () => {
    const out = run(['> Should I deploy to prod?', '⏺ Should I deploy to prod? Yes, let\'s do it.', '  Should I also tag the release?'],
      ['Should I deploy to prod?']);
    assert.deepEqual(out.questions, ['Should I also tag the release?']);
  });

  it('a prompt typed live but never recorded still suppresses the assistant echoing it back later in the same read (PRR-B R1 blocking 3a)', () => {
    // No second argument to `run` — "Should I deploy to staging first?" is
    // never in knownUserTexts, the way a prompt typed straight into the
    // terminal (not through this chat) never is.
    const out = run(['> Should I deploy to staging first?', '⏺ Should I deploy to staging first? Sure, let\'s do that.',
      '  Should I tag the release after?']);
    assert.deepEqual(out.questions, ['Should I tag the release after?']);
  });

  it('matches a TRAILING fragment of a long recorded message, not just a prefix (PRR-B R1 blocking 3b)', () => {
    const out = run(['> review', '⏺ does the migration look safe to merge?', '  Also, should I run the smoke tests first?'],
      ['Please review the attached diff carefully — does the migration look safe to merge?']);
    assert.deepEqual(out.questions, ['Also, should I run the smoke tests first?'],
      'the echoed trailing fragment is excluded even though it is not a PREFIX of the recorded message');
  });

  // #3355 deliverable 3a: `openPrior` previously read each EARLIER turn's
  // (not just the current/last one's) FULL text, so a multi-paragraph
  // EARLIER reply's own superseded rhetorical '?' (from before its OWN
  // trailing paragraph) could resurface across a SECOND, later wake —
  // even though #3131 already established the CURRENT reply trims to its
  // trailing paragraph, that trim never applied to anything but the last
  // turn. Now every turn in `openPrior`'s range is trimmed to its own
  // trailing paragraph.
  it('a rhetorical "?" in an EARLIER paragraph of a PRIOR (not current) reply, now superseded by that same reply\'s own later paragraph, never resurfaces across a second wake (#3355)', () => {
    const wake = '> [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.';
    const out = run([
      '> fix it',
      '⏺ Does this seem risky? Let me think.',
      '',
      '  Shall I push?',
      wake,
      '⏺ Pushed now.',
      wake,
      '⏺ Also checking logs.'
    ]);
    assert.deepEqual(out.questions, ['Shall I push?'],
      'the first reply\'s own earlier paragraph ("Does this seem risky?") is superseded by its own later one and must not appear');
  });

  // #3355 deliverable 3b: a non-backticked JS ternary's own `?` previously
  // satisfied asksQuestion's sentence-ending lookahead purely because of
  // the SPACE that follows it in `cond ? a : b` — a declarative line that
  // happens to describe a ternary in prose (ending in `.`, not a real
  // question) was misread as "Waiting on: YOU". Verified empirically
  // against this exact fixture before writing the test: the matching
  // regex's lookahead set never matches a letter/digit directly after
  // `?`, so a NON-backticked URL query-param token (`?active=true`, no
  // space before the param name) never reached the lookahead either way
  // in realistic prose — the query-param strip this car also adds is kept
  // (harmless, matches the dispatch) but has no OBSERVABLE regression to
  // demonstrate in this function's actual lookahead semantics, so no
  // query-param-specific test is asserted here; asserting one would claim
  // signal that does not exist.
  it('a non-backticked JS ternary in a declarative (not actually asking) line never reads as a question (#3355)', () => {
    const out = run(['> check scope', '⏺ The scope resolves as current ? current.project : null if available.']);
    assert.equal(out.question, null);
    assert.deepEqual(out.questions, []);
  });

  it('a non-backticked JS ternary does not mask a REAL question elsewhere on the same line or a later line (#3355)', () => {
    const out = run(['> check scope', '⏺ It resolves as current ? current.project : null.', '', '  Should I widen the fallback?']);
    assert.deepEqual(out.questions, ['Should I widen the fallback?']);
  });

  // Critic cumulative BLOCKING (Car V669-W1-A): the first draft's ternary
  // strip matched ANY "? <prose> :" on one line, not just a real ternary,
  // so a genuine question immediately followed by a colon-prefixed
  // clarifying clause ("Checklist:", "Status:", "Options:" -- always
  // capitalized, unlike a real ternary's lowercase identifier branch) lost
  // its own trailing `?` and was silently read as not a question at all.
  it('a real question followed by a colon-prefixed, CAPITALIZED clarifying clause on the SAME line is never masked (#3355, Critic regression)', () => {
    const out = run(['> ship it', '⏺ Should we ship this? Checklist: tests, docs, changelog.']);
    assert.equal(out.question, 'Should we ship this? Checklist: tests, docs, changelog.');
  });

  it('a real question followed by other capitalized colon-prefixed clauses is never masked, lowercase ternary branches still strip (#3355)', () => {
    assert.equal(run(['> go', '⏺ Is this ready? Status: pending review.']).question, 'Is this ready? Status: pending review.');
    assert.equal(run(['> go', '⏺ Shall I proceed? Options: yes or no.']).question, 'Shall I proceed? Options: yes or no.');
    assert.equal(run(['> go', '⏺ It falls back to activeProject.groupId ? groupId : null when present.']).question, null);
  });

  // PRR-A R-Gate R2: a LOWERCASE-starting clarifying clause with no space
  // before its own colon ("maybe:") still slipped through the lowercase
  // check alone, since lowercase English words exist too. A real
  // ternary's `:` always has whitespace on both sides; a colon glued
  // directly to the preceding word is never code.
  it('a real question followed by a lowercase clarifying clause with NO space before its colon is never masked (#3355, PRR-A R-Gate R2)', () => {
    assert.equal(run(['> ship it', '⏺ Should we ship this? maybe: test first.']).question, 'Should we ship this? maybe: test first.');
  });

  // PRR-A R-Gate R4 through R6 each closed one no-space-before-colon
  // false-negative shape this way (requiring whitespace before the
  // colon; then keying off what precedes `?`; then a code-punctuation/
  // JS-literal check in the false branch) and each reopened another --
  // "isReady() ? proceed(): wait()" and "(for beta)? maybe: keep it."
  // are syntactically identical by every local signal tried, because
  // "0"/"true"/"null" are ordinary English words too, not just JS
  // literals. Settled (with PRR-A's explicit agreement) on accepting a
  // no-space-before-colon ternary as a rare, cosmetic false positive --
  // the safe failure direction -- rather than keep chasing a pattern
  // that cannot exist. A real question is NEVER masked by this choice;
  // these two document the accepted tradeoff, not a regression.
  it('a real JS ternary with NO space before its own colon is read as an open question -- an accepted tradeoff, not a regression (#3355)', () => {
    assert.equal(run(['> check scope', '⏺ The scope resolves as current ? current.project: null if available.']).question,
      'The scope resolves as current ? current.project: null if available.');
    assert.equal(run(['> check scope', '⏺ It resolves via isReady() ? proceed(): wait() when checked.']).question,
      'It resolves via isReady() ? proceed(): wait() when checked.');
  });

  it('a real question ending in a closing paren, followed by a CAPITALIZED or lowercase colon-prefixed clause, is never masked (#3355)', () => {
    assert.equal(run(['> ship it', '⏺ Should we ship (final build)? Status: pending.']).question, 'Should we ship (final build)? Status: pending.');
    assert.equal(run(['> ship it', '⏺ Do we need the fallback (for beta)? maybe: keep it.']).question, 'Do we need the fallback (for beta)? maybe: keep it.');
  });

  // The ternary operator referenced BY NAME ("a JS ternary ?") is
  // metalanguage, not a real question -- a separate, unambiguous case
  // that needs no colon/branch to recognize, so it is not part of the
  // ambiguity above.
  it('a bare reference to the ternary operator by name is never read as a question (#3355)', () => {
    assert.equal(run(['> explain', '⏺ The fix uses a JS ternary ? to pick a default.']).question, null);
    assert.equal(run(['> explain', "⏺ Is this a ternary? Let's check."]).question, "Is this a ternary? Let's check.");
  });

  // A quoted example question embedded inside an otherwise-declarative
  // sentence is the QUOTED TEXT's own question, not this line's -- the
  // Operator's own reported shape (#3355).
  it('a quoted example question inside an otherwise-declarative sentence is never read as this line asking (#3355)', () => {
    const out = run(['> ack', '⏺ Acknowledged TC-Lane-A commit and confirmed TC-Lane-A is now applying the fix ("Should we ship this? maybe: test first.") for R-Gate R3.']);
    assert.equal(out.question, null);
  });

  // The quoted-example strip's OTHER alternative (no surrounding parens
  // -- a quote preceded directly by a word and a space) needs its own
  // coverage, not just the parenthesized form above.
  it('a quoted example question with NO surrounding parens, inside an otherwise-declarative sentence, is never read as this line asking (#3355)', () => {
    const out = run(['> ack', '⏺ She asked "Should I proceed?" during standup.']);
    assert.equal(out.question, null);
  });

  // A quoted question at the very START of the line (common after bullet
  // stripping) is reached by neither the parenthesized nor the
  // mid-sentence alternative above, since nothing precedes the quote.
  it('a quoted example question at the very START of the line, followed by declarative text, is never read as this line asking (#3355, Operator-reported)', () => {
    const out = run(['> ack', '⏺ "Should I proceed?" is quoted text from the transcript.']);
    assert.equal(out.question, null);
  });

  it('a declarative line naming both the ternary metalanguage and a bare query-param token is never read as a question (#3355, Operator-reported)', () => {
    const out = run(['> ship it', '⏺ Waiting on: YOU question false-positive fix (JS ternary ?, URL query params ?projectId=, and prior-turn body paragraphs after a Medusa wake)']);
    assert.equal(out.question, null);
  });

  it('numbers several questions, escapes each, and gives each a dismiss button', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [{ role: 'assistant', text: 'x' }], questions: ['A <b>?', 'B?'] } } });
    assert.match(html, /<div id="v6ChatQuestion" class="v6-chat-question is-asking"/);
    assert.match(html, /<span class="v6-chat-question-badge" aria-hidden="true">1-<\/span> <span class="v6-chat-question-text">A &lt;b&gt;\?<\/span>/);
    assert.match(html, /<span class="v6-chat-question-badge" aria-hidden="true">2-<\/span> <span class="v6-chat-question-text">B\?<\/span>/);
    assert.match(html, /id="v6ChatQuestionDismiss0" data-index="0" title="Dismiss this question" aria-label="Dismiss question 1"/);
    assert.match(html, /id="v6ChatQuestionDismiss1"/);
    assert.doesNotMatch(html, /<b>/);
  });

  it('one question carries no badge', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [], questions: ['Only?'] } } });
    assert.doesNotMatch(html, /v6-chat-question-badge/);
    assert.match(html, /<span class="v6-chat-question-text">Only\?<\/span>/);
  });

  /** A shell showing a chat whose newest reply asks two questions. */
  function mountQuestions(onSendChat) {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: null, onSendChat });
    const live = { turns: [{ role: 'assistant', text: 'One?\nTwo?' }], questions: ['One?', 'Two?'] };
    shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [], live } } });
    return { shell, doc, root, live };
  }

  it('✕ dismisses one question, and a poll reading the same reply does not bring it back', () => {
    const m = mountQuestions();
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    const q = m.doc.getElementById('v6ChatQuestion');
    assert.doesNotMatch(q.innerHTML, /One\?/);
    assert.match(q.innerHTML, /Two\?/);
    m.shell.setLive({ peek: null, live: m.live });
    assert.doesNotMatch(m.doc.getElementById('v6ChatQuestion').innerHTML, /One\?/);
  });

  it('the same words asked in a later reply show again, once the first was answered', () => {
    const m = mountQuestions();
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'user', text: 'ok' }], questions: [] } });
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'New reply. One?' }], questions: ['One?'] } });
    assert.match(m.doc.getElementById('v6ChatQuestion').innerHTML, /One\?/);
  });

  it('the same words asked in the very next reply show, with no empty poll between (PRR-B R1)', () => {
    const m = mountQuestions();
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'user', text: 'u1' }, { role: 'assistant', text: 'One?' }], questions: ['One?'] } });
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    assert.doesNotMatch(m.doc.getElementById('v6ChatQuestion').innerHTML, /One\?/);
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'user', text: 'u1' }, { role: 'assistant', text: 'One?' },
      { role: 'user', text: 'u2' }, { role: 'assistant', text: 'Still: One?' }], questions: ['One?'] } });
    assert.match(m.doc.getElementById('v6ChatQuestion').innerHTML, /One\?/);
  });

  it('a dismissal holds while the same reply grows, by a wake or by more text (Critic W2)', () => {
    const m = mountQuestions();
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'One?\nTwo?\nAnd a reply to the wake.' }], questions: ['One?', 'Two?'] } });
    const html = m.doc.getElementById('v6ChatQuestion').innerHTML;
    assert.doesNotMatch(html, /One\?/);
    assert.match(html, /Two\?/);
  });

  it('a failed read of the pane does not spend a dismissal (second review, W1)', () => {
    const m = mountQuestions();
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    m.shell.setLive({ peek: { error: 'x' }, live: null });
    m.shell.setLive({ peek: { error: 'x' }, live: { turns: [], question: null, activity: 'Working' } });
    m.shell.setLive({ peek: null, live: m.live });
    assert.doesNotMatch(m.doc.getElementById('v6ChatQuestion').innerHTML, /One\?/);
  });

  it('a poll that changes nothing leaves the question slot, and the ✕ that has focus, alone (Critic W1)', () => {
    const m = mountQuestions();
    const q = m.doc.getElementById('v6ChatQuestion');
    let writes = 0;
    let html = q.innerHTML;
    Object.defineProperty(q, 'innerHTML', { configurable: true, get: () => html, set: (v) => { writes++; html = v; } });
    m.shell.setLive({ peek: null, live: m.live });
    m.shell.setLive({ peek: null, live: m.live });
    assert.equal(writes, 0);
  });

  it('dismissing a question moves focus to the ✕ now in its place, then to the message box', () => {
    const m = mountQuestions();
    m.doc.getElementById('v6ChatQuestionDismiss1').dispatch('click');
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6ChatQuestionDismiss0'));
    m.doc.getElementById('v6ChatQuestionDismiss0').dispatch('click');
    assert.equal(m.doc.activeElement, m.doc.getElementById('v6ChatInput'));
  });

  it('sending a reply clears the queue, once the send really goes', () => {
    const sent = [];
    const m = mountQuestions((t) => sent.push(t));
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'both yes';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    assert.deepEqual(sent, ['both yes']);
    // Restated by #3082: a press that sends nothing (a send still on its way) must not clear it,
    // so the queue clears when the controller begins the send.
    m.shell.beginSend(12, 'both yes', 1);
    const q = m.doc.getElementById('v6ChatQuestion');
    assert.equal(q.innerHTML, '');
    assert.equal(q.className, 'v6-chat-question');
  });
});

describe('Codex TUI chrome never leaks into the chat stream as fake bubbles (#3355, Operator-reported)', () => {
  const G = loadV6Shell();
  const run = (lines, known) => plain(G.tcV6ExtractLiveTurns(lines, 'codex', known || []));

  it('a completed-turn timing recap with a bare clock time (no "done") after the middle dot is chrome, not a new reply', () => {
    const out = run(['> go', '⏺ Done.', 'Worked for 2m 9s · 11:11', '› ']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'Done.' }
    ]);
    assert.equal(out.activity, null);
  });

  it('Codex\'s own non-empty input-box placeholder is never read as the operator speaking', () => {
    const out = run(['> go', '⏺ Working...', '› Ask Codex to do anything']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'Working...' }
    ], 'no spurious third user turn from the placeholder text');
  });

  it('Codex\'s own middle-dot status bar footer is chrome, not a new reply', () => {
    // As Codex draws it: under its composer (the real captures in
    // _codex-visible-pane-fixtures.js). Since #3470 the bar is footer-only, so
    // a bar-shaped line with no composer under it is kept as a possible reply
    // (advisor-chat-stream.test.js, R-Gate 7).
    const out = run(['> go', '⏺ Done.', '› Ask Codex to do anything', '',
      'GPT-5.6-Sol medium · Ready · never · Context 56% left · weekly 99% left      Goal stalled (/goal resume)']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'Done.' }
    ]);
  });
});
