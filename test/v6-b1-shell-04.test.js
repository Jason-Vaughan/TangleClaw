'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, mountShell, TWO_GROUP_TREE, PANES } = require('./helpers/v6-shell');

describe('Above-the-Hood chat view (#3052)', () => {
  const G = loadV6Shell();
  const view = (chat, extra) => Object.assign({
    project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1592,
    events: [{ seq: 1, role: 'user', content: 'ship the release' }],
    chat: Object.assign({ mode: 'delegate', nodeId: 'tc-lane', nodeName: 'TC-Lane', status: 'active', members: [] }, chat || {})
  }, extra || {});

  it('shows live assistant turns as ASSISTANT (<project>) bubbles after the recorded events', () => {
    const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [{ role: 'assistant', text: 'The branch is clean.' }], question: null, activity: null } }));
    assert.match(html, /<ol id="v6ChatLive" class="v6-conversation-stream v6-chat-live-turns"[^>]*><li class="v6-conversation-event is-assistant is-live">/);
    assert.match(html, /<span class="v6-conversation-role">assistant <span class="v6-conversation-who">\(TC-Lane-PM\)<\/span><\/span>/);
    assert.match(html, /The branch is clean\./);
    assert.ok(html.indexOf('ship the release') < html.indexOf('The branch is clean.'), 'recorded events come first');
  });

  // #3330: a follow-up prompt sent while an earlier one is still running
  // used to render as a bare `user` bubble, indistinguishable from one the
  // engine already answered. The trailing run of unanswered `user` turns
  // gets an explicit status pill: the oldest is being worked, anything
  // stacked after it is only queued.
  it('marks the oldest unanswered stacked user turn Processing and later ones Queued', () => {
    const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [
      { role: 'user', text: 'first prompt' },
      { role: 'user', text: 'second prompt' },
      { role: 'user', text: 'third prompt' }
    ], question: null, activity: null } }));
    const first = html.indexOf('first prompt');
    const second = html.indexOf('second prompt');
    const third = html.indexOf('third prompt');
    const processingAt = html.indexOf('Processing');
    assert.ok(first < processingAt && processingAt < second, 'Processing sits on the oldest (first) stacked turn');
    assert.equal((html.match(/Queued — waiting for current turn to finish/g) || []).length, 2, 'the 2 later turns are both Queued');
    assert.ok(second < html.indexOf('Queued', second) && html.indexOf('Queued', second) < third);
  });

  it('a single unanswered user turn (not stacked) still gets Processing, and a turn with its own reply gets neither pill', () => {
    const lone = G.tcV6ConversationViewMarkup(view({ live: { turns: [{ role: 'user', text: 'solo prompt' }], question: null, activity: null } }));
    assert.match(lone, /Processing/);
    assert.doesNotMatch(lone, /Queued/);
    const answered = G.tcV6ConversationViewMarkup(view({ live: { turns: [
      { role: 'user', text: 'answered prompt' }, { role: 'assistant', text: 'here you go' }
    ], question: null, activity: null } }));
    assert.doesNotMatch(answered, /Processing|Queued/);
  });

  it('pins the question the assistant is waiting on, and shows what it is busy doing, above the composer', () => {
    const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [], question: 'Should I <push>?', activity: 'Running command' } }));
    assert.match(html, /<div id="v6ChatQuestion" class="v6-chat-question is-asking"[^>]*>[\s\S]*Should I &lt;push&gt;\?/);
    // Restated by #3057: the busy line now carries animated dots and an elapsed time after its label.
    assert.match(html, /<p id="v6ChatActivity" class="v6-chat-activity is-busy"[^>]*><span class="v6-chat-activity-label">Running command<\/span><span class="v6-chat-activity-dots" aria-hidden="true"><\/span> <span id="v6ChatActivityTimer" class="v6-chat-activity-timer" aria-hidden="true">0s<\/span><\/p>/);
    assert.ok(html.indexOf('v6ChatQuestion') < html.indexOf('v6ChatForm'));
  });

  it('keeps empty question and activity slots, so a poll can fill them in place', () => {
    const html = G.tcV6ConversationViewMarkup(view({ live: null }));
    assert.match(html, /<div id="v6ChatQuestion" class="v6-chat-question"[^>]*><\/div>/);
    assert.match(html, /<p id="v6ChatActivity" class="v6-chat-activity"[^>]*><\/p>/);
    assert.match(html, /<ol id="v6ChatLive"[^>]*><\/ol>/);
  });

  // #3167: the server's own session-status idle gate is a SECOND, engine-agnostic
  // busy signal, independent of whether LIVE_BUSY recognized anything in the pane
  // text -- chatBusyLabel (and the v6UthStatus badge mirroring it) must show busy
  // from chat.statusBusy alone, with no live.activity at all.
  it('shows busy from the session status poll alone (chat.statusBusy), with no live.activity (#3167)', () => {
    const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [], question: null, activity: null }, statusBusy: true }));
    assert.match(html, /<p id="v6ChatActivity" class="v6-chat-activity is-busy"[^>]*><span class="v6-chat-activity-label">Working<\/span>/);
    assert.match(html, /<span id="v6UthStatus" class="v6-uth-status v6-uth-status--busy" aria-hidden="true">Working<\/span>/);
  });

  it('stays idle when neither live.activity nor chat.statusBusy says otherwise', () => {
    const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [], question: null, activity: null }, statusBusy: false }));
    assert.match(html, /<p id="v6ChatActivity" class="v6-chat-activity"[^>]*><\/p>/);
    assert.match(html, /<span id="v6UthStatus" class="v6-uth-status" aria-hidden="true"><\/span>/);
  });

  // #3167, Ruling A864: idle === false alone is NOT enough -- the status route
  // also answers idle: false with idleReason: null for a row with no reachable
  // pane probe at all (nothing is known, not "it is busy"), and idleReason:
  // 'settling' for a session that IS at rest but hasn't held still long enough
  // yet to clear detectAtPrompt's wall-clock floor. Only a positive busyMarker
  // (turn-in-flight) or an active subagent block (agents-running) count as
  // genuinely busy — #3181 found 'not-at-rest' fires whenever an OPTIONAL
  // idleMarker is merely absent from the tail (Antigravity's "Press up to
  // edit queued messages" footer, Codex's own status bar) even when the
  // session is actually at rest, so it moved out of the busy set.
  describe('tcV6IsSessionStatusBusy (#3167, Ruling A864; #3181 removed not-at-rest)', () => {
    it('is busy only for the 2 genuinely-working idleReason values', () => {
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: false, idleReason: 'turn-in-flight' }), true);
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: false, idleReason: 'agents-running' }), true);
    });

    it('is NOT busy for idle: false with no real information, a transient settling window, or a merely-absent optional idle marker', () => {
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: false, idleReason: null }), false, 'unprobed row');
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: false, idleReason: 'settling' }), false, 'at rest, not held still long enough yet');
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: false, idleReason: 'pane-writing' }), false, 'transcript moving, not necessarily a turn');
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: false, idleReason: 'not-at-rest' }), false, '#3181: an absent optional idle marker is not a busy signal');
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: false }), false, 'idleReason absent entirely');
    });

    it('is NOT busy when idle is true or unknown, whatever idleReason says', () => {
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: true, idleReason: 'turn-in-flight' }), false);
      assert.equal(G.tcV6IsSessionStatusBusy({ idle: null, idleReason: 'turn-in-flight' }), false);
      assert.equal(G.tcV6IsSessionStatusBusy(null), false);
      assert.equal(G.tcV6IsSessionStatusBusy(undefined), false);
    });
  });

  // #3680: the status poll's affirmative at-rest reading (`idle: true` with
  // an at-rest reason) outranks every pane-text heuristic, since a stale
  // spinner line, a background task tray row, or an unsubmitted composer
  // line can each outlive the turn that drew it.
  describe('tcV6IsSessionStatusAtRest (#3680)', () => {
    it('is at rest only for idle: true with an at-rest reason', () => {
      assert.equal(G.tcV6IsSessionStatusAtRest({ idle: true, idleReason: 'at-rest' }), true);
      assert.equal(G.tcV6IsSessionStatusAtRest({ idle: true, idleReason: 'at-prompt' }), true);
    });

    it('is NOT at rest while settling, unprobed, staleness-only, busy, or unknown', () => {
      assert.equal(G.tcV6IsSessionStatusAtRest({ idle: false, idleReason: 'at-rest' }), false, 'at rest but still settling');
      assert.equal(G.tcV6IsSessionStatusAtRest({ idle: true, idleReason: 'staleness:no-wake-profile:aider' }), false, 'output quiet only');
      assert.equal(G.tcV6IsSessionStatusAtRest({ idle: true, idleReason: null }), false);
      assert.equal(G.tcV6IsSessionStatusAtRest({ idle: null, idleReason: 'at-rest' }), false, 'unreachable probe');
      assert.equal(G.tcV6IsSessionStatusAtRest({ idle: false, idleReason: 'turn-in-flight' }), false);
      assert.equal(G.tcV6IsSessionStatusAtRest(null), false);
    });
  });

  describe('an at-rest status clears Working whatever the pane text says (#3680)', () => {
    const idleMarkup = /<p id="v6ChatActivity" class="v6-chat-activity"[^>]*><\/p>/;
    const busyMarkup = /<p id="v6ChatActivity" class="v6-chat-activity is-busy"/;

    it('a stale spinner activity is not shown once the status reads at rest', () => {
      const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [], question: null, activity: 'Gitifying…' }, statusAtRest: true }));
      assert.match(html, idleMarkup);
      assert.match(html, /<span id="v6UthStatus" class="v6-uth-status" aria-hidden="true"><\/span>/);
    });

    it('a trailing unanswered user line is not shown as Working once the status reads at rest', () => {
      const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [{ role: 'user', text: 'run the tests' }], question: null, activity: null }, statusAtRest: true }));
      assert.match(html, idleMarkup);
    });

    it('a send still on its way stays Working even against an at-rest status', () => {
      const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [], question: null, activity: null }, statusAtRest: true, send: { kind: 'pending', message: 'Sending…' } }));
      assert.match(html, busyMarkup);
    });

    it('without an at-rest status, a genuine turn still shows its own activity', () => {
      const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [], question: null, activity: 'Gitifying…' }, statusAtRest: false }));
      assert.match(html, /<p id="v6ChatActivity" class="v6-chat-activity is-busy"[^>]*><span class="v6-chat-activity-label">Gitifying/);
    });
  });

  // #3680: pane-text reads of idle engines (shapes captured from live panes)
  // and of genuine turns, across claude, codex, antigravity and grok.
  describe('pane activity: idle footers and background tasks never read as Working (#3680)', () => {
    const RULE = '─'.repeat(60);
    const activity = (lines, engine) => G.tcV6ExtractLiveTurns(lines, engine, []).activity;

    it('claude: an idle composer under a done recap and its mode footer', () => {
      assert.equal(activity(['⏺ Standing by.', '', '✻ Cooked for 15s · done 2:53 PM', '', RULE, '❯ ', RULE,
        '  TC-Lane-QA (main*) | Sonnet 5 | 55% left', '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 4 agents'], 'claude'), null);
    });

    it('codex: an idle prompt with a background terminal and its status bar', () => {
      assert.equal(activity(['• All set.', '', '  Worked for 9m 0s · 14:28', '', '  1 background terminal running · /ps to view · /stop to close',
        '', '› Ask Codex to do anything', '', '  GPT-5.6-Sol medium · Ready · never · Context 74% left · weekly 76% left'], 'codex'), null);
    });

    it('antigravity: a background timer in the footer does not pin an idle session on Working', () => {
      assert.equal(activity(['  All clear.', '', RULE, '>', RULE, '  ● [14:52:25] 15m timer running', RULE,
        '  ? for shortcuts                                    auto · Gemini 4 Neon · high'], 'antigravity'), null);
    });

    it('antigravity: a footer timer with no at-rest hint under it still does not read as Working', () => {
      assert.equal(activity(['  All clear.', '', RULE, '>', RULE, '  ● [14:52:25] 15m timer running', RULE,
        '                                                     auto · Gemini 4 Neon · high'], 'antigravity'), null);
    });

    it('antigravity: during a genuine turn the spinner, not the footer timer, is the activity', () => {
      assert.equal(activity(['● Ran 2 commands (ctrl+o to expand)', '⣯  Running command... 4s', '└ Tip: Use /diff to view uncommitted changes.',
        RULE, '>', RULE, '  ● [14:52:25] 15m timer running', RULE,
        '  Press up to edit queued messages                   auto · Gemini 4 Neon · high'], 'antigravity'), 'Running command... 4s');
    });

    it('grok: a running task in the Tasks tray does not read as a turn in flight', () => {
      assert.equal(activity(['Hello from the assistant.', '▾ Tasks 1', '⠋ Run npm test   2m35s'], 'grok'), null);
    });

    it('grok: its own turn spinner still reads as busy', () => {
      assert.equal(activity(['⠋ Running the suite'], 'grok'), 'Running the suite');
    });

    it('a stale scrollback spinner is superseded by the reply that follows it', () => {
      assert.equal(activity(['✶ Thinking… (esc to interrupt)', '⏺ Done — the build is green.', '', RULE, '❯ ', RULE], 'claude'), null);
    });
  });

  it('puts the raw output in a collapsed Under the Hood drawer, open only when asked', () => {
    const closed = G.tcV6ConversationViewMarkup(view({ peek: { lines: ['$ ok'] } }));
    // Restated by #3076: the switchboard's traffic list sits above the raw output, inside the drawer.
    // Restated by #3082: the summary carries the tucked count, and the verbosity filter and the
    // tucked list come first.
    // #3167: a v6UthStatus badge (empty/not busy here) now sits between the
    // tucked count and the Full Screen button -- mirrors #v6ChatActivity's
    // own busy state in the UTH summary bar.
    // #3186: a resizer bar (#v6ChatHoodResizeTop) now sits between
    // </summary> and the verbosity fieldset.
    // #3191: "Hide Medusa & fleet chatter" defaults to checked, so
    // `is-traffic-hidden` is on the drawer and the tucked-count badge and
    // both fleet-chatter sections carry `hidden` by default too.
    // #3328: closed now also carries `hidden` -- zero summary bar sits in the
    // center stack between the stream and the composer until the operator
    // opens it from the new top-header toggle (or the Medusa badge).
    assert.match(closed, /<details id="v6ChatUnderHood" class="v6-chat-under-hood is-traffic-hidden" hidden>\s*<summary>🔧 Under the Hood \(Raw CLI &amp; Tool Activity\) <span id="v6ChatTuckedCount" class="v6-chat-tucked-count" hidden><\/span>\s*<span id="v6UthStatus" class="v6-uth-status" aria-hidden="true"><\/span>\s*<button type="button" id="v6ChatHoodFullScreen"[\s\S]*?<\/button>\s*<button type="button" id="v6ChatHoodInteractive"[\s\S]*?<\/button>\s*<\/summary>\s*<div id="v6ChatHoodResizeTop"[^>]*data-chat-resizer="hood-top"[^>]*>[\s\S]*?<\/div>\s*<fieldset class="v6-chat-verbosity">[\s\S]*?<\/fieldset>\s*<section class="v6-chat-tucked" aria-label="Replies tucked away" hidden>[\s\S]*?<\/section>\s*<section class="v6-chat-switchboard" aria-label="Switchboard and Medusa traffic" hidden>[\s\S]*?<\/section>\s*<pre id="v6ChatPeek"/);
    assert.match(G.tcV6ConversationViewMarkup(view({ peek: { lines: [] }, hoodOpen: true })), /<details id="v6ChatUnderHood" class="v6-chat-under-hood is-traffic-hidden" open>/);
  });

  // #3328: the top-header toggle button mirrors the drawer's own open state
  // via aria-pressed, instead of the drawer being permanently parked in the
  // center stack (open or collapsed) regardless of whether it's in use.
  it('the top-header Under the Hood toggle reflects whether the drawer is open (#3328)', () => {
    const closed = G.tcV6ConversationViewMarkup(view({ peek: { lines: [] } }));
    assert.match(closed, /<button type="button" id="v6ChatToggleUnderHood"[^>]*aria-pressed="false"/);
    const open = G.tcV6ConversationViewMarkup(view({ peek: { lines: [] }, hoodOpen: true }));
    assert.match(open, /<button type="button" id="v6ChatToggleUnderHood"[^>]*aria-pressed="true"/);
  });

  it('wraps both streams in one scroll container', () => {
    assert.match(G.tcV6ConversationViewMarkup(view()), /<div id="v6ChatStream" class="v6-chat-stream"[^>]*>\s*<ol class="v6-conversation-stream"/);
  });

  it('with no recorded events but live turns, shows the turns instead of "no events"', () => {
    const html = G.tcV6ConversationViewMarkup(view({ live: { turns: [{ role: 'assistant', text: 'hi' }] } }, { events: [] }));
    assert.doesNotMatch(html, /No conversation events recorded/);
    assert.match(html, /is-live/);
  });
});

