'use strict';

/*
 * #3454 (Car v683-W1-A): the v6 Chat header's own "▶ Start <Fleet> (N
 * offline)" count and `startFleet()`'s own offline list are built once
 * from `current.ctx.members`/`current.view.chat.members`, a snapshot
 * `chatContext()` takes only on navigation. A periodic `loadProjects()`
 * + `showProjects()` sidebar refresh updates the sidebar's own `projects`/
 * `tree`, but never re-synced that snapshot — so the header count, and
 * `startFleet()`'s choice of who to POST a launch to, could go stale for
 * the rest of a visit (`public/v6-shell.js`).
 *
 * Covers, from the issue body and its own follow-up comment:
 *   1. `resyncCurrentMembersLiveness()`, wired into `showProjects()`.
 *   2. `tcV6ConversationViewMarkup`'s offline count resolved from the
 *      shell's own fresh `chat.knownProjects`, not the stale snapshot.
 *   3. `startFleet()`'s own fresh-`projects` double-check before POSTing.
 *   4. (first review round, PRR-B B1) all three of the above must give
 *      `session.active === null` (#3405's transient tmux status-check
 *      timeout) the same conservative-live reading `memberIndicators()`
 *      already does — never offline — whether or not the member was
 *      ever confirmed active before.
 *
 * The addendum (`memberIndicators()`'s offline engine/model mismatch) is
 * covered directly against the exported global in
 * `test/v6-b1-ui-shell.test.js`'s own pre-existing `tcV6MemberIndicators`
 * describe block, per this car's PR body — kept out of this file so that
 * one describe block stays the single source of truth for that function,
 * rather than forking a second one here.
 *
 * Same harness pattern as `test/v6-b1-ui-shell.test.js`'s own `mountChat`
 * (full module via `vm.runInContext`, DOM via `test/_mini-dom.js`, a real
 * `timers` array standing in for `setInterval`) — kept self-contained
 * here per this car's own exclusive file ownership.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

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
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    }
  };
}

function makeStorage(seed) {
  const data = Object.assign(Object.create(null), seed || {});
  return {
    data,
    getItem(key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem(key, value) { data[key] = String(value); },
    removeItem(key) { delete data[key]; }
  };
}

// `true` -> confirmed live; `false`/omitted -> confirmed offline (no
// session at all); `'unknown'` -> #3405's transient tmux status-check
// timeout (`session.active === null`), never evidence the session
// actually stopped, whether or not it was ever confirmed live before.
function sessionFor(state) {
  if (state === true) return { active: true };
  if (state === 'unknown') return { active: null };
  return null;
}

// A 3-member "TC-Lane" fleet: a -PM delegate (the default delegate, per
// `tcV6ResolveDelegateProject`'s own existing contract) plus two ordinary
// members. All share the dash-prefixed naming convention
// `synthesizeTreeFromProjects` groups into one logical fleet.
function fleetRows(aState, bState) {
  return [
    { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: sessionFor(aState) },
    { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: { active: true } },
    { id: 14, name: 'TC-Lane-B', engine: { id: 'claude' }, session: sessionFor(bState) }
  ];
}

/**
 * A shell wired to a live controller the way `public/ui.js` wires them,
 * with a real, mutable `map` (so a test can change a poll's own next
 * response) and a real `timers` array standing in for `setInterval`
 * (mirrors `test/v6-b1-ui-shell.test.js`'s own `mountChat`).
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
    '/api/projects': { projects: fleetRows(false, false) },
    '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 900, idle: false },
    '/api/v6/projects/12/sessions/900/conversation/events': { events: [] },
    '/api/v6/projects/12/sessions/900/conversation/events?includeDeleted=1': { events: [] },
    '/api/v6/projects/12/sessions/900/attestations': { attestations: [] },
    '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: [] },
    '/api/sessions/TC-Lane-PM/medusa/status': { enabled: false }
  }, o.map || {});
  const api = async (url) => {
    calls.push(url);
    const v = map[url];
    return typeof v === 'function' ? v(url) : (v === undefined ? null : v);
  };
  api.lastError = null;
  const mutateCalls = [];
  const apiMutate = async (url, method, body) => {
    mutateCalls.push({ url, method, body });
    // #3618: a test may hold a launch POST in flight (or refuse it).
    return o.apiMutate ? o.apiMutate(url, method, body, api) : { ok: true };
  };
  const timers = [];
  const storage = o.storage || makeStorage();
  let shell = null;
  const pending = [];
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate, storage,
    setInterval: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
    clearInterval: (id) => { if (timers[id]) timers[id].cleared = true; }
  });
  shell = G.tcCreateV6Shell(doc, {
    root, window: win, storage,
    onRender: (route) => pending.push(live.handleRoute(route))
  });
  pending.push(live.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); };
  // `SIDEBAR_EVERY_POLLS` (3): the sidebar refresh only piggybacks onto
  // every 3rd tick of the chat's own live poll, not every tick — fire
  // each running timer 3 times to guarantee at least one of them lands.
  const SIDEBAR_EVERY_POLLS = 3;
  /** Fire every still-running timer through one full sidebar-piggyback cycle. */
  const firePolls = async () => {
    for (let i = 0; i < SIDEBAR_EVERY_POLLS; i++) {
      for (const t of timers.filter((x) => !x.cleared)) await t.fn();
    }
    await settle();
  };
  return { G, shell, root, doc, win, live, calls, mutateCalls, map, timers, firePolls, settle };
}

