'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell, TWO_GROUP_TREE, FILTER_PROJECTS, LANE_ROWS } = require('./helpers/v6-shell');

describe('tcV6CreateLiveController (#3022 deliverables b–e)', () => {
  const PROJECTS = [
    { id: 10, name: 'TC-Lane-A', model: null, engine: { id: 'claude', name: 'Claude Code' } },
    { id: 11, name: 'TC-Lane-B', model: 'claude-opus-5-5', engine: { id: 'claude', name: 'Claude Code' }, session: { active: true } },
    { id: 30, name: 'TangleClaw', model: null, engine: { id: 'codex', name: 'Codex' } }
  ];

  /**
   * A fake `api()` answering from a url -> value map (a function value is
   * called, and may return a promise); every call is recorded. An unmapped
   * url answers null, the real api()'s failure value.
   */
  function makeApi(map) {
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      const v = map[url];
      return typeof v === 'function' ? v(url) : (v === undefined ? null : v);
    };
    return { api, calls };
  }

  function baseMap(extra) {
    return Object.assign({
      '/api/projects': { projects: PROJECTS },
      '/api/v6/fleet-templates': { templates: [{ id: 'small-4-seat', name: 'Small', seats: [1, 2, 3, 4] }] },
      '/api/sessions/TC-Lane-A/status': { active: false },
      '/api/sessions/TC-Lane-B/status': { active: true, sessionId: 501 },
      '/api/v6/projects/11/sessions/501/conversation/events': { events: [{ seq: 1, role: 'user', content: 'ship it' }] },
      '/api/v6/projects/11/sessions/501/attestations': { attestations: [] }
    }, extra || {});
  }

  /** Mount a real shell wired exactly as public/ui.js wires it. */
  function mountLive(map, opts) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow((opts && opts.initialHash) || '');
    const { api, calls } = makeApi(map);
    const mutateCalls = [];
    const apiMutate = async (url, method, body) => {
      mutateCalls.push({ url, method, body });
      return (opts && opts.mutate) ? opts.mutate(url) : null;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController(Object.assign({ getShell: () => shell, api, apiMutate },
      (opts && opts.setInterval) ? { setInterval: opts.setInterval } : {}));
    shell = G.tcCreateV6Shell(doc, {
      root,
      window: win,
      onLaunchTemplate: (id) => pending.push(live.launchTemplate(id)),
      onRender: (route) => pending.push(live.handleRoute(route))
    });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { shell, root, win, doc, live, calls, mutateCalls, settle, pending };
  }

  /**
   * A controllable stand-in for `setInterval` (#3405): captures the LAST
   * armed callback (one poll loop's worth — `loadConversation` only ever
   * arms one at a time per route) so a test can fire a tick deterministically
   * via `tick()`, without waiting on a real `CHAT_POLL_MS` timer.
   * @returns {{setInterval: Function, tick: () => Promise<void>}}
   */
  function fakePollTimer() {
    let cb = null;
    const setIntervalFake = (fn) => { cb = fn; return 'fake-timer'; };
    const tick = async () => { if (cb) await cb(); };
    return { setInterval: setIntervalFake, tick };
  }

  it('loads nothing while the Classic View is showing', async () => {
    const { calls, settle } = mountLive(baseMap());
    await settle();
    assert.deepEqual(calls, []);
  });

  it('entering the shell loads the tree, the telemetry bar and the templates', async () => {
    const map = baseMap({
      '/api/v6/projects/tc-lane/telemetry?scope=global': {
        scope: 'global', metrics: { activeSessions: { value: 4, confidence: 'observed' } }
      }
    });
    const { win, root, calls, settle } = mountLive(map);
    win.location.hash = '#/projects/tc-lane';
    await settle();
    assert.ok(calls.includes('/api/projects'));
    assert.ok(calls.includes('/api/v6/projects/tc-lane/telemetry?scope=global'), JSON.stringify(calls));
    assert.ok(calls.includes('/api/v6/fleet-templates'));
    assert.match(root.innerHTML, /TC-Lane Fleet/);
    assert.match(root.innerHTML, /href="#\/resources\/11\/conversation"/);
    assert.match(root.innerHTML, /v6-telemetry-chip is-observed[\s\S]*>4</);
    assert.match(root.innerHTML, /v6ShellWizardLaunch-small-4-seat/);
  });

  it('re-renders caused by its own setters do not refetch (no onRender feedback loop)', async () => {
    const { win, calls, settle } = mountLive(baseMap());
    win.location.hash = '#/projects/tc-lane';
    await settle();
    const count = calls.filter((u) => u === '/api/projects').length;
    assert.equal(count, 1, JSON.stringify(calls));
  });

  it('a conversation route with a live session renders its events, the Open Hood link and the attestation fallback', async () => {
    const { win, root, calls, settle } = mountLive(baseMap());
    win.location.hash = '#/resources/11/conversation';
    await settle();
    assert.ok(calls.includes('/api/v6/projects/11/sessions/501/conversation/events'));
    assert.ok(calls.includes('/api/v6/projects/11/sessions/501/attestations'));
    assert.match(root.innerHTML, /ship it/);
    assert.match(root.innerHTML, /\/session\/TC-Lane-B/);
    assert.match(root.innerHTML, /v6-model-attestation is-estimated[\s\S]*Claude Code/);
  });

  it('prefers a recorded attestation over the fallback', async () => {
    const map = baseMap({
      '/api/v6/projects/11/sessions/501/attestations': {
        attestations: [{ generation: 1, requested_model: 'r', observed_model: 'claude-opus-5-5', confidence: 'observed' }]
      }
    });
    const { win, root, settle } = mountLive(map);
    win.location.hash = '#/resources/11/conversation';
    await settle();
    assert.match(root.innerHTML, /v6-model-attestation is-observed[\s\S]*claude-opus-5-5/);
  });

  it('a project with no live session says so and fetches no session routes', async () => {
    const { win, root, calls, settle } = mountLive(baseMap());
    win.location.hash = '#/resources/10/conversation';
    await settle();
    assert.match(root.innerHTML, /No live session/);
    assert.ok(!calls.some((u) => u.includes('/sessions/') && u.includes('/conversation/events')));
  });

  it('a failed events load is reported, not shown as an empty conversation', async () => {
    const map = baseMap({ '/api/v6/projects/11/sessions/501/conversation/events': null });
    const { win, root, settle } = mountLive(map);
    win.location.hash = '#/resources/11/conversation';
    await settle();
    assert.match(root.innerHTML, /Could not load this session/);
    assert.doesNotMatch(root.innerHTML, /No conversation events recorded/);
  });

  it('a #/projects/:id route naming a real project id shows that project\'s conversation', async () => {
    const { win, root, settle } = mountLive(baseMap());
    win.location.hash = '#/projects/11';
    await settle();
    assert.match(root.innerHTML, /ship it/);
  });

  // R-Gate R2 BLOCKING 2 (PRRA-RGATE-V658-W1B-PR3222-35762E41-REVISE): the
  // peek fixture now WRAPS the sent prompt across two pane lines, the
  // second one carrying no prompt glyph at all — `extractLiveTurns`
  // classifies that second line as USER only via `isOperatorEcho` finding
  // it in `knownUserTexts`, which is exactly what `pendingSends`/
  // `sent.full` feed into `liveView`. Without that feed this second line
  // would fall straight through to become a bogus `assistant` turn; this
  // is what actually isolates the feed's effect (R-Gate R1's version of
  // this test used a single-line peek, which `extractLiveTurns` already
  // classified as USER on its own, independent of `knownUserTexts`).
  const WRAPPED_SENT_FIRST = 'First line of in-flight prompt';
  const WRAPPED_SENT_SECOND = 'Second wrapped line without prompt glyph';
  const WRAPPED_SENT_FULL = `${WRAPPED_SENT_FIRST}\n${WRAPPED_SENT_SECOND}`;

  it('an optimistic in-flight send (pendingSends) runs the whole liveView pipeline end to end without misreading its own wrapped second line as a fresh assistant turn', async () => {
    const map = baseMap({
      '/api/v6/projects/11/sessions/501/conversation/events': { events: [] },
      '/api/sessions/TC-Lane-B/peek?lines=2000&composer=1': { lines: [`❯ ${WRAPPED_SENT_FIRST}`, WRAPPED_SENT_SECOND] }
    });
    const { win, root, shell, settle } = mountLive(map);
    // The send is in flight — drawn at the bottom of the chat, not yet a
    // recorded B2 event — exactly the window the peek poll can land in.
    shell.beginSend(11, WRAPPED_SENT_FULL, 'send-1');
    win.location.hash = '#/resources/11/conversation';
    await settle();
    assert.doesNotMatch(root.innerHTML, /is-assistant/, 'the wrapped second line, with no prompt glyph of its own, must never render as a fresh assistant turn');
    assert.match(root.innerHTML, new RegExp(WRAPPED_SENT_FIRST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the in-flight send itself still shows, via the pending-send UI');
  });

  // The most recently RECORDED send (`lastSentByProject`, set once
  // `sendChat` -> `deliverChat` records the B2 event) is the other half of
  // the same `liveView` feed (`sent.full`) — exercised the same way,
  // through the real send flow (`sendChat`, the mocked `command` and
  // `conversation/events` POSTs), not stubbed, with the same wrapped,
  // marker-less second line.
  it('the full send flow (sendChat -> deliverChat -> lastSentByProject) also runs through liveView end to end without misreading its wrapped second line', async () => {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('');
    const map = baseMap({
      '/api/v6/projects/11/sessions/501/conversation/events': { events: [] },
      '/api/v6/projects/11/sessions/501/conversation/events?includeDeleted=1': { events: [] },
      '/api/sessions/TC-Lane-B/peek?lines=2000&composer=1': { lines: [`❯ ${WRAPPED_SENT_FIRST}`, WRAPPED_SENT_SECOND] }
    });
    const { api } = makeApi(map);
    const mutateCalls = [];
    const apiMutate = async (url) => {
      mutateCalls.push(url);
      return (/\/command$/.test(url) || /\/conversation\/events$/.test(url)) ? true : null;
    };
    let shell = null;
    const pending = [];
    const liveCtl = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate });
    shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(liveCtl.handleRoute(route)) });
    pending.push(liveCtl.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    win.location.hash = '#/resources/11/conversation';
    await settle();
    await liveCtl.sendChat(WRAPPED_SENT_FULL);
    await settle();
    // Nothing re-fetches the peek/events on its own in this harness (the
    // real poll timer isn't armed) — re-entering the same route is what a
    // fresh poll tick does: re-read the pane with `lastSentByProject` now set.
    pending.push(liveCtl.handleRoute(shell.getRoute()));
    await settle();
    assert.ok(mutateCalls.includes('/api/sessions/TC-Lane-B/command'), 'the send actually went through the mocked route');
    assert.doesNotMatch(root.innerHTML, /is-assistant/, 'the wrapped second line, with no prompt glyph of its own, must never render as a fresh assistant turn');
  });

  it('#3154: the toggle\'s own landing route is the generic Overview, not any one member\'s conversation', async () => {
    const { live, win, root, settle } = mountLive(baseMap());
    const hash = await live.enterHash();
    assert.equal(hash, '#/overview');
    win.location.hash = hash;
    await settle();
    const detail = root.innerHTML.slice(root.innerHTML.indexOf('id="v6ShellDetail"'));
    assert.match(detail, /Fleet &amp; Workspace Overview/);
    assert.doesNotMatch(detail, /v6-conversation v6-chat/, 'no chat conversation markup for a route with no project');
  });

  it('a fleet route hydrates its member\'s conversation and attestation (PRR-B R1 HOLD)', async () => {
    const { win, root, calls, settle } = mountLive(baseMap());
    win.location.hash = '#/projects/tc-lane/fleets/tc-lane';
    await settle();
    assert.ok(calls.includes('/api/v6/projects/11/sessions/501/conversation/events'), JSON.stringify(calls));
    assert.ok(calls.includes('/api/v6/projects/11/sessions/501/attestations'));
    assert.match(root.innerHTML, /ship it/);
    assert.match(root.innerHTML, /v6-model-attestation is-estimated/);
  });

  it('the Workspace Projects group hydrates its member too', async () => {
    const { win, root, calls, settle } = mountLive(baseMap({ '/api/sessions/TangleClaw/status': { active: false } }));
    win.location.hash = '#/projects/workspace';
    await settle();
    assert.ok(calls.includes('/api/sessions/TangleClaw/status'), JSON.stringify(calls));
    assert.match(root.innerHTML, /\/session\/TangleClaw/);
    assert.match(root.innerHTML, /No live session/);
  });

  it('an unknown resource renders the not-found message', async () => {
    const { win, root, settle } = mountLive(baseMap());
    win.location.hash = '#/resources/999/conversation';
    await settle();
    assert.match(root.innerHTML, /No project matches this resource/);
  });

  it('drops a slow response for a route the operator has already left', async () => {
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    const map = baseMap({
      '/api/sessions/TC-Lane-B/status': () => slow.then(() => ({ active: true, sessionId: 501 }))
    });
    const { win, root, settle, pending } = mountLive(map);
    win.location.hash = '#/resources/11/conversation';
    // Let the first load reach its pending status read, then set it aside
    // (it cannot settle until released) and move on to a second route.
    await new Promise((r) => setImmediate(r));
    const slowLoads = pending.splice(0);
    win.location.hash = '#/resources/10/conversation';
    await settle();
    assert.match(root.innerHTML, /No live session/);
    releaseSlow();
    await Promise.all(slowLoads);
    await settle();
    assert.match(root.innerHTML, /No live session/, 'the newer route\'s detail must survive');
    assert.doesNotMatch(root.innerHTML, /ship it/);
  });

  // #3206 (UI-003): a navigation to any route OTHER than the session's
  // very first renders from whatever `projects` is already cached —
  // synchronously, before the background loadProjects/loadEngineHealth
  // refresh gets a chance to resolve — rather than blocking on a fresh
  // sequential fetch the way every navigation used to.
  it('a second, different route renders its own detail before the background projects refetch resolves', async () => {
    let releaseSecondProjects;
    const secondProjects = new Promise((resolve) => { releaseSecondProjects = resolve; });
    let projectsCalls = 0;
    const map = baseMap();
    map['/api/projects'] = () => {
      projectsCalls += 1;
      return projectsCalls === 1 ? { projects: PROJECTS } : secondProjects.then(() => ({ projects: PROJECTS }));
    };
    const { win, doc, root, settle, pending } = mountLive(map);
    win.location.hash = '#/resources/11/conversation';
    await settle();
    assert.match(root.innerHTML, /ship it/, 'the first route loaded normally');
    assert.equal(projectsCalls, 1);
    // TC-Lane-A (route 10, offline) was never visited yet — its own
    // offline-hero start button cannot exist in the DOM from leftover
    // sidebar markup the way a plain text match could be fooled by.
    assert.equal(doc.getElementById('v6ChatStartHero'), null);

    win.location.hash = '#/resources/10/conversation';
    // Let every microtask that CAN settle do so — the chat/status/peek/
    // medusa chain for route 10 depends on none of them — while the
    // background projects refetch stays stuck on `secondProjects`,
    // deliberately unreleased, since nothing here awaits that chain.
    await new Promise((r) => setImmediate(r));
    assert.equal(projectsCalls, 2, 'the background refetch must still have been FIRED, just not resolved');
    assert.ok(doc.getElementById('v6ChatStartHero'),
      'the second route\'s own offline-hero detail already rendered from the cached tree, with the refetch still pending');

    releaseSecondProjects();
    await settle();
    while (pending.length) await pending.shift();
  });

  it('says once that a wrap has stopped, and not for one that had stopped before the page was opened (#4312)', async () => {
    const lane = (id, name, runId) => ({ id, name, engine: { id: 'claude' }, session: { active: true, startedAt: 't', wrapping: false,
      wrapBlocked: runId ? { runId, step: 'commit', since: 1, failed: false } : null } });
    let list = [lane(10, 'TC-Lane-A', 'old'), lane(11, 'TC-Lane-B', null)];
    const notices = [], m = mountLive(baseMap({ '/api/projects': () => ({ projects: list }) }));
    m.shell.notice = (text, kind) => notices.push([text, kind]);
    for (const [i, id] of [11, 10, 11].entries()) {
      m.win.location.hash = `#/resources/${id}/conversation`;
      await m.settle();
      if (i === 0) { assert.deepEqual(notices, []); list = [list[0], lane(11, 'TC-Lane-B', 'new')]; }
    }
    assert.deepEqual(notices, [['TC-Lane-B\'s wrap stopped at commit and needs an answer: choose Resolve wrap.', 'warn']]);
  });

  // #3405: `lib/projects.js` returns `_unknownSession` (`session.active
  // === null`) when a single `tmux list-sessions` poll times out (#900) —
  // a transient read failure, not evidence the session actually stopped.
  // A project that was live a moment ago must keep its FULL previous
  // `session` (not just its `active` flag) across a poll that times out,
  // so the fleet row never flashes offline over one slow tmux read.
  it('preserves a project\'s previous live session across a poll that times out (active: null)', async () => {
    let projectsCalls = 0;
    const live11 = { id: 11, name: 'TC-Lane-B', model: 'claude-opus-5-5', engine: { id: 'claude', name: 'Claude Code' },
      session: { active: true, startupReadiness: { state: 'ready', step: 4 } } };
    const map = baseMap();
    map['/api/projects'] = () => {
      projectsCalls += 1;
      if (projectsCalls === 1) return { projects: [live11, PROJECTS[0], PROJECTS[2]] };
      // Second (and every later) call: the SAME project, but this poll's
      // own tmux read timed out -- active flips to null and every other
      // session field this fixture set is gone too, same shape
      // _unknownSession actually sends.
      return { projects: [{ id: 11, name: 'TC-Lane-B', model: 'claude-opus-5-5', engine: { id: 'claude', name: 'Claude Code' }, session: { active: null } }, PROJECTS[0], PROJECTS[2]] };
    };
    const { win, live, settle } = mountLive(map);
    win.location.hash = '#/resources/11/conversation';
    await settle();
    assert.equal(projectsCalls, 1);
    win.location.hash = '#/resources/10/conversation';
    await settle();
    assert.equal(projectsCalls, 2, 'the second navigation must have forced a fresh /api/projects read');
    const row = live.getProjects().find((p) => p.id === 11);
    assert.deepEqual(row.session, live11.session, 'the FULL previous session is preserved, not just active alone');
  });

  // #3206: loadConversation's own peek/medusa reads don't depend on
  // sessionId, so they fire alongside status rather than waiting for it.
  // Proven with a deferred status that never resolves during this test —
  // a status-THEN-the-rest implementation could never even ISSUE the
  // peek/medusa calls in that world, since it would still be awaiting
  // status when the test's own assertions run.
  it('loadConversation fires status, peek and medusa concurrently, not status-then-the-rest', async () => {
    let releaseStatus;
    const status = new Promise((resolve) => { releaseStatus = resolve; });
    const map = baseMap({
      '/api/sessions/TC-Lane-B/status': () => status.then(() => ({ active: true, sessionId: 501 })),
      '/api/sessions/TC-Lane-B/peek?lines=2000&composer=1': { lines: [] },
      '/api/sessions/TC-Lane-B/medusa/status': { listening: false, unread: 0 }
    });
    const { win, calls, settle, pending } = mountLive(map);
    win.location.hash = '#/resources/11/conversation';
    await new Promise((r) => setImmediate(r));
    assert.ok(calls.includes('/api/sessions/TC-Lane-B/status'), JSON.stringify(calls));
    // peek/medusa must already have been FIRED even though status is
    // still stuck, deliberately unreleased — a sequential
    // status-then-Promise.all implementation could not have reached them yet.
    assert.ok(calls.includes('/api/sessions/TC-Lane-B/peek?lines=2000&composer=1'), JSON.stringify(calls));
    assert.ok(calls.includes('/api/sessions/TC-Lane-B/medusa/status'), JSON.stringify(calls));
    releaseStatus();
    await settle();
    while (pending.length) await pending.shift();
  });

  // #3206 R3 — the OTHER half of the barrier: events/attestations must
  // not wait on peek/medusa's own resolution either, even though they're
  // requested only once status resolves (needing its sessionId). Proven
  // with peek/medusa held unresolved: once status resolves, events and
  // attestations must already have been FIRED, not stuck behind peek/
  // medusa's own still-pending Promise.all slot.
  it('loadConversation fires events/attestations as soon as status resolves, without waiting on peek/medusa', async () => {
    let releasePeekMedusa;
    const peekMedusa = new Promise((resolve) => { releasePeekMedusa = resolve; });
    const map = baseMap({
      '/api/sessions/TC-Lane-B/peek?lines=2000&composer=1': () => peekMedusa.then(() => ({ lines: [] })),
      '/api/sessions/TC-Lane-B/medusa/status': () => peekMedusa.then(() => ({ listening: false, unread: 0 }))
    });
    const { win, calls, settle, pending } = mountLive(map);
    win.location.hash = '#/resources/11/conversation';
    await new Promise((r) => setImmediate(r));
    assert.ok(calls.includes('/api/v6/projects/11/sessions/501/conversation/events'), JSON.stringify(calls));
    assert.ok(calls.includes('/api/v6/projects/11/sessions/501/attestations'), JSON.stringify(calls));
    releasePeekMedusa();
    await settle();
    while (pending.length) await pending.shift();
  });

  // #3405: `deliverChat` settles (clears the optimistic "Sending…" bubble,
  // i.e. calls `endSend`) as soon as the event is recorded, not after the
  // conversation reload that follows — proven with the RELOAD's own status
  // read deliberately held unresolved: `shell.getPendingSends()` must
  // already be empty before that reload's own status call is ever released.
  it('settles the optimistic send as soon as the event records, before the conversation reload resolves', async () => {
    let statusCalls = 0;
    let releaseReloadStatus;
    const reloadStatus = new Promise((resolve) => { releaseReloadStatus = resolve; });
    const map = baseMap({
      '/api/v6/projects/11/sessions/501/conversation/events': { events: [] },
      '/api/v6/projects/11/sessions/501/conversation/events?includeDeleted=1': { events: [] },
      '/api/sessions/TC-Lane-B/status': () => {
        statusCalls += 1;
        return statusCalls === 1 ? { active: true, sessionId: 501 } : reloadStatus.then(() => ({ active: true, sessionId: 501 }));
      }
    });
    const { win, shell, live, settle, pending } = mountLive(map, { mutate: (url) => (/\/command$/.test(url) || /\/conversation\/events$/.test(url) ? true : null) });
    win.location.hash = '#/resources/11/conversation';
    await settle();
    assert.equal(statusCalls, 1, 'the initial load must not itself be held up');
    const sendDone = live.sendChat('hello');
    pending.push(sendDone);
    try {
      // Let every microtask that CAN settle do so — recordUserEvent's own
      // read+write both resolve immediately in this fixture — while the
      // reload's own status call stays stuck on `reloadStatus`, deliberately
      // unreleased. Several hops deep (command POST -> recordUserEvent's
      // read -> its write -> settle -> the reload's own fired-but-stuck
      // status), so several ticks, not just one.
      for (let i = 0; i < 10 && statusCalls < 2; i++) await new Promise((r) => setImmediate(r));
      assert.equal(statusCalls, 2, 'the post-send reload must already have been FIRED');
      assert.deepEqual(plain(shell.getPendingSends()), [], 'the optimistic bubble must already be cleared, well before the reload resolves');
    } finally {
      // Always release, even if an assertion above throws -- an unreleased
      // deferred promise here would otherwise strand `sendDone`, hanging
      // the whole file's run rather than reporting a clean failure.
      releaseReloadStatus();
    }
    await sendDone;
    await settle();
    while (pending.length) await pending.shift();
  });

  describe('sendQueuedImmediately — Send Immediately (Alt+M) force-flush (#3539)', () => {
    it('on success, posts exactly one atomic rawKey "M-m" through the authenticated apiMutate client', async () => {
      const { win, live, mutateCalls, settle } = mountLive(baseMap(), { mutate: (url) => (/\/command$/.test(url) ? { ok: true } : null) });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      await live.sendQueuedImmediately('TC-Lane-B');
      assert.deepEqual(mutateCalls.map((c) => [c.url, c.method, c.body && c.body.rawKey]), [['/api/sessions/TC-Lane-B/command', 'POST', 'M-m']]);
    });

    it('on refusal, surfaces the error through the same showSend path as every other composer send, and never throws', async () => {
      const { win, root, live, settle } = mountLive(baseMap(), { mutate: () => null });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      await assert.doesNotReject(live.sendQueuedImmediately('TC-Lane-B'));
      assert.match(root.innerHTML, /v6-chat-send-status is-error[^>]*>Not sent: the server refused it</);
    });

    it('does nothing for an empty/missing name', async () => {
      const { win, mutateCalls, settle, live } = mountLive(baseMap(), { mutate: (url) => (/\/command$/.test(url) ? { ok: true } : null) });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      await live.sendQueuedImmediately('');
      assert.deepEqual(mutateCalls, []);
    });
  });

  describe('the live-chat poll is single-flight, and never blocks its own peek update on the piggybacked sidebar refresh (#3405)', () => {
    it('a second tick firing while the first is still in flight is a no-op (single-flight)', async () => {
      let statusCalls = 0;
      let releaseStatus;
      const heldStatus = new Promise((resolve) => { releaseStatus = resolve; });
      const timer = fakePollTimer();
      const map = baseMap({
        '/api/v6/projects/11/sessions/501/conversation/events': { events: [] },
        '/api/sessions/TC-Lane-B/status': () => {
          statusCalls += 1;
          // The FIRST call is the initial load; every poll TICK's own
          // status read is held, so the tick stays "in flight" for as
          // long as this test needs it to.
          return statusCalls === 1 ? { active: true, sessionId: 501 } : heldStatus.then(() => ({ active: true, sessionId: 501 }));
        }
      });
      const { win, settle, calls } = mountLive(map, { setInterval: timer.setInterval });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      assert.equal(statusCalls, 1);
      const callsBefore = calls.length;
      const firstTick = timer.tick();
      try {
        await new Promise((r) => setImmediate(r));
        assert.equal(statusCalls, 2, 'the first tick must have fired its own status read');
        const callsAfterFirstTick = calls.length;
        assert.ok(callsAfterFirstTick > callsBefore, 'the first tick must have fired its own peek/medusa/status reads');
        // A second tick, fired while the first is still stuck on
        // `heldStatus`, must change NOTHING — no new calls at all.
        await timer.tick();
        await new Promise((r) => setImmediate(r));
        assert.equal(statusCalls, 2, 'a second, overlapping tick must not have fired its own status read');
        assert.equal(calls.length, callsAfterFirstTick, 'a second, overlapping tick must not have fired ANY new request');
      } finally {
        // Always release, even if an assertion above throws -- an
        // unreleased deferred promise would otherwise strand `firstTick`,
        // hanging the whole file's run rather than reporting a clean failure.
        releaseStatus();
      }
      await firstTick;
      await settle();
    });

    it('the piggybacked sidebar refresh is fired without blocking the SAME tick\'s own peek/medusa/status reads', async () => {
      let projectsCalls = 0;
      let releaseProjects;
      const heldProjects = new Promise((resolve) => { releaseProjects = resolve; });
      const timer = fakePollTimer();
      const map = baseMap({
        '/api/v6/projects/11/sessions/501/conversation/events': { events: [] },
        '/api/sessions/TC-Lane-B/peek?lines=2000&composer=1': { lines: [] },
        '/api/sessions/TC-Lane-B/medusa/status': { listening: false, unread: 0 },
        '/api/sessions/TC-Lane-B/status': { active: true, sessionId: 501 },
        '/api/projects': () => {
          projectsCalls += 1;
          // The initial load's own /api/projects (fired once, at mount)
          // resolves immediately; the poll tick's own piggybacked
          // refreshSidebarStatus call is the one held here.
          return projectsCalls === 1 ? { projects: PROJECTS } : heldProjects.then(() => ({ projects: PROJECTS }));
        }
      });
      const { win, settle, calls } = mountLive(map, { setInterval: timer.setInterval });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      assert.equal(projectsCalls, 1);
      // SIDEBAR_EVERY_POLLS piggybacks the sidebar refresh starting at the
      // very first tick (sidebarPolls starts at 0, incremented to 1 then
      // modulo-wrapped to 0 only every Nth) — fire ticks until the sidebar
      // refresh is the one that is actually held, confirming it fires at
      // all within a bounded number of ticks.
      let tick;
      try {
        for (let i = 0; i < 6 && projectsCalls < 2; i++) {
          tick = timer.tick();
          await new Promise((r) => setImmediate(r));
        }
        assert.equal(projectsCalls, 2, 'the piggybacked sidebar refresh must have fired its own /api/projects read within a few ticks');
        // The SAME tick's own peek/medusa/status reads must already have
        // been fired too -- not stuck behind the sidebar's own still-pending
        // /api/projects call.
        assert.ok(calls.filter((u) => u === '/api/sessions/TC-Lane-B/peek?lines=2000&composer=1').length >= 2,
          JSON.stringify(calls));
        assert.ok(calls.filter((u) => u === '/api/sessions/TC-Lane-B/medusa/status').length >= 2, JSON.stringify(calls));
      } finally {
        // Always release, even if an assertion above throws -- an
        // unreleased deferred promise would otherwise strand `tick`,
        // hanging the whole file's run rather than reporting a clean failure.
        releaseProjects();
      }
      await tick;
      await settle();
    });
  });

  it('launching a template shows its plan preview', async () => {
    const plan = { templateId: 'small-4-seat', immediateSeats: [{ role: 'PM', seatId: 'pm' }], deferredSeats: [{ role: 'Builder', seatId: 'builder-a' }] };
    const { win, doc, root, mutateCalls, settle } = mountLive(baseMap(), { mutate: () => plan });
    win.location.hash = '#/projects/tc-lane';
    await settle();
    doc.getElementById('v6ShellWizardLaunch-small-4-seat').dispatch('click');
    await settle();
    assert.deepEqual(mutateCalls.map((c) => [c.url, c.method]), [['/api/v6/fleet-templates/small-4-seat/plan', 'POST']]);
    assert.match(root.innerHTML, /1 seat\(s\) start immediately, 1 deferred/);
  });

  it('a failed plan request is reported', async () => {
    const { win, doc, root, settle } = mountLive(baseMap());
    win.location.hash = '#/projects/tc-lane';
    await settle();
    doc.getElementById('v6ShellWizardLaunch-small-4-seat').dispatch('click');
    await settle();
    assert.match(root.innerHTML, /Could not plan template/);
  });

  describe('the 3 Wizard workflows never clobber the active chat detail (#3114)', () => {
    /** A `/api/projects` + `apiMutate` pair that actually creates projects, for these workflow tests. */
    function mountWizard(extraMap, plan) {
      const live = { projects: PROJECTS.slice() };
      const map = baseMap(Object.assign({ '/api/projects': () => ({ projects: live.projects }) }, extraMap || {}));
      let nextId = 100;
      const mutate = (url, method, body) => {
        if (url === '/api/projects' && method === 'POST') {
          const created = { id: nextId++, name: body.name, engine: body.engine || null };
          live.projects.push(created);
          return created;
        }
        if (/^\/api\/projects\/[^/]+$/.test(url) && method === 'PATCH') {
          const name = decodeURIComponent(url.split('/').pop());
          const idx = live.projects.findIndex((p) => p.name === name);
          if (idx === -1) return null;
          // Replace with a new object rather than mutating the row in
          // place: PROJECTS.slice() above only shallow-copies the ARRAY,
          // so mutating a row here used to rename the SHARED element
          // PROJECTS itself still references, permanently (for the rest
          // of this file's run, since PROJECTS is declared once at module
          // scope) renaming it for every OTHER test that mounts afterward.
          const renamed = Object.assign({}, live.projects[idx], { name: body.name });
          live.projects[idx] = renamed;
          return { id: renamed.id, name: renamed.name };
        }
        if (/\/plan$/.test(url) && method === 'POST') return plan || null;
        return null;
      };
      const m = mountLiveWithMutate(map, mutate);
      m.live2 = live;
      return m;
    }

    /** Like {@link mountLive}, but `apiMutate` sees `(url, method, body)`. */
    function mountLiveWithMutate(map, mutate) {
      const G = loadV6Shell();
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const win = makeFakeWindow('');
      const { api, calls } = makeApi(map);
      const mutateCalls = [];
      const apiMutate = async (url, method, body) => {
        mutateCalls.push({ url, method, body });
        return mutate(url, method, body);
      };
      let shell = null;
      const pending = [];
      const liveCtl = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate });
      shell = G.tcCreateV6Shell(doc, {
        root, window: win,
        onLaunchTemplate: (id) => pending.push(liveCtl.launchTemplate(id)),
        onCreateWorkspaceProject: (form) => pending.push(liveCtl.createWorkspaceProject(form)),
        onConvertToFleet: (form) => pending.push(liveCtl.convertToFleet(form)),
        onProvisionFleet: (args) => pending.push(liveCtl.provisionFleet(args)),
        onUnfurlLink: (url) => pending.push(liveCtl.requestUnfurl(url)),
        onLoadBundledFleetSpecs: () => pending.push(liveCtl.loadBundledFleetSpecs()),
        onValidateFleetSpec: (spec) => pending.push(liveCtl.requestValidateFleetSpec(spec)),
        onApplyFleetSpec: (args) => pending.push(liveCtl.applyFleetSpec(args)),
        onExportFleetSpec: (args) => pending.push(liveCtl.exportFleetSpec(args)),
        onRender: (route) => pending.push(liveCtl.handleRoute(route))
      });
      pending.push(liveCtl.handleRoute(shell.getRoute()));
      const settle = async () => { while (pending.length) await pending.shift(); };
      return { shell, root, win, doc, live: liveCtl, calls, mutateCalls, settle };
    }

    it('Workflow A creates a standalone project, refreshes the sidebar, and navigates to it', async () => {
      const { win, doc, root, settle } = mountWizard();
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-standalone').dispatch('click');
      await settle();
      doc.getElementById('v6WizardStandaloneName').value = 'Brand New Co';
      doc.getElementById('v6WizardStandaloneName').dispatch('input');
      doc.getElementById('v6WizardStandaloneForm').dispatch('submit');
      await settle();
      assert.match(win.location.hash, /#\/resources\/\d+\/conversation/, 'navigated to the new project');
      assert.match(root.innerHTML, /Brand New Co/);
    });

    it('rejects an empty or invalid standalone project name without calling the server', async () => {
      const { doc, mutateCalls, settle } = mountWizard();
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-standalone').dispatch('click');
      await settle();
      doc.getElementById('v6WizardStandaloneForm').dispatch('submit');
      await settle();
      assert.deepEqual(mutateCalls, []);
    });

    // #3683: the rest of Workflow B (opt-in rename, custom roles, inline
    // seat names, rule seeding, coordinator and groups) is covered in
    // test/v6-convert-to-fleet.test.js.
    it('Workflow B refuses 0 additional seats — that would rename the source but never group it as a fleet (PRR-A R1 C2b, #3114)', async () => {
      const { win, doc, root, mutateCalls, settle } = mountWizard();
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-convert').dispatch('click');
      await settle();
      doc.getElementById('v6WizardConvertSource').value = '30';
      doc.getElementById('v6WizardConvertSource').dispatch('change');
      doc.getElementById('v6WizardConvertFleetName').value = 'Monad';
      doc.getElementById('v6WizardConvertFleetName').dispatch('input');
      // Every role count stays at its default (0) — no additional seats requested.
      doc.getElementById('v6WizardConvertForm').dispatch('submit');
      await settle();
      assert.deepEqual(mutateCalls, [], 'nothing was renamed or created without at least one more seat');
      assert.match(root.innerHTML, /a fleet needs 2 or more members/);
    });

    it('Workflow C provisions one project per seat in the fetched plan, immediate and deferred alike', async () => {
      const plan = {
        templateId: 'small-4-seat',
        immediateSeats: [{ role: 'PM', seatId: 'pm' }],
        deferredSeats: [{ role: 'Builder', seatId: 'builder-a' }, { role: 'Builder', seatId: 'builder-b' }]
      };
      const { win, doc, root, mutateCalls, settle } = mountWizard(null, plan);
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6ShellWizardLaunch-small-4-seat').dispatch('click');
      await settle();
      assert.match(root.innerHTML, /1 seat\(s\) start immediately, 2 deferred/, 'the plan preview rendered');
      doc.getElementById('v6WizardFleetName').value = 'Monad';
      doc.getElementById('v6WizardFleetName').dispatch('input');
      doc.getElementById('v6WizardProvisionForm').dispatch('submit');
      await settle();
      assert.deepEqual(mutateCalls.filter((c) => c.method === 'POST' && c.url === '/api/projects').map((c) => c.body.name), [
        'Monad-PM', 'Monad-Builder-a', 'Monad-Builder-b'
      ]);
      assert.match(win.location.hash, /#\/resources\/\d+\/conversation/, 'navigated to the first seat');
      assert.match(root.innerHTML, /Monad-PM/);
    });

    it('switching to the Wizard and interacting never clobbers the active chat #v6ShellDetail', async () => {
      const { win, doc, root, settle } = mountWizard();
      win.location.hash = '#/resources/11/conversation';
      await settle();
      assert.match(root.innerHTML, /ship it/, 'the chat detail loaded');
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-standalone').dispatch('click');
      await settle();
      doc.getElementById('v6WorkspaceMode-chat').dispatch('click');
      await settle();
      assert.match(root.innerHTML, /ship it/, 'the chat detail survived the round trip through the Wizard');
    });

    it('requestUnfurl asks GET /api/v6/unfurl and reports the result back into the chat on screen (#3107, Ruling A813)', async () => {
      const url = 'https://blog.example/post';
      const { win, doc, root, live, calls, settle } = mountWizard({
        '/api/v6/projects/11/sessions/501/conversation/events': { events: [{ seq: 1, role: 'user', content: `See ${url}` }] },
        [`/api/v6/unfurl?url=${encodeURIComponent(url)}`]: { ok: true, preview: { title: 'A Post' } }
      });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      // root.innerHTML's getter answers the raw string last assigned to IT
      // specifically (test/_mini-dom.js's withIdParsingInnerHTML), which is
      // what the first full render set — the right place to see this.
      assert.match(root.innerHTML, /👁 Preview/, 'the unclicked affordance rendered for the external link');
      await live.requestUnfurl(url);
      assert.ok(calls.includes(`/api/v6/unfurl?url=${encodeURIComponent(url)}`), 'the exact route was asked');
      // The seeded message is RECORDED history (session 501 is active, so
      // requestUnfurl's result lands via setUnfurl's own targeted redraw —
      // paintRecorded, not the live-turns list — never touching
      // root.innerHTML itself, so the follow-up checks read the real
      // redrawn elements directly.
      const recordedHtml = doc.getElementById('v6ChatRecorded').innerHTML + doc.getElementById('v6ChatRecordedTail').innerHTML;
      assert.match(recordedHtml, /<span class="v6-chat-unfurl-title">A Post<\/span>/, 'the fetched preview replaced the Preview button');
      assert.doesNotMatch(recordedHtml, /👁 Preview/);
    });

    it('#4041: a link that gives no preview says so, now that the route answers it with 200', async () => {
      const url = 'https://blog.example/gone';
      const { win, doc, live, settle } = mountWizard({
        '/api/v6/projects/11/sessions/501/conversation/events': { events: [{ seq: 1, role: 'user', content: `See ${url}` }] },
        [`/api/v6/unfurl?url=${encodeURIComponent(url)}`]: { ok: false, preview: null, reason: 'TIMEOUT' }
      });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      await live.requestUnfurl(url);
      const recordedHtml = doc.getElementById('v6ChatRecorded').innerHTML + doc.getElementById('v6ChatRecordedTail').innerHTML;
      assert.match(recordedHtml, /<span class="v6-chat-unfurl-error">Preview unavailable\.<\/span>/);
      assert.match(recordedHtml, /href="https:\/\/blog\.example\/gone"/, 'the link itself stays');
    });
  describe('the Fleet Spec Wizard tab (#3115)', () => {
    const bundled = {
      specs: { 'software-factory-10-role': { metadata: { id: 'software-factory-10-role', name: 'Autonomous Software Factory', description: 'A 10-seat fleet.' } } },
      ecosystemDirectory: { marketplaceUrl: 'https://tangleclaw.com/marketplace', description: 'Browse community templates.' }
    };
    const validSpec = {
      schemaVersion: '1.0',
      metadata: { id: 'x', name: 'Monad', version: '1.0.0', author: 'a', description: 'd', category: 'c', tags: [], homepageUrl: 'https://tangleclaw.com/marketplace', license: 'MIT' },
      seats: [{ seatId: 'pm', displayNameSuffix: 'PM', role: 'PM', supervisory: true, launchPolicy: 'immediate', recommendedEngine: 'claude', fallbackEngines: [] }],
      rules: [], charterTemplate: null, sharedDocuments: []
    };

    function mountFleetSpec(extraMap) {
      // A real, per-element copy (not PROJECTS.slice(), which shares every
      // element OBJECT by reference) — mountWizard's own mutate() renames
      // projects by mutating a row IN PLACE, and since node:test runs every
      // it() in this file's declaration order, an EARLIER Workflow B test
      // renaming TangleClaw would otherwise leak into every later test here
      // that still expects its original name.
      const live = { projects: PROJECTS.map((p) => Object.assign({}, p)) };
      const map = baseMap(Object.assign({
        '/api/projects': () => ({ projects: live.projects }),
        '/api/v6/fleet-templates/bundled-specs': bundled
      }, extraMap || {}));
      let nextId = 100;
      const mutate = (url, method, body) => {
        if (url === '/api/v6/fleet-templates/validate-spec' && method === 'POST') {
          if (!body.spec || !body.spec.seats) return { ok: false, errors: [{ path: 'seats', message: 'required' }] };
          return { ok: true, preview: { metadata: body.spec.metadata, seatCount: body.spec.seats.length, immediateSeatCount: 1, onDemandSeatCount: 0, recommendedEngineCounts: {}, rulesCount: 0, charterSummary: null, sharedDocumentNames: [] } };
        }
        if (url === '/api/v6/fleet-templates/apply-spec' && method === 'POST') {
          const created = body.spec.seats.map((s) => {
            const row = { id: nextId++, name: `${body.fleetName}-${s.displayNameSuffix}`, engine: s.recommendedEngine };
            live.projects.push(row);
            return { seatId: s.seatId, name: row.name, id: row.id };
          });
          return { ok: true, created, failed: [] };
        }
        return null;
      };
      const m = mountLiveWithMutate(map, mutate);
      m.live2 = live;
      return m;
    }

    it('switches to the tab, lazy-loads the bundled specs once, and the marketplace banner links out', async () => {
      const { win, doc, root, calls, settle } = mountFleetSpec();
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      assert.ok(calls.includes('/api/v6/fleet-templates/bundled-specs'));
      assert.match(root.innerHTML, /Browse Community Fleet Templates on TangleClaw\.com/);
      assert.match(root.innerHTML, /Autonomous Software Factory/);
      doc.getElementById('v6WorkspaceMode-chat').dispatch('click');
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      assert.equal(calls.filter((c) => c === '/api/v6/fleet-templates/bundled-specs').length, 1, 'never refetched once loaded');
    });

    it('"Use this template" pre-fills the import textarea with the exact bundled spec', async () => {
      // test/_mini-dom.js's withIdParsingInnerHTML only ever tracks ids —
      // a <textarea>'s CONTENT becomes .value in a real browser, never here
      // (it is deliberately not a real parser), so every assertion in this
      // describe block below checks root.innerHTML's raw string directly
      // (the getter answers exactly what was last assigned to it) rather
      // than reading .value/getAttribute back off a flat-parsed element.
      const { win, doc, root, settle } = mountFleetSpec();
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      doc.getElementById('v6WizardUseBundled-software-factory-10-role').dispatch('click');
      assert.match(root.innerHTML, /id="v6WizardFleetSpecJson"[^>]*>[^<]*&quot;name&quot;: &quot;Autonomous Software Factory&quot;/);
    });

    it('Validate previews a well-formed spec and enables Apply; Apply provisions one project per seat and navigates to the first', async () => {
      const { win, doc, root, settle } = mountFleetSpec();
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      doc.getElementById('v6WizardFleetSpecJson').value = JSON.stringify(validSpec);
      doc.getElementById('v6WizardFleetSpecJson').dispatch('input');
      doc.getElementById('v6WizardFleetSpecFleetName').value = 'Monad';
      doc.getElementById('v6WizardFleetSpecFleetName').dispatch('input');
      assert.match(root.innerHTML, /id="v6WizardFleetSpecApplyBtn"[^>]* disabled>/, 'disabled before any validation');
      doc.getElementById('v6WizardFleetSpecImportForm').dispatch('submit');
      await settle();
      assert.match(root.innerHTML, /1 seat\(s\) — Monad/);
      assert.doesNotMatch(root.innerHTML, /id="v6WizardFleetSpecApplyBtn"[^>]* disabled>/, 'enabled once the preview is ok');
      doc.getElementById('v6WizardFleetSpecApplyBtn').dispatch('click');
      await settle();
      assert.match(win.location.hash, /#\/resources\/\d+\/conversation/, 'navigated to the first provisioned seat');
      assert.match(root.innerHTML, /Monad-PM/);
    });

    it('Validate refuses a malformed spec, naming the real validator\'s errors, and Apply stays disabled', async () => {
      const { win, doc, root, settle } = mountFleetSpec();
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      doc.getElementById('v6WizardFleetSpecJson').value = JSON.stringify({ not: 'a spec' });
      doc.getElementById('v6WizardFleetSpecJson').dispatch('input');
      doc.getElementById('v6WizardFleetSpecImportForm').dispatch('submit');
      await settle();
      assert.match(root.innerHTML, /seats: required/);
      assert.match(root.innerHTML, /id="v6WizardFleetSpecApplyBtn"[^>]* disabled>/);
    });

    it('rejects text that is not valid JSON before ever asking the server', async () => {
      const { win, doc, root, calls, settle } = mountFleetSpec();
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      doc.getElementById('v6WizardFleetSpecJson').value = 'not json at all';
      doc.getElementById('v6WizardFleetSpecJson').dispatch('input');
      doc.getElementById('v6WizardFleetSpecImportForm').dispatch('submit');
      await settle();
      assert.match(root.innerHTML, /Not valid JSON\./);
      assert.equal(calls.some((c) => c.includes('validate-spec')), false);
    });

    it('exports an existing standalone workspace as a .fleet.json and shows it, read-only', async () => {
      const { win, doc, root, settle } = mountFleetSpec({
        '/api/v6/projects/30/fleet-spec?members=TangleClaw': { ok: true, spec: { metadata: { name: 'TangleClaw' }, seats: [] } }
      });
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      // #3115 (PRR-A R1 C2): the export picker now lists every exportable
      // fleet from the whole tree, not only standalone workspaces — the
      // PROJECTS fixture's TC-Lane-A/TC-Lane-B group as "TC-Lane Fleet"
      // (value '10'), listed before the standalone TangleClaw (value '30',
      // the project's own name as its label — a 1-member "fleet" is really
      // just a standalone project, and showing the catch-all's own generic
      // "Workspace Projects" label there would make every standalone
      // project in the picker look identical).
      assert.match(root.innerHTML, /id="v6WizardFleetSpecExportProject"[^>]*><option value=""[^>]*>Choose…<\/option><option value="10">TC-Lane Fleet<\/option><option value="30">TangleClaw<\/option>/);
      doc.getElementById('v6WizardFleetSpecExportProject').value = '30';
      doc.getElementById('v6WizardFleetSpecExportProject').dispatch('change');
      doc.getElementById('v6WizardFleetSpecExportForm').dispatch('submit');
      await settle();
      assert.match(root.innerHTML, /id="v6WizardFleetSpecExported"[^>]* readonly[^>]*>[^<]*&quot;name&quot;: &quot;TangleClaw&quot;/);
    });

    it('exports a real multi-seat fleet, passing every member’s name via ?members= (PRR-A R1 C2)', async () => {
      const { win, doc, root, calls, settle } = mountFleetSpec({
        '/api/v6/projects/10/fleet-spec?members=TC-Lane-A%2CTC-Lane-B': { ok: true, spec: { metadata: { name: 'TC-Lane' }, seats: [{}, {}] } }
      });
      win.location.hash = '#/projects/tc-lane';
      await settle();
      doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
      await settle();
      doc.getElementById('v6WizardTab-fleetSpec').dispatch('click');
      await settle();
      doc.getElementById('v6WizardFleetSpecExportProject').value = '10';
      doc.getElementById('v6WizardFleetSpecExportProject').dispatch('change');
      doc.getElementById('v6WizardFleetSpecExportForm').dispatch('submit');
      await settle();
      assert.ok(calls.includes('/api/v6/projects/10/fleet-spec?members=TC-Lane-A%2CTC-Lane-B'), 'both fleet members were named, not only the picked id');
      assert.match(root.innerHTML, /id="v6WizardFleetSpecExported"[^>]* readonly[^>]*>[^<]*&quot;name&quot;: &quot;TC-Lane&quot;/);
    });
  });
  });

  it('#3154: enterHash lands on the generic Overview, loading the projects if needed, never a specific project', async () => {
    const { live } = mountLive(baseMap());
    assert.equal(await live.enterHash(), '#/overview');
  });

  it('#3154: enterHash still lands on Overview with no projects — it handles that empty state itself now', async () => {
    const { live } = mountLive(baseMap({ '/api/projects': { projects: [] } }));
    assert.equal(await live.enterHash(), '#/overview');
  });

  it('a failed telemetry read leaves the bar unavailable rather than throwing', async () => {
    const { win, root, settle } = mountLive(baseMap());
    win.location.hash = '#/projects/tc-lane';
    await settle();
    assert.match(root.innerHTML, /v6-telemetry-header is-unavailable/);
  });

  it('called before the shell handle exists, it records nothing, so the kick-off call still loads', async () => {
    const G = loadV6Shell();
    const { api, calls } = makeApi(baseMap());
    let shell = null;
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null });
    await live.handleRoute({ view: 'project', projectId: 'tc-lane' });
    assert.deepEqual(calls, []);
    shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setDetail() {} };
    await live.handleRoute({ view: 'project', projectId: 'tc-lane' });
    assert.ok(calls.includes('/api/projects'));
  });
});