describe('Above-the-Hood chat, live in the shell (#3052)', () => {
  function mountLiveChat(peeks, statusRef) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/projects/tc-lane');
    let n = 0;
    const rows = [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }, { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' } }];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: rows };
      if (url === '/api/sessions/TC-Lane-PM/status') {
        // #3680: an optional status reading the test can change between polls.
        return Object.assign({ active: true, sessionId: 1592 }, statusRef ? statusRef.value : {});
      }
      if (url === '/api/v6/projects/12/sessions/1592/conversation/events') return { events: [{ seq: 1, role: 'user', content: 'ship the release' }] };
      if (url === '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1') {
        // #3661: an entry is a pane's lines, or a whole peek response.
        const p = peeks[Math.min(n++, peeks.length - 1)];
        return Array.isArray(p) ? { lines: p } : p;
      }
      return null;
    };
    const timers = [];
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => ({ ok: true }), storage: null,
      setInterval: (fn, ms) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null, onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { shell, root, doc, timers, settle };
  }

  it('extracts the reply from the peek with the project\'s engine, without repeating the recorded prompt', async () => {
    const m = mountLiveChat([PANES.claude]);
    await m.settle();
    assert.match(m.root.innerHTML, /is-live[\s\S]*The branch is clean\./);
    // The raw drawer shows the pane as it is; the conversation must not repeat the prompt.
    const html = m.root.innerHTML;
    const conversation = html.slice(html.indexOf('id="v6ChatStream"'), html.indexOf('id="v6ChatUnderHood"'));
    assert.equal((conversation.match(/ship the release/g) || []).length, 1, 'the recorded prompt is not shown twice');
    assert.match(m.root.innerHTML, /v6-chat-question is-asking[\s\S]*Should I push it\?/);
  });

  it('a poll updates the live turns, question and activity in place, leaving the composer alone', async () => {
    const m = mountLiveChat([PANES.claude, ['> ship the release', '⏺ Pushing now.', '✶ Thinking… (esc to interrupt)']]);
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    await m.timers[0]();
    assert.match(m.doc.getElementById('v6ChatLive').innerHTML, /Pushing now\./);
    assert.equal(m.doc.getElementById('v6ChatQuestion').innerHTML, '');
    assert.match(m.doc.getElementById('v6ChatActivity').innerHTML, /Thinking/);
    assert.equal(m.doc.getElementById('v6ChatInput'), input);
  });

  it('a poll whose status reads at rest clears a Working the pane\'s stale spinner line would keep (#3680)', async () => {
    const stale = ['> ship the release', '✶ Thinking… (esc to interrupt)'];
    const status = { value: { idle: false, idleReason: 'turn-in-flight' } };
    const m = mountLiveChat([stale], status);
    await m.settle();
    await m.timers[0]();
    assert.match(m.doc.getElementById('v6ChatActivity').innerHTML, /Thinking/, 'a genuine turn shows its spinner');
    status.value = { idle: true, idleReason: 'at-rest' };
    await m.timers[0]();
    assert.equal(m.doc.getElementById('v6ChatActivity').innerHTML, '', 'the at-rest poll clears it, though the pane text is unchanged');
  });

  it('a peek\'s composer reading reaches the chat: a dim suggestion in the box is never drawn as the operator\'s words (#3661)', async () => {
    const RULE = '─'.repeat(60);
    const ghost = { lines: ['> ship the release', '⏺ Shipped.', '', RULE, '❯ run the tests', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'],
      composer: { state: 'empty', text: '' } };
    const m = mountLiveChat([ghost]);
    await m.settle();
    await m.timers[0]();
    assert.doesNotMatch(m.doc.getElementById('v6ChatLive').innerHTML, /run the tests/);
    assert.match(m.doc.getElementById('v6ChatLive').innerHTML, /Shipped\./);
    assert.equal(m.doc.getElementById('v6ChatActivity').innerHTML, '', 'nor read as a prompt still being worked on');
  });

  it('the Under the Hood drawer stays open across re-renders once the operator opens it', async () => {
    const m = mountLiveChat([PANES.claude]);
    await m.settle();
    const hood = m.doc.getElementById('v6ChatUnderHood');
    hood.open = true;
    hood.dispatch('toggle');
    m.shell.setTelemetry(null);
    assert.match(m.root.innerHTML, /<details id="v6ChatUnderHood" class="v6-chat-under-hood is-traffic-hidden" open>/);
  });

  it('scrolls the conversation and the raw output to the bottom on first render', async () => {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const realGet = doc.getElementById;
    doc.getElementById = (id) => {
      const el = realGet(id);
      if (el && (id === 'v6ChatStream' || id === 'v6ChatPeek') && el.scrollHeight === undefined) {
        el.scrollHeight = 900; el.clientHeight = 300; el.scrollTop = 0;
      }
      return el;
    };
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/tc-lane'), storage: null });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [],
      chat: { status: 'active', peek: { lines: ['x'] } } } });
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 900);
    assert.equal(doc.getElementById('v6ChatPeek').scrollTop, 900);
  });
});