describe('the chat header\'s own offline count stays in sync with the sidebar\'s own polled liveness (#3454)', () => {
  it('"(2 offline)" drops to hidden once a background poll reports both members live, with no navigation or full refresh', async () => {
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /▶ Start TC-Lane \(2 offline\)/, 'both A and B start offline');
    assert.ok(m.timers.length > 0, 'at least one background poll is running');

    m.map['/api/projects'] = { projects: fleetRows(true, true) };
    await m.firePolls();

    assert.doesNotMatch(m.root.innerHTML, /v6ChatStartFleet/, 'the offline button disappears once nobody is left to start');
    assert.doesNotMatch(m.root.innerHTML, /offline\)/, 'no stale "(N offline)" text survives the poll');
  });

  it('the count narrows one member at a time, matching a real staggered recovery', async () => {
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /\(2 offline\)/);

    m.map['/api/projects'] = { projects: fleetRows(true, false) }; // only A comes back
    await m.firePolls();
    assert.match(m.root.innerHTML, /▶ Start TC-Lane \(1 offline\)/);

    m.map['/api/projects'] = { projects: fleetRows(true, true) }; // now B too
    await m.firePolls();
    assert.doesNotMatch(m.root.innerHTML, /offline\)/);
  });

  it('a poll reporting someone newly OFFLINE also updates the count upward, not just downward', async () => {
    const m = mountChat({ map: { '/api/projects': { projects: fleetRows(true, true) } } });
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /offline\)/, 'both start live, so no offline button at all');

    m.map['/api/projects'] = { projects: fleetRows(false, true) }; // A drops offline
    await m.firePolls();
    assert.match(m.root.innerHTML, /▶ Start TC-Lane \(1 offline\)/);
  });
});

describe('startFleet() never POSTs to a member a fresh poll already reports live (#3454)', () => {
  it('after a background poll reports both offline members live, clicking Start Fleet issues zero launch POSTs', async () => {
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /\(2 offline\)/);

    m.map['/api/projects'] = { projects: fleetRows(true, true) };
    await m.firePolls();

    await m.live.startFleet();
    await m.settle();
    const launches = m.mutateCalls.filter((c) => c.method === 'POST' && /^\/api\/sessions\//.test(c.url));
    assert.deepEqual(launches, [], 'nothing was launched — both members are already running');
  });

  it('still starts a member a poll has not yet caught up on reporting live', async () => {
    const m = mountChat();
    await m.settle();
    await m.live.startFleet();
    await m.settle();
    const launches = m.mutateCalls.filter((c) => c.method === 'POST' && /^\/api\/sessions\//.test(c.url));
    assert.deepEqual(launches.map((c) => c.url).sort(), ['/api/sessions/TC-Lane-A', '/api/sessions/TC-Lane-B'].sort());
  });

  it('starts only the member still genuinely offline once the other has already come back', async () => {
    const m = mountChat();
    await m.settle();
    m.map['/api/projects'] = { projects: fleetRows(true, false) }; // A recovers on its own
    await m.firePolls();
    assert.match(m.root.innerHTML, /\(1 offline\)/);

    await m.live.startFleet();
    await m.settle();
    const launches = m.mutateCalls.filter((c) => c.method === 'POST' && /^\/api\/sessions\//.test(c.url));
    assert.deepEqual(launches.map((c) => c.url), ['/api/sessions/TC-Lane-B']);
  });
});

// #3405/PRR-B B1 (revision on #3454's first review round): a transient
// tmux status-check timeout (`session.active === null`) is not evidence
// a member actually stopped — `memberIndicators()` already gives it this
// same conservative reading. The first draft of `resyncCurrentMembers-
// Liveness`/`conversationViewMarkup`'s fresh-liveness lookup/`startFleet`'s
// fresh guard all used a strict `active === true` check instead, which
// would have counted a mid-poll timeout as offline and let `startFleet()`
// POST a launch at a session that might still be running. No prior
// confirmed-active state is needed to trigger this — the very FIRST poll
// a member's row ever appears in can read `active: null`.
describe('a transient tmux status-check timeout (active: null) is never read as offline (#3405, PRR-B B1 on #3454)', () => {
  it('the header shows no offline count for a member whose very first poll reads active: null', async () => {
    const m = mountChat({ map: { '/api/projects': { projects: fleetRows('unknown', true) } } });
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /offline\)/, 'a transient unknown read is not an offline count');
  });

  it('startFleet() never POSTs to a member whose freshest known row reads active: null', async () => {
    // Start genuinely offline, confirm it would normally be targeted...
    const m = mountChat();
    await m.settle();
    assert.match(m.root.innerHTML, /\(2 offline\)/);
    // ...then a poll reports it transiently unknown, never confirmed offline again.
    m.map['/api/projects'] = { projects: fleetRows('unknown', true) };
    await m.firePolls();
    assert.doesNotMatch(m.root.innerHTML, /offline\)/, 'unknown is not offline, so the count/button disappear');

    await m.live.startFleet();
    await m.settle();
    const launches = m.mutateCalls.filter((c) => c.method === 'POST' && /^\/api\/sessions\//.test(c.url));
    assert.deepEqual(launches, [], 'nothing was launched at a member read as transiently unknown');
  });
});