describe('page wiring (#3022 deliverable a) — index.html and ui.js', () => {
  const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const UI = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

  // #3046 (Gate 0, Charter A673 v1.1): the switcher moved from the Classic
  // toolbar into the page header, so it stays put while the toolbar hides.
  it('puts #v6ViewToggleBtn in the header\'s .dash-actions, and nowhere in the Classic toolbar', () => {
    const actions = HTML.slice(HTML.indexOf('<div class="dash-actions">'), HTML.indexOf('id="masterToggle"'));
    assert.match(actions, /<button type="button" class="dash-action v6-view-toggle" id="v6ViewToggleBtn" aria-label="Switch between Fleet Shell \(v6\) and Classic View">Fleet Shell \(v6\)<\/button>/);
    const toolbar = HTML.slice(HTML.indexOf('<nav class="toolbar"'), HTML.indexOf('</nav>', HTML.indexOf('<nav class="toolbar"')));
    assert.doesNotMatch(toolbar, /v6ViewToggleBtn/);
    assert.equal(HTML.match(/id="v6ViewToggleBtn"/g).length, 1);
  });

  it('ui.js wires the chat\'s send, delegate, refresh and project-settings controls to the live controller (#3047)', () => {
    const block = UI.slice(UI.indexOf("if (typeof window.tcCreateV6Shell === 'function')"));
    assert.match(block, /onSendChat\(text\) \{ v6Live\.sendChat\(text\); \}/);
    assert.match(block, /onChangeDelegate\(nodeId, projectId\) \{ v6Live\.changeDelegate\(nodeId, projectId\); \}/);
    assert.match(block, /onRefreshChat\(\) \{ v6Live\.refresh\(\); \}/);
    assert.match(block, /onOpenProjectSettings\(projectName\) \{ openSettings\(projectName\); \}/);
    assert.match(UI, /^function openSettings\(name, options\) \{/m, 'the settings opener the chat calls exists at top level');
  });

  it('ui.js wires the chat\'s attachment controls to the live controller (#3053)', () => {
    const block = UI.slice(UI.indexOf("if (typeof window.tcCreateV6Shell === 'function')"));
    assert.match(block, /onAttachFiles\(files\) \{ v6Live\.attachFiles\(files\); \}/);
    assert.match(block, /onRemoveAttachment\(index\) \{ v6Live\.removeAttachment\(index\); \}/);
  });

  it('ui.js wires Start, Start fleet and the sidebar refresh to the live controller (#3053, #3154)', () => {
    const block = UI.slice(UI.indexOf("if (typeof window.tcCreateV6Shell === 'function')"));
    assert.match(block, /onStartSession\(projectName\) \{ v6Live\.startSession\(projectName\); \}/);
    assert.match(block, /onStartFleet\(\) \{ v6Live\.startFleet\(\); \}/);
    assert.match(block, /onTreeLinkClick\(hash\) \{ v6Live\.treeLinkClicked\(hash\); \}/);
  });

  it('ui.js hides the Classic toolbar while the Fleet View shows, and hands the shell its project rows', () => {
    const block = UI.slice(UI.indexOf("if (typeof window.tcCreateV6Shell === 'function')"));
    assert.match(block, /const v6ClassicToolbar = document\.querySelector\('\.toolbar'\);/);
    assert.match(block, /if \(v6ClassicToolbar\) v6ClassicToolbar\.classList\.toggle\('hidden', active\);/);
  });

  it('ui.js mounts the live controller and wires the toggle to it', () => {
    const block = UI.slice(UI.indexOf("if (typeof window.tcCreateV6Shell === 'function')"));
    assert.match(block, /window\.tcV6CreateLiveController\(\{\s*getShell: \(\) => v6Shell, api, apiMutate, fleetStartDelayMs: window\.tcV6StaggerFleetStartMs\s*\}\)/);
    assert.match(block, /onLaunchTemplate\(templateId\) \{ v6Live\.launchTemplate\(templateId\); \}/);
    assert.match(block, /v6Live\.handleRoute\(route\)/);
    assert.match(block, /getElementById\('v6ViewToggleBtn'\)/);
    assert.match(block, /v6Shell\.navigate\('#\/'\)/);
    assert.match(block, /v6Shell\.navigate\(await v6Live\.enterHash\(\)\)/);
  });

  it('ui.js wires the 3 Wizard workflows to the live controller (#3114)', () => {
    const block = UI.slice(UI.indexOf("if (typeof window.tcCreateV6Shell === 'function')"));
    assert.match(block, /onCreateWorkspaceProject\(form\) \{ v6Live\.createWorkspaceProject\(form\); \}/);
    assert.match(block, /onConvertToFleet\(form\) \{ v6Live\.convertToFleet\(form\); \}/);
    assert.match(block, /onProvisionFleet\(args\) \{ v6Live\.provisionFleet\(args\); \}/);
  });

  it('ui.js wires the chat\'s click-to-preview affordance to the live controller (#3107, Ruling A813)', () => {
    const block = UI.slice(UI.indexOf("if (typeof window.tcCreateV6Shell === 'function')"));
    assert.match(block, /onUnfurlLink\(url\) \{ v6Live\.requestUnfurl\(url\); \}/);
  });
});

describe('public/style.css grid rows (#3046)', () => {
  const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  function ruleBodyFor(selector) {
    const re = new RegExp(`${selector.replace(/[.#]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
    const match = CSS.match(re);
    return match ? match[1] : null;
  }

  it('gives the root explicit rows, so the sidebar\'s 1 / -1 spans all of them and the main view starts at the top', () => {
    const body = ruleBodyFor('.v6-shell-root');
    assert.match(body, /grid-template-rows:\s*auto\s+1fr\s+auto/);
  });

  it('pins the telemetry header, main view and footer to rows 1, 2 and 3 of column 2', () => {
    assert.match(ruleBodyFor('.v6-telemetry-header'), /grid-row:\s*1;/);
    assert.match(ruleBodyFor('.v6-shell-view'), /grid-row:\s*2;/);
    assert.match(ruleBodyFor('.v6-shell-watermark'), /grid-row:\s*3;/);
  });

  it('makes the sidebar its own sticky scroll container', () => {
    const body = ruleBodyFor('.v6-shell-sidebar');
    assert.match(body, /position:\s*sticky/);
    assert.match(body, /max-height:\s*calc\(100vh - 110px\)/);
    assert.match(body, /overflow-y:\s*auto/);
  });

  it('collapses the sidebar column only on desktop, where the mobile drawer is not in charge', () => {
    const desktop = CSS.slice(CSS.indexOf('@media (min-width: 761px)'));
    assert.ok(CSS.includes('@media (min-width: 761px)'), 'a desktop-only block must exist');
    assert.match(desktop, /\.v6-shell-root--sidebar-collapsed\s*\{\s*grid-template-columns:\s*0\s+1fr;/);
    assert.match(desktop, /\.v6-shell-root--sidebar-collapsed \.v6-shell-sidebar\s*\{\s*display:\s*none;/);
  });
});

describe('tcCreateV6Shell — sidebar scroll and focus survive a re-render (#3046)', () => {
  it('keeps the sidebar\'s scroll position across a re-render', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    doc.getElementById('v6ShellSidebar').scrollTop = 240;
    shell.setTelemetry(null);
    assert.equal(doc.getElementById('v6ShellSidebar').scrollTop, 240);
  });

  it('gives focus back to the same control, caret included, after a re-render', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    const before = doc.getElementById('v6SidebarCollapse');
    before.selectionStart = 2;
    before.selectionEnd = 4;
    before.focus();
    let range = null;
    shell.setTelemetry(null);
    const after = doc.getElementById('v6SidebarCollapse');
    assert.notEqual(after, before, 'the re-render replaced the element');
    assert.equal(doc.activeElement, after);
    after.setSelectionRange = (s, e) => { range = [s, e]; };
    after.focus();
    shell.setTelemetry(null);
    const third = doc.getElementById('v6SidebarCollapse');
    assert.equal(doc.activeElement, third);
    assert.equal(range, null, 'an element with no caret has none restored');
  });

  it('restores a caret position through setSelectionRange when the new element supports it', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    const before = doc.getElementById('v6SidebarCollapse');
    before.selectionStart = 3;
    before.selectionEnd = 5;
    before.focus();
    const seen = [];
    const realGet = doc.getElementById;
    doc.getElementById = (id) => {
      const el = realGet(id);
      if (el && id === 'v6SidebarCollapse' && el !== before) el.setSelectionRange = (s, e) => seen.push([s, e]);
      return el;
    };
    shell.setTelemetry(null);
    assert.deepEqual(seen, [[3, 5]]);
  });

  it('leaves focus alone when nothing inside the shell had it', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    doc.activeElement = null;
    shell.setTelemetry(null);
    assert.equal(doc.activeElement, null);
  });
});

describe('tcCreateV6Shell — collapsible sidebar drawer (#3046)', () => {
  it('Hide Fleet collapses the sidebar, shows Show Fleet in the header, and remembers it', () => {
    const storage = makeStorage();
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage });
    assert.equal(shell.isSidebarCollapsed(), false);
    assert.match(root.innerHTML, /data-action="toggle-sidebar-drawer"/);
    doc.getElementById('v6SidebarCollapse').dispatch('click');
    assert.equal(shell.isSidebarCollapsed(), true);
    assert.equal(root.classList.contains('v6-shell-root--sidebar-collapsed'), true);
    assert.ok(doc.getElementById('v6SidebarExpand'), 'Show Fleet must render while collapsed');
    assert.match(root.innerHTML, /» Show Fleet/);
    assert.equal(storage.data.tc_v6_sidebar_collapsed, 'true');
  });

  it('Show Fleet expands it again and remembers that too', () => {
    const storage = makeStorage({ tc_v6_sidebar_collapsed: 'true' });
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage });
    assert.equal(shell.isSidebarCollapsed(), true, 'a remembered collapse is restored on mount');
    doc.getElementById('v6SidebarExpand').dispatch('click');
    assert.equal(shell.isSidebarCollapsed(), false);
    assert.equal(root.classList.contains('v6-shell-root--sidebar-collapsed'), false);
    assert.doesNotMatch(root.innerHTML, /» Show Fleet/);
    assert.equal(storage.data.tc_v6_sidebar_collapsed, 'false');
  });

  it('a storage that throws on every call does not break the mount or the toggle', () => {
    const storage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE, storage });
    doc.getElementById('v6SidebarCollapse').dispatch('click');
    assert.equal(shell.isSidebarCollapsed(), true);
  });

  it('a corrupt stored value is ignored rather than trusted', () => {
    const storage = makeStorage({ tc_v6_sidebar_collapsed: '{not json', tc_v6_collapsed_nodes: '"a string"' });
    const { shell, root } = mountShell({ tree: TWO_GROUP_TREE, storage });
    assert.equal(shell.isSidebarCollapsed(), false);
    assert.match(root.innerHTML, /v6-shell-fleets/);
  });
});

describe('tcCreateV6Shell — collapsible project and fleet nodes (#3046)', () => {
  it('gives every project and fleet that has children a fold toggle, with its node id and state', () => {
    const { root } = mountShell({ tree: TWO_GROUP_TREE });
    const toggles = root.innerHTML.match(/data-action="toggle-tree-node"/g) || [];
    assert.equal(toggles.length, 4, 'two projects and two fleets');
    assert.match(root.innerHTML, /data-node-id="p:tc-lane"[^>]*aria-expanded="true"/);
    assert.match(root.innerHTML, /data-node-id="f:tc-lane\/tc-lane"/);
  });

  it('a project or fleet with nothing under it gets no toggle', () => {
    const { root } = mountShell({ tree: [{ id: 'solo', displayName: 'Solo', fleets: [] }] });
    assert.doesNotMatch(root.innerHTML, /toggle-tree-node/);
  });

  it('folding a project hides its fleets, unfolding shows them, and the state is remembered', () => {
    const storage = makeStorage();
    const { doc, root } = mountShell({ tree: TWO_GROUP_TREE, storage });
    doc.getElementById('v6TreeToggle-p0').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /TC-Lane Fleet/);
    assert.match(root.innerHTML, /Medusa Fleet/, 'only the folded project hides');
    assert.match(root.innerHTML, /data-node-id="p:tc-lane"[^>]*aria-expanded="false"/);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_collapsed_nodes), ['p:tc-lane']);
    doc.getElementById('v6TreeToggle-p0').dispatch('click');
    assert.match(root.innerHTML, /TC-Lane Fleet/);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_collapsed_nodes), []);
  });

  it('folding a fleet hides only its members', () => {
    const { doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    doc.getElementById('v6TreeToggle-f0-0').dispatch('click');
    assert.match(root.innerHTML, /TC-Lane Fleet/);
    assert.doesNotMatch(root.innerHTML, /TC-Lane-PM \(12\)/);
    assert.match(root.innerHTML, /Medusa-PM \(21\)/);
  });

  it('a remembered fold is restored on mount', () => {
    const storage = makeStorage({ tc_v6_collapsed_nodes: JSON.stringify(['p:medusa']) });
    const { root } = mountShell({ tree: TWO_GROUP_TREE, storage });
    assert.doesNotMatch(root.innerHTML, /Medusa Fleet/);
    assert.match(root.innerHTML, /TC-Lane Fleet/);
  });

  // Restated by #3068: the Operator found Expand all did not help and the toolbar dropped it, with Collapse all.
  it('the Expand all and Collapse all buttons are gone; each project and fleet keeps its own fold toggle', () => {
    const { root } = mountShell({ tree: TWO_GROUP_TREE });
    assert.doesNotMatch(root.innerHTML, /v6TreeExpandAll|v6TreeCollapseAll|>Expand all<|>Collapse all</);
    assert.equal((root.innerHTML.match(/data-action="toggle-tree-node"/g) || []).length, 4);
  });

  it('a fold toggle names what it folds for a screen reader, escaped', () => {
    const { root } = mountShell({ tree: [{ id: 'x', displayName: '<b>X</b>', fleets: [{ id: 'f', displayName: 'F', members: [{ seatId: '1', role: 'r' }] }] }] });
    assert.match(root.innerHTML, /aria-label="Collapse &lt;b&gt;X&lt;\/b&gt;"/);
    assert.doesNotMatch(root.innerHTML, /<b>X<\/b>/);
  });
});

describe('tcV6FilterTree (#3046)', () => {
  const G = loadV6Shell();
  const tree = () => G.tcV6BuildHierarchyTree(TWO_GROUP_TREE);
  const byId = () => new Map(FILTER_PROJECTS.map((p) => [String(p.id), p]));
  const names = (t) => plain(t).flatMap((p) => p.fleets.flatMap((f) => f.members.map((m) => m.role)));

  it('with no filters returns the whole tree', () => {
    assert.deepEqual(names(G.tcV6FilterTree(tree(), {}, byId())), ['TC-Lane-A', 'TC-Lane-PM', 'Medusa-PM']);
  });

  it('text matching a member keeps only matching members; matching a project keeps all of its members', () => {
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { text: '-pm' }, byId())), ['TC-Lane-PM', 'Medusa-PM']);
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { text: 'medusa' }, byId())), ['Medusa-PM']);
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { text: 'TC-LANE FLEET' }, byId())), ['TC-Lane-A', 'TC-Lane-PM']);
  });

  it('drops a project or fleet left with no members', () => {
    const out = plain(G.tcV6FilterTree(tree(), { text: 'Lane-A' }, byId()));
    assert.deepEqual(out.map((p) => p.id), ['tc-lane']);
  });

  it('engine keeps members whose project runs it, and drops members with no project row', () => {
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { engine: 'claude' }, byId())), ['TC-Lane-A', 'Medusa-PM']);
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { engine: 'claude' }, new Map())), []);
  });

  it('a group set keeps only those logical projects, whatever the other filters say', () => {
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { groups: ['medusa'] }, byId())), ['Medusa-PM']);
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { groups: ['medusa', 'tc-lane'] }, byId())), ['TC-Lane-A', 'TC-Lane-PM', 'Medusa-PM']);
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { groups: ['tc-lane'], engine: 'codex' }, byId())), ['TC-Lane-PM']);
  });

  it('filters combine', () => {
    assert.deepEqual(names(G.tcV6FilterTree(tree(), { text: 'pm', engine: 'claude', groups: ['medusa', 'tc-lane'] }, byId())), ['Medusa-PM']);
  });
});

describe('tcCreateV6Shell — filter controls (#3046)', () => {
  function mountWithProjects(opts) {
    const m = mountShell(Object.assign({ tree: TWO_GROUP_TREE }, opts || {}));
    m.shell.setProjects(FILTER_PROJECTS);
    return m;
  }

  // Restated by #3068: the pills, All and Multi became one fleet picker; search and engine sit behind the search toggle.
  it('renders a fleet picker (All Fleets, Active Fleets (#3704), then one option per logical project) and, once opened, search and engine', () => {
    const { root, doc } = mountWithProjects();
    assert.match(root.innerHTML, /<select id="v6FilterFleet"[^>]*aria-label="Show fleet"[^>]*><option value="" selected>All Fleets<\/option><option value="__active__">Active Fleets \(1\+ running\)<\/option><option value="tc-lane">TC-Lane<\/option><option value="medusa">Medusa<\/option><\/select>/);
    assert.doesNotMatch(root.innerHTML, /v6GroupPill|v6FilterMulti|v6FilterAll/);
    assert.match(root.innerHTML, /<div id="v6SidebarSearch"[^>]*hidden>/, 'search and engine start hidden');
    doc.getElementById('v6SidebarSearchToggle').dispatch('click');
    assert.match(root.innerHTML, /<div id="v6SidebarSearch" class="v6-sidebar-filters" role="search" aria-label="Filter the fleet tree">/);
    assert.match(root.innerHTML, /id="v6FilterSearch"/);
    assert.match(root.innerHTML, /<option value="">All Engines<\/option><option value="claude">claude<\/option><option value="codex">codex<\/option>/);
  });

  it('typing in search filters the tree immediately and keeps focus in the box', () => {
    const { doc, root } = mountWithProjects();
    doc.getElementById('v6SidebarSearchToggle').dispatch('click'); // #3068: search sits behind its toggle
    const box = doc.getElementById('v6FilterSearch');
    box.focus();
    box.value = 'medusa';
    box.dispatch('input');
    assert.doesNotMatch(root.innerHTML, /TC-Lane-A \(11\)/);
    assert.match(root.innerHTML, /Medusa-PM \(21\)/);
    assert.match(root.innerHTML, /id="v6FilterSearch"[^>]*value="medusa"/);
    assert.equal(doc.activeElement, doc.getElementById('v6FilterSearch'));
  });

  it('choosing an engine filters by it and keeps it selected', () => {
    const { doc, root } = mountWithProjects();
    doc.getElementById('v6SidebarSearchToggle').dispatch('click'); // #3068: search sits behind its toggle
    const select = doc.getElementById('v6FilterEngine');
    select.value = 'codex';
    select.dispatch('change');
    assert.match(root.innerHTML, /TC-Lane-PM \(12\)/);
    assert.doesNotMatch(root.innerHTML, /TC-Lane-A \(11\)/);
    assert.match(root.innerHTML, /<option value="codex" selected>/);
  });

  // Restated by #3068: choosing in the picker replaces the pills' single mode.
  it('picking a fleet shows only it, picking another replaces it, and All Fleets clears it; remembered', () => {
    const storage = makeStorage();
    const { doc, root } = mountWithProjects({ storage });
    const pick = (value) => { const el = doc.getElementById('v6FilterFleet'); el.value = value; el.dispatch('change'); };
    pick('medusa');
    assert.doesNotMatch(root.innerHTML, /TC-Lane Fleet/);
    assert.match(root.innerHTML, /<option value="medusa" selected>Medusa<\/option>/);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['medusa']);
    pick('tc-lane');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['tc-lane']);
    pick('tc-lane');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['tc-lane'], 'choosing the same fleet keeps it, unlike the old pill toggle');
    pick('');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), []);
    assert.match(root.innerHTML, /Medusa Fleet/);
  });

  // Restated by #3068: Multi mode is removed; a several-fleet selection it saved still filters, and says so.
  it('a remembered several-fleet selection keeps filtering and shows as "Several fleets (2)" rather than All Fleets', () => {
    const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['tc-lane', 'medusa']), tc_v6_filter_multi_mode: 'true' });
    const { root } = mountWithProjects({ storage });
    assert.match(root.innerHTML, /<option value="">All Fleets<\/option><option value="" disabled selected>Several fleets \(2\)<\/option>/);
    assert.doesNotMatch(root.innerHTML, /<option value="" selected>All Fleets/);
    assert.match(root.innerHTML, /TC-Lane Fleet/);
    assert.match(root.innerHTML, /Medusa Fleet/);
    assert.doesNotMatch(root.innerHTML, /v6FilterMulti/);
  });

  // Restated by #3068: no pills to Ctrl-click; the additive selectGroup API remains.
  it('the additive selectGroup API still adds to the selection, and the picker says how many', () => {
    // #3191/#3204: parked at a genuinely routeless hash ('#/', view: null)
    // — mountShell's own default hash (#/projects/tc-lane) is a project
    // route, whose #3191 fleet-sync would otherwise reconcile this test's
    // own deliberate selection back to whatever that route resolves to;
    // '#/overview' used to be the neutral stand-in for that, but #3204
    // made entering Overview itself reset the filter to All Fleets, so it
    // is no longer neutral for a test that seeds or asserts a selection.
    const { shell, root } = mountWithProjects({ initialHash: '#/' });
    shell.selectGroup('tc-lane', false);
    assert.match(root.innerHTML, /<option value="tc-lane" selected>TC-Lane<\/option>/);
    shell.selectGroup('medusa', true);
    assert.match(root.innerHTML, /TC-Lane Fleet/);
    assert.match(root.innerHTML, /Medusa Fleet/);
    assert.match(root.innerHTML, /<option value="" disabled selected>Several fleets \(2\)<\/option>/);
    shell.selectGroup('medusa', false);
    shell.selectGroup('medusa', false);
    assert.match(root.innerHTML, /<option value="" selected>All Fleets<\/option>/, 'a non-additive repeat still clears');
  });

  // Restated by #3068: All Fleets in the picker replaces the All pill.
  it('a remembered fleet is restored on mount, selected in the picker, and All Fleets clears it', () => {
    const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) });
    // #3191: same reason as the test above — a routeless mount so the new
    // multi-tab fleet-sync has no active project/fleet route to reconcile against.
    const { doc, root } = mountWithProjects({ storage, initialHash: '#/' });
    assert.doesNotMatch(root.innerHTML, /TC-Lane Fleet/, 'a remembered selection is restored on mount');
    assert.match(root.innerHTML, /<option value="medusa" selected>Medusa<\/option>/);
    const el = doc.getElementById('v6FilterFleet');
    el.value = '';
    el.dispatch('change');
    assert.match(root.innerHTML, /TC-Lane Fleet/);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), []);
  });

  it('says so when nothing matches, and fold toggles follow the filtered tree', () => {
    const { doc, root } = mountWithProjects();
    const box = doc.getElementById('v6FilterSearch');
    box.value = 'medusa';
    box.dispatch('input');
    assert.match(root.innerHTML, /id="v6TreeToggle-p0"[^>]*data-node-id="p:medusa"/, 'positional ids follow the filtered tree');
    box.value = 'zzz-nothing';
    box.dispatch('input');
    assert.match(root.innerHTML, /No projects match these filters\./);
  });

  it('escapes a hostile engine id and project name in the controls', () => {
    const { shell, root } = mountShell({ tree: [{ id: 'x', displayName: '<i>x</i>', fleets: [] }] });
    shell.setProjects([{ id: 1, name: 'x', engine: { id: '"><script>' } }]);
    assert.doesNotMatch(root.innerHTML, /<script>|<i>x<\/i>/);
  });
});

describe('tcV6CreateLiveController hands the shell its project rows (#3046)', () => {
  it('passes the loaded rows to setProjects, so the engine filter and its options have data', async () => {
    const G = loadV6Shell();
    const rows = [{ id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } }, { id: 12, name: 'TC-Lane-PM', engine: { id: 'codex' } }];
    const api = async (url) => (url === '/api/projects' ? { projects: rows } : null);
    const seen = [];
    const shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setDetail() {},
      setProjects(r) { seen.push(plain(r)); } };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null });
    await live.handleRoute({ view: 'settings', settingsPath: '' });
    assert.deepEqual(seen, [rows]);
  });

  it('a shell without setProjects (an older caller) is not broken by it', async () => {
    const G = loadV6Shell();
    const api = async (url) => (url === '/api/projects' ? { projects: [{ id: 1, name: 'a' }] } : null);
    const shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setDetail() {} };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null });
    await live.handleRoute({ view: 'settings', settingsPath: '' });
  });
});

describe('tcV6ResolveDelegateProject (#3047)', () => {
  const G = loadV6Shell();
  const nodeFor = (id, rows) => plain(G.tcV6SynthesizeTreeFromProjects(rows || LANE_ROWS)).find((n) => n.id === id);
  const pick = (id, state) => {
    const p = G.tcV6ResolveDelegateProject(nodeFor(id, state && state.rows), Object.assign({ projects: LANE_ROWS }, state || {}));
    return p ? p.id : null;
  };

  it('defaults to the -PM member, even when another member has the live session', () => {
    assert.equal(pick('tc-lane'), 12);
  });

  it('takes a -Master member when there is no -PM', () => {
    const rows = LANE_ROWS.filter((r) => r.id !== 12);
    assert.equal(pick('tc-lane', { rows, projects: rows }), 14);
  });

  it('takes a member whose role is pm (a native fleet tree)', () => {
    const node = { id: 'n', fleets: [{ id: 'n', members: [{ seatId: '21', role: 'reviewer' }, { seatId: '22', role: 'PM' }] }] };
    assert.equal(G.tcV6ResolveDelegateProject(node, { projects: LANE_ROWS }).id, 22);
  });

  it('with no PM, falls back to the first member with a live session, then the first member', () => {
    assert.equal(pick('medusa'), 22);
    const idle = LANE_ROWS.map((r) => Object.assign({}, r, { session: null }));
    assert.equal(pick('medusa', { rows: idle, projects: idle }), 21);
  });

  it('a configured delegate wins, but only while it is still a member', () => {
    assert.equal(pick('tc-lane', { delegates: { 'tc-lane': '10' } }), 10);
    assert.equal(pick('tc-lane', { delegates: { 'tc-lane': '22' } }), 12, 'a delegate from another project is ignored');
    assert.equal(pick('tc-lane', { delegates: { 'tc-lane': '999' } }), 12, 'a delegate that no longer exists is ignored');
  });

  it('scopes the choice to one fleet when given', () => {
    const node = { id: 'x', fleets: [
      { id: 'a', members: [{ seatId: '12', role: 'TC-Lane-PM' }] },
      { id: 'b', members: [{ seatId: '10', role: 'TC-Lane-A' }] }
    ] };
    assert.equal(G.tcV6ResolveDelegateProject(node, { projects: LANE_ROWS, fleetId: 'b' }).id, 10);
  });

  it('returns null with no node or no matching rows', () => {
    assert.equal(G.tcV6ResolveDelegateProject(null, { projects: LANE_ROWS }), null);
    assert.equal(G.tcV6ResolveDelegateProject(nodeFor('tc-lane'), { projects: [] }), null);
  });
});