describe('the chat stream stays pinned to its newest line (#3135)', () => {
  /** A mounted shell whose #v6ChatStream reports real-looking scroll geometry. */
  function mountStream() {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const realGet = doc.getElementById;
    doc.getElementById = (id) => {
      const el = realGet(id);
      if (el && id === 'v6ChatStream' && el.scrollHeight === undefined) {
        el.scrollHeight = 900; el.clientHeight = 300; el.scrollTop = 0;
      }
      return el;
    };
    const shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/projects/tc-lane'), storage: null });
    shell.setDetail({ kind: 'conversation', view: { project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [],
      chat: { status: 'active', peek: { lines: ['x'] } } } });
    return { doc, root, shell };
  }

  it('scrolling up more than a few pixels shows the ↓ Newest pill and stops auto-following', () => {
    const { doc } = mountStream();
    const stream = doc.getElementById('v6ChatStream');
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, true, 'pinned by default, so the pill starts hidden');
    stream.dispatch('wheel'); // #3327: a 'scroll' only unpins once a recent wheel/touchmove/pointerdown proves the operator caused it
    stream.scrollTop = 500; // scrollHeight(900) - scrollTop(500) - clientHeight(300) = 100 > 24
    stream.dispatch('scroll');
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, false);
  });

  it('scrolling back within 24px of the bottom by hand re-pins and hides the pill again', () => {
    const { doc } = mountStream();
    const stream = doc.getElementById('v6ChatStream');
    stream.dispatch('wheel');
    stream.scrollTop = 500;
    stream.dispatch('scroll');
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, false);
    stream.scrollTop = 890; // 900 - 890 - 300 is negative: within the 24px band — re-pins unconditionally, no wheel needed
    stream.dispatch('scroll');
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, true);
  });

  it('clicking the pill jumps straight to the newest line and re-pins', () => {
    const { doc } = mountStream();
    const stream = doc.getElementById('v6ChatStream');
    stream.dispatch('wheel');
    stream.scrollTop = 200;
    stream.dispatch('scroll');
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, false);
    doc.getElementById('v6ChatJumpLatest').dispatch('click');
    assert.equal(stream.scrollTop, 900);
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, true);
  });

  it('a poll-time re-render keeps the stream pinned even though it scrolled up earlier, once scrolled back down manually', () => {
    const { doc, shell } = mountStream();
    const stream = doc.getElementById('v6ChatStream');
    // Scrolled away, then the operator comes back near the bottom by hand —
    // the render a poll triggers builds a BRAND NEW #v6ChatStream element
    // (starting at scrollTop 0, same as the mount helper's own first one),
    // so only `streamPinned` surviving the render proves this, not the
    // element's own leftover position.
    stream.scrollTop = 500;
    stream.dispatch('scroll');
    stream.scrollTop = 895;
    stream.dispatch('scroll');
    shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'new line' }] } });
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 900, 'still pinned, so the new render re-pinned it');
  });

  it('switching to a different chat always starts pinned, even if the last one was scrolled away', () => {
    const { doc, shell } = mountStream();
    const stream = doc.getElementById('v6ChatStream');
    stream.dispatch('wheel');
    stream.scrollTop = 500;
    stream.dispatch('scroll');
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, false);
    shell.setDetail({ kind: 'conversation', view: { project: { id: 99, name: 'Other' }, sessionId: 2, events: [],
      chat: { status: 'active', peek: { lines: ['y'] } } } });
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 900);
    assert.equal(doc.getElementById('v6ChatJumpLatest').hidden, true);
  });
});

describe('the chat frame\'s scroll-position coordinator (#3200)', () => {
  /** Same fixture as "the chat stream stays pinned to its newest line" above, with Under the Hood's own geometry too. */
  function mountStream(winExtra, viewOverrides) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const realGet = doc.getElementById;
    doc.getElementById = (id) => {
      const el = realGet(id);
      if (el && id === 'v6ChatStream' && el.scrollHeight === undefined) {
        el.scrollHeight = 900; el.clientHeight = 300; el.scrollTop = 0;
      }
      return el;
    };
    const win = Object.assign(makeFakeWindow('#/projects/tc-lane'), winExtra || {});
    const shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null });
    shell.setDetail({ kind: 'conversation', view: Object.assign({ project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [],
      chat: { status: 'active', peek: { lines: ['x'] } } }, viewOverrides || {}) });
    return { doc, root, shell, win };
  }

  it('exports createChatScrollCoordinator', () => {
    assert.equal(typeof loadV6Shell().tcV6CreateChatScrollCoordinator, 'function');
  });

  it('toggling Under the Hood while the stream is pinned re-pins #v6ChatStream to the bottom, not wherever the resize left it', () => {
    const { doc } = mountStream();
    const stream = doc.getElementById('v6ChatStream');
    // The drawer's own resize moved it, without the operator scrolling by
    // hand (no 'scroll' dispatch), so `streamPinned` is still true.
    stream.scrollTop = 300;
    const hood = doc.getElementById('v6ChatUnderHood');
    hood.open = true;
    hood.dispatch('toggle');
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 900);
  });

  it('toggling Under the Hood while the stream is NOT pinned preserves its exact scroll position instead of jumping it', () => {
    const { doc } = mountStream();
    const stream = doc.getElementById('v6ChatStream');
    stream.dispatch('wheel'); // #3327: proves this 'scroll' is the operator's own
    stream.scrollTop = 500;
    stream.dispatch('scroll'); // genuinely scrolled away by hand -> streamPinned = false
    const hood = doc.getElementById('v6ChatUnderHood');
    hood.open = true;
    hood.dispatch('toggle');
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 500, 'held at its own last position, not reset or jumped to the bottom');
  });

  it('a ResizeObserver on #v6ChatStream re-pins it to bottom on any container height change while pinned', () => {
    const observers = [];
    class FakeResizeObserver {
      constructor(cb) { this.cb = cb; this.observed = null; observers.push(this); }
      observe(el) { this.observed = el; }
      disconnect() { this.disconnected = true; }
    }
    const { doc } = mountStream({ ResizeObserver: FakeResizeObserver });
    const stream = doc.getElementById('v6ChatStream');
    assert.equal(observers.length, 1, 'one observer attached on mount');
    assert.equal(observers[0].observed, stream);
    // Simulate a Gobble & Fill resizer drag or a window resize shrinking the
    // container, with no 'scroll' dispatch — streamPinned stays true.
    stream.scrollTop = 300;
    observers[0].cb();
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 900, 'still pinned, so the resize re-pinned it rather than reading the shrink as the operator having scrolled away');
  });

  it('a ResizeObserver callback while NOT pinned never re-pins (a shrink is never misread as an unpin either)', () => {
    const observers = [];
    class FakeResizeObserver {
      constructor(cb) { observers.push({ cb }); }
      observe() {}
      disconnect() {}
    }
    const { doc } = mountStream({ ResizeObserver: FakeResizeObserver });
    const stream = doc.getElementById('v6ChatStream');
    stream.dispatch('wheel'); // #3327: proves this 'scroll' is the operator's own
    stream.scrollTop = 500;
    stream.dispatch('scroll'); // streamPinned = false
    observers[0].cb();
    assert.equal(doc.getElementById('v6ChatStream').scrollTop, 500, 'left exactly where the operator scrolled it');
  });

  it('a full render (a new chat) disconnects the PREVIOUS render\'s ResizeObserver (the old #v6ChatStream node is detached)', () => {
    const disconnected = [];
    class FakeResizeObserver {
      constructor() { }
      observe() {}
      disconnect() { disconnected.push(this); }
    }
    const { shell } = mountStream({ ResizeObserver: FakeResizeObserver });
    // `setLive` targets specific sub-elements' innerHTML and never replaces
    // #v6ChatStream itself, so only a FULL render (setDetail, a different
    // chat) exercises `wireControls`'s own re-wiring.
    shell.setDetail({ kind: 'conversation', view: { project: { id: 99, name: 'Other' }, sessionId: 2, events: [],
      chat: { status: 'active', peek: { lines: ['y'] } } } });
    assert.equal(disconnected.length, 1, 'the first render\'s observer was disconnected before the second render\'s was created');
  });

  it('opening, canceling, and completing a header rename preserves the sidebar\'s exact scroll position', () => {
    // #3071's own offline/no-session shape — chat.rename only ever renders
    // the form over a project the server will actually let the operator
    // rename, same as every other rename test in this file. #3203: an
    // offline chat shows the hero in place of #v6ChatStream, so this now
    // tracks the sidebar's own scroll position instead — the SAME
    // captureViewState/restoreViewState mechanism this test is really
    // exercising (every render preserves it, regardless of which chat
    // state is on screen).
    const { doc, shell } = mountStream(null, { sessionId: null, chat: { mode: 'direct', status: 'offline', members: [], peek: { lines: ['x'] } } });
    const sidebar = doc.getElementById('v6ShellSidebar');
    sidebar.scrollTop = 500;
    doc.getElementById('v6ChatRename').dispatch('click');
    assert.equal(doc.getElementById('v6ShellSidebar').scrollTop, 500, 'opening rename did not move the sidebar');
    doc.getElementById('v6ChatRenameCancel').dispatch('click');
    assert.equal(doc.getElementById('v6ShellSidebar').scrollTop, 500, 'canceling rename did not move the sidebar either');
    doc.getElementById('v6ChatRename').dispatch('click');
    doc.getElementById('v6ChatRenameInput').value = 'TC-Lane-Renamed';
    doc.getElementById('v6ChatRenameForm').dispatch('submit');
    shell.renameResult({ ok: true });
    assert.equal(doc.getElementById('v6ShellSidebar').scrollTop, 500, 'completing the rename did not move the sidebar');
  });
});

describe('tcV6SanitizeUploadName (#3053)', () => {
  const G = loadV6Shell();
  const clean = (name, taken) => G.tcV6SanitizeUploadName(name, new Set(taken || []));

  it('turns a browser file name into one the secure-clipboard route accepts', () => {
    assert.equal(clean('Screenshot 2026-11-13 at 10.00 AM.png'), 'Screenshot-2026-11-13-at-10.00-AM.png');
    assert.equal(clean('../etc/passwd'), 'etc-passwd');
    assert.equal(clean('café notes (v2).txt'), 'caf-notes-v2.txt');
  });

  it('never yields an empty, dot-only or over-long name', () => {
    assert.equal(clean(''), 'attachment');
    assert.equal(clean('..'), 'attachment');
    assert.equal(clean('???'), 'attachment');
    const long = clean(`${'a'.repeat(200)}.png`);
    assert.equal(long.length, 128);
    assert.match(long, /\.png$/);
    for (const name of ['Screenshot 1.png', '../x', '..', '']) assert.match(clean(name), /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/);
  });

  it('suffixes a name already taken in the same chat', () => {
    assert.equal(clean('a.png', ['a.png']), 'a-2.png');
    assert.equal(clean('a.png', ['a.png', 'a-2.png']), 'a-3.png');
    assert.equal(clean('README', ['README']), 'README-2');
  });
});

describe('tcV6FilesFromEvent (#3053)', () => {
  const G = loadV6Shell();
  it('reads files from a drop, a paste (files or file items) and a file input; nothing else', () => {
    const f = { name: 'a.png', size: 3 };
    assert.equal(G.tcV6FilesFromEvent({ dataTransfer: { files: [f] } }).length, 1);
    assert.equal(G.tcV6FilesFromEvent({ clipboardData: { files: [f] } }).length, 1);
    assert.equal(G.tcV6FilesFromEvent({ clipboardData: { files: [], items: [{ kind: 'file', getAsFile: () => f }, { kind: 'string' }] } }).length, 1);
    assert.equal(G.tcV6FilesFromEvent({ target: { files: [f, f] } }).length, 2);
    assert.equal(G.tcV6FilesFromEvent({ clipboardData: { files: [], items: [{ kind: 'string' }] } }).length, 0);
    assert.equal(G.tcV6FilesFromEvent(null).length, 0);
  });
});

