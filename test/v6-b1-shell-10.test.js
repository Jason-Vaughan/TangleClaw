'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell, TWO_GROUP_TREE } = require('./helpers/v6-shell');

describe('Car V651-W2-B R1 (PRR-B REVISE PR #3145): composer/stream height write-guard, sidebar drag/keydown, and allowlisted auto-preview', () => {
  const G = loadV6Shell();

  /**
   * Gives every element this `doc` hands out a minimal, settable `.style`
   * (supporting both direct property writes like `.height = 'x'` and
   * `.setProperty`/`.removeProperty`, which `applySidebarWidthStyle` uses)
   * and an `.offsetHeight` defaulting to 0 — neither of which `test/_mini-
   * dom.js` provides (confirmed: zero other test file reads `.style`, so
   * this is additive and scoped entirely to the `doc` THIS function is
   * given, never touching the shared file). A 0 `offsetHeight` default is
   * deliberate: it is the exact condition PRR-B's BLOCKING 1a finding is
   * about (a hidden tab, or this very test DOM, reports no real layout).
   * @param {object} doc
   * @returns {object} the same `doc`, mutated in place.
   */
  function withLayoutStubs(doc) {
    const realGet = doc.getElementById.bind(doc);
    doc.getElementById = (id) => {
      const el = realGet(id);
      if (el && !el.style) {
        el.style = {
          setProperty(name, value) { this[name] = String(value); },
          removeProperty(name) { delete this[name]; },
          getPropertyValue(name) { return this[name] || ''; }
        };
      }
      if (el && el.offsetHeight === undefined) el.offsetHeight = 0;
      return el;
    };
    return doc;
  }

  /** Wraps `target.addEventListener` to also record every handler by type, so a test can invoke one directly with a synthetic event the mini-dom's own `dispatch()` cannot carry (a `.key`, a `.clientX`). */
  function captureAddEventListener(target) {
    const handlers = {};
    const real = target.addEventListener.bind(target);
    target.addEventListener = (type, fn) => {
      (handlers[type] = handlers[type] || []).push(fn);
      real(type, fn);
    };
    return handlers;
  }

  function mountChatWithLayout(storageSeed) {
    const storage = makeStorage(storageSeed);
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    withLayoutStubs(doc);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [] } } });
    return { shell, doc, root, storage };
  }

  it('BLOCKING 1a: restores a saved composer height on mount, and re-persists it — never clobbers it with null because offsetHeight reads 0', () => {
    const { doc, storage } = mountChatWithLayout({ tc_v6_chat_input_height: '150' });
    assert.equal(doc.getElementById('v6ChatInput').style.height, '150px', 'the saved height was restored onto the element');
    assert.equal(storage.data.tc_v6_chat_input_height, '150', 'the restore\'s own re-persist kept the real value, not null');
  });

  it('#3152/#3156: the stream itself has no saved height to restore anymore — it fills via flex layout, not a persisted drag', () => {
    const { doc } = mountChatWithLayout({ tc_v6_chat_stream_height: '420' });
    assert.equal(doc.getElementById('v6ChatStream').style.height, undefined);
  });

  it('#3152: restores a saved Under the Hood height on mount too', () => {
    const { doc } = mountChatWithLayout({ tc_v6_chat_uth_height: '260' });
    assert.equal(doc.getElementById('v6ChatPeek').style.height, '260px');
  });

  it('BLOCKING 1a: a fresh mount with nothing saved and no real layout persists nothing at all (not even null)', () => {
    const { storage } = mountChatWithLayout();
    assert.equal(storage.data.tc_v6_chat_input_height, undefined);
    assert.equal(storage.data.tc_v6_chat_uth_height, undefined);
  });

  it('BLOCKING 1b: waitingOnCollapsed is seeded from storage and persists across a toggle', () => {
    const { doc, storage } = mountChatWithLayout({ tc_v6_waiting_on_collapsed: JSON.stringify({ 1: ['you'] }) });
    doc.getElementById('v6WaitingOnToggle-ai').dispatch('click');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_waiting_on_collapsed), { 1: ['you', 'ai'] });
    doc.getElementById('v6WaitingOnToggle-you').dispatch('click');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_waiting_on_collapsed), { 1: ['ai'] });
  });

  it('BLOCKING 1b: a corrupt stored value is ignored rather than trusted', () => {
    const { doc, storage } = mountChatWithLayout({ tc_v6_waiting_on_collapsed: '"not an object of arrays"' });
    doc.getElementById('v6WaitingOnToggle-you').dispatch('click');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_waiting_on_collapsed), { 1: ['you'] });
  });

  /**
   * A full, FIRST-render mount with real Fleet-Member switchboard traffic
   * already in `chat.live` from the start (#3383) — the same pattern the
   * Clear-button tests above use (`live` passed straight into the initial
   * `setDetail`, never added afterward via a separate `setLive` poll), so
   * `root.innerHTML` reflects it immediately with no poll-repaint subtlety.
   * @param {object} [storageSeed]
   * @param {Array<object>} [switchboard]
   * @returns {{shell: object, doc: object, root: object, storage: object}}
   */
  function mountWaitingOnWithFleet(storageSeed, switchboard) {
    const storage = makeStorage(storageSeed);
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [], switchboard: switchboard || [] } } } });
    return { shell, doc, root, storage };
  }

  // #3383: dismissedFleetTargets now persists the same way waitingOnCollapsed
  // already does (BLOCKING 1b above). Driven through the Clear all button
  // (provably clickable by a fixed id) rather than the per-item ✕, which
  // this mini-DOM's flat, id-only `withIdParsingInnerHTML` cannot locate —
  // it renders every element as a bare `id`-keyed stand-in with no class
  // or attribute info, so a class selector finds nothing; both buttons
  // call the SAME `dismissFleetTargets`, so this proves the same thing.
  it('#3383: a Fleet Member dismissal persists across a reload, seeded from storage like waitingOnCollapsed', () => {
    const { doc, root, storage } = mountWaitingOnWithFleet(null,
      [{ dir: 'out', text: 'tc message send tc-lane-pm "status?"', to: 'tc-lane-pm' }]);
    assert.match(root.innerHTML, /v6-waiting-on-fleet-dismiss/, 'a Fleet Member dismiss button should render for the outstanding send');
    doc.getElementById('v6WaitingOnClearAll').dispatch('click');
    const key = 'tc-lane-pm::tc message send tc-lane-pm "status?"';
    assert.deepEqual(JSON.parse(storage.data.tc_v6_dismissed_fleet_targets), { 1: [key] });
    // Seeded back from storage on a fresh mount — the dismissal survives.
    const second = mountWaitingOnWithFleet({ tc_v6_dismissed_fleet_targets: storage.data.tc_v6_dismissed_fleet_targets },
      [{ dir: 'out', text: 'tc message send tc-lane-pm "status?"', to: 'tc-lane-pm' }]);
    assert.doesNotMatch(second.root.innerHTML, /v6-waiting-on-fleet-dismiss/, 'the dismissed send stays dismissed after reload');
  });

  it('#3383: the panel\'s Clear all button dismisses every YOU/AI/Fleet item at once', () => {
    // R-Gate R1 (PRR-A Item 2): the PREVIOUS version of this test only ever
    // seeded Fleet switchboard items, so it only proved the Fleet half of
    // "Clear all dismisses every YOU/AI/Fleet item" — a real YOU question,
    // a real ToDo item, and a real queued AI prompt are added here too, so
    // one click is proven to clear all four kinds together, not just one.
    const { doc, root, storage, shell } = mountWaitingOnWithFleet(null,
      [{ dir: 'out', text: 'tc message send tc-lane-pm "status?"', to: 'tc-lane-pm' },
        { dir: 'out', text: 'tc message send tc-lane-int "ready?"', to: 'tc-lane-int' }]);
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: {
        turns: [{ role: 'assistant', text: 'YOUR TURN:\n1. Review the PR.' }],
        // R-Gate R2 (PRR-A): `openQuestions`/`askedQuestions` read
        // `live.questions`/`live.question` directly — NEVER derived from
        // `turns`' own reply text — so a real YOU question needs its own
        // field here, not just text that happens to also appear in the
        // chat transcript (which the PREVIOUS version of this test only
        // ever proved incidentally, via root.innerHTML matching the
        // reply's own rendered prose, not the Waiting-on panel's actual
        // #v6ChatQuestion recognition of it).
        questions: ['Should I proceed?'],
        switchboard: [{ dir: 'out', text: 'tc message send tc-lane-pm "status?"', to: 'tc-lane-pm' },
          { dir: 'out', text: 'tc message send tc-lane-int "ready?"', to: 'tc-lane-int' }]
      } } } });
    shell.queuePrompt(1, 'queued while busy');
    // Critic verify-resolutions observation: the wrapping `<ol>` these two
    // classes name is ALWAYS present (`todoWrapMarkup`'s/`aiWrapMarkup`'s
    // own doc comment), so matching the class alone would pass even if the
    // seeded content below never rendered — assert the real seeded text
    // instead, so the later `doesNotMatch` checks are provably before/after.
    assert.match(root.innerHTML, /Review the PR\./, 'the ToDo item should render');
    // #v6ChatQuestion's own bare id-stand-in node (this mini-DOM's flat
    // id-parsing) starts with an empty .innerHTML of its own until a
    // TARGETED paint (`paintQuestions()`) explicitly assigns to it — the
    // initial full render's content lives only in `root.innerHTML`'s raw
    // string, same convention this file's own poll-vs-full-render comments
    // already document elsewhere. Checked there before the click; the own
    // node's `.innerHTML` is what's checked AFTER, once a real paint has run.
    assert.match(root.innerHTML, /Should I proceed\?/, 'the YOU question should render');
    assert.match(root.innerHTML, /queued while busy/, 'the AI queue item should render');
    assert.match(root.innerHTML, /v6-waiting-on-fleet-dismiss/, 'the Fleet items should render');
    assert.ok(doc.getElementById('v6WaitingOnClearAll'), 'Clear all should render once anything is shown');
    doc.getElementById('v6WaitingOnClearAll').dispatch('click');
    // `getElementById` only ever ADDS to this mini-DOM's id registry, never
    // removes a stale entry once a re-render drops that id — `root.innerHTML`
    // (the raw markup string, always fresh) is this harness's own proven way
    // to assert something is GONE after a click-triggered render (same
    // reasoning this file's existing poll-vs-full-render comments already
    // document for `v6ChatTodoWrap`/`v6ChatAiWrap`). The ToDo and YOU-question
    // wraps specifically are repainted via a TARGETED `paintIfChanged` on
    // their own node (same as a poll would), never reflected back into
    // `root.innerHTML` itself from a click-triggered `render()` — verified
    // directly (not assumed) by tracing `waitingOnModel`'s own `todo` result
    // through to empty on this exact click, then confirming only the wrap
    // node's own `.innerHTML` carries it. Fleet and AI, checked right below,
    // DO reflect into `root.innerHTML` on this exact path.
    assert.doesNotMatch(doc.getElementById('v6ChatTodoWrap').innerHTML, /Review the PR\./, 'the ToDo item is cleared');
    assert.doesNotMatch(doc.getElementById('v6ChatQuestion').innerHTML, /Should I proceed\?/, 'the YOU question is cleared');
    assert.doesNotMatch(root.innerHTML, /queued while busy/, 'the AI queue item is cleared');
    assert.doesNotMatch(root.innerHTML, /v6-waiting-on-fleet-dismiss/, 'Fleet items cleared');
    assert.doesNotMatch(root.innerHTML, /id="v6WaitingOnClearAll"/, 'the button itself disappears once the panel is empty');
    assert.deepEqual(JSON.parse(storage.data.tc_v6_dismissed_fleet_targets), {
      1: ['tc-lane-pm::tc message send tc-lane-pm "status?"', 'tc-lane-int::tc message send tc-lane-int "ready?"']
    });
  });

  it('BLOCKING 1a: clampSidebarWidth itself, used by the handle\'s own drag/keydown math, still clamps to [180, 480]', () => {
    assert.equal(G.tcV6ClampSidebarWidth(500), 480);
    assert.equal(G.tcV6ClampSidebarWidth(50), 180);
  });

  /**
   * Wraps `doc.getElementById` so that whatever element it hands back for
   * `id` gets its `addEventListener` calls captured from the moment it is
   * FIRST fetched — needed because `wireSidebarResize()` attaches its own
   * listeners synchronously during mount, before a test could otherwise
   * get a reference to wrap (unlike {@link captureAddEventListener},
   * which only helps once a reference already exists).
   * @param {object} doc
   * @param {string} id
   * @returns {object} The captured handlers, keyed by event type.
   */
  function captureListenersOnMount(doc, id) {
    const handlers = {};
    const realGet = doc.getElementById.bind(doc);
    doc.getElementById = (elId) => {
      const el = realGet(elId);
      if (el && elId === id && !el._tcCaptured) {
        el._tcCaptured = true;
        const realAdd = el.addEventListener.bind(el);
        el.addEventListener = (type, fn) => {
          (handlers[type] = handlers[type] || []).push(fn);
          realAdd(type, fn);
        };
      }
      return el;
    };
    return handlers;
  }

  it('BLOCKING 1a: dragging #v6SidebarResizeHandle resizes within [180, 480] and persists the result', () => {
    const storage = makeStorage({ tc_v6_sidebar_width: '260' });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const handleHandlers = captureListenersOnMount(doc, 'v6SidebarResizeHandle');
    const win = makeFakeWindow('#/projects/tc-lane');
    G.tcCreateV6Shell(doc, { root, window: win, storage, tree: TWO_GROUP_TREE });
    const handle = doc.getElementById('v6SidebarResizeHandle');
    const winHandlers = captureAddEventListener(win);
    handleHandlers.pointerdown[0]({ clientX: 500, preventDefault() {} });
    assert.ok(winHandlers.pointermove && winHandlers.pointermove.length === 1, 'the drag armed exactly one window-level move listener');
    winHandlers.pointermove[0]({ clientX: 560 });
    assert.equal(storage.data.tc_v6_sidebar_width, '320');
    assert.equal(handle.getAttribute('aria-valuenow'), '320');
    winHandlers.pointerup[0]();
    // A second drag past the ceiling clamps, measured from wherever the first drag left off.
    // There is exactly one 'pointerdown' listener for the handle's whole
    // lifetime (wired once at mount) — every drag re-fires that SAME one.
    handleHandlers.pointerdown[0]({ clientX: 500, preventDefault() {} });
    winHandlers.pointermove[0]({ clientX: 5000 });
    assert.equal(storage.data.tc_v6_sidebar_width, '480');
    winHandlers.pointerup[0]();
    // A drag below the floor clamps too.
    handleHandlers.pointerdown[0]({ clientX: 500, preventDefault() {} });
    winHandlers.pointermove[0]({ clientX: -5000 });
    assert.equal(storage.data.tc_v6_sidebar_width, '180');
  });

  it('BLOCKING 1a: ArrowLeft/ArrowRight on the handle nudge the width by 10px', () => {
    const storage = makeStorage({ tc_v6_sidebar_width: '260' });
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const handleHandlers = captureListenersOnMount(doc, 'v6SidebarResizeHandle');
    G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/tc-lane'), storage, tree: TWO_GROUP_TREE });
    let prevented = 0;
    const evt = (key) => ({ key, preventDefault() { prevented += 1; } });
    handleHandlers.keydown[0](evt('ArrowLeft'));
    assert.equal(storage.data.tc_v6_sidebar_width, '250');
    handleHandlers.keydown[0](evt('ArrowRight'));
    handleHandlers.keydown[0](evt('ArrowRight'));
    assert.equal(storage.data.tc_v6_sidebar_width, '270');
    assert.equal(prevented, 3, 'every recognized key press is prevented, so it never scrolls the page too');
    handleHandlers.keydown[0]({ key: 'Tab', preventDefault() { prevented += 1; } });
    assert.equal(prevented, 3, 'an unrecognized key is left alone');
  });

  it('BLOCKING 3b: isAlwaysPreviewLink admits *.ts.net/*.github.io/tangleclaw.com and localhost on a self-published port, nothing else', () => {
    assert.equal(G.tcV6IsAlwaysPreviewLink('https://cursatory.tail123678.ts.net:8443/plans/x.md'), true);
    assert.equal(G.tcV6IsAlwaysPreviewLink('https://jason-vaughan.github.io/TangleClaw/'), true);
    assert.equal(G.tcV6IsAlwaysPreviewLink('https://tangleclaw.com/marketplace'), true);
    assert.equal(G.tcV6IsAlwaysPreviewLink('http://localhost:3410/'), true, 'a self-published preview port on localhost');
    assert.equal(G.tcV6IsAlwaysPreviewLink('http://localhost:3102/'), false, 'the real API port is never one of the preview ports');
    assert.equal(G.tcV6IsAlwaysPreviewLink('http://127.0.0.1:8443/'), true);
    assert.equal(G.tcV6IsAlwaysPreviewLink('https://blog.example/post'), false, 'an ordinary external link is never exempted');
    assert.equal(G.tcV6IsAlwaysPreviewLink('not a url at all'), false);
    assert.equal(G.tcV6IsAlwaysPreviewLink(''), false);
  });

  it('BLOCKING 3b: wireRichPreviews auto-fetches an allowlisted self-published link even with the global setting off, and a plain link once it is on', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const calls = [];
    const fakeButton = (url) => ({ getAttribute: (n) => (n === 'data-unfurl-url' ? url : null), addEventListener() {} });
    let buttons = [];
    // `doc` (unlike `doc.body`) has no `querySelectorAll` of its own in this
    // mini-dom — same baseline the existing #3107 spy test above installs.
    const realQSA = doc.body.querySelectorAll.bind(doc.body);
    doc.querySelectorAll = (sel) => (sel === '.v6-chat-unfurl-btn' ? buttons : realQSA(sel));
    doc.querySelector = (sel) => doc.body.querySelector(sel);
    const storage = makeStorage();
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage, onUnfurlLink: (url) => calls.push(url) });
    buttons = [fakeButton('https://blog.example/post')];
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [] } } } });
    assert.deepEqual(calls, [], 'off by default: a plain external link is not auto-fetched');
    // An allowlisted self-published host auto-fetches even with the setting off — setLive's own targeted redraw re-wires rich previews (same as #3107's own test of this).
    buttons = [fakeButton('https://cursatory.tail123678.ts.net:8443/plans/x.md')];
    shell.setLive({ live: { turns: [] } });
    assert.deepEqual(calls, ['https://cursatory.tail123678.ts.net:8443/plans/x.md']);
    // Turning the global setting on auto-fetches a plain external link too.
    calls.length = 0;
    buttons = [fakeButton('https://blog.example/post')];
    doc.getElementById('v6ChatAutoPreview').dispatch('click');
    assert.deepEqual(calls, ['https://blog.example/post']);
  });

  it('isSelfOriginRootLink matches only the exact running origin, root path, nothing else (#3757)', () => {
    const win = { location: { origin: 'https://cursatory.tail123678.ts.net:8443' } };
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443', win), true);
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443/', win), true, 'a trailing slash is still the bare root');
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443/plans/x.md', win), false, 'real content on the same origin is unaffected');
    assert.equal(G.tcV6IsSelfOriginRootLink('https://a-different-host.ts.net:8443', win), false, 'a different host, even allowlisted, is never "self"');
    assert.equal(G.tcV6IsSelfOriginRootLink('not a url', win), false);
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443', null), false, 'no window to compare against -- never matches');
  });

  // #3791 (live MagicDNS QA, follow-up to #3757): the v6 Fleet Shell is a
  // single-page app -- `https://<this-origin>/#/overview` is still the
  // SAME running page, just a different client-side route, never a
  // distinct piece of content to unfurl. Before this fix, the hash
  // fragment made the href fail BOTH exact-match branches, so the guard
  // missed it and the automatic unfurl kept retrying it every ~60s,
  // each attempt a fresh UNFURL_FETCH_FAILED console error (live repro:
  // exactly this URL, reproduced on TC-Lane-PM's own transcript).
  it('isSelfOriginRootLink also matches this origin\'s own hash-routed views, not only the bare root (#3791)', () => {
    const win = { location: { origin: 'https://cursatory.tail123678.ts.net:8443' } };
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443/#/overview', win), true, 'the exact live #3791 repro URL');
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443#/overview', win), true, 'no slash before the fragment is the same case');
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443/#/projects/tc-lane-pm', win), true, 'any hash route, not just #/overview');
    assert.equal(G.tcV6IsSelfOriginRootLink('https://cursatory.tail123678.ts.net:8443/plans/x.md#section', win), false, 'a REAL path with its own fragment is still unaffected -- the path must still be empty or exactly "/"');
    assert.equal(G.tcV6IsSelfOriginRootLink('https://a-different-host.ts.net:8443/#/overview', win), false, 'a different host\'s hash route is never "self", however similar the fragment looks');
  });

  it('#3757: wireRichPreviews never auto-fetches a link to the app\'s own running origin, though a different allowlisted host still does', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const calls = [];
    const fakeButton = (url) => ({ getAttribute: (n) => (n === 'data-unfurl-url' ? url : null), addEventListener() {} });
    let buttons = [];
    const realQSA = doc.body.querySelectorAll.bind(doc.body);
    doc.querySelectorAll = (sel) => (sel === '.v6-chat-unfurl-btn' ? buttons : realQSA(sel));
    doc.querySelector = (sel) => doc.body.querySelector(sel);
    const storage = makeStorage();
    const selfOrigin = 'https://cursatory.tail123678.ts.net:8443';
    const win = makeFakeWindow('#/projects/x', selfOrigin);
    const shell = G.tcCreateV6Shell(doc, { root, window: win, storage, onUnfurlLink: (url) => calls.push(url) });
    buttons = [fakeButton(selfOrigin)];
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [] } } } });
    assert.deepEqual(calls, [], 'the self-origin root link is never auto-fetched, even though it is on the allowlisted ts.net host');
    buttons = [fakeButton(`${selfOrigin}/plans/x.md`)];
    shell.setLive({ live: { turns: [] } });
    assert.deepEqual(calls, [`${selfOrigin}/plans/x.md`], 'real content at that same origin is unaffected');
  });

  it('#3657: draws internal /plans and /api links and API endpoints as plain links with no Preview button, so nothing ever asks to unfurl them', () => {
    const G = loadV6Shell();
    const skipped = [
      'https://cursatory.tail123678.ts.net:8443/plans/74/v6810-v6812-train-charter-r4.md',
      'https://cursatory.tail123678.ts.net:8443/api/sessions/x/medusa',
      'https://oauth2.googleapis.com/token',
      'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
      'https://api.example.com/v2/things'
    ];
    for (const url of skipped) {
      const html = G.tcV6MessageMarkup(`see ${url}`, {}, {});
      assert.doesNotMatch(html, /v6-chat-unfurl-btn/, url);
      assert.match(html, /<a class="v6-chat-link" href="https:\/\/[^"]+"/, `${url} is still a working link`);
    }
    for (const url of ['https://blog.example/post', 'https://cursatory.tail123678.ts.net:8443/', 'https://example.com/docs/plans/x']) {
      assert.match(G.tcV6MessageMarkup(`see ${url}`, {}, {}), /<button type="button" class="btn btn-compact v6-chat-unfurl-btn" data-unfurl-url="/, `${url} keeps its Preview button`);
    }
  });

  it('#3657: a link whose unfurl failed is not auto-fetched again on the next poll, even after a chat reload drops its state, until its backoff runs out', () => {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const url = 'https://blog.example/post';
    const calls = [];
    let buttons = [];
    const realQSA = doc.body.querySelectorAll.bind(doc.body);
    doc.querySelectorAll = (sel) => (sel === '.v6-chat-unfurl-btn' ? buttons : realQSA(sel));
    doc.querySelector = (sel) => doc.body.querySelector(sel);
    let t = 1000000;
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/x'), storage: makeStorage({ tc_v6_auto_preview_links: 'true' }),
      onUnfurlLink: (u) => calls.push(u), now: () => t });
    buttons = [{ getAttribute: (n) => (n === 'data-unfurl-url' ? url : null), addEventListener() {} }];
    // Unfurl state lives on the chat on screen, and setDetail keeps it only for the same project's chat;
    // a different chat each time stands in for every way it is dropped (a reload through a loading view).
    let pid = 1;
    const reload = () => shell.setDetail({ kind: 'conversation', view: { project: { id: ++pid, name: `Q${pid}` }, sessionId: 3, events: [],
      chat: { status: 'active', members: [], live: { turns: [] } } } });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], live: { turns: [] } } } });
    assert.deepEqual(calls, [url], 'auto-fetched once');
    shell.setUnfurl(url, { state: 'error' });
    reload();
    shell.setLive({ live: { turns: [] } });
    assert.deepEqual(calls, [url], 'the reload dropped the error, but the backoff still holds it');
    t += 61 * 1000;
    shell.setLive({ live: { turns: [] } });
    assert.deepEqual(calls, [url, url], 'retried once the first minute passed');
    shell.setUnfurl(url, { state: 'error' });
    reload();
    t += 61 * 1000;
    assert.deepEqual(calls, [url, url], 'a second failure doubles the wait');
    shell.setLive({ live: { turns: [] } });
    assert.deepEqual(calls, [url, url], 'still inside the doubled wait');
    t += 60 * 1000;
    shell.setLive({ live: { turns: [] } });
    assert.deepEqual(calls, [url, url, url]);
    shell.setUnfurl(url, { state: 'done', preview: { kind: 'link-unfurl', url } });
    reload();
    assert.deepEqual(calls, [url, url, url, url], 'a success clears the backoff, so a later reload fetches as normal');
  });
});