describe('switching chats while a launch is in flight never leaks a "Starting…" pill (#3618)', () => {
  /**
   * A launch POST held open until the test settles it.
   * @returns {{promise: Promise, resolve: Function}}
   */
  function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  }

  /**
   * Open TC-Lane-A's offline chat, click its hero Start, switch to TC-Lane-B's
   * chat before the POST answers, then settle the POST with `outcome`.
   * @param {'ok'|'refused'} outcome
   * @returns {Promise<object>} The mounted harness.
   */
  async function startThenSwitch(outcome) {
    const launch = deferred();
    const m = mountChat({
      initialHash: '#/resources/10/conversation',
      apiMutate: (url, method, body, api) => (method === 'POST' && url === '/api/sessions/TC-Lane-A' ? launch.promise.then(() => {
        if (outcome === 'ok') return { ok: true };
        api.lastError = 'Stranded wraps need acknowledging';
        api.lastBody = { error: api.lastError };
        return null;
      }) : { ok: true })
    });
    await m.settle();
    const started = m.live.startSession('TC-Lane-A');
    assert.match(m.root.innerHTML, /class="v6-chat-offline-hero is-starting"/, 'the launch shows Starting… while its POST is in flight');
    m.win.location.hash = '#/resources/14/conversation';
    await m.settle();
    assert.match(m.root.innerHTML, /v6-status-pill--starting/, 'once switched away, TC-Lane-A\'s sidebar row reads Starting… while the POST is still in flight');
    launch.resolve();
    await started;
    await m.settle();
    return m;
  }

  it('a launch that SUCCEEDS after the switch clears the sidebar row\'s Starting… pill', async () => {
    const m = await startThenSwitch('ok');
    assert.doesNotMatch(m.root.innerHTML, /v6-status-pill--starting/, 'no Starting… pill survives the settled launch');
  });

  it('a launch REFUSED after the switch turns the row failed with the server\'s reason, never stuck Starting…', async () => {
    const m = await startThenSwitch('refused');
    assert.doesNotMatch(m.root.innerHTML, /v6-status-pill--starting/);
    assert.match(m.root.innerHTML, /v6-status-pill--failed" title="Not started: Stranded wraps need acknowledging"/);
    assert.doesNotMatch(m.root.innerHTML, /v6ChatSendStatus[^>]*>[^<]*Stranded wraps/, 'the refusal is not banner-posted on the chat the operator switched to');
  });
});