describe('chat composer attachment markup (#3053)', () => {
  const G = loadV6Shell();
  const v = (chat) => ({ project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [],
    chat: Object.assign({ status: 'active' }, chat || {}) });

  it('offers an Attach button (a compact chip pinned in the input wrapper, #3106) and a hidden multi-file input inside the composer', () => {
    const html = G.tcV6ConversationViewMarkup(v());
    assert.match(html, /<div id="v6ChatInputWrap" class="v6-chat-input-wrap">\s*<textarea id="v6ChatInput"/);
    assert.match(html, /<button type="button" id="v6ChatAttachBtn" class="v6-chat-attach-btn"[^>]*><span aria-hidden="true">📎<\/span><\/button>/);
    assert.match(html, /<input type="file" id="v6ChatFileInput" class="v6-chat-file-input" multiple hidden>/);
  });

  it('shows one removable chip per attachment, with its state, escaped', () => {
    const html = G.tcV6ConversationViewMarkup(v({ attachments: [
      { name: 'a.png', status: 'ready', relPath: '.tangleclaw/secrets/a.png' },
      { name: '<b>.txt', status: 'uploading' },
      { name: 'big.mov', status: 'error', error: 'over 5 MB' }
    ] }));
    assert.match(html, /<div id="v6ChatAttachments" class="v6-chat-attachments"/);
    assert.match(html, /class="v6-chat-chip is-ready"[^>]*>a\.png/);
    assert.match(html, /class="v6-chat-chip is-uploading"[^>]*>&lt;b&gt;\.txt/);
    assert.match(html, /class="v6-chat-chip is-error"[^>]*title="over 5 MB"/);
    assert.match(html, /<button type="button" id="v6ChatAttachRemove-2" class="v6-chat-chip-remove" aria-label="Remove big\.mov">×<\/button>/);
    assert.doesNotMatch(html, /<b>\.txt/);
  });

  // #3203: the offline startup hero replaces the composer (and its attach
  // button) entirely while offline -- pre-attaching a file before starting
  // the session is no longer offered; attach once the session is live.
  it('an offline target shows the startup hero, with no composer or attach button to use', () => {
    const html = G.tcV6ConversationViewMarkup(v({ status: 'offline' }));
    assert.match(html, /v6-chat-offline-hero/);
    assert.doesNotMatch(html, /id="v6ChatAttachBtn"/);
    assert.doesNotMatch(html, /id="v6ChatSend"/);
  });
});

describe('chat attachments, end to end through the shell and controller (#3053)', () => {
  function mountUploads(opts) {
    const o = opts || {};
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow(o.initialHash || '#/projects/tc-lane');
    const rows = [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }, { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' } }];
    const posts = [];
    let release = null;
    const api = async (url, init) => {
      // The real listing route: an empty secrets store.
      if (init && init.method === 'GET' && /\/secure-clipboard$/.test(url)) return { files: [] };
      if (init && init.method === 'POST') {
        posts.push({ url, headers: plain(init.headers), body: JSON.parse(init.body) });
        if (o.hold) await new Promise((r) => { release = r; });
        if (o.refuse) { api.lastError = 'Sign in to send a secret into a project session'; return null; }
        const b = JSON.parse(init.body);
        // The real route's shape: relPath is relative to the project's .tangleclaw/ directory.
        return { ok: true, mode: 'file', relPath: `secrets/${b.filename}`, bytes: 3 };
      }
      if (url === '/api/projects') return { projects: rows };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1592 };
      if (url === '/api/sessions/TC-Lane-A/status') return { active: true, sessionId: 1660 };
      if (/\/conversation\/events/.test(url)) return { events: [] };
      return null;
    };
    const mutateCalls = [];
    const apiMutate = async (url, method, body) => { mutateCalls.push({ url, body: plain(body) }); return { ok: true }; };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate, storage: null,
      readFileAsBase64: async (file) => Buffer.from(file.content || 'abc').toString('base64'),
      operatorHeaders: async () => ({ 'Content-Type': 'application/json', 'X-TC-Open-Token': 'tok' })
    });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)),
      onSendChat: (t) => pending.push(live.sendChat(t)),
      onAttachFiles: (files) => pending.push(live.attachFiles(files)),
      onRemoveAttachment: (i) => pending.push(live.removeAttachment(i))
    });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    const pick = (files) => { const input = doc.getElementById('v6ChatFileInput'); input.files = files; input.dispatch('change'); };
    return { shell, root, doc, win, live, posts, mutateCalls, settle, pick, release: () => release && release() };
  }

  it('a picked file is uploaded to the project with operator proof, then becomes a ready chip', async () => {
    const m = mountUploads();
    await m.settle();
    m.pick([{ name: 'Screen Shot.png', size: 3, content: 'png' }]);
    await m.settle();
    assert.equal(m.posts.length, 1);
    assert.equal(m.posts[0].url, '/api/sessions/TC-Lane-PM/secure-clipboard');
    assert.deepEqual(m.posts[0].body, { text: Buffer.from('png').toString('base64'), mode: 'file', filename: 'Screen-Shot.png', encoding: 'base64' });
    assert.equal(m.posts[0].headers['X-TC-Open-Token'], 'tok');
    assert.match(m.root.innerHTML, /v6-chat-chip is-ready[^>]*>Screen-Shot\.png/);
  });

  it('sending appends one Attached line per ready file, and the chips clear once it is sent', async () => {
    const m = mountUploads();
    await m.settle();
    m.pick([{ name: 'a.png', size: 3 }, { name: 'b.txt', size: 3 }]);
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'look at these';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.equal(m.mutateCalls[0].body.command, 'look at these\n\nAttached: .tangleclaw/secrets/a.png\nAttached: .tangleclaw/secrets/b.txt');
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-chip/);
  });

  it('attachments alone can be sent, with no text', async () => {
    const m = mountUploads();
    await m.settle();
    m.pick([{ name: 'a.png', size: 3 }]);
    await m.settle();
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.equal(m.mutateCalls[0].body.command, 'Attached: .tangleclaw/secrets/a.png');
  });

  it('a file over 5 MB is refused on the chip and never uploaded', async () => {
    const m = mountUploads();
    await m.settle();
    m.pick([{ name: 'big.mov', size: 5 * 1024 * 1024 + 1 }]);
    await m.settle();
    assert.equal(m.posts.length, 0);
    assert.match(m.root.innerHTML, /v6-chat-chip is-error[^>]*title="Over the 5 MB limit for an attachment\."/);
  });

  it('an upload the server refuses shows its reason on the chip, and is not referenced in a send', async () => {
    const m = mountUploads({ refuse: true });
    await m.settle();
    m.pick([{ name: 'a.png', size: 3 }]);
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-chip is-error[^>]*title="Sign in to send a secret into a project session"/);
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'hi';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
    assert.equal(m.mutateCalls[0].body.command, 'hi');
  });

  it('sending while a file is still uploading waits, and says why', async () => {
    const m = mountUploads({ hold: true });
    await m.settle();
    m.pick([{ name: 'a.png', size: 3 }]);
    await new Promise((r) => setImmediate(r));
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'hi';
    input.dispatch('input');
    await m.live.sendChat('hi');
    assert.equal(m.mutateCalls.length, 0);
    assert.match(m.root.innerHTML, /is-error[^>]*>Not sent: wait for 1 upload to finish\./);
    m.release();
    await m.settle();
  });

  it('a removed chip is gone, and an upload that finishes after its removal is discarded', async () => {
    const m = mountUploads({ hold: true });
    await m.settle();
    m.pick([{ name: 'a.png', size: 3 }]);
    await new Promise((r) => setImmediate(r));
    m.doc.getElementById('v6ChatAttachRemove-0').dispatch('click');
    m.release();
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-chip/);
  });

  it('attachments belong to their chat and do not follow the operator to another one', async () => {
    const m = mountUploads();
    await m.settle();
    m.pick([{ name: 'a.png', size: 3 }]);
    await m.settle();
    m.win.location.hash = '#/resources/10/conversation';
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-chip/);
    m.win.location.hash = '#/projects/tc-lane';
    await m.settle();
    assert.match(m.root.innerHTML, /v6-chat-chip is-ready[^>]*>a\.png/);
  });

  it('two files with the same name in one chat get distinct names', async () => {
    const m = mountUploads();
    await m.settle();
    m.pick([{ name: 'a.png', size: 3 }, { name: 'a.png', size: 3 }]);
    await m.settle();
    assert.deepEqual(m.posts.map((p) => p.body.filename), ['a.png', 'a-2.png']);
  });
});

describe('chat start controls and delegate recognition markup (#3053)', () => {
  const G = loadV6Shell();
  const base = (chat, extra) => Object.assign({
    project: { id: 12, name: 'TC-Lane-PM' }, sessionId: null,
    chat: Object.assign({ mode: 'delegate', nodeId: 'tc-lane', nodeName: 'TC-Lane', status: 'offline',
      members: [{ id: '10', name: 'TC-Lane-A', live: true }, { id: '12', name: 'TC-Lane-PM', live: false }, { id: '14', name: 'TC-Lane-B', live: false }] }, chat || {})
  }, extra || {});

  // #3203: the old offline banner (and its Classic View fallback link —
  // superseded now that the hero's own Start button performs the real
  // start action directly, the same one the header's small Start button
  // already did) is replaced by the centered startup hero.
  it('an offline target offers Start in the header and the startup hero', () => {
    const html = G.tcV6ConversationViewMarkup(base());
    assert.match(html, /<button type="button" id="v6ChatStart" class="btn btn-primary btn-small v6-chat-start" data-action="start-chat-session">▶ Start TC-Lane-PM<\/button>/);
    assert.match(html, /id="v6ChatStartHero"[^>]*data-action="start-chat-session"/);
    assert.match(html, /TC-Lane-PM is offline/);
    assert.doesNotMatch(html, /v6ChatStartBanner|v6-chat-classic-launch/);
  });

  it('a live target offers no Start for itself (a group may still offer Start for its offline members)', () => {
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(base({ status: 'active' }, { sessionId: 1 })), /id="v6ChatStart"|v6ChatStartBanner/);
  });

  it('a group with offline members offers Start for them, counted, and asks again before starting', () => {
    assert.match(G.tcV6ConversationViewMarkup(base()),
      /<button type="button" id="v6ChatStartFleet" class="btn btn-secondary btn-small v6-chat-start-fleet" data-action="start-chat-fleet">▶ Start TC-Lane \(2 offline\)<\/button>/);
    assert.match(G.tcV6ConversationViewMarkup(base({ fleetArmed: true })), /id="v6ChatStartFleet"[^>]*>Click again to start 2 sessions<\/button>/);
    const allLive = base({ members: [{ id: '10', name: 'A', live: true }] });
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(allLive), /v6ChatStartFleet/);
  });

  it('a direct route whose member is the delegate is shown as the Designated Project Delegate, with the picker', () => {
    const html = G.tcV6ConversationViewMarkup(base({ mode: 'direct', delegate: { id: '12', name: 'TC-Lane-PM' }, status: 'active' }, { sessionId: 1 }));
    assert.match(html, /Designated Project Delegate/);
    assert.match(html, /id="v6ChatDelegate"/);
    assert.doesNotMatch(html, /Direct Session/);
  });

  it('a direct route to a member that is not the delegate stays a Direct Session', () => {
    const html = G.tcV6ConversationViewMarkup(base({ mode: 'direct', delegate: { id: '12', name: 'TC-Lane-PM' }, status: 'active' },
      { project: { id: 10, name: 'TC-Lane-A' }, sessionId: 1 }));
    assert.match(html, /Direct Session/);
    assert.match(html, /Switch to Delegate: TC-Lane-PM/);
  });
});