describe('the car progress matrix and its six gates (#3088, Rulings A782 and PM a79f9e44)', () => {
  const ui = require('../public/sprint-wave-ui.js');
  const statuses = (row) => ui.carGates(row).map((g) => `${g.status}/${g.source}`);

  it('lists the six gates in order', () => {
    assert.deepEqual(ui.GATES.map((g) => g.key), ['g0', 'aGate', 'oGate', 'prr', 'ci', 'iGate']);
    assert.deepEqual(ui.carGates({}).map((g) => g.label), ['G0', 'A', 'O', 'PRR', 'CI', 'I']);
  });

  it('infers each gate from the stage the tracker assigns, marked as inferred', () => {
    const p = 'pass/stage';
    const u = 'unknown/stage';
    // A closed car may have been merged or cancelled (chunk review W-1), so past Gate 0 its stage says nothing.
    assert.deepEqual(statuses({ stage: 'closed' }), [p, u, u, u, u, u]);
    assert.deepEqual(statuses({ stage: 'merged' }), [p, p, p, p, p, p]);
    assert.deepEqual(statuses({ stage: 'complete' }), [p, p, p, p, p, p]);
    assert.deepEqual(statuses({ stage: 'in-review' }), [p, 'in_progress/stage', 'in_progress/stage', 'in_progress/stage', 'in_progress/stage', 'pending/stage']);
    for (const stage of ['in-progress', 'claimed', 'unassigned']) {
      assert.deepEqual(statuses({ stage }), [p, 'pending/stage', 'pending/stage', 'pending/stage', 'pending/stage', 'pending/stage'], stage);
    }
    assert.deepEqual(statuses({ stage: 'blocked' }), [p, 'blocked/stage', 'blocked/stage', 'blocked/stage', 'blocked/stage', 'blocked/stage']);
    // The ruling's own names are accepted too.
    assert.deepEqual(statuses({ stage: 'gating' }), statuses({ stage: 'in-review' }));
    assert.deepEqual(statuses({ stage: 'failed' }), statuses({ stage: 'blocked' }));
    // An unknown stage, or one that names a prototype property, infers nothing.
    for (const stage of ['shipping', 'constructor', undefined]) {
      assert.deepEqual(statuses({ stage }), Array(6).fill('unknown/unknown'), String(stage));
    }
  });

  it('shows a recorded gate as recorded, with its SHA and token, over the stage', () => {
    const row = { stage: 'in-review', headSha: 'ABCDEF1234567890',
      gates: { aGate: { status: 'approved', sha: 'abcdef12', token: 'A778' }, oGate: 'HOLD', ci: { status: 'running' }, prr: 'not-a-status' } };
    const gates = ui.carGates(row);
    assert.deepEqual(plain(gates[1]), { key: 'aGate', label: 'A', name: 'A-Gate (architect, exact head)', status: 'pass', source: 'recorded', sha: 'abcdef12', token: 'A778', stale: false });
    assert.equal(`${gates[2].status}/${gates[2].source}`, 'fail/recorded');
    assert.equal(`${gates[4].status}/${gates[4].source}`, 'in_progress/recorded');
    assert.equal(`${gates[3].status}/${gates[3].source}`, 'in_progress/stage', 'a status it cannot read falls back to the stage');
    assert.equal(gates[0].sha, null, 'an inferred gate never carries a SHA');
    // Spaces, dashes and capitals in a status are read; a status naming a prototype property is not one.
    const more = ui.carGates({ stage: 'claimed', gates: { ci: 'In Progress', iGate: 'constructor', g0: 'in-progress' } });
    assert.equal(`${more[4].status}/${more[4].source}`, 'in_progress/recorded');
    assert.equal(`${more[0].status}/${more[0].source}`, 'in_progress/recorded');
    assert.equal(`${more[5].status}/${more[5].source}`, 'pending/stage');
  });

  it('marks a recorded gate bound to a different SHA from the head as stale, and shows only real SHAs', () => {
    const g = (gate, head) => ui.carGates({ headSha: head, gates: { ci: gate } })[4];
    assert.equal(g({ status: 'pass', sha: '1111111' }, '2222222aaaa').stale, true);
    assert.equal(g({ status: 'pass', sha: '2222222' }, '2222222aaaa').stale, false, 'a prefix of the head is the same commit');
    assert.equal(g({ status: 'pass', sha: '2222222' }, undefined).stale, false, 'no head, nothing to compare');
    assert.equal(g({ status: 'pass', sha: 'not a sha' }, '2222222').sha, null);
    assert.equal(ui.carGates({ exactHead: '3333333', gates: { ci: { status: 'pass', sha: '4444444' } } })[4].stale, true, 'exactHead is read too');
  });

  it('draws a matrix row per car, grouped by wave, below the stage columns, all escaped', () => {
    const html = ui.renderSprintWaveBoard(null, {
      waves: [['B'], ['A', 'ghost']],
      dispatch: {
        A: { stage: 'in-review', laneName: 'TC-Lane-A', openPrNumber: 3097, headSha: 'abcdef1234', gates: { aGate: { status: 'pass', sha: 'abcdef12', token: 'A778' } } },
        B: { stage: 'closed', laneName: null, openPrNumber: null },
        '<x>': { stage: 'claimed', laneName: '<b>lane</b>' }
      }
    });
    assert.ok(html.indexOf('class="sprint-wave-board"') < html.indexOf('class="sprint-gate-matrix"'), 'the columns stay first');
    assert.match(html, /<caption>Cars and their gates<\/caption><thead><tr><th scope="col">Car<\/th><th scope="col">Lane<\/th><th scope="col">PR<\/th><th scope="col">Head<\/th><th scope="col" title="Gate 0 \(charter &amp; disjointness\)">G0<\/th>/);
    const order = [...html.matchAll(/<tr class="sprint-gate-wave"><th scope="rowgroup" colspan="10">([^<]+)<\/th><\/tr>|<tr class="sprint-gate-row" data-car-id="([^"]+)">/g)].map((m) => m[1] || m[2]);
    assert.deepEqual(order, ['Wave 1', 'B', 'Wave 2', 'A', 'Not in a wave', '&lt;x&gt;']);
    assert.match(html, /<tr class="sprint-gate-row" data-car-id="A"><th scope="row" class="sprint-gate-car">A<\/th><td class="sprint-gate-lane">TC-Lane-A<\/td><td class="sprint-gate-pr">#3097<\/td><td class="sprint-gate-head"><code>abcdef12<\/code><\/td>/);
    assert.match(html, /<span class="sprint-gate-pill is-pass" role="img" title="A-Gate \(architect, exact head\): passed @ abcdef12 · A778" aria-label="A-Gate \(architect, exact head\): passed @ abcdef12 · A778">A<\/span>/);
    assert.match(html, /<span class="sprint-gate-pill is-in_progress is-inferred" role="img" title="O-Gate \(independent peer, exact head\): in progress \(from stage\)"/);
    assert.match(html, /data-car-id="B"><th scope="row" class="sprint-gate-car">B<\/th><td class="sprint-gate-lane">—<\/td><td class="sprint-gate-pr">—<\/td><td class="sprint-gate-head">—<\/td>/);
    assert.match(html, /<td class="sprint-gate-lane">&lt;b&gt;lane&lt;\/b&gt;<\/td>/);
    assert.doesNotMatch(html, /<b>lane/);
  });

  it('styles an inferred gate as an outline, never a filled receipt, and strikes a stale one', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    const rule = (sel) => (css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`)) || [])[1] || '';
    assert.match(rule('.sprint-gate-pill.is-inferred'), /background: transparent;[\s\S]*border-style: dashed;/);
    assert.ok(css.indexOf('.sprint-gate-pill.is-inferred {') > css.indexOf('.sprint-gate-pill.is-pass {'), 'declared after the filled states, so it wins');
    assert.match(rule('.sprint-gate-pill.is-stale'), /text-decoration: line-through;/);
    assert.match(rule('.sprint-gate-matrix'), /overflow-x: auto;/);
  });

  it('marks a stale gate in its pill, names an unrecorded gate as such, and draws no matrix with no cars', () => {
    const html = ui.renderSprintWaveBoard(null, { dispatch: { C: { stage: 'mystery', headSha: '9999999', gates: { ci: { status: 'pass', sha: '1234567' } } } } });
    assert.match(html, /<span class="sprint-gate-pill is-pass is-stale" role="img" title="CI receipt: passed @ 1234567 — bound to a different head"/);
    assert.match(html, /title="Gate 0 \(charter &amp; disjointness\): unknown \(not recorded\)"/);
    assert.doesNotMatch(html, /<tr class="sprint-gate-wave"/, 'a lone ungrouped list has no wave heading');
    assert.doesNotMatch(ui.renderSprintWaveBoard(null, { dispatch: {} }), /sprint-gate-matrix/);
    const twice = ui.renderSprintWaveBoard(null, { waves: [['D'], ['D']], dispatch: { D: { stage: 'claimed' } } });
    assert.equal((twice.match(/<tr class="sprint-gate-row" data-car-id="D">/g) || []).length, 1, 'a car listed in two waves is drawn once');
  });
});

describe('the charter panel and train launch controls (#3088, Rulings A782 and PM a79f9e44)', () => {
  const G = loadV6Shell();

  it('reads a cars list, and says what is wrong with one it cannot', () => {
    assert.deepEqual(plain(G.tcV6ParseTrainCars('[{"id":" a ","dependsOn":["b",2],"files":["x.js",""]},{"id":"b"}]')),
      { ok: true, cars: [{ id: 'a', dependsOn: ['b'], files: ['x.js'] }, { id: 'b', dependsOn: [], files: [] }] });
    assert.match(G.tcV6ParseTrainCars('[{').error, /^the cars list is not valid JSON \(/);
    assert.match(G.tcV6ParseTrainCars('').error, /list at least one car/);
    assert.match(G.tcV6ParseTrainCars('[]').error, /list at least one car/);
    assert.match(G.tcV6ParseTrainCars('{"id":"a"}').error, /list at least one car/);
    assert.equal(G.tcV6ParseTrainCars('[{"id":""}]').error, 'every car needs a text "id"');
    assert.equal(G.tcV6ParseTrainCars('[null]').error, 'every car needs a text "id"');
  });

  it('shows computed waves, a disjointness check and a started run, escaped', () => {
    assert.equal(G.tcV6TrainResultMarkup('waves', { waves: [['a', '<b>'], ['c']] }), '<ol class="v6-train-waves"><li><code>a</code>, <code>&lt;b&gt;</code></li><li><code>c</code></li></ol>');
    assert.equal(G.tcV6TrainResultMarkup('waves', {}), '<p class="v6-workspace-empty">No waves.</p>');
    assert.match(G.tcV6TrainResultMarkup('disjointness', { ok: true, result: { ok: true, collisions: [], oversizedCars: [], scopeDrift: [] } }), /Disjoint: no shared files/);
    const bad = G.tcV6TrainResultMarkup('disjointness', { result: { ok: false,
      collisions: [{ carA: 'a', carB: '<b>', files: ['x.js'] }], oversizedCars: [{ carId: 'c', issueCount: 4 }],
      scopeDrift: [{ carId: 'd', declaredOnly: ['y'], actualOnly: [] }] } });
    assert.match(bad, /<li class="v6-workspace-item is-error"><code>a<\/code> and <code>&lt;b&gt;<\/code> share <code>x\.js<\/code><\/li>/);
    assert.match(bad, /<code>c<\/code> bundles 4 issues/);
    assert.match(bad, /<code>d<\/code> drifts: declared only <code>y<\/code>; touched only none/);
    assert.match(G.tcV6TrainResultMarkup('disjointness', { result: { scopeDrift: [{ carId: 'e', declaredOnly: [], actualOnly: ['z'] }] } }),
      /<code>e<\/code> drifts: declared only none; touched only <code>z<\/code>/);
    assert.equal(G.tcV6TrainResultMarkup('run', { id: 'r<1>', waves: [['a'], ['b']] }), '<p class="v6-train-ok">Started wave run <code>r&lt;1&gt;</code> with 2 waves.</p>');
    assert.match(G.tcV6TrainResultMarkup('run', { id: 'r', waves: [['a']] }), /with 1 wave\./);
  });

  it('lists charter versions with an Activate button on each one not active, naming each by its number', () => {
    // Real v6_project_charter_versions rows: id, charter_id, version_number, content_json, created_at; no status.
    const html = G.tcV6CharterVersionsMarkup({ charter: { active_version_id: 12 },
      versions: [{ id: 11, version_number: 1, created_at: '2026-11-14 10:00:00' }, { id: 12, version_number: 2 }, { id: 13, version_number: '3<' }, { id: 'x' }] });
    assert.match(html, /<span class="v6-workspace-item-id">Version 1<\/span> <span class="v6-workspace-item-stage">2026-11-14 10:00:00<\/span> <button type="button" id="v6CharterActivate-11" class="btn btn-secondary btn-small v6-charter-activate" data-version-id="11" data-version-number="1" aria-label="Activate Version 1">Activate<\/button>/);
    assert.match(html, /Version 2<\/span> <span class="v6-workspace-item-lane">active<\/span>/);
    assert.doesNotMatch(html, /v6CharterActivate-12/);
    assert.match(html, /id="v6CharterActivate-13"[^>]*data-version-number="3&lt;" aria-label="Activate Version 3&lt;">/);
    assert.doesNotMatch(html, /v6CharterActivate-(x|NaN)/, 'a version without a numeric id gets no button');
    assert.equal((html.match(/<button /g) || []).length, 2);
    assert.equal(G.tcV6CharterVersionsMarkup({}), '<p class="v6-workspace-empty">This charter has no versions yet.</p>');
  });

  it('feeds the charter builder the charter, its active version, its startup summary and approvals (cumulative review blocking)', () => {
    const calls = [];
    const ui = { renderCharterReadinessPanel: (...a) => { calls.push(a); return '<div>readiness</div>'; } };
    // Real rows: the charter carries status and active_version_id, never a title; the summary carries the title.
    const charter = { ok: true, data: { charter: { id: 9, status: 'active', active_version_id: 12 }, versions: [{ id: 11, version_number: 1 }, { id: 12, version_number: 2 }] } };
    const summary = { title: 'Ship v6.4', mission: 'm', versionNumber: 2 };
    const html = G.tcV6CharterPanelContent(charter, { ok: true, data: { waves: [['a']] } }, ui, { startupSummary: summary, approvedRoles: ['sponsor', 'pm', 7] });
    assert.deepEqual(plain(calls), [[{ charter: { id: 9, status: 'active', active_version_id: 12 }, activeVersion: { id: 12, version_number: 2 },
      startupSummary: summary, approvals: [{ approver_role: 'sponsor' }, { approver_role: 'pm' }], roadmapSnapshot: null }]]);
    // #3112 (PRR-A R1 NOTE): once a caller's /api/sprint-waves answer starts
    // carrying a snapshot, it passes straight through — no new call site needed.
    calls.length = 0;
    G.tcV6CharterPanelContent(charter, { ok: true, data: { waves: [['a']], snapshot: { done: 1 } } }, ui, { startupSummary: summary });
    assert.deepEqual(plain(calls[0][0].roadmapSnapshot), { done: 1 });
    assert.match(html, /<section class="v6-charter-section" aria-label="Charter"><div>readiness<\/div><ul class="v6-workspace-list v6-charter-versions">/);
    assert.match(html, /<section class="v6-charter-section" aria-label="Planned waves"><h3 class="v6-workspace-panel-subtitle">Planned waves<\/h3>/);
    // The real builder draws the summary's title, not "No active charter".
    const real = require('../public/sprint-wave-ui.js');
    const drawn = G.tcV6CharterPanelContent(charter, { ok: false, notFound: true }, real, { startupSummary: summary, approvedRoles: ['pm'] });
    assert.match(drawn, /<div class="sprint-panel-title">Ship v6\.4<\/div>/);
    assert.match(drawn, /<li class="sprint-panel-approval">pm: <\/li>/);
    // No builder, or one that throws: a built-in summary stands in, from the summary when there is one.
    for (const u of [null, { renderCharterReadinessPanel: () => { throw new Error('x'); } }]) {
      assert.match(G.tcV6CharterPanelContent(charter, { ok: false, notFound: true }, u, { startupSummary: { title: 'T<1>', versionNumber: 2 } }),
        /<p class="v6-workspace-item-stage">T&lt;1&gt; · active · version 2<\/p>/);
      assert.match(G.tcV6CharterPanelContent({ ok: true, data: { charter: { status: 'draft' }, versions: [] } }, { ok: false, notFound: true }, u),
        /<p class="v6-workspace-item-stage">No active charter · draft<\/p>/);
    }
    assert.match(G.tcV6CharterPanelContent(null, { ok: false, notFound: true }, null), /Open a project's chat to see its charter\./);
    assert.match(G.tcV6CharterPanelContent({ ok: false, notFound: true }, { ok: false, notFound: true }, null), /This project has no charter yet\./);
    assert.match(G.tcV6CharterPanelContent({ ok: false, error: '<x>' }, { ok: false, notFound: true }, null), /Could not load the charter: &lt;x&gt;\./);
  });

  /** A shell on Charter & Roadmap, its train actions recorded. */
  function mountTrain(actions) {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/tc-lane'), storage: null });
    shell.setWorkspaceActions(actions);
    // The test DOM registers ids only from markup set through a parsing element: the panel and its outcome box are.
    withIdParsingInnerHTML(doc.getElementById('v6WorkspacePanel'), doc);
    doc.getElementById('v6WorkspaceMode-charter').dispatch('click');
    withIdParsingInnerHTML(doc.getElementById('v6TrainOutcome'), doc);
    const type = (id, v) => { const el = doc.getElementById(id); el.value = v; el.dispatch('input'); };
    const outcome = () => doc.getElementById('v6TrainOutcome').innerHTML;
    return { doc, root, shell, type, outcome };
  }

  it('draws the train launch under the charter panel, and stops a list it cannot read or a run with no fleet before sending', async () => {
    const calls = [];
    const m = mountTrain({ computeWaves: async (...a) => { calls.push(a); return { ok: true, message: 'ok' }; }, startRun: async (...a) => { calls.push(a); return { ok: true }; } });
    const panel = m.doc.getElementById('v6WorkspacePanel').innerHTML;
    assert.match(panel, /<section class="v6-train-launch" aria-label="Train launch">/);
    assert.match(panel, /<label for="v6TrainCars">Cars \(JSON: id, dependsOn, files\)<\/label>/);
    assert.match(panel, /<button type="button" id="v6TrainStartRun" class="btn btn-secondary btn-small">Start wave run<\/button>/);
    m.type('v6TrainCars', 'nope');
    m.doc.getElementById('v6TrainComputeWaves').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.match(m.outcome(), /<p id="v6TrainStatus" class="v6-train-status is-error" role="status">Not sent: the cars list is not valid JSON/);
    m.type('v6TrainCars', '[{"id":"a"}]');
    m.doc.getElementById('v6TrainStartRun').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.match(m.outcome(), /Not sent: a wave run needs a fleet id\./);
    assert.deepEqual(calls, []);
  });

  it('runs an action with the read cars and the fleet id, disables the buttons meanwhile, and shows its escaped outcome', async () => {
    const calls = [];
    let release;
    const m = mountTrain({
      startRun: (...a) => { calls.push(plain(a)); return new Promise((r) => { release = r; }); },
      checkDisjointness: async () => { throw new Error('boom <x>'); }
    });
    m.type('v6TrainCars', '[{"id":"a","files":["x.js"]}]');
    m.type('v6TrainFleet', ' tc-lane ');
    m.doc.getElementById('v6TrainStartRun').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [[[{ id: 'a', dependsOn: [], files: ['x.js'] }], 'tc-lane']]);
    assert.match(m.outcome(), /class="v6-train-status is-pending" role="status">Working…</);
    assert.equal(m.doc.getElementById('v6TrainValidate').disabled, true);
    m.doc.getElementById('v6TrainStartRun').dispatch('click');
    assert.equal(calls.length, 1, 'one at a time');
    release({ ok: true, message: 'Wave run started.', html: '<p class="v6-train-ok">done</p>' });
    await new Promise((r) => setImmediate(r));
    assert.match(m.outcome(), /class="v6-train-status is-ok" role="status">Wave run started\.<\/p><div id="v6TrainResult" class="v6-train-result"><p class="v6-train-ok">done<\/p><\/div>/);
    assert.equal(m.doc.getElementById('v6TrainValidate').disabled, false);
    m.doc.getElementById('v6TrainValidate').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.match(m.outcome(), /class="v6-train-status is-error" role="status">boom &lt;x&gt;<\/p><div id="v6TrainResult" class="v6-train-result"><\/div>/);
    // The drafts survive a repaint of the panel.
    m.shell.setWorkspacePanel('charter', '<p>new</p>');
    assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /<textarea id="v6TrainCars"[^>]*>\[\{&quot;id&quot;:&quot;a&quot;,&quot;files&quot;:\[&quot;x\.js&quot;\]\}\]<\/textarea>/);
    assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /<input type="text" id="v6TrainFleet" class="v6-train-fleet" value=" tc-lane "/);
  });

  it('wires an Activate button for each version the charter panel lists, and reports its outcome', async () => {
    const asked = [];
    const m = mountTrain({ activateVersion: async (id, number) => { asked.push([id, number]); return { ok: true, message: `Version ${number} is active.` }; } });
    m.shell.setWorkspacePanel('charter', G.tcV6CharterPanelContent({ ok: true, data: { charter: { active_version_id: 21 },
      versions: [{ id: 20, version_number: 1 }, { id: 21, version_number: 2 }, { id: 22, version_number: 3 }] } }, { ok: false, notFound: true }, null));
    m.doc.getElementById('v6CharterActivate-22').dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(asked, [[22, '3']], 'the database id to send, and the number to name it by');
    assert.match(m.outcome(), /is-ok" role="status">Version 3 is active\./);
  });

  /** A live controller over a recording api, its train actions and panel content captured. */
  function controllerFor(o) {
    const opts = o || {};
    const posts = [];
    const reads = [];
    const api = async (url, init) => {
      if (init && init.method === 'POST') {
        posts.push({ url, headers: plain(init.headers), body: JSON.parse(init.body) });
        if (opts.refuse) { api.lastError = opts.refuse; return null; }
        if (/topological-waves$/.test(url)) return { waves: [['a'], ['b']] };
        if (/validate-disjointness$/.test(url)) return { ok: true, result: { ok: false, collisions: [{ carA: 'a', carB: 'b', files: ['x.js'] }], oversizedCars: [], scopeDrift: [] } };
        if (/wave-runs$/.test(url)) return { id: 'run-1', waves: [['a']] };
        return { ok: true };
      }
      reads.push(url);
      if (/\/charter$/.test(url)) return { charter: { id: 1, active_version_id: null }, versions: [{ id: 5 }] };
      return { ok: true, waves: [], dispatch: {} };
    };
    api.lastError = null;
    let actions = null;
    const panels = [];
    const shell = { setWorkspaceLoader() {}, setWorkspaceActions: (a) => { actions = a; }, setWorkspacePanel: (mode, html) => panels.push([mode, html]) };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => { throw new Error('no apiMutate for train writes'); }, storage: null,
      operatorHeaders: opts.proofFails ? async () => { throw new Error('no proof'); } : async () => ({ 'X-TC-Open-Token': 'tok' }),
      window: { TangleClawSprintWaveUi: {} }, document: null, setInterval: () => 0, clearInterval: () => {} });
    return { live, posts, reads, panels, actions: () => actions };
  }
  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

  it('sends each launch write with the operator proof to the route #3088 names, and shows the answer', async () => {
    const c = controllerFor();
    await c.live.handleRoute(null);
    const a = c.actions();
    const cars = [{ id: 'a', dependsOn: [], files: ['x.js'] }, { id: 'b', dependsOn: ['a'], files: ['y.js'] }];
    const waves = await a.computeWaves(cars);
    assert.deepEqual(plain(waves), { ok: true, message: '2 waves.', html: '<ol class="v6-train-waves"><li><code>a</code></li><li><code>b</code></li></ol>' });
    const disjoint = await a.checkDisjointness(cars);
    assert.equal(disjoint.ok, false);
    assert.equal(disjoint.message, 'Not disjoint.');
    assert.deepEqual(c.posts.map((p) => [p.url, p.headers, p.body]), [
      ['/api/v6/wave-scheduler/topological-waves', { 'X-TC-Open-Token': 'tok' }, { cars: [{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }] }],
      ['/api/sprint-waves/validate-disjointness', { 'X-TC-Open-Token': 'tok' }, { cars: [{ id: 'a', files: ['x.js'] }, { id: 'b', files: ['y.js'] }] }]
    ]);
    // A run and an activation belong to the open project: none is open here.
    assert.deepEqual(plain(await a.startRun(cars, 'tc-lane')), { ok: false, message: 'Not started: open a project\'s chat first.' });
    assert.deepEqual(plain(await a.activateVersion(5)), { ok: false, message: 'Not activated: open a project\'s chat first.' });
    assert.equal(c.posts.length, 2);
  });

  it('a refused write or proof is named, never shown as done', async () => {
    const refused = controllerFor({ refuse: 'DEPENDENCY_CYCLE: a -> a' });
    await refused.live.handleRoute(null);
    assert.deepEqual(plain(await refused.actions().computeWaves([{ id: 'a', dependsOn: ['a'], files: [] }])), { ok: false, message: 'Not computed: DEPENDENCY_CYCLE: a -> a' });
    assert.deepEqual(plain(await refused.actions().checkDisjointness([{ id: 'a', dependsOn: [], files: [] }])), { ok: false, message: 'Not checked: DEPENDENCY_CYCLE: a -> a' });
    const noProof = controllerFor({ proofFails: true });
    await noProof.live.handleRoute(null);
    assert.deepEqual(plain(await noProof.actions().computeWaves([{ id: 'a', dependsOn: [], files: [] }])), { ok: false, message: 'Not computed: no proof' });
    assert.equal(noProof.posts.length, 0);
  });
});

describe('the charter panel never shows a project the operator has left (#3088, cumulative review)', () => {
  const G = loadV6Shell();

  it('forgets the cached charter panel when the route changes', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/resources/12/conversation');
    const shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null });
    withIdParsingInnerHTML(doc.getElementById('v6WorkspacePanel'), doc);
    shell.setWorkspacePanel('charter', '<p>charter of A</p>');
    doc.getElementById('v6WorkspaceMode-charter').dispatch('click');
    assert.match(doc.getElementById('v6WorkspacePanel').innerHTML, /charter of A/);
    win.location.hash = '#/resources/13/conversation';
    withIdParsingInnerHTML(doc.getElementById('v6WorkspacePanel'), doc);
    doc.getElementById('v6WorkspaceMode-charter').dispatch('click');
    assert.doesNotMatch(doc.getElementById('v6WorkspacePanel').innerHTML, /charter of A/);
    // #3207: the animated ellipsis indicator's label is plain "Loading" — the dots span supplies the "…".
    assert.match(doc.getElementById('v6WorkspacePanel').innerHTML, /v6-chat-activity-label">Loading</);
  });

  it('drops a charter read that finishes after the operator moved to another project', async () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const held = [];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'Alpha', engine: { id: 'claude' } }, { id: 13, name: 'Beta', engine: { id: 'claude' } }] };
      if (/^\/api\/sessions\/(Alpha|Beta)\/status$/.test(url)) return { active: true, sessionId: 1 };
      if (/conversation\/events/.test(url)) return { events: [] };
      if (url === '/api/v6/projects/12/charter') return new Promise((r) => held.push(() => r({ charter: { status: 'draft' }, versions: [{ id: 99, version_number: 1 }] })));
      if (/\/api\/v6\/projects\/13\/charter$/.test(url)) return { charter: { status: 'draft' }, versions: [{ id: 7, version_number: 1 }] };
      api.lastErrorCode = 'NOT_FOUND';
      return null;
    };
    const painted = [];
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      window: { TangleClawSprintWaveUi: {} }, document: null, setInterval: () => 0, clearInterval: () => {} });
    const win = makeFakeWindow('#/resources/12/conversation');
    shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    const realSet = shell.setWorkspacePanel;
    shell.setWorkspacePanel = (mode, html) => { painted.push([mode, html]); return realSet(mode, html); };
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    await settle();
    doc.getElementById('v6WorkspaceMode-charter').dispatch('click');
    await settle();
    assert.equal(held.length, 1, 'Alpha\'s charter read is on its way');
    win.location.hash = '#/resources/13/conversation';
    await settle();
    held.forEach((release) => release());
    await settle();
    assert.equal(painted.filter(([mode, html]) => mode === 'charter' && /v6CharterActivate-99/.test(html)).length, 0, 'Alpha\'s charter is never painted');
  });
});

describe('Car V657-W1-A: UTH traffic filter, scroll pinning, multi-tab fleet sync (#3191)', () => {
  const G = loadV6Shell();

  describe('tcV6FilterPeekTrafficLines', () => {
    it('passes every line through unchanged when hideTraffic is false', () => {
      const lines = ['[TangleClaw Switchboard] wake', 'tc message read', 'hello'];
      assert.deepEqual(G.tcV6FilterPeekTrafficLines(lines, false), lines);
    });

    it('drops a switchboard wake notice and its wrapped continuation lines, keeping a genuine reply after it', () => {
      const lines = [
        '[TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read. Reply where an answer is needed, BEFORE marking it handled: tc message send --in-reply-to <message-id> <sender-workspace-id> "<reply>".',
        '  The initiator closes the exchange, so no answer leaves them blocked; tc message owed lists what you owe. Never use /clear as an acknowledgement.',
        'a genuine reply line'
      ];
      assert.deepEqual(plain(G.tcV6FilterPeekTrafficLines(lines, true)), ['a genuine reply line']);
    });

    it('drops tc message read/send/ack/owed commands, with or without a leading $', () => {
      for (const cmd of ['tc message read', '$ tc message send tc-lane-pm "hi"', 'tc message ack abc123', 'tc message owed']) {
        assert.deepEqual(plain(G.tcV6FilterPeekTrafficLines([cmd, 'kept'], true)), ['kept'], cmd);
      }
    });

    it('drops every Medusa switchboard receipt line', () => {
      const receipts = [
        'Message to tc-lane-pm-80246dee: received. Exchange mx_abc123 (normal, delivered).',
        'Reported 1 message id(s) handled — they leave your inbox (ids it does not contain are ignored).',
        'Your switchboard inbox is empty.',
        '1 message(s) in your inbox:',
        'Reading does NOT mark these handled. Reply first where an answer is needed.'
      ];
      for (const line of receipts) {
        assert.deepEqual(plain(G.tcV6FilterPeekTrafficLines([line, 'kept'], true)), ['kept'], line);
      }
    });

    it('keeps ordinary prose that merely mentions these words mid-sentence, rather than starting the line with them', () => {
      const lines = ['I ran tc message read earlier, but this whole line is my own reply.'];
      assert.deepEqual(plain(G.tcV6FilterPeekTrafficLines(lines, true)), lines);
    });

    it('is a no-op on null/non-array input', () => {
      assert.deepEqual(plain(G.tcV6FilterPeekTrafficLines(null, true)), []);
      assert.deepEqual(plain(G.tcV6FilterPeekTrafficLines(undefined, false)), []);
    });
  });

  describe('LIVE_TOOL / antigravity noise tightening', () => {
    it('filters an Antigravity collapsed-actions line that names what it collapsed as tool chrome, not a reply', () => {
      const out = plain(G.tcV6ExtractLiveTurns(['> go', '… 2 more actions (1 read, 1 command) …', 'A real reply.'], 'antigravity', []));
      assert.deepEqual(out.turns.map((t) => t.text), ['go', 'A real reply.']);
    });

    it('filters an Antigravity "Thought for Ns, N tokens" recap as thinking chrome, not a reply', () => {
      const out = plain(G.tcV6ExtractLiveTurns(['> go', '▸ Thought for 11s, 144 tokens', 'A real reply.'], 'antigravity', []));
      assert.deepEqual(out.turns.map((t) => t.text), ['go', 'A real reply.']);
    });

    it('still reads a bare "… N more actions" with nothing after it the same way (the old anchored form)', () => {
      const out = plain(G.tcV6ExtractLiveTurns(['> go', '… 3 more actions …', 'A real reply.'], 'antigravity', []));
      assert.deepEqual(out.turns.map((t) => t.text), ['go', 'A real reply.']);
    });
  });

  describe('verbosityMarkup / Hide Medusa & fleet chatter checkbox', () => {
    const view = (chat, extra) => Object.assign({
      project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: Object.assign({ status: 'active', members: [], hoodOpen: true }, chat || {})
    }, extra || {});

    it('renders #v6ChatHideHoodTraffic checked by default', () => {
      const html = G.tcV6ConversationViewMarkup(view());
      assert.match(html, /<label class="v6-chat-verbosity-option v6-chat-verbosity-option--traffic"><input type="checkbox" id="v6ChatHideHoodTraffic" checked> Hide Medusa &amp; fleet chatter<\/label>/);
    });

    it('renders it unchecked, and both fleet-chatter sections unhidden, when hideHoodTraffic is explicitly false', () => {
      const html = G.tcV6ConversationViewMarkup(view({ hideHoodTraffic: false }));
      assert.match(html, /<input type="checkbox" id="v6ChatHideHoodTraffic"> Hide Medusa &amp; fleet chatter/);
      assert.match(html, /<section class="v6-chat-tucked" aria-label="Replies tucked away">/);
      assert.match(html, /<section class="v6-chat-switchboard" aria-label="Switchboard and Medusa traffic">/);
      assert.doesNotMatch(html, /is-traffic-hidden/);
    });

    it('filters switchboard traffic out of #v6ChatPeek by default, but not when hideHoodTraffic is false', () => {
      const chat = { peek: { lines: ['[TangleClaw Switchboard] wake', 'a real reply line'] } };
      const hidden = G.tcV6ConversationViewMarkup(view(chat));
      const hiddenPeek = hidden.slice(hidden.indexOf('id="v6ChatPeek"'), hidden.indexOf('</pre>'));
      assert.doesNotMatch(hiddenPeek, /TangleClaw Switchboard/);
      assert.match(hiddenPeek, /a real reply line/);
      const shown = G.tcV6ConversationViewMarkup(view(Object.assign({}, chat, { hideHoodTraffic: false })));
      const shownPeek = shown.slice(shown.indexOf('id="v6ChatPeek"'), shown.indexOf('</pre>'));
      assert.match(shownPeek, /TangleClaw Switchboard/);
    });
  });

  describe('the Under the Hood group stays pinned to its newest line', () => {
    function mountWithPeek() {
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const realGet = doc.getElementById;
      doc.getElementById = (id) => {
        const el = realGet(id);
        if (el && id === 'v6ChatPeek' && el.scrollHeight === undefined) {
          el.scrollHeight = 900; el.clientHeight = 300; el.scrollTop = 0;
        }
        return el;
      };
      const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/tc-lane'), storage: null });
      shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [],
        chat: { status: 'active', hoodOpen: true, hideHoodTraffic: false, peek: { lines: ['x'] } } } });
      return { doc, root, shell };
    }

    it('starts pinned to the bottom on mount', () => {
      const { doc } = mountWithPeek();
      assert.equal(doc.getElementById('v6ChatPeek').scrollTop, 900);
    });

    it('scrolling up by hand stops a later targeted redraw from re-pinning it', () => {
      const { doc, shell } = mountWithPeek();
      const peek = doc.getElementById('v6ChatPeek');
      peek.dispatch('wheel'); // #3327: proves this 'scroll' is the operator's own
      peek.scrollTop = 500; // 900 - 500 - 300 = 100 > 24, and below lastPeekScrollTop(900) - 4
      peek.dispatch('scroll');
      shell.setLive({ peek: { lines: ['x', 'y', 'z'] }, live: null });
      assert.notEqual(doc.getElementById('v6ChatPeek').scrollTop, 900, 'still where the operator left it, not snapped back');
    });

    it('scrolling back within 24px of the bottom by hand re-pins it, so the next redraw snaps back to newest', () => {
      const { doc, shell } = mountWithPeek();
      const peek = doc.getElementById('v6ChatPeek');
      peek.scrollTop = 500;
      peek.dispatch('scroll');
      peek.scrollTop = 890; // 900 - 890 - 300 is negative: within the 24px band
      peek.dispatch('scroll');
      shell.setLive({ peek: { lines: ['x'] }, live: null });
      assert.equal(doc.getElementById('v6ChatPeek').scrollTop, 900);
    });

    it('the drawer\'s own toggle re-arms the pin even after the operator scrolled away', () => {
      const { doc } = mountWithPeek();
      const peek = doc.getElementById('v6ChatPeek');
      peek.scrollTop = 500;
      peek.dispatch('scroll');
      doc.getElementById('v6ChatUnderHood').dispatch('toggle');
      assert.equal(doc.getElementById('v6ChatPeek').scrollTop, 900, 're-armed and pinned back to the bottom');
    });
  });

  describe('multi-tab Fleet sidebar auto-sync to the active route (activeLogicalProjectId)', () => {
    it('reconciles a stale cross-tab selectedGroups back to the fleet the active conversation belongs to', () => {
      const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) });
      const { root, shell } = mountShell({ tree: TWO_GROUP_TREE, storage, initialHash: '#/resources/12/conversation' });
      shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [], chat: { status: 'active' } } });
      assert.match(root.innerHTML, /TC-Lane Fleet/, 'reconciled to tc-lane, the fleet TC-Lane-PM (seat 12) actually belongs to');
      assert.doesNotMatch(root.innerHTML, /Medusa Fleet/);
      assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['tc-lane'], 'persisted too, so a reload does not revert it');
    });

    it('reconciles a project route the same way, even with no conversation open', () => {
      const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) });
      const { root } = mountShell({ tree: TWO_GROUP_TREE, storage, initialHash: '#/projects/tc-lane' });
      assert.match(root.innerHTML, /TC-Lane Fleet/);
      assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['tc-lane']);
    });

    it('leaves a selection alone when it already includes the active fleet', () => {
      const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['tc-lane', 'medusa']) });
      mountShell({ tree: TWO_GROUP_TREE, storage, initialHash: '#/projects/medusa' });
      assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['tc-lane', 'medusa']);
    });

    it('leaves an empty selection (All Fleets) alone regardless of route', () => {
      const storage = makeStorage();
      mountShell({ tree: TWO_GROUP_TREE, storage, initialHash: '#/projects/medusa' });
      assert.equal(storage.data.tc_v6_selected_groups, undefined);
    });

    it('does nothing for a route that names no project at all (e.g. the Overview)', () => {
      const storage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) });
      mountShell({ tree: TWO_GROUP_TREE, storage, initialHash: '#/' });
      assert.deepEqual(JSON.parse(storage.data.tc_v6_selected_groups), ['medusa']);
    });
  });
});

describe('Car V659-W1-B: consolidated Fleet Sidebar polling (#3201)', () => {
  /**
   * A live controller + shell whose chat target has no live session (so
   * `loadConversation`'s own status-watching poll is what would run, if
   * any), with injectable timers so a test can invoke a specific tick
   * directly.
   */
  function mountSidebarPoll(routeHash) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const rows = [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }];
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/projects') return { projects: rows };
      if (url === '/api/models/status') return { status: { claude: { status: 'ok' } } };
      if (/\/status$/.test(url)) return { active: false };
      return null;
    };
    const timers = [];
    let shell = null;
    const pending = [];
    const win = makeFakeWindow(routeHash);
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate: async () => null, storage: null,
      setInterval: (fn) => { timers.push({ fn, cleared: false }); return timers.length - 1; },
      clearInterval: (id) => { if (timers[id]) timers[id].cleared = true; }
    });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(live.handleRoute(r))
    });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { root, doc, win, calls, timers, settle };
  }

  it('starts a standalone ~12s sidebar-only timer on the Overview, where no chat poll exists to piggyback on', async () => {
    const m = mountSidebarPoll('#/overview');
    await m.settle();
    const live = m.timers.filter((t) => !t.cleared);
    assert.equal(live.length, 1, JSON.stringify(m.timers));
    const before = m.calls.filter((c) => c === '/api/projects').length;
    await live[0].fn();
    assert.equal(m.calls.filter((c) => c === '/api/projects').length, before + 1);
    assert.ok(m.calls.includes('/api/models/status'));
  });

  it('starts the same standalone timer on Settings, which also has no chat poll', async () => {
    const m = mountSidebarPoll('#/settings/');
    await m.settle();
    assert.equal(m.timers.filter((t) => !t.cleared).length, 1, JSON.stringify(m.timers));
  });

  it('does NOT start the standalone timer for an offline chat -- its own poll piggybacks the refresh every 3rd tick instead', async () => {
    const m = mountSidebarPoll('#/resources/12/conversation');
    await m.settle();
    // Exactly one live timer: the chat's own offline-status poll. A second,
    // standalone sidebar timer would mean the two were double-refreshing.
    assert.equal(m.timers.filter((t) => !t.cleared).length, 1, JSON.stringify(m.timers));
    const before = m.calls.filter((c) => c === '/api/projects').length;
    const chatPoll = m.timers[m.timers.length - 1].fn;
    await chatPoll();
    await chatPoll();
    assert.equal(m.calls.filter((c) => c === '/api/projects').length, before, 'ticks 1 and 2 do not refresh the sidebar');
    await chatPoll();
    assert.equal(m.calls.filter((c) => c === '/api/projects').length, before + 1, 'the 3rd tick does');
  });

  it('leaving the Overview for a chat stops the standalone timer (no leaked double-polling)', async () => {
    const m = mountSidebarPoll('#/overview');
    await m.settle();
    const overviewTimer = m.timers.find((t) => !t.cleared);
    assert.ok(overviewTimer, 'the standalone timer started on Overview');
    m.win.location.hash = '#/resources/12/conversation';
    await m.settle();
    assert.equal(overviewTimer.cleared, true, 'the overview-only timer was cleared on leaving it');
    assert.equal(m.timers.filter((t) => !t.cleared).length, 1, 'replaced by exactly the chat\'s own poll, not a leaked second one');
  });
});

describe('Car V659-W1-B: Global Fleet Overview defaults to All Fleets, and per-tab sessionStorage isolation (#3204)', () => {
  const TREE = [
    { id: 'tc-lane', displayName: 'TC-Lane', fleets: [{ id: 'tc-lane', displayName: 'TC-Lane Fleet',
      members: [{ seatId: '11', role: 'TC-Lane-A' }] }] },
    { id: 'medusa', displayName: 'Medusa', fleets: [{ id: 'medusa', displayName: 'Medusa Fleet',
      members: [{ seatId: '21', role: 'Medusa-PM' }] }] }
  ];

  function mountOverview(opts) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    root.id = 'v6ShellRoot';
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow((opts && opts.initialHash) || '#/');
    const shell = G.tcCreateV6Shell(doc, Object.assign({ root, window: win, tree: TREE }, opts || {}));
    return { shell, doc, root, win };
  }

  it('entering the Overview resets a non-empty fleet selection to All Fleets', () => {
    const sessionStorage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) });
    const { root } = mountOverview({ sessionStorage, initialHash: '#/overview' });
    assert.deepEqual(JSON.parse(sessionStorage.data.tc_v6_selected_groups), []);
    assert.match(root.innerHTML, /<option value="" selected>All Fleets<\/option>/);
  });

  it('does not touch an already-empty selection on entering the Overview (no spurious write)', () => {
    const sessionStorage = makeStorage();
    mountOverview({ sessionStorage, initialHash: '#/overview' });
    assert.equal(sessionStorage.data.tc_v6_selected_groups, undefined);
  });

  it('two tabs (two different sessionStorage objects) never see each other\'s fleet filter', () => {
    // A genuinely routeless mount for both ('#/', view: null) -- #3191's
    // owning-fleet sync only reconciles the picker for a conversation/
    // project/fleet route (its own describe block above already covers
    // that interaction); this test isolates tab storage alone.
    const tabA = makeStorage({ tc_v6_selected_groups: JSON.stringify(['tc-lane']) });
    const tabB = makeStorage({ tc_v6_selected_groups: JSON.stringify(['medusa']) });
    const a = mountOverview({ sessionStorage: tabA, initialHash: '#/' });
    const b = mountOverview({ sessionStorage: tabB, initialHash: '#/' });
    assert.equal(a.shell.getSelectedFleetId(), 'tc-lane');
    assert.equal(b.shell.getSelectedFleetId(), 'medusa');
    a.shell.selectGroup('medusa', false);
    assert.equal(a.shell.getSelectedFleetId(), 'medusa');
    assert.equal(b.shell.getSelectedFleetId(), 'medusa', 'tab B started at medusa and stays there, untouched by tab A\'s own write');
    assert.deepEqual(JSON.parse(tabA.data.tc_v6_selected_groups), ['medusa']);
    assert.deepEqual(JSON.parse(tabB.data.tc_v6_selected_groups), ['medusa'], 'tab B\'s OWN storage never changed -- it already read \'medusa\'');
  });

  it('#3191\'s owning-fleet sync still applies on a conversation/project/fleet route, unaffected by the storage move', () => {
    const sessionStorage = makeStorage({ tc_v6_selected_groups: JSON.stringify(['tc-lane']) });
    const { root } = mountOverview({ sessionStorage, initialHash: '#/projects/medusa' });
    assert.match(root.innerHTML, /<option value="medusa" selected>Medusa<\/option>/, 'reconciled to the route actually on screen');
    assert.deepEqual(JSON.parse(sessionStorage.data.tc_v6_selected_groups), ['medusa']);
  });
});

describe('Car V659-W1-B: centered offline startup hero (#3203)', () => {
  function mountHero(opts) {
    const o = opts || {};
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow(o.initialHash || '#/resources/12/conversation');
    const rows = [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }];
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/projects') return { projects: rows };
      if (/\/status$/.test(url)) return { active: false };
      // #3203 R3: the B2-events-first lookup viewOfflineHistory tries before
      // ever reaching continuity. Default (no o.history) is "no session
      // row", so every pre-existing continuity-only test is unaffected.
      if (url === '/api/sessions/TC-Lane-PM/history?limit=1') return o.history === undefined ? { sessions: [] } : o.history;
      if (/^\/api\/v6\/projects\/12\/sessions\/[^/]+\/conversation\/events$/.test(url)) return o.b2Events === undefined ? null : o.b2Events;
      if (url === '/api/continuity/TC-Lane-PM/sessions') return o.sessions === undefined ? { sessions: [] } : o.sessions;
      if (/\/api\/continuity\/TC-Lane-PM\/sessions\//.test(url)) return o.sessionDetail === undefined ? null : o.sessionDetail;
      return null;
    };
    const mutateCalls = [];
    const apiMutate = async (url, method, body) => {
      mutateCalls.push({ url, method, body: plain(body) });
      if (o.refuse) {
        api.lastError = o.refuse;
        // #3203 R2: the real api()'s own documented side channel for "the
        // whole refusal body" (public/api-helper.js, #711) -- a diagnostic
        // object here is #3202's own shape.
        api.lastBody = o.refuseDiagnostic ? { error: o.refuse, diagnostic: o.refuseDiagnostic } : { error: o.refuse };
        return null;
      }
      return { ok: true };
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null, setInterval: () => 0, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      onStartSession: () => pending.push(live.startSession()),
      onOpenProjectSettings: (name) => { o.settingsOpened = name; },
      onViewOfflineHistory: (name) => pending.push(live.viewOfflineHistory(name)),
      onReturnToStartCard: (name) => live.returnToStartCard(name)
    });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { root, doc, win, calls, mutateCalls, settle, o };
  }

  it('renders the hero with Start, View Previous Conversation and Edit Session Properties', async () => {
    const m = mountHero();
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-offline-hero/);
    assert.match(m.root.innerHTML, /TC-Lane-PM is offline/);
    assert.match(m.root.innerHTML, /v6-chat-offline-hero-pill is-offline">Offline/);
    assert.match(m.root.innerHTML, /id="v6ChatStartHero"/);
    assert.match(m.root.innerHTML, /id="v6ChatViewHistoryHero"/);
    assert.match(m.root.innerHTML, /id="v6ChatEditPropertiesHero"/);
  });

  it('aligns with sibling Car V659-W1-C\'s CSS (#3203 R4): a .v6-chat-offline-hero-card wrapper, .v6-chat-offline-hero-title on the heading, and is-starting on the OUTER hero while launching', async () => {
    const m = mountHero();
    await m.settle();
    assert.match(m.root.innerHTML, /<div class="v6-chat-offline-hero" role="status"[^>]*>\s*<div class="v6-chat-offline-hero-card">/, 'the card must be the hero\'s direct child, where the CSS centers it');
    assert.match(m.root.innerHTML, /<h2 class="v6-chat-offline-hero-heading v6-chat-offline-hero-title">/);
    assert.doesNotMatch(m.root.innerHTML, /class="v6-chat-offline-hero is-starting"/, 'not starting at rest');
    m.doc.getElementById('v6ChatStartHero').dispatch('click');
    // Synchronous up to startSession's first await: the "starting" render
    // already landed before settle() ever runs the apiMutate microtask.
    assert.match(m.root.innerHTML, /class="v6-chat-offline-hero is-starting"/, 'is-starting must be on the outer hero, where PR #3226\'s spinner selector targets it');
    await m.settle();
  });

  it('Start Session from the hero launches it, the same real action the header\'s own Start button triggers', async () => {
    const m = mountHero();
    await m.settle();
    m.doc.getElementById('v6ChatStartHero').dispatch('click');
    await m.settle();
    assert.deepEqual(m.mutateCalls[0], { url: '/api/sessions/TC-Lane-PM', method: 'POST', body: {} });
  });

  it('a refused launch shows Launch Failed with the server\'s plain reason, Retry Launch and Edit Session Properties (no #3202 diagnostic sent)', async () => {
    const m = mountHero({ refuse: 'Stranded wraps need acknowledging (STRANDED_WRAPS)' });
    await m.settle();
    m.doc.getElementById('v6ChatStartHero').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /Launch Failed/);
    assert.match(m.root.innerHTML, /Not started: Stranded wraps need acknowledging \(STRANDED_WRAPS\)/);
    assert.match(m.root.innerHTML, /v6-chat-offline-hero-diagnostic/);
    assert.match(m.root.innerHTML, /id="v6ChatRetryLaunchHero"/);
    assert.match(m.root.innerHTML, /id="v6ChatEditPropertiesHero"/);
    assert.doesNotMatch(m.root.innerHTML, /id="v6ChatStartHero"/, 'the resting Start action is replaced by the failure panel');
  });

  it('a refused launch with a #3202 structured diagnostic shows its title, message and remediation steps (#3203 R2)', async () => {
    const m = mountHero({
      refuse: 'preflight check failed',
      refuseDiagnostic: {
        code: 'ENGINE_NOT_INSTALLED', category: 'preflight', title: 'Claude Code is not installed',
        message: 'The claude CLI could not be found on this machine.',
        remediation: ['Install Claude Code', 'Re-run Start Session'], retryable: true, canEditProperties: true
      }
    });
    await m.settle();
    m.doc.getElementById('v6ChatStartHero').dispatch('click');
    await m.settle();
    const diag = /<div class="v6-chat-offline-hero-diagnostic" data-diagnostic-code="ENGINE_NOT_INSTALLED">[\s\S]*?<\/div>/.exec(m.root.innerHTML);
    assert.ok(diag, m.root.innerHTML);
    assert.match(diag[0], /Claude Code is not installed/);
    assert.match(diag[0], /The claude CLI could not be found on this machine\./);
    assert.match(diag[0], /<li>Install Claude Code<\/li>/);
    assert.match(diag[0], /<li>Re-run Start Session<\/li>/);
    assert.match(m.root.innerHTML, /id="v6ChatRetryLaunchHero"/);
  });

  it('falls back to the plain error string when the diagnostic has no remediation list', async () => {
    const m = mountHero({
      refuse: 'preflight check failed',
      refuseDiagnostic: { code: 'UNKNOWN', title: 'Launch Failed', message: 'preflight check failed' }
    });
    await m.settle();
    m.doc.getElementById('v6ChatStartHero').dispatch('click');
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-offline-hero-diagnostic-remediation/);
    assert.match(m.root.innerHTML, /preflight check failed/);
  });

  it('Edit Session Properties from the hero opens Settings for this project', async () => {
    const m = mountHero();
    await m.settle();
    m.doc.getElementById('v6ChatEditPropertiesHero').dispatch('click');
    assert.equal(m.o.settingsOpened, 'TC-Lane-PM');
  });

  it('View Previous Conversation loads the most recent persisted session and shows it with a compact Start/Edit bar', async () => {
    const m = mountHero({
      sessions: { sessions: [{ sid: '1', date: '2026-01-01' }, { sid: '2', date: '2026-02-01' }] },
      sessionDetail: { session: { date: '2026-02-01' }, summary: { sections: { overview: 'Shipped the thing.' } } }
    });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.ok(m.calls.includes('/api/continuity/TC-Lane-PM/sessions/2'), 'picked the NEWEST session, not the first listed');
    assert.match(m.root.innerHTML, /v6-chat-offline-history/);
    assert.match(m.root.innerHTML, /Shipped the thing\./);
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-offline-hero-heading/, 'the hero itself is gone while viewing history');
    assert.match(m.root.innerHTML, /id="v6ChatOfflineHistoryStartTop"/);
    assert.match(m.root.innerHTML, /id="v6ChatOfflineHistoryReturnTop"/);
    assert.match(m.root.innerHTML, /id="v6ChatOfflineHistoryEditTop"/);
    assert.match(m.root.innerHTML, /id="v6ChatOfflineHistoryStartBottom"/);
    assert.match(m.root.innerHTML, /id="v6ChatOfflineHistoryReturnBottom"/);
    assert.match(m.root.innerHTML, /id="v6ChatOfflineHistoryEditBottom"/);
  });

  it('Return to Start Card exits history mode and restores the hero, in place -- no route change (#3203 R2)', async () => {
    const m = mountHero({ sessions: { sessions: [] } });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-offline-history/);
    m.doc.getElementById('v6ChatOfflineHistoryReturnTop').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-offline-hero/);
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-offline-history-body/);
    assert.equal(m.win.location.hash, '#/resources/12/conversation', 'the route itself never changed');
  });

  it('View Previous Conversation renders the persisted B2 conversation events when the project has a past session with recorded events (#3203 R3)', async () => {
    const m = mountHero({
      history: { sessions: [{ id: 47, status: 'ended' }], total: 1 },
      b2Events: {
        events: [
          { seq: 1, role: 'user', content: 'What is the status of the migration?' },
          { seq: 2, role: 'assistant', content: 'The migration finished at 09:14 UTC.' }
        ]
      }
    });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-offline-history-events/);
    assert.match(m.root.innerHTML, /is-user/);
    assert.match(m.root.innerHTML, /is-assistant/);
    assert.match(m.root.innerHTML, /What is the status of the migration\?/);
    assert.match(m.root.innerHTML, /The migration finished at 09:14 UTC\./);
    // Fidelity + non-duplication: each recorded message appears exactly once.
    const userCount = (m.root.innerHTML.match(/What is the status of the migration\?/g) || []).length;
    const assistantCount = (m.root.innerHTML.match(/The migration finished at 09:14 UTC\./g) || []).length;
    assert.equal(userCount, 1);
    assert.equal(assistantCount, 1);
    // No continuity call needed once B2 events answer -- the CLI is never started.
    assert.ok(!m.calls.includes('/api/continuity/TC-Lane-PM/sessions'));
    assert.match(m.root.innerHTML, /id="v6ChatOfflineHistoryReturnTop"/);
  });

  it('falls back to the continuity summary when the project has a past session row but no recorded B2 events', async () => {
    const m = mountHero({
      history: { sessions: [{ id: 47, status: 'ended' }], total: 1 },
      b2Events: { events: [] },
      sessions: { sessions: [{ sid: '2026-11-20', date: '2026-11-20' }] },
      sessionDetail: { session: { date: '2026-11-20' }, summary: { sections: { Decisions: 'Rolled out the new hero.' } } }
    });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-offline-history-events/);
    assert.match(m.root.innerHTML, /Rolled out the new hero\./);
  });

  it('falls back to the continuity summary when no past session row exists at all', async () => {
    const m = mountHero({
      history: { sessions: [] },
      sessions: { sessions: [{ sid: '2026-11-20', date: '2026-11-20' }] },
      sessionDetail: { session: { date: '2026-11-20' }, summary: { sections: { Decisions: 'Rolled out the new hero.' } } }
    });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-offline-history-events/);
    assert.match(m.root.innerHTML, /Rolled out the new hero\./);
  });

  it('Return to Start Card exits a B2-events history view back to the hero, same as the continuity view', async () => {
    const m = mountHero({
      history: { sessions: [{ id: 47, status: 'ended' }], total: 1 },
      b2Events: { events: [{ seq: 1, role: 'user', content: 'Hello' }] }
    });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-offline-history-events/);
    m.doc.getElementById('v6ChatOfflineHistoryReturnTop').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-offline-hero/);
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-offline-history-events/);
  });

  it('says so, never "No previous conversation" as an error, when a project genuinely has no history', async () => {
    const m = mountHero({ sessions: { sessions: [] } });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /No previous conversation recorded for this workspace yet\./);
  });

  it('reports a failed history read distinctly from "no history at all"', async () => {
    const m = mountHero({ sessions: null });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /No previous conversation recorded/);
    assert.match(m.root.innerHTML, /v6-chat-offline-history-empty/);
  });

  it('starting the Start button from the compact history bar still performs the real start action', async () => {
    const m = mountHero({ sessions: { sessions: [] } });
    await m.settle();
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    m.doc.getElementById('v6ChatOfflineHistoryStartTop').dispatch('click');
    await m.settle();
    assert.deepEqual(m.mutateCalls[0], { url: '/api/sessions/TC-Lane-PM', method: 'POST', body: {} });
  });

  it('re-entering an offline chat always starts back at the hero, not wherever a previous visit left it', async () => {
    const m = mountHero({ sessions: { sessions: [] }, initialHash: '#/' });
    await m.settle();
    const navigate = async (hash) => { m.win.location.hash = hash; await m.settle(); };
    await navigate('#/resources/12/conversation');
    assert.match(m.root.innerHTML, /v6-chat-offline-hero/);
    m.doc.getElementById('v6ChatViewHistoryHero').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-offline-history/);
    await navigate('#/');
    await navigate('#/resources/12/conversation');
    assert.match(m.root.innerHTML, /v6-chat-offline-hero/, 'back at the hero, not still showing history');
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-offline-history-body/);
  });
});