// #4059: a Start this UI sent that timed out, or was refused CONFLICT
// because the session was already coming up, left `launchState` saying
// 'failed' for a member that was live all along; `memberIndicators` read
// that in-memory verdict over the polled row's own `session.active ===
// true`, and no later poll cleared it until a full page reload.
describe('a stale client-side launch verdict never outlives a poll that sees the session live (#4059)', () => {
  /**
   * Refuse TC-Lane-A's Start, so its row reads failed, then make the next
   * sidebar poll report it with `session.active` as `aState`.
   * @param {true|'unknown'} aState
   * @returns {Promise<object>} The mounted harness, after the poll.
   */
  async function refusedThenPolled(aState) {
    const m = mountChat({
      apiMutate: (url, method, body, api) => {
        if (method === 'POST' && url === '/api/sessions/TC-Lane-A') {
          api.lastError = 'TC-Lane-A is already active';
          api.lastBody = { error: api.lastError, code: 'CONFLICT' };
          return null;
        }
        return { ok: true };
      }
    });
    await m.settle();
    await m.live.startSession('TC-Lane-A');
    await m.settle();
    assert.match(m.root.innerHTML, /v6-status-pill--failed" title="Not started: TC-Lane-A is already active"/, 'the refusal shows on the row first');
    m.map['/api/projects'] = { projects: fleetRows(aState, false) };
    await m.firePolls();
    return m;
  }

  it('the next poll reporting the session active clears the failed badge without a reload', async () => {
    const m = await refusedThenPolled(true);
    assert.doesNotMatch(m.root.innerHTML, /v6-status-pill--failed/, 'no failed pill survives a poll that saw the session live');
    assert.doesNotMatch(m.root.innerHTML, /Not started: TC-Lane-A is already active/);
    assert.doesNotMatch(m.root.innerHTML, /id="v6TreeMemberStart-m0-0-0"/, 'TC-Lane-A reads live, as the server says: a live member offers no Start');
  });

  it('a transient tmux-timeout unknown (active: null) is not that confirmation, so the verdict stays', async () => {
    const m = await refusedThenPolled('unknown');
    assert.match(m.root.innerHTML, /v6-status-pill--failed" title="Not started: TC-Lane-A is already active"/);
  });

  it('memberIndicators itself lets a live row outrank a stale failed or starting launchStatus, but not an unknown one', () => {
    const G = loadV6Shell();
    const at = (session, status) => G.tcV6MemberIndicators({ session, launchStatus: { status, message: 'Not started: x' } }, {}).state;
    assert.equal(at({ active: true }, 'failed'), 'live');
    assert.equal(at({ active: true }, 'starting'), 'live');
    assert.equal(at({ active: null }, 'failed'), 'failed');
    assert.equal(at(null, 'failed'), 'failed');
    assert.equal(at(null, 'starting'), 'starting');
  });
});

// #3782: `handleRoute`'s own route-identity key used to include `?tab=`,
// so switching workspace tabs on a project/fleet route (same project,
// only the tab differs) was read as a full route change — tearing down
// `current`, stopping polling, and re-running `resolveRouteProject` ->
// `resolveDelegateProject` from scratch. That function's own last-resort
// fallback picks whichever member is CURRENTLY active, so a background
// member-liveness poll flipping someone to Working between two tab clicks
// could swap which member's conversation the route resolves to, mid-click
// — reported as the header auto-switching and the tab bar shifting.
// Deliberately NO `-PM`/`-Master`-named member here (unlike `fleetRows`
// above): that naming always wins the delegate pick regardless of
// activity, which would mask this exact defect.
describe('switching workspace tabs never re-resolves the route\'s Designated Delegate (#3782)', () => {
  function demoRows(aActive, bActive) {
    return [
      { id: 30, name: 'TC-Demo-A', engine: { id: 'claude' }, session: { active: aActive } },
      { id: 31, name: 'TC-Demo-B', engine: { id: 'claude' }, session: { active: bActive } }
    ];
  }

  function mountDemo(opts) {
    const o = opts || {};
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    // A real FLEET route (`#/projects/<p>/fleets/<f>`), not the Logical
    // Project route (#/projects/<p>) -- `fleetId` matches `projectId` here
    // since `synthesizeTreeFromProjects` gives each logical project exactly
    // one fleet sharing its own id, confirmed via the plain project-route
    // test below in the same describe block.
    const win = makeFakeWindow(o.initialHash || '#/projects/tc-demo/fleets/tc-demo?tab=sprint');
    const calls = [];
    const map = Object.assign({
      '/api/projects': { projects: demoRows(true, false) },
      '/api/sessions/TC-Demo-A/status': { active: true, sessionId: 500, idle: false },
      '/api/v6/projects/30/sessions/500/conversation/events': { events: [] },
      '/api/v6/projects/30/sessions/500/conversation/events?includeDeleted=1': { events: [] },
      '/api/v6/projects/30/sessions/500/attestations': { attestations: [] },
      '/api/sessions/TC-Demo-A/peek?lines=2000&composer=1': { lines: [] },
      '/api/sessions/TC-Demo-A/medusa/status': { enabled: false },
      '/api/sessions/TC-Demo-B/status': { active: false }
    }, o.map || {});
    const api = async (url) => {
      calls.push(url);
      const v = map[url];
      return typeof v === 'function' ? v(url) : (v === undefined ? null : v);
    };
    api.lastError = null;
    const apiMutate = async () => ({ ok: true });
    const timers = [];
    const storage = makeStorage();
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate, storage,
      setInterval: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
      clearInterval: (id) => { if (timers[id]) timers[id].cleared = true; }
    });
    shell = G.tcCreateV6Shell(doc, { root, window: win, storage, onRender: (route) => pending.push(live.handleRoute(route)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { G, shell, root, doc, win, live, calls, map, settle };
  }

  it('a tab-only hash change issues no fresh conversation-loading calls, even when a different member went Working in between', async () => {
    const m = mountDemo();
    await m.settle();
    assert.ok(m.calls.includes('/api/sessions/TC-Demo-A/status'), 'baseline: the delegate resolved to TC-Demo-A, the only active member at mount');
    const callsBeforeTabSwitch = m.calls.length;

    // A background member-liveness poll reports B now active instead of A
    // -- simulating an idle -> Working transition landing between two tab
    // clicks, before the operator's next click (sprint -> roadmap) fires.
    m.map['/api/projects'] = { projects: demoRows(false, true) };
    m.win.location.hash = '#/projects/tc-demo/fleets/tc-demo?tab=roadmap';
    await m.settle();

    const newCalls = m.calls.slice(callsBeforeTabSwitch);
    assert.ok(!newCalls.includes('/api/sessions/TC-Demo-B/status'),
      'no re-resolution of the Designated Delegate -- TC-Demo-B\'s own session status was never fetched');
    assert.ok(!newCalls.some((u) => u.startsWith('/api/v6/projects/31/')),
      'no fresh conversation load for the newly-active member either');
  });

  // PRR round 1: DOM-level proof, not just API-call absence -- the chat
  // header's own identity line and the workspace tab bar's active tab,
  // read directly from the rendered markup, both on a real FLEET route.
  it('the chat header keeps TC-Demo-A\'s identity and the tab bar correctly shows Roadmap active, even as a different member goes Working mid-click (#3782 DOM regression)', async () => {
    const m = mountDemo();
    await m.settle();
    assert.match(m.root.innerHTML, /<strong>TC-Demo-A<\/strong>/, 'baseline: the header names the resolved delegate, TC-Demo-A');
    assert.match(m.root.innerHTML, /id="v6WorkspaceMode-sprint" class="v6-workspace-mode is-active"/, 'baseline: Sprint tab is active');

    m.map['/api/projects'] = { projects: demoRows(false, true) }; // B goes Working, A goes idle
    m.win.location.hash = '#/projects/tc-demo/fleets/tc-demo?tab=roadmap';
    await m.settle();

    assert.match(m.root.innerHTML, /<strong>TC-Demo-A<\/strong>/,
      'the header STILL names TC-Demo-A -- never silently switched to TC-Demo-B just because it went Working');
    assert.doesNotMatch(m.root.innerHTML, /<strong>TC-Demo-B<\/strong>/);
    assert.match(m.root.innerHTML, /id="v6WorkspaceMode-roadmap" class="v6-workspace-mode is-active"/,
      'the tab switch itself still works -- Roadmap is now the active tab');
    assert.doesNotMatch(m.root.innerHTML, /id="v6WorkspaceMode-sprint" class="v6-workspace-mode is-active"/,
      'Sprint is no longer active -- the tab bar did not get stuck or duplicate an active tab');
  });

  it('a genuine route change (a different project) still reloads normally -- the fix only excludes tab/doc, not the whole key', async () => {
    const m = mountDemo({
      map: {
        '/api/sessions/TC-Demo-B/status': { active: false, sessionId: 501, idle: true },
        '/api/v6/projects/31/sessions/501/conversation/events': { events: [] },
        '/api/v6/projects/31/sessions/501/conversation/events?includeDeleted=1': { events: [] },
        '/api/v6/projects/31/sessions/501/attestations': { attestations: [] },
        '/api/sessions/TC-Demo-B/peek?lines=2000&composer=1': { lines: [] },
        '/api/sessions/TC-Demo-B/medusa/status': { enabled: false }
      }
    });
    await m.settle();
    m.win.location.hash = '#/resources/31/conversation';
    await m.settle();
    assert.ok(m.calls.includes('/api/sessions/TC-Demo-B/status'), 'a real navigation to a different resource still loads it');
  });
});