describe('tcCreateV6Shell — chrome in the conversation view (#3053)', () => {
  it('keeps the template wizard and attestation slots in the page but hidden outside the Wizard tab, with or without a conversation (#3165)', () => {
    const { shell, root } = mountShell({ tree: TWO_GROUP_TREE, templates: [{ id: 't1', name: 'T', seats: [1] }] });
    // Restated by #3086: the wizard slot is now the Wizard tab's panel, so it carries role="tabpanel" and names its tab.
    // #3165: hidden from the start (mounted in Chat mode, no conversation yet) -- it no
    // longer shows below an idle #/overview screen, only inside its own tab.
    assert.match(root.innerHTML, /<div id="v6ShellWizard" role="tabpanel" aria-labelledby="v6WorkspaceMode-wizard" hidden>/);
    shell.setDetail({ kind: 'conversation', view: { project: { id: 1, name: 'x' }, sessionId: null, chat: {} } });
    assert.match(root.innerHTML, /<div id="v6ShellWizard" role="tabpanel" aria-labelledby="v6WorkspaceMode-wizard" hidden>[\s\S]*v6ShellWizardLaunch-t1/);
    assert.match(root.innerHTML, /<div id="v6ShellAttestation" hidden>/);
  });

  it('gives every sidebar link a positional id, and reports a click on it with its hash', () => {
    const clicked = [];
    const { doc, root } = mountShell({ tree: TWO_GROUP_TREE, onTreeLinkClick: (hash) => clicked.push(hash) });
    assert.match(root.innerHTML, /class="v6-shell-project[^"]*"[^>]*id="v6TreeLink-p0"/);
    assert.match(root.innerHTML, /class="v6-shell-fleet[^"]*"[^>]*id="v6TreeLink-f0-0"/);
    assert.match(root.innerHTML, /class="v6-shell-member-link[^"]*"[^>]*id="v6TreeLink-m1-0-0"/);
    doc.getElementById('v6TreeLink-p0').dispatch('click');
    doc.getElementById('v6TreeLink-m1-0-0').dispatch('click');
    assert.deepEqual(clicked, ['#/projects/tc-lane', '#/resources/21/conversation']);
  });
});

describe('start, refresh and offline polling through the live controller (#3053)', () => {
  function mountStart(opts) {
    const o = opts || {};
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow(o.initialHash || '#/projects/tc-lane');
    const live = { 10: true, 12: false, 14: false };
    const rows = () => [
      { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: live[10] ? { active: true } : null },
      { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: live[12] ? { active: true } : null },
      { id: 14, name: 'TC-Lane-B', engine: { id: 'claude' }, session: live[14] ? { active: true } : null }
    ];
    const byName = { 'TC-Lane-A': 10, 'TC-Lane-PM': 12, 'TC-Lane-B': 14 };
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/projects') return { projects: rows() };
      const st = /^\/api\/sessions\/([^/]+)\/status$/.exec(url);
      if (st) { const id = byName[decodeURIComponent(st[1])]; return live[id] ? { active: true, sessionId: id * 100 } : { active: false }; }
      if (/conversation\/events/.test(url)) return { events: [] };
      return null;
    };
    const mutateCalls = [];
    const apiMutate = async (url, method, body) => {
      mutateCalls.push({ url, method, body: plain(body) });
      const m = /^\/api\/sessions\/([^/]+)$/.exec(url);
      if (m) {
        const name = decodeURIComponent(m[1]);
        if (o.refuse && o.refuse[name]) { api.lastError = o.refuse[name]; return null; }
        live[byName[name]] = true;
        return { ok: true };
      }
      return { ok: true };
    };
    api.lastError = null;
    const timers = [];
    let shell = null;
    const pending = [];
    const ctl = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null,
      setInterval: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
      clearInterval: (id) => { if (timers[id]) timers[id].cleared = true; } });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (r) => pending.push(ctl.handleRoute(r)),
      onStartSession: () => pending.push(ctl.startSession()),
      onStartFleet: () => pending.push(ctl.startFleet()),
      onTreeLinkClick: (hash) => pending.push(ctl.treeLinkClicked(hash))
    });
    pending.push(ctl.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { shell, root, doc, win, ctl, calls, mutateCalls, timers, live, settle };
  }

  it('Start launches the offline target and reloads the chat in place as Active', async () => {
    const m = mountStart();
    await m.settle();
    assert.match(m.root.innerHTML, /is-offline/);
    m.doc.getElementById('v6ChatStart').dispatch('click');
    await m.settle();
    assert.deepEqual(m.mutateCalls[0], { url: '/api/sessions/TC-Lane-PM', method: 'POST', body: {} });
    assert.match(m.root.innerHTML, /class="v6-chat-pill is-active">Active</);
  });

  it('a refused start shows the server\'s reason in the offline hero and leaves the chat offline (#3203)', async () => {
    const m = mountStart({ refuse: { 'TC-Lane-PM': 'Stranded wraps need acknowledging (STRANDED_WRAPS)' } });
    await m.settle();
    m.doc.getElementById('v6ChatStartHero').dispatch('click');
    await m.settle();
    assert.match(m.root.innerHTML, /Launch Failed/);
    assert.match(m.root.innerHTML, /Not started: Stranded wraps need acknowledging \(STRANDED_WRAPS\)/);
    assert.match(m.root.innerHTML, /id="v6ChatRetryLaunchHero"/);
    assert.match(m.root.innerHTML, /is-offline/);
  });

  it('Start fleet asks again first, then starts each offline member and reports the result', async () => {
    const m = mountStart({ refuse: { 'TC-Lane-B': 'no engine' } });
    await m.settle();
    m.doc.getElementById('v6ChatStartFleet').dispatch('click');
    await m.settle();
    assert.equal(m.mutateCalls.length, 0, 'the first click only arms it');
    assert.match(m.root.innerHTML, /Click again to start 2 sessions/);
    m.doc.getElementById('v6ChatStartFleet').dispatch('click');
    await m.settle();
    // In the sidebar's member order (by name).
    assert.deepEqual(m.mutateCalls.map((c) => c.url), ['/api/sessions/TC-Lane-B', '/api/sessions/TC-Lane-PM']);
    assert.match(m.root.innerHTML, /Started 1 of 2\. TC-Lane-B: no engine/);
    assert.match(m.root.innerHTML, /class="v6-chat-pill is-active">Active</, 'the PM started, and the chat reloaded');
  });

  it('an offline chat polls its status and turns Active by itself once the session starts elsewhere', async () => {
    const m = mountStart();
    await m.settle();
    assert.equal(m.timers.length, 1, 'an offline chat polls too');
    m.live[12] = true;
    await m.timers[0].fn();
    await m.settle();
    assert.match(m.root.innerHTML, /class="v6-chat-pill is-active">Active</);
  });

  it('re-clicking the route already on screen refreshes it', async () => {
    const m = mountStart();
    await m.settle();
    const reads = () => m.calls.filter((u) => u === '/api/projects').length;
    const before = reads();
    m.ctl.treeLinkClicked('#/projects/tc-lane');
    await m.settle();
    assert.equal(reads(), before + 1);
  });

  it('clicking another route reloads the projects for it, so its session state is current', async () => {
    const m = mountStart();
    await m.settle();
    const reads = () => m.calls.filter((u) => u === '/api/projects').length;
    const before = reads();
    m.live[14] = true;
    m.ctl.treeLinkClicked('#/resources/14/conversation');
    m.win.location.hash = '#/resources/14/conversation';
    await m.settle();
    assert.equal(reads(), before + 1);
    assert.match(m.root.innerHTML, /class="v6-chat-pill is-active">Active</);
  });

  it('coming back to the Fleet View from Classic reloads the projects (no separate refresh needed)', async () => {
    const m = mountStart();
    await m.settle();
    const reads = () => m.calls.filter((u) => u === '/api/projects').length;
    const before = reads();
    m.win.location.hash = '#/';
    await m.settle();
    m.win.location.hash = '#/projects/tc-lane';
    await m.settle();
    assert.equal(reads(), before + 1);
  });
});

describe('tcV6MemberIndicators (#3053 item 4, Option A)', () => {
  const G = loadV6Shell();
  const ind = (row, health) => plain(G.tcV6MemberIndicators(row, health || {}));
  // A live session as lib/projects.js#_liveSession sends it, after
  // enrichProject fills startupReadiness: the store's status column only
  // ever says 'active' here; starting and wrapping have their own fields.
  const live = (over) => ({ session: Object.assign({
    active: true, status: 'active', startedAt: '2026-11-13T22:00:00Z', tmuxSession: 'tc-x', sessionMode: 'tmux',
    incomplete: [], cause: null, lastEngineError: null, launchBlocker: null, heldWakeReason: null,
    startupReadiness: { state: 'ready', step: 4, sequenceId: 1, revision: 1, readyAt: 1 }, wrapping: false
  }, over || {}) });

  it('reads a member\'s session state from the fields the server actually sends', () => {
    assert.equal(ind(live()).state, 'live');
    assert.equal(ind(live({ startupReadiness: { state: 'starting', step: 2 } })).state, 'starting');
    assert.equal(ind(live({ wrapping: { step: 'commit', since: 1, stale: false } })).state, 'wrapping');
    assert.match(ind(live({ wrapping: { step: 'commit', since: 1, stale: false } })).title, /commit/);
    assert.equal(ind({ session: null }).state, 'offline');
    assert.equal(ind(null).state, 'offline');
  });

  // #3405: `session.active === null` is `lib/projects.js`'s `_unknownSession`
  // — a single `tmux list-sessions` poll timed out (#900), never evidence
  // the session actually stopped. It must read as attention (not offline,
  // which would show "▶ Start Fleet" on a session that is really still
  // running), and `sessionActive` must stay `true`, not drop to `false`.
  it('a tmux status-check timeout (session.active === null) reads as attention, with sessionActive kept true', () => {
    const unknown = ind({ session: { active: null, status: 'active', incomplete: ['active'], engineId: 'claude' } });
    assert.equal(unknown.state, 'attention');
    assert.match(unknown.title, /tmux status check timed out/);
    assert.equal(unknown.sessionActive, true);
  });

  it('needs attention: a launch blocker, a held wake, an engine error, a startup that needs attention, a stale wrap, or a last session that crashed or left work', () => {
    const blocked = ind(live({ launchBlocker: { label: 'trust dialog', message: 'folder trust dialog' } }));
    assert.equal(blocked.state, 'attention');
    assert.match(blocked.title, /folder trust dialog/);
    assert.equal(ind(live({ heldWakeReason: 'pane-composer-has-input' })).state, 'attention');
    assert.equal(ind(live({ lastEngineError: { message: 'rate limit' } })).state, 'attention');
    const startup = ind(live({ startupReadiness: { state: 'needs-attention', blocker: 'missing-launch-sequence' } }));
    assert.equal(startup.state, 'attention');
    assert.match(startup.title, /missing-launch-sequence/);
    assert.equal(ind(live({ wrapping: { step: 'push', since: 1, stale: true } })).state, 'attention');
    assert.equal(ind({ session: null, sessionHealth: { status: 'crashed', state: 'clean' } }).state, 'attention');
    assert.equal(ind({ session: null, sessionHealth: { status: 'wrapped', state: 'left-work' } }).state, 'attention');
  });

  it('gives each state its glyph', () => {
    assert.deepEqual([live(), live({ heldWakeReason: 'pane-not-at-rest' }), live({ startupReadiness: { state: 'starting' } }), {}]
      .map((r) => ind(r).glyph), ['●', '⚠', '◐', '○']);
  });

  it('reads the Medusa link as on, link-only (wake off) or off', () => {
    assert.equal(ind({ medusaEnabled: true, medusaWake: true }).medusa, 'on');
    assert.equal(ind({ medusaEnabled: true, medusaWake: false }).medusa, 'wake-off');
    assert.equal(ind({ medusaEnabled: false, medusaWake: true }).medusa, 'off');
    assert.equal(ind({}).medusa, 'off');
  });

  it('a row whose settings were not read shows the Medusa link as not known yet, never as off (#4306, #4319)', () => {
    // The row carries the defaults, which read as off; after a server restart
    // every row is such a one for a moment.
    assert.equal(ind({ settingsUnread: true, medusaEnabled: false, medusaWake: false }).medusa, 'unknown');
    assert.equal(ind({ settingsUnread: true, medusaEnabled: true, medusaWake: true }).medusa, 'unknown');
    assert.equal(ind({ settingsUnread: false, medusaEnabled: true, medusaWake: true }).medusa, 'on');
    const html = G.tcV6MemberIndicatorsMarkup(ind({ settingsUnread: true, engine: { id: 'claude', name: 'Claude Code' } }), undefined);
    assert.match(html, /v6-member-link-status is-unknown" title="Medusa link not known yet: this project&#39;s settings have not been read"/);
  });

  it('names the engine by a short code and colours it by its health', () => {
    const health = { claude: { status: 'operational' }, codex: { status: 'degraded' }, antigravity: { status: 'outage' } };
    assert.deepEqual(ind({ engine: { id: 'claude', name: 'Claude Code' } }, health).engine, { code: 'CC', name: 'Claude Code', health: 'operational' });
    assert.equal(ind({ engine: { id: 'codex' } }, health).engine.code, 'CX');
    assert.equal(ind({ engine: { id: 'antigravity' } }, health).engine.health, 'outage');
    assert.equal(ind({ engine: { id: 'aider' } }, health).engine.code, 'AI');
    // #3374: grok gets its own short code, distinct from a derived
    // first-two-letters fallback ('GR').
    assert.equal(ind({ engine: { id: 'grok' } }, health).engine.code, 'GK');
    assert.deepEqual(ind({ engine: { id: 'openclaw' } }, health).engine, { code: 'OP', name: 'openclaw', health: 'unknown' });
    assert.equal(ind({}).engine, null);
  });

  it('shows the engine a member is really on: its live session, else the configured one; an offline seat\'s last session never wins over a real configured engine (#3094, A767/A768, narrowed by #3454)', () => {
    const health = { claude: { status: 'operational' }, codex: { status: 'degraded' }, antigravity: { status: 'outage' } };
    const configured = { engine: { id: 'claude', name: 'Claude Code' } };
    assert.deepEqual(ind(configured, health).engine, { code: 'CC', name: 'Claude Code', health: 'operational' });
    // #3454: an OFFLINE seat with a real `configured` engine always shows
    // it — never the dead previous session's engine (`lastSessionEngineId`/
    // `sessionHealth.engineId`), which is what produced the reported bug
    // (an offline seat switched Grok -> Claude Sonnet 5 kept showing "GK:
    // grok (claude-sonnet-5)" — the wrong engine with the right model).
    // Pre-#3454 this asserted the OPPOSITE (the last session's engine beat
    // `configured`) — Rulings A767/A768 still hold for a LIVE seat, just
    // not for an offline one with a real `configured` engine on record.
    assert.deepEqual(ind({ ...configured, lastSessionEngineId: 'codex' }, health).engine, { code: 'CC', name: 'Claude Code', health: 'operational' });
    assert.equal(ind({ ...configured, sessionHealth: { engineId: 'antigravity' } }, health).engine.code, 'CC');
    assert.equal(ind({ ...configured, lastSessionEngineId: 'codex', sessionHealth: { engineId: 'antigravity' } }, health).engine.code, 'CC');
    // A live session's engine beats both, in each shape it can take.
    const last = { ...configured, lastSessionEngineId: 'codex' };
    assert.equal(ind({ ...last, session: { active: true, engineId: 'antigravity' } }, health).engine.code, 'AG');
    assert.equal(ind({ ...last, session: { active: true, engine: { id: 'antigravity' } } }, health).engine.code, 'AG');
    assert.equal(ind({ ...last, session: { active: true, engine: 'antigravity' } }, health).engine.code, 'AG');
    // A configured engine given as a bare id still counts.
    assert.equal(ind({ engine: 'codex' }, health).engine.code, 'CX');
    // An id that names a prototype property is not a known engine. No
    // `configured` engine exists on this row at all (unlike every case
    // above) — #3454's narrowing only ever overrides `lastSessionEngineId`
    // with a REAL `configured` engine, so this still falls through to it.
    assert.deepEqual(ind({ lastSessionEngineId: 'constructor' }, { constructor: { status: 'operational' } }).engine,
      { code: 'CO', name: 'constructor', health: 'operational' });
    assert.deepEqual(ind({ lastSessionEngineId: 'toString' }, {}).engine, { code: 'TO', name: 'toString', health: 'unknown' });
  });

  it('adds the model to the engine badge\'s tooltip when one is known (#3094)', () => {
    assert.equal(ind({ engine: { id: 'claude' }, session: { active: true, launchedModel: 'opus', model: 'sonnet' }, model: 'haiku' }).engine.model, 'opus');
    assert.equal(ind({ engine: { id: 'claude' }, session: { active: true, model: 'sonnet' }, model: 'haiku' }).engine.model, 'sonnet');
    assert.equal(ind({ engine: { id: 'claude' }, model: 'haiku' }).engine.model, 'haiku');
    const html = G.tcV6MemberIndicatorsMarkup(G.tcV6MemberIndicators({ engine: { id: 'codex', name: 'Codex' }, model: 'gpt-5 <b>' }, { codex: { status: 'operational' } }));
    assert.match(html, /<span class="v6-member-ai-status is-operational" title="Codex \(gpt-5 &lt;b&gt;\): operational">CX<\/span>/);
    const bare = G.tcV6MemberIndicatorsMarkup(G.tcV6MemberIndicators({ engine: { id: 'codex', name: 'Codex' } }, { codex: { status: 'operational' } }));
    assert.match(bare, /title="Codex: operational">CX</);
  });
});

describe('sidebar member status indicators (#3053 item 4)', () => {
  const ROWS = [
    { id: 11, name: 'TC-Lane-A', engine: { id: 'claude', name: 'Claude Code' }, session: { active: true, status: 'active', wrapping: false, startupReadiness: { state: 'ready' } }, medusaEnabled: true, medusaWake: true },
    { id: 12, name: 'TC-Lane-PM', engine: { id: 'codex', name: 'Codex' }, session: { active: true, status: 'active', wrapping: false, launchBlocker: { message: '<held> by INT' } }, medusaEnabled: true, medusaWake: false },
    { id: 21, name: 'Medusa-PM', engine: { id: 'aider' }, session: null }
  ];

  it('styles each member by its session state and adds the link and engine symbols beside it', () => {
    const { shell, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects(ROWS);
    shell.setEngineHealth({ claude: { status: 'operational' }, codex: { status: 'degraded' } });
    const html = root.innerHTML;
    assert.match(html, /class="v6-shell-member-link is-live[^"]*"[\s\S]{0,200}<span class="v6-member-glyph" aria-hidden="true">●<\/span>TC-Lane-A \(11\)/);
    assert.match(html, /class="v6-shell-member-link is-attention[^"]*"[^>]*title="Needs attention: &lt;held&gt; by INT"/);
    assert.match(html, /class="v6-shell-member-link is-offline/);
    assert.match(html, /<span class="v6-member-indicators"><span class="v6-member-link-status is-on" title="Medusa link and wake on">🔗<\/span><span class="v6-member-ai-status is-operational" title="Claude Code: operational">CC<\/span><\/span>/);
    assert.match(html, /v6-member-link-status is-wake-off" title="Medusa link on, wake off"/);
    assert.match(html, /v6-member-ai-status is-degraded" title="Codex: degraded">CX</);
    assert.match(html, /v6-member-link-status is-off" title="Medusa link off"/);
    assert.match(html, /v6-member-ai-status is-unknown" title="aider: status unknown">AI</);
  });

  it('a member with no project row is drawn as before, with no indicators', () => {
    const { root } = mountShell({ tree: TWO_GROUP_TREE });
    assert.doesNotMatch(root.innerHTML, /v6-member-indicators/);
  });

  it('the live controller hands the shell the engine health from /api/models/status', async () => {
    const G = loadV6Shell();
    const seen = [];
    const api = async (url) => (url === '/api/projects' ? { projects: [] }
      : (url === '/api/models/status' ? { status: { claude: { status: 'operational' } } } : null));
    const shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setDetail() {}, setProjects() {},
      setEngineHealth(h) { seen.push(plain(h)); } };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null });
    await live.handleRoute({ view: 'settings', settingsPath: '' });
    assert.deepEqual(seen, [{ claude: { status: 'operational' } }]);
  });
});

describe('tcV6ExtractLiveTurns keeps ordinary prose (cumulative review)', () => {
  const G = loadV6Shell();
  it('a reply mentioning thinking, a running command, tokens used or the context window is kept, not dropped or read as activity', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> go', 'I was thinking about the plan.', 'Running command line tools is fine.',
      'We have used 10k tokens so far.', 'The context window is large.'], 'claude', []));
    assert.equal(out.turns[1].text, 'I was thinking about the plan.\nRunning command line tools is fine.\nWe have used 10k tokens so far.\nThe context window is large.');
    assert.equal(out.activity, null);
  });

  it('an indented line under a status or boilerplate line is kept; only a tool line hides what is indented under it', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> go', '[TangleClaw Switchboard] wake', '  This reply line is indented.'], 'claude', []));
    // Restated by #3082: a reply after a wake is marked as switchboard-triggered.
    assert.deepEqual(out.turns[1], { role: 'assistant', text: 'This reply line is indented.', trigger: 'switchboard' });
  });
});

describe('tcV6ExtractLiveTurns does not repeat a multi-line or wrapped message (cumulative review)', () => {
  const G = loadV6Shell();
  it('a message sent with attachments is recognised by its lines, including its Attached lines', () => {
    const sent = 'look at these\n\nAttached: .tangleclaw/secrets/a.png';
    const out = plain(G.tcV6ExtractLiveTurns(['> look at these', 'Attached: .tangleclaw/secrets/a.png', '⏺ Got it.'], 'claude', [sent]));
    // Restated by #3079 item 6: one user turn carrying the recorded message, then the reply.
    assert.deepEqual(out.turns, [{ role: 'user', text: sent, recorded: true }, { role: 'assistant', text: 'Got it.' }]);
  });

  it('a long prompt the terminal wrapped is recognised by its first line', () => {
    const sent = 'please review the release notes for v6.2.3 and tell me whether the delegate order reads correctly';
    const out = plain(G.tcV6ExtractLiveTurns(['> please review the release notes for v6.2.3 and tell', '⏺ It reads correctly.'], 'claude', [sent]));
    // Restated by #3079 item 6: one user turn carrying the whole recorded message, then the reply.
    assert.deepEqual(out.turns, [{ role: 'user', text: sent, recorded: true }, { role: 'assistant', text: 'It reads correctly.' }]);
  });
});

describe('an upload never overwrites an earlier one (cumulative review)', () => {
  function mountNames(existing) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow('#/projects/tc-lane');
    const posts = [];
    const api = async (url, init) => {
      if (init && init.method === 'POST') { const b = JSON.parse(init.body); posts.push(b.filename); return { ok: true, relPath: `secrets/${b.filename}` }; }
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }, { id: 10, name: 'TC-Lane-A' }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1 };
      if (url === '/api/sessions/TC-Lane-PM/secure-clipboard') return { files: (existing || []).map((filename) => ({ filename })) };
      if (/conversation\/events/.test(url)) return { events: [] };
      return null;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => ({ ok: true }), storage: null,
      readFileAsBase64: async () => 'eA==', operatorHeaders: async () => ({}) });
    shell = G.tcCreateV6Shell(doc, { root, window: win, storage: null, onRender: (r) => pending.push(live.handleRoute(r)),
      onSendChat: (t) => pending.push(live.sendChat(t)), onAttachFiles: (f) => pending.push(live.attachFiles(f)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { live, settle, posts };
  }

  it('a second pasted image.png after a send gets a new name rather than replacing the first', async () => {
    const m = mountNames();
    await m.settle();
    await m.live.attachFiles([{ name: 'image.png', size: 1 }]);
    await m.live.sendChat('first');
    await m.live.attachFiles([{ name: 'image.png', size: 1 }]);
    await m.settle();
    assert.deepEqual(m.posts, ['image.png', 'image-2.png']);
  });

  it('a name already in the project\'s secrets store is not reused', async () => {
    const m = mountNames(['image.png', 'image-2.png']);
    await m.settle();
    await m.live.attachFiles([{ name: 'image.png', size: 1 }]);
    assert.deepEqual(m.posts, ['image-3.png']);
  });
});

describe('tcV6ExtractLiveTurns: the interrupt hint is chrome only in its UI form (cumulative review, R-2)', () => {
  const G = loadV6Shell();
  it('a reply that mentions pressing esc to interrupt or cancel is kept and is not read as activity', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> how do I stop it?', 'Press esc to interrupt the run, or esc to cancel a menu.'], 'claude', []));
    assert.equal(out.turns[1].text, 'Press esc to interrupt the run, or esc to cancel a menu.');
    assert.equal(out.activity, null);
  });

  it('the hint in its UI form is still chrome or activity', () => {
    assert.match(plain(G.tcV6ExtractLiveTurns(['> go', 'Working (esc to interrupt)'], 'claude', [])).activity, /Working/);
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(['> go', 'esc to cancel'], 'claude', [])).turns.length, 1);
  });

  // #3167: Antigravity's own interrupt hint is "esc to cancel", not Claude Code's
  // "esc to interrupt" -- LIVE_BUSY must recognize it too, and recognize it BEFORE
  // LIVE_NOISE (which also matches it) ever gets to silently drop the line with no
  // activity set at all -- the exact bug the issue's problem #1 describes.
  it('Antigravity\'s "esc to cancel" is read as activity, not silently dropped as noise (#3167)', () => {
    const bare = plain(G.tcV6ExtractLiveTurns(['> go', 'esc to cancel'], 'antigravity', []));
    assert.notEqual(bare.activity, null);
    const trailing = plain(G.tcV6ExtractLiveTurns(['> go', 'Thinking (esc to cancel)'], 'antigravity', []));
    assert.match(trailing.activity, /Thinking/);
  });

  // #3167: Codex's "● [HH:MM:SS] ... running" status line, and a bare
  // "Running…"/"Thinking…" status word on its own line -- anchored to the
  // WHOLE line, so ordinary prose that merely uses those words is unaffected.
  it('reads a Codex-style timestamped running line, and a bare Running/Thinking line, as activity (#3167)', () => {
    const codex = plain(G.tcV6ExtractLiveTurns(['> go', '● [14:32:07] npm test running'], 'codex', []));
    assert.notEqual(codex.activity, null);
    assert.doesNotMatch(codex.activity, /●|\[14:32:07\]/, 'the timestamp/glyph chrome is stripped from the label');
    assert.match(plain(G.tcV6ExtractLiveTurns(['> go', 'Running…'], 'codex', [])).activity, /Running/);
    assert.match(plain(G.tcV6ExtractLiveTurns(['> go', 'Thinking…'], 'aider', [])).activity, /Thinking/);
    // Ordinary prose that merely uses the word is still just a reply, not activity.
    const prose = plain(G.tcV6ExtractLiveTurns(['> go', 'Running the tests now took a while, and thinking it over, I\'m satisfied.'], 'codex', []));
    assert.equal(prose.activity, null);
  });
});

describe('tcV6ExtractLiveTurns clears stale activity instead of reading 4 false-positive conditions as busy (#3181)', () => {
  const G = loadV6Shell();

  it('a Claude Code completed-turn timing recap clears activity and does not leak into a reply turn', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> go', '✻ Baking for 10s… (esc to interrupt)', '✻ Baked for 2m 23s · done 12:57 AM'], 'claude', []));
    assert.equal(out.activity, null);
    assert.equal(out.turns.length, 1, 'only the recorded prompt — no reply turn leaked from the chrome');
    for (const line of ['✻ Churned for 14s · done 12:58 AM', '✻ Cooked for 33s · done 12:46 PM', '✻ Sautéed for 1m 18s · done 6:03 PM']) {
      assert.equal(plain(G.tcV6ExtractLiveTurns(['> go', line], 'claude', [])).activity, null, line);
    }
  });

  it('an Antigravity background /tasks daemon row never leaves activity stuck on once a genuine at-rest footer follows', () => {
    const shortcuts = plain(G.tcV6ExtractLiveTurns(
      ['> go', '● [10:21:47] node .../server.mjs running', '? for shortcuts          auto · Gemini 4 Argon · medium · 4 task(s) · /tasks'],
      'antigravity', []
    ));
    assert.equal(shortcuts.activity, null);
  });

  // #3330: reverses half of #3181's own fix above — "Press up to edit
  // queued messages" is Antigravity's live status bar WHILE a turn is
  // still running (the operator queued a follow-up), not an idle-shell
  // prompt, so it must no longer clear `activity`; it is now itself
  // positive evidence the turn is in flight.
  it('"Press up to edit queued messages" is busy evidence, not an at-rest footer (#3330)', () => {
    const queued = plain(G.tcV6ExtractLiveTurns(
      ['> go', 'Press up to edit queued messages'], 'antigravity', []
    ));
    assert.match(queued.activity, /Working/);
    const withAltM = plain(G.tcV6ExtractLiveTurns(
      ['> go', 'Press up to edit queued messages (alt+m to send immediately)'], 'antigravity', []
    ));
    assert.match(withAltM.activity, /Working/);
    // A genuine spinner label already set survives — the queued hint never
    // overwrites it with the generic fallback.
    const withSpinnerThenQueued = plain(G.tcV6ExtractLiveTurns(
      ['> go', '✻ Thinking…', 'Press up to edit queued messages'], 'antigravity', []
    ));
    assert.match(withSpinnerThenQueued.activity, /Thinking/);
  });

  it('an Antigravity active status bar keeps the spinner\'s own label instead of its right-hand model/task chrome', () => {
    const withSpinner = plain(G.tcV6ExtractLiveTurns(
      ['> go', '✻ Thinking…', 'esc to cancel          auto · Gemini 4 Argon · medium · 4 task(s) · /tasks'], 'antigravity', []
    ));
    assert.match(withSpinner.activity, /Thinking/);
    assert.doesNotMatch(withSpinner.activity, /Gemini|task\(s\)/);
    const bare = plain(G.tcV6ExtractLiveTurns(
      ['> go', 'esc to cancel          auto · Gemini 4 Argon · medium · 4 task(s) · /tasks'], 'antigravity', []
    ));
    assert.equal(bare.activity, 'Working…', 'no prior spinner to preserve — a generic fallback label, not the model/task chrome');
  });

  it('an interactive confirmation menu\'s own "esc to cancel" cancels the menu, not a turn', () => {
    const out = plain(G.tcV6ExtractLiveTurns(
      ['> go', '↑/↓ Navigate · tab Amend', 'esc to cancel          auto · Gemini 4 Argon · medium'], 'antigravity', []
    ));
    assert.equal(out.activity, null);
  });
});

describe('tcV6IsSessionStatusBusy & tcV6ChatBusyLabel: a CLI gate or menu on screen is not "Working" even while the status poll says busy (#3181)', () => {
  const G = loadV6Shell();

  it('chatBusyLabel does not return Working when an interactive menu is in the live raw lines, even if chat.statusBusy is true', () => {
    const chat = { statusBusy: true, live: { activity: null, rawLines: ['↑/↓ Navigate · tab Amend', 'esc to cancel          auto · Gemini 4 Argon · medium'] } };
    assert.equal(G.tcV6ChatBusyLabel(chat), null);
  });

  it('chatBusyLabel still returns Working for a genuinely busy status with no gate or menu on screen', () => {
    const chat = { statusBusy: true, live: { activity: null, rawLines: ['✻ Thinking…'] } };
    assert.equal(G.tcV6ChatBusyLabel(chat), 'Working');
  });

  // #3330: with no spinner, no statusBusy, and no send in flight, a
  // trailing `user` live turn with no reply after it yet is still busy
  // evidence on its own — the exact shape a stacked follow-up prompt takes.
  it('chatBusyLabel falls back to Working when the trailing live turn is an unanswered user prompt (#3330)', () => {
    const stacked = { live: { activity: null, turns: [{ role: 'user', text: 'a' }, { role: 'user', text: 'b' }] } };
    assert.equal(G.tcV6ChatBusyLabel(stacked), 'Working');
    const answered = { live: { activity: null, turns: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'reply' }] } };
    assert.equal(G.tcV6ChatBusyLabel(answered), null);
    assert.equal(G.tcV6ChatBusyLabel({ live: { activity: null, turns: [] } }), null);
  });
});

describe('offline status polling does not overlap itself (cumulative review note)', () => {
  it('a tick that arrives while a slow status read is still running does nothing', async () => {
    const G = loadV6Shell();
    let release = null;
    let statusReads = 0;
    const api = async (url) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM' }] };
      if (url === '/api/sessions/TC-Lane-PM/status') {
        statusReads++;
        if (statusReads === 1) return { active: false };
        await new Promise((r) => { release = r; });
        return { active: false };
      }
      return null;
    };
    const timers = [];
    const shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setDetail() {}, setProjects() {},
      getRoute: () => ({ view: 'conversation', resourceId: '12' }) };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    await live.handleRoute({ view: 'conversation', resourceId: '12' });
    const first = timers[0]();
    await new Promise((r) => setImmediate(r));
    await timers[0]();
    assert.equal(statusReads, 2, 'the overlapping tick did not read again');
    release();
    await first;
  });
});

describe('the secrets-store listing is read with full operator proof (INT R-Gate)', () => {
  it('the default headers carry the CSRF token as well as the open-install proof, since api() adds CSRF to writes only', async () => {
    const G = loadV6Shell();
    G.tcOperatorProofHeaders = async () => ({ 'Content-Type': 'application/json', 'X-TC-Open-Token': 'tok' });
    G.tcCsrfToken = () => 'csrf-1';
    const seen = [];
    const api = async (url, init) => {
      if (init && init.method) { seen.push({ url, method: init.method, headers: plain(init.headers) }); return init.method === 'GET' ? { files: [] } : { relPath: 'secrets/a.png' }; }
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM' }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1 };
      return null;
    };
    const shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setDetail() {}, setProjects() {} };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null, readFileAsBase64: async () => 'eA==' });
    await live.handleRoute({ view: 'conversation', resourceId: '12' });
    await live.attachFiles([{ name: 'a.png', size: 1 }]);
    const get = seen.find((c) => c.method === 'GET');
    assert.equal(get.url, '/api/sessions/TC-Lane-PM/secure-clipboard');
    assert.equal(get.headers['X-CSRF-Token'], 'csrf-1');
    assert.equal(get.headers['X-TC-Open-Token'], 'tok');
  });

  it('when the listing cannot be read, nothing is uploaded: the chip says why, since a stored file could be overwritten', async () => {
    const G = loadV6Shell();
    const posts = [];
    const api = async (url, init) => {
      if (init && init.method === 'GET') { api.lastError = 'This request is missing a valid CSRF token.'; return null; }
      if (init && init.method === 'POST') { posts.push(JSON.parse(init.body).filename); return { relPath: 'secrets/x' }; }
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM' }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1 };
      return null;
    };
    const views = [];
    const shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setProjects() {},
      setDetail(d) { if (d && d.kind === 'conversation') views.push(plain(d.view)); } };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      readFileAsBase64: async () => 'eA==', operatorHeaders: async () => ({}) });
    await live.handleRoute({ view: 'conversation', resourceId: '12' });
    await live.attachFiles([{ name: 'image.png', size: 1 }]);
    assert.deepEqual(posts, [], 'no upload without a checked listing');
    const chip = views[views.length - 1].chat.attachments[0];
    assert.equal(chip.status, 'error');
    assert.match(chip.error, /could not be checked[\s\S]*missing a valid CSRF token/);
  });
});

describe('live turns from the pane are HTML-escaped, on first render and on every poll (Lane C B1)', () => {
  const HOSTILE_A = '<img src=x onerror=alert(1)> done';
  const HOSTILE_U = '<script>alert(2)</script>';

  it('the chat markup escapes assistant and user live turns', () => {
    const G = loadV6Shell();
    const html = G.tcV6ConversationViewMarkup({ project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1, events: [],
      chat: { status: 'active', live: { turns: [{ role: 'user', text: HOSTILE_U }, { role: 'assistant', text: HOSTILE_A }] } } });
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; done/);
    assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<img src=x|<script>alert/);
  });

  it('a hostile pane line is escaped when first rendered and when a poll swaps the live turns in', async () => {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    let n = 0;
    const peeks = [[`> ${HOSTILE_U}`, HOSTILE_A], [`> ${HOSTILE_U}`, `<b>bold</b> ${HOSTILE_A}`]];
    const api = async (url) => {
      if (url === '/api/projects') return { projects: [{ id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }] };
      if (url === '/api/sessions/TC-Lane-PM/status') return { active: true, sessionId: 1 };
      if (/conversation\/events$/.test(url)) return { events: [] };
      if (url === '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1') return { lines: peeks[Math.min(n++, 1)] };
      return null;
    };
    const timers = [];
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null,
      setInterval: (fn) => { timers.push(fn); return timers.length - 1; }, clearInterval: () => {} });
    shell = G.tcCreateV6Shell(doc, { root, window: makeFakeWindow('#/resources/12/conversation'), storage: null,
      onRender: (r) => pending.push(live.handleRoute(r)) });
    pending.push(live.handleRoute(shell.getRoute()));
    while (pending.length) await pending.shift();
    const first = root.innerHTML.slice(root.innerHTML.indexOf('id="v6ChatLive"'), root.innerHTML.indexOf('id="v6ChatUnderHood"'));
    assert.match(first, /&lt;img src=x onerror=alert\(1\)&gt; done/);
    assert.match(first, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/, 'the unrecorded user prompt too');
    assert.doesNotMatch(first, /<img src=x|<script>alert/);
    await timers[0]();
    const polled = doc.getElementById('v6ChatLive').innerHTML;
    assert.match(polled, /&lt;b&gt;bold&lt;\/b&gt; &lt;img src=x onerror=alert\(1\)&gt; done/);
    assert.match(polled, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
    assert.doesNotMatch(polled, /<img src=x|<script>alert|<b>bold/);
  });
});

describe('Claude tool-status lines are not reply text (PRR-B R2)', () => {
  const G = loadV6Shell();
  it('⏺ Ran / Explored / Edited / Read / Searched / Wrote lines and their indented output are dropped', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> check it', '⏺ Ran npm test', '  ⎿ 265 tests passed', '⏺ Explored 3 files',
      '⏺ Edited public/ui.js', '⏺ Read lib/x.js', '⏺ Searched for renderCard', '⏺ Wrote notes.md', '⏺ Everything passes.'], 'claude', []));
    assert.deepEqual(out.turns, [{ role: 'user', text: 'check it' }, { role: 'assistant', text: 'Everything passes.' }]);
  });

  it('a reply sentence that happens to start with one of those verbs is kept', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> how?', '⏺ Read the docs first, then try again.', '⏺ Ranking the options, I prefer B.'], 'claude', []));
    assert.equal(out.turns[1].text, 'Read the docs first, then try again.\nRanking the options, I prefer B.');
  });
});

describe('tcV6ExtractLiveTurns keeps indented replies after a tool line (#3057)', () => {
  const G = loadV6Shell();
  const run = (lines, engine) => plain(G.tcV6ExtractLiveTurns(lines, engine, []));

  it('antigravity: a 2-space reply right under ● Explored, with a list and a second paragraph, is one assistant turn', () => {
    const out = run(['❯ what is the difference?', '● Explored 1 file (ctrl+o to expand)',
      '  Here is the exact distinction:', '  1. A blocker stops the launch.', '  2. A warning does not.',
      '', '  - Both are logged.', '  Want me to change it?'], 'antigravity');
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'what is the difference?' },
      { role: 'assistant', text: 'Here is the exact distinction:\n1. A blocker stops the launch.\n2. A warning does not.\n- Both are logged.\nWant me to change it?' }
    ]);
    assert.equal(out.question, 'Want me to change it?');
  });

  it('a reply indented after a blank line under each engine\'s own tool line is kept', () => {
    const toolLines = { antigravity: '● Ran npm test', claude: '⏺ Ran npm test', codex: '• Ran npm test',
      aider: 'Applied edit to test/a.test.js', mystery: '● Ran npm test' };
    Object.keys(toolLines).forEach((engine) => {
      const out = run(['> go', toolLines[engine], '', '  All tests pass.'], engine);
      assert.deepEqual(out.turns, [{ role: 'user', text: 'go' }, { role: 'assistant', text: 'All tests pass.' }], engine);
    });
  });

  it('tool output is still dropped: ⎿ and └ lines at any indent, and 4+-space lines right under a tool line', () => {
    const claude = run(['> check', '⏺ Bash(npm test)', '  ⎿  265 passing', '     0 failing', '  The suite is green.'], 'claude');
    assert.deepEqual(claude.turns[1], { role: 'assistant', text: 'The suite is green.' });
    const codex = run(['› check', '• Ran npm test', '  └ 12 passing', '    0 failing', '  Done.'], 'codex');
    assert.deepEqual(codex.turns[1], { role: 'assistant', text: 'Done.' });
    const afterBlank = run(['> check', '⏺ Bash(ls)', '', '  ⎿  a.txt', 'Listed.'], 'claude');
    assert.deepEqual(afterBlank.turns[1], { role: 'assistant', text: 'Listed.' });
  });

  it('tool output with a blank line inside it stays out of the chat; the next 2-space line is the reply (cumulative review)', () => {
    const claude = run(['> status?', '⏺ Bash(git status)', '  ⎿  On branch main', '', '     nothing to commit, working tree clean',
      '', '  The tree is clean.'], 'claude');
    assert.deepEqual(claude.turns, [{ role: 'user', text: 'status?' }, { role: 'assistant', text: 'The tree is clean.' }]);
    const codex = run(['› test', '• Ran npm test', '  └ 12 passing', '', '    0 failing', '  All green.'], 'codex');
    assert.deepEqual(codex.turns, [{ role: 'user', text: 'test' }, { role: 'assistant', text: 'All green.' }]);
    const ag = run(['❯ go', '● Ran npm test', '', '    deeper output after the blank', '  Done.'], 'antigravity');
    assert.deepEqual(ag.turns, [{ role: 'user', text: 'go' }, { role: 'assistant', text: 'Done.' }]);
  });

  it('a blank line between reply paragraphs keeps both in one turn', () => {
    const out = run(['> go', '⏺ First paragraph.', '', '  Second paragraph.'], 'claude');
    assert.deepEqual(out.turns[1], { role: 'assistant', text: 'First paragraph.\nSecond paragraph.' });
  });
});

describe('tcV6ExtractLiveTurns tucks antigravity pre-tool and glued thoughts (#3361)', () => {
  const G = loadV6Shell();
  const run = (lines, engine) => plain(G.tcV6ExtractLiveTurns(lines, engine || 'antigravity', []));

  it('flushes reply text accumulated before a tool call as its own thought turn, on antigravity only', () => {
    const out = run(['❯ fix the button', 'Let me check the file first.', '● Explored 3 files',
      'The button now confirms on a second click.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Let me check the file first.', thought: true },
      { role: 'assistant', text: 'The button now confirms on a second click.' }
    ]);
  });

  it('does not tuck a pre-tool reply on any other engine', () => {
    const out = run(['> fix the button', 'Let me check the file first.', '⏺ Explored 3 files',
      'The button now confirms on a second click.'], 'claude');
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Let me check the file first.\nThe button now confirms on a second click.' }
    ]);
  });

  it('splits a glued internal-thought prefix off the start of a reply, on antigravity only', () => {
    const out = run(['❯ fix the button', 'Let\'s check the file.The button now confirms on a second click.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Let\'s check the file.', thought: true },
      { role: 'assistant', text: 'The button now confirms on a second click.' }
    ]);
  });

  it('leaves a properly spaced sentence alone -- the glued prefix needs no space after its punctuation', () => {
    const out = run(['❯ fix the button', 'Let\'s check the file. The button now confirms on a second click.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Let\'s check the file. The button now confirms on a second click.' }
    ]);
  });

  it('never splits the glued prefix on any other engine, even on identical text', () => {
    const out = run(['> fix the button', 'Let\'s check the file.The button now confirms on a second click.'], 'claude');
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Let\'s check the file.The button now confirms on a second click.' }
    ]);
  });

  it('never matches the glued prefix pattern after the first line of a reply', () => {
    const out = run(['❯ fix the button', 'Here is the summary.', 'Wait, let me also check the other file.Done now.']);
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'Here is the summary.\nWait, let me also check the other file.Done now.' }
    ]);
  });

  it('excludes thought turns from the pending question and from latestReplyText', () => {
    const out = run(['❯ fix the button', 'Let me check the file first.', '● Explored 3 files',
      'Should I proceed?']);
    assert.equal(out.question, 'Should I proceed?');
    assert.deepEqual(out.questions, ['Should I proceed?']);
  });
});
