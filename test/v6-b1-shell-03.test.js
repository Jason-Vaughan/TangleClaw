'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell, TWO_GROUP_TREE, LANE_ROWS, PANES } = require('./helpers/v6-shell');

describe('tcV6ConversationViewMarkup — chat (#3047)', () => {
  const G = loadV6Shell();
  const base = (chat, extra) => Object.assign({
    project: { id: 12, name: 'TC-Lane-PM' }, sessionId: 1592, events: [],
    chat: Object.assign({
      mode: 'delegate', nodeId: 'tc-lane', nodeName: 'TC-Lane', status: 'active',
      members: [{ id: '10', name: 'TC-Lane-A' }, { id: '12', name: 'TC-Lane-PM' }]
    }, chat || {})
  }, extra || {});

  it('names who you are talking to, as the project\'s delegate, with its session and status', () => {
    const html = G.tcV6ConversationViewMarkup(base());
    // Restated by #3059: "Talking to:" and the mode are screen-reader text and a tooltip around a compact strip.
    assert.match(html, /Talking to: <\/span><strong>TC-Lane-PM<\/strong> \(#1592\)<span class="sr-only"> · Designated Project Delegate<\/span>/);
    assert.match(html, /<p class="v6-chat-talking-to" title="Talking to TC-Lane-PM \(#1592\) · Designated Project Delegate · Active">/);
    // #3807: names the FLEET itself ("TC-Lane Fleet"), not the generic
    // word "Delegate" — QA read a bare "Delegate" chip as "I've been
    // dropped onto an individual session," not "this is a Fleet view."
    assert.match(html, /<span class="v6-chat-mode" aria-hidden="true">TC-Lane Fleet<\/span>/);
    assert.match(html, /class="v6-chat-pill is-active">Active</);
    assert.match(html, /<h2 class="v6-detail-title">TC-Lane<\/h2>/);
  });

  it('says above the messages that its own wrap stopped, with the way to its report (#4312)', () => {
    const rows = (wrapBlocked) => ({ knownProjects: [
      { id: 10, name: 'TC-Lane-A', session: { active: true, wrapBlocked: { runId: 'other', step: 'x', failed: false } } },
      { id: 12, name: 'TC-Lane-PM', session: { active: true, wrapping: false, wrapBlocked } }] });
    const html = G.tcV6ConversationViewMarkup(base(rows({ runId: 'r1', step: 'changelog-update', failed: false })));
    assert.match(html, /The wrap stopped at changelog-update and needs an answer\. The session is still running\./);
    assert.match(html, /id="v6ChatResolveWrap"[^>]*href="\/session\/TC-Lane-PM\?wrap=r1"/);
    assert.ok(html.indexOf('v6ChatWrapStop') < html.indexOf('v6ChatStream'), 'above the messages');
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(base(rows(null))), /v6ChatWrapStop/, 'another lane\'s stopped wrap is not this one\'s');
  });

  it('offers every member as the delegate, the current one selected', () => {
    const html = G.tcV6ConversationViewMarkup(base());
    assert.match(html, /<select id="v6ChatDelegate"[^>]*data-action="change-project-delegate"/);
    assert.match(html, /<option value="10">TC-Lane-A<\/option><option value="12" selected>TC-Lane-PM<\/option>/);
  });

  it('a direct session says so and offers the way back to the delegate', () => {
    const html = G.tcV6ConversationViewMarkup(base({ mode: 'direct', delegate: { id: '12', name: 'TC-Lane-PM' } },
      { project: { id: 10, name: 'TC-Lane-A' } }));
    assert.match(html, /Direct Session/);
    assert.doesNotMatch(html, /v6ChatDelegate/);
    // Restated by #3059: a compact chip, its full meaning in its title and accessible name.
    assert.match(html, /<a id="v6ChatToDelegate"[^>]*href="#\/projects\/tc-lane"[^>]*title="Switch to Delegate: TC-Lane-PM" aria-label="Switch to Delegate: TC-Lane-PM"><span aria-hidden="true">⇄<\/span> TC-Lane-PM<\/a>/);
  });

  it('a direct session that is the delegate needs no switch link', () => {
    const html = G.tcV6ConversationViewMarkup(base({ mode: 'direct', delegate: { id: '12', name: 'TC-Lane-PM' } }));
    assert.doesNotMatch(html, /v6ChatToDelegate/);
  });

  it('renders the composer addressed to the target, with Enter/Shift+Enter guidance', () => {
    const html = G.tcV6ConversationViewMarkup(base());
    assert.match(html, /<form id="v6ChatForm" class="v6-chat-composer" data-action="send-chat-form"/);
    assert.match(html, /<textarea id="v6ChatInput" class="v6-chat-input" name="message"[^>]*placeholder="Message TC-Lane-PM… \(Enter to send, Shift\+Enter for newline\)"/);
    assert.match(html, /<button type="submit" id="v6ChatSend" class="btn btn-primary v6-chat-send-btn">Send<\/button>/);
  });

  it('an offline target shows the startup hero instead of a disabled composer (#3203)', () => {
    const html = G.tcV6ConversationViewMarkup(base({ status: 'offline' }, { sessionId: null }));
    assert.match(html, /class="v6-chat-pill is-offline">Offline</);
    assert.match(html, /v6-chat-offline-hero/);
    assert.match(html, /TC-Lane-PM is offline/);
    // #3203: no composer at all while offline -- the hero replaces it entirely.
    assert.doesNotMatch(html, /id="v6ChatInput"/);
    assert.doesNotMatch(html, /id="v6ChatForm"/);
  });

  it('an idle session is labelled idle', () => {
    assert.match(G.tcV6ConversationViewMarkup(base({ status: 'idle' })), /class="v6-chat-pill is-idle">Idle</);
  });

  it('shows the live output panel, escaped, only for a live session', () => {
    const html = G.tcV6ConversationViewMarkup(base({ peek: { lines: ['$ ok', '<b>bold</b>'] } }));
    assert.match(html, /<pre id="v6ChatPeek" class="v6-chat-peek"[^>]*>\$ ok\n&lt;b&gt;bold&lt;\/b&gt;<\/pre>/);
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(base({ status: 'offline' }, { sessionId: null })), /v6ChatPeek/);
    assert.match(G.tcV6ConversationViewMarkup(base({ peek: { error: 'gone' } })), /v6ChatPeek[^>]*>Could not read live output: gone</);
    assert.match(G.tcV6ConversationViewMarkup(base()), /v6ChatPeek[^>]*>Waiting for output…</);
  });

  it('renders the send outcome line and the remembered draft, escaped', () => {
    const html = G.tcV6ConversationViewMarkup(base({ send: { kind: 'error', message: 'Not sent: <held>' }, draft: 'half <typed>' }));
    assert.match(html, /<p id="v6ChatStatus" class="v6-chat-send-status is-error" role="status" aria-live="polite">Not sent: &lt;held&gt;<\/p>/);
    assert.match(html, /<textarea id="v6ChatInput"[^>]*>half &lt;typed&gt;<\/textarea>/);
  });

  it('escapes hostile member and node names everywhere they appear', () => {
    const html = G.tcV6ConversationViewMarkup(base({
      nodeName: '<i>n</i>', members: [{ id: '"><x', name: '<script>' }], delegate: { id: '1', name: '<u>d</u>' }
    }, { project: { id: 1, name: '<b>p</b>' } }));
    assert.doesNotMatch(html, /<script>|<i>n<\/i>|<b>p<\/b>|<u>d<\/u>|"><x/);
  });

  it('a view with no chat context still renders the composer for its project', () => {
    const html = G.tcV6ConversationViewMarkup({ project: { id: 7, name: 'X' }, sessionId: 3, events: [] });
    assert.match(html, /v6-chat-composer/);
    assert.match(html, /Direct Session/);
  });
});

describe('tcV6ChatKeyAction (#3047)', () => {
  const G = loadV6Shell();
  it('Enter sends; Shift+Enter, an IME composition, and other keys do not', () => {
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter' }), 'send');
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter', shiftKey: true }), null);
    assert.equal(G.tcV6ChatKeyAction({ key: 'Enter', isComposing: true }), null);
    assert.equal(G.tcV6ChatKeyAction({ key: 'a' }), null);
    assert.equal(G.tcV6ChatKeyAction(null), null);
  });
});

describe('Under the Hood\'s live terminal markup (#3699, replacing #3135\'s blind key buffer)', () => {
  const G = loadV6Shell();

  it('points at the session\'s own ttyd terminal, the same URL Classic\'s session terminal loads', () => {
    assert.equal(G.tcV6HoodTerminalUrl('TC-Lane-A'), '/terminal/?arg=TC-Lane-A');
    assert.equal(G.tcV6HoodTerminalUrl('My Lane & co'), '/terminal/?arg=My%20Lane%20%26%20co');
  });

  it('draws a LIVE bar with an explicit Exit control and an EMPTY slot for the shell to mount the terminal into', () => {
    const html = G.tcV6HoodLiveTerminalMarkup('TC-Lane-A');
    assert.match(html, /id="v6ChatHoodLiveIndicator"[^>]*>LIVE CLI — typing goes straight to TC-Lane-A's terminal</);
    assert.match(html, /<button type="button" id="v6ChatHoodExit"[^>]*>✕ Exit Interactive CLI<\/button>/);
    assert.match(html, /<div id="v6ChatHoodTerminalSlot" class="v6-chat-hood-terminal"><\/div>/, 'no iframe in the markup itself');
    assert.doesNotMatch(html, /<iframe/);
  });

  it('escapes the session name', () => {
    assert.match(G.tcV6HoodLiveTerminalMarkup('<b>x</b>'), /&lt;b&gt;x&lt;\/b&gt;'s terminal/);
  });

  it('the old keystroke mapping is gone: nothing buffers keys blind or POSTs raw keys from the page any more', () => {
    assert.equal(G.tcV6HoodKeyAction, undefined);
  });
});

describe('background sidebar polls no-op on an unchanged payload instead of forcing a full render (#3327)', () => {
  it('setProjects/setTree/setEngineHealth each skip the render when the payload serializes the same as last time', () => {
    const renders = [];
    const { shell } = mountShell({ onRender: () => renders.push(1) });
    const afterMount = renders.length;
    shell.setProjects([{ id: 1, name: 'P' }]);
    assert.equal(renders.length, afterMount + 1, 'first real payload still renders');
    shell.setProjects([{ id: 1, name: 'P' }]); // same content, fresh array/object references
    assert.equal(renders.length, afterMount + 1, 'identical payload is a no-op');
    shell.setProjects([{ id: 1, name: 'Changed' }]);
    assert.equal(renders.length, afterMount + 2, 'a real change still renders');

    const afterProjects = renders.length;
    shell.setTree([{ id: 't1', displayName: 'T', fleets: [] }]);
    assert.equal(renders.length, afterProjects + 1);
    shell.setTree([{ id: 't1', displayName: 'T', fleets: [] }]);
    assert.equal(renders.length, afterProjects + 1, 'identical tree payload is a no-op');

    const afterTree = renders.length;
    shell.setEngineHealth({ claude: { status: 'ok' } });
    assert.equal(renders.length, afterTree + 1);
    shell.setEngineHealth({ claude: { status: 'ok' } });
    assert.equal(renders.length, afterTree + 1, 'identical engine-health payload is a no-op');
  });
});

describe('Project Delegate Chat, end to end through the shell and live controller (#3047)', () => {
  /**
   * A shell wired to a live controller the way public/ui.js wires them, with
   * an injectable storage, interval timers and api/apiMutate fakes. The fake
   * api carries the real helper's lastError/lastErrorCode side channel.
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
      '/api/projects': { projects: LANE_ROWS },
      '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 1592, idle: false },
      '/api/sessions/TC-Lane-A/status': { active: true, sessionId: 1660, idle: true },
      '/api/sessions/Medusa-INT/status': { active: false },
      '/api/v6/projects/12/sessions/1592/conversation/events': { events: [{ seq: 1, role: 'user', content: 'earlier' }] },
      '/api/v6/projects/12/sessions/1592/conversation/events?includeDeleted=1': { events: [{ seq: 1 }, { seq: 4, deleted_at: 'x' }] },
      '/api/v6/projects/12/sessions/1592/attestations': { attestations: [] },
      '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: ['pm line 1'] },
      '/api/sessions/TC-Lane-A/peek?lines=2000&composer=1': { lines: ['a line'] }
    }, o.map || {});
    const api = async (url) => {
      calls.push(url);
      const v = map[url];
      return typeof v === 'function' ? v(url) : (v === undefined ? null : v);
    };
    api.lastError = null;
    api.lastErrorCode = null;
    const mutateCalls = [];
    const apiMutate = async (url, method, body) => {
      mutateCalls.push({ url, method, body: plain(body) });
      api.lastError = null;
      api.lastErrorCode = null;
      return o.mutate ? o.mutate(url, plain(body), api, mutateCalls) : { ok: true };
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
      onRender: (route) => pending.push(live.handleRoute(route)),
      onSendChat: (text) => pending.push(live.sendChat(text)),
      onChangeDelegate: (nodeId, projectId) => pending.push(live.changeDelegate(nodeId, projectId)),
      onRefreshChat: () => pending.push(live.refresh())
    });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { G, shell, root, doc, win, live, calls, mutateCalls, timers, storage, settle, api };
  }

  async function typeAndSend(m, text) {
    const input = m.doc.getElementById('v6ChatInput');
    input.value = text;
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await m.settle();
  }

  it('a project route opens a chat with its PM delegate, its live output and its events', async () => {
    const m = mountChat();
    await m.settle();
    assert.ok(m.calls.includes('/api/sessions/TC-Lane-PM/status'));
    assert.ok(m.calls.includes('/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1'));
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-PM<\/strong> \(#1592\)/);
    assert.match(m.root.innerHTML, /pm line 1/);
    assert.match(m.root.innerHTML, /earlier/);
  });

  it('reads deep scrollback every poll, whether or not Under the Hood is open (#3166 reverts #3135\'s shallow-when-closed depth)', async () => {
    // #3166: #3135's closed-drawer shallow depth (80 lines) silently truncated
    // #v6ChatStream itself, since extractLiveTurns parses chat turns from this
    // same read, not just what Under the Hood's own raw panel shows. The deep
    // depth is now unconditional.
    const m = mountChat({ map: { '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': () => ({ lines: ['deep history'] }) } });
    await m.settle();
    assert.ok(m.calls.includes('/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1'), 'deep depth from the very first poll, drawer closed');
    assert.ok(!m.calls.some((c) => /peek\?lines=80$/.test(c)), 'the shallow depth is never requested at all');
    const hood = m.doc.getElementById('v6ChatUnderHood');
    hood.open = true;
    hood.dispatch('toggle');
    await m.timers[0].fn(); // the very next poll, with no separate "refresh now" trip
    assert.ok(m.calls.includes('/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1'), 'still the deep depth once opened too');
  });

  it('a remembered delegate is used', async () => {
    const m = mountChat({ storage: makeStorage({ tc_v6_project_delegates: JSON.stringify({ 'tc-lane': '10' }) }) });
    await m.settle();
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-A<\/strong> \(#1660\)/);
    assert.match(m.root.innerHTML, /class="v6-chat-pill is-idle">Idle</);
  });

  it('changing the delegate remembers it and reloads the chat for the new one', async () => {
    const m = mountChat();
    await m.settle();
    const select = m.doc.getElementById('v6ChatDelegate');
    select.value = '10';
    select.dispatch('change');
    await m.settle();
    assert.deepEqual(JSON.parse(m.storage.data.tc_v6_project_delegates), { 'tc-lane': '10' });
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-A<\/strong>/);
  });

  it('a member route is a direct session, with the way back to the delegate', async () => {
    const m = mountChat({ initialHash: '#/resources/10/conversation' });
    await m.settle();
    assert.match(m.root.innerHTML, /Direct Session/);
    assert.match(m.root.innerHTML, /Switch to Delegate: TC-Lane-PM/);
  });

  it('sending types the message into the session, records it with the next seq, and confirms', async () => {
    const m = mountChat();
    await m.settle();
    await typeAndSend(m, 'ship the release');
    assert.deepEqual(m.mutateCalls[0], {
      url: '/api/sessions/TC-Lane-PM/command', method: 'POST', body: { command: 'ship the release', enter: true }
    });
    assert.deepEqual(m.mutateCalls[1], {
      url: '/api/v6/projects/12/sessions/1592/conversation/events', method: 'POST',
      body: { launchId: 'v6-chat-ui', seq: 5, tier: 'A', adapter: 'v6-chat-ui', role: 'user', content: 'ship the release' }
    });
    assert.match(m.root.innerHTML, /v6-chat-send-status is-ok[^>]*>Sent to TC-Lane-PM\.</);
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*><\/textarea>/, 'the composer is cleared');
  });

  it('records with the session\'s own launch id when its status carries one', async () => {
    const m = mountChat({ map: { '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 1592, launchId: 'L-77' } } });
    await m.settle();
    await typeAndSend(m, 'hi');
    assert.equal(m.mutateCalls[1].body.launchId, 'L-77');
  });

  it('a refused message says why, records nothing, and keeps the text', async () => {
    const m = mountChat({
      mutate: (url, body, api) => {
        if (url.endsWith('/command')) { api.lastError = 'Lane is held by its coordinator'; api.lastErrorCode = 'CONTROL_HELD'; return null; }
        return { ok: true };
      }
    });
    await m.settle();
    await typeAndSend(m, 'keep me');
    assert.equal(m.mutateCalls.length, 1, 'no conversation event for a message that was not sent');
    assert.match(m.root.innerHTML, /v6-chat-send-status is-error[^>]*>Not sent: Lane is held by its coordinator</);
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*>keep me<\/textarea>/);
  });

  it('#3390: an unforced "tc start next" send auto-passes startupIntervention: true', async () => {
    const m = mountChat();
    await m.settle();
    await typeAndSend(m, 'tc start next');
    assert.equal(m.mutateCalls[0].body.startupIntervention, true);
    // priority/operatorHeaders stay strictly forced-only — this widens
    // only which sends ALSO carry startupIntervention.
    assert.equal(m.mutateCalls[0].body.priority, undefined);
  });

  // #3390 R2: deliberately NOT keyed on the session being needs-attention —
  // the server's admission gate (`lib/routes/sessions.js`) treats
  // `startupIntervention: true` as an unconditional bypass, so auto-passing
  // it for an ORDINARY message just because the session happens to be stuck
  // would let that message through the very gate it exists to enforce. This
  // is exactly the pre-existing scenario `test/v6-browser-shell-and-
  // conversation-e2e.test.js`'s #3047 coverage already locks down (an
  // ordinary "status please" during needs-attention stays refused).
  it('#3390: an ordinary unforced send omits startupIntervention regardless of the session\'s own readiness state, and the refusal message carries no suffix', async () => {
    const m = mountChat({
      mutate: (url, body, api) => {
        if (url.endsWith('/command')) {
          api.lastError = 'This session\'s launch is not yet ready (needs-attention).';
          api.lastErrorCode = 'STARTUP_NOT_READY';
          return null;
        }
        return { ok: true };
      }
    });
    await m.settle();
    await typeAndSend(m, 'status please');
    assert.equal(m.mutateCalls[0].body.startupIntervention, undefined);
    assert.match(m.root.innerHTML, /is-error[^>]*>Not sent: This session&#39;s launch is not yet ready \(needs-attention\)\.</);
  });

  it('#3390: the live poll propagates a fresh startupReadiness onto the project\'s own session field', async () => {
    // The initial mount reads /status exactly once before the poll tick
    // below ever runs — verified directly (not assumed) by tracing every
    // /status call this mount makes — so only that first call needs the
    // "still starting" response.
    let tick = 0;
    const m = mountChat({
      map: {
        '/api/projects': {
          projects: LANE_ROWS.map((p) => (p.id === 12
            ? Object.assign({}, p, { session: { active: true, startupReadiness: { state: 'starting' } } }) : p))
        },
        '/api/sessions/TC-Lane-PM/status': () => (tick++ < 1
          ? { active: true, sessionId: 1592, idle: false }
          : { active: true, sessionId: 1592, idle: false, startupReadiness: { state: 'needs-attention' } })
      }
    });
    await m.settle();
    // #3390 R2: the real field the server populates (and `memberIndicators`
    // already reads for the sidebar's own status pill) is
    // `project.session.startupReadiness` — `_liveSession` in `lib/projects.js`
    // is the NAME OF THE SERVER-SIDE HELPER FUNCTION that builds `session`,
    // never a property on the project object itself. `live.getProjects()`
    // returns this controller's own live project list (the same objects
    // `deliverChat`/the poll both read and write), so a direct read off it
    // is the one honest way to observe the poll's own side effect — nothing
    // in the chat pane or sidebar renders this field in a way this file's
    // existing mount helpers reach.
    const before = (m.live.getProjects() || []).find((p) => p.id === 12);
    assert.equal(before.session.startupReadiness.state, 'starting', 'still "starting" before any poll tick');
    await m.timers[0].fn();
    const after = (m.live.getProjects() || []).find((p) => p.id === 12);
    assert.equal(after.session.startupReadiness.state, 'needs-attention', 'the poll propagated the fresh state onto the same project object');
  });

  it('retries the record once on a seq conflict, with a freshly read seq', async () => {
    let reads = 0;
    const m = mountChat({
      map: { '/api/v6/projects/12/sessions/1592/conversation/events?includeDeleted=1': () => ({ events: [{ seq: 3 + reads++ }] }) },
      mutate: (url, body, api, sent) => {
        if (url.endsWith('/conversation/events') && sent.filter((c) => c.url.endsWith('/conversation/events')).length === 1) {
          api.lastError = 'seq taken'; api.lastErrorCode = 'SEQ_CONFLICT'; return null;
        }
        return { ok: true };
      }
    });
    await m.settle();
    await typeAndSend(m, 'race');
    const events = m.mutateCalls.filter((c) => c.url.endsWith('/conversation/events'));
    assert.deepEqual(events.map((c) => c.body.seq), [4, 5]);
    assert.match(m.root.innerHTML, /is-ok[^>]*>Sent to TC-Lane-PM\.</);
  });

  it('a message that was sent but could not be recorded says exactly that', async () => {
    const m = mountChat({
      mutate: (url, body, api) => {
        if (url.endsWith('/conversation/events')) { api.lastError = 'boom'; api.lastErrorCode = 'INTERNAL'; return null; }
        return { ok: true };
      }
    });
    await m.settle();
    await typeAndSend(m, 'x');
    assert.match(m.root.innerHTML, /is-warning[^>]*>Sent to TC-Lane-PM \(history log could not be saved: boom — no need to resend\)\./);
  });

  // #3360: the recorded-failure warning marks itself safe to clear on the
  // next successful live poll, but any OTHER chat.send warning (a rename
  // engine-state warning, say) must survive one, since it is a real
  // choice the operator has to actively dismiss.
  it('a recorded-failure warning auto-clears on the next successful live poll, without touching the composer', async () => {
    const m = mountChat({
      mutate: (url, body, api) => {
        if (url.endsWith('/conversation/events')) { api.lastError = 'boom'; api.lastErrorCode = 'INTERNAL'; return null; }
        return { ok: true };
      }
    });
    await m.settle();
    await typeAndSend(m, 'x');
    assert.match(m.root.innerHTML, /is-warning[^>]*>Sent to TC-Lane-PM \(history log could not be saved: boom — no need to resend\)\./);
    const statusEl = m.doc.getElementById('v6ChatStatus');
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'still typing, must survive the poll';
    input.dispatch('input');
    // More than one timer runs at once (the sidebar refresh alongside the
    // chat's own poll) — firing every uncancelled one is simplest and
    // harmless; only the chat poll actually matters here.
    const polls = m.timers.filter((t) => !t.cleared);
    assert.ok(polls.length, 'at least the chat poll timer must be running');
    for (const poll of polls) await poll.fn();
    await m.settle();
    // The mini-dom's `root.innerHTML` is a cached string from the last FULL
    // render (test/_mini-dom.js's own documented limitation) — it never
    // reflects a direct child mutation like setLive's surgical repaint, so
    // the warning clearing and the composer surviving untouched are both
    // asserted on the live elements directly, the same way #9319's "the
    // chat was not redrawn" check does.
    assert.strictEqual(m.doc.getElementById('v6ChatStatus'), statusEl, 'no full composer rebuild happened');
    assert.strictEqual(m.doc.getElementById('v6ChatInput'), input, 'no full composer rebuild happened');
    assert.equal(statusEl.innerHTML, '', 'the warning cleared itself once the poll succeeded');
    assert.equal(input.value, 'still typing, must survive the poll', 'the live poll never touches the composer');
  });

  // #3360: a genuinely new network/connection failure reading the events
  // list is retried once (not silently treated as "no events yet, write
  // seq=1") before being reported — same recovery SEQ_CONFLICT already got.
  it('recordUserEvent retries once on a transient connection failure reading the events list, then succeeds', async () => {
    // The page's own api() helper models a transient "Connection lost" as
    // a `null` return with `lastErrorCode` left at `null` (never a
    // structured code) — the first GET here reproduces that shape
    // exactly, falling through to real data on the retry.
    let getAttempts = 0;
    const m = mountChat({
      map: {
        '/api/v6/projects/12/sessions/1592/conversation/events?includeDeleted=1': () => {
          getAttempts++;
          return getAttempts === 1 ? null : { events: [{ seq: 1 }] };
        }
      }
    });
    await m.settle();
    await typeAndSend(m, 'x');
    assert.equal(getAttempts, 2, 'retried exactly once after the transient failure');
    assert.match(m.root.innerHTML, /is-ok[^>]*>Sent to TC-Lane-PM\./, 'recorded successfully once the retry\'s second attempt sees real events');
  });

  it('recordUserEvent does NOT retry a real, structured server refusal reading the events list', async () => {
    let getAttempts = 0;
    const m = mountChat({
      map: {
        '/api/v6/projects/12/sessions/1592/conversation/events?includeDeleted=1': (url, apiFn) => {
          getAttempts++;
          m.api.lastError = 'forbidden'; m.api.lastErrorCode = 'FORBIDDEN';
          return null;
        }
      }
    });
    await m.settle();
    await typeAndSend(m, 'x');
    assert.equal(getAttempts, 1, 'a real structured refusal is reported immediately, never retried');
    assert.match(m.root.innerHTML, /is-warning[^>]*>Sent to TC-Lane-PM \(history log could not be saved: forbidden — no need to resend\)\./);
  });

  // #3360: beginSend already clears the composer synchronously, but
  // deliverChat's post-await clearChatDraft used to unconditionally wipe
  // whatever the operator typed NEXT while the first send was still on the
  // wire -- it must only clear the draft it started with.
  it('new text typed into the composer while a send is in flight survives the post-send clearChatDraft (#3360)', async () => {
    let releaseCommand;
    const m = mountChat({
      mutate: (url) => {
        if (url.endsWith('/command')) return new Promise((resolve) => { releaseCommand = () => resolve({ ok: true }); });
        return { ok: true };
      }
    });
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'first message';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    assert.ok(releaseCommand, 'the /command call is in flight');
    assert.equal(input.value, '', 'beginSend already cleared the composer synchronously');
    // The operator starts typing something new while the first send is
    // still in flight.
    input.value = 'new draft while sending';
    input.dispatch('input');
    releaseCommand();
    await m.settle();
    // A successful send always re-renders the whole page (loadConversation),
    // so the new composer's value comes back through the fresh markup
    // string, not the stale `input` handle from before the rebuild.
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*>new draft while sending<\/textarea>/,
      'the new draft survives deliverChat\'s post-await clearChatDraft');
  });

  it('an empty message typed after the send still gets cleared by the post-send clearChatDraft (#3360)', async () => {
    let releaseCommand;
    const m = mountChat({
      mutate: (url) => {
        if (url.endsWith('/command')) return new Promise((resolve) => { releaseCommand = () => resolve({ ok: true }); });
        return { ok: true };
      }
    });
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'first message';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    assert.ok(releaseCommand, 'the /command call is in flight');
    releaseCommand();
    await m.settle();
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*><\/textarea>/,
      'an untouched (still empty) draft is cleared as before');
  });

  it('an empty or blank message sends nothing', async () => {
    const m = mountChat();
    await m.settle();
    await typeAndSend(m, '   \n ');
    assert.equal(m.mutateCalls.length, 0);
  });

  it('a target with no live session is not typed into', async () => {
    const m = mountChat({ storage: makeStorage({ tc_v6_project_delegates: JSON.stringify({ medusa: '21' }) }), initialHash: '#/projects/medusa' });
    await m.settle();
    await m.live.sendChat('hello');
    assert.equal(m.mutateCalls.length, 0);
    assert.match(m.root.innerHTML, /Medusa-INT is offline/);
    // #3053: an offline chat polls its status (to turn Active by itself),
    // never its pane, which has nothing to show.
    assert.equal(m.timers.length, 1);
    const before = m.calls.length;
    await m.timers[0].fn();
    assert.deepEqual(m.calls.slice(before), ['/api/sessions/Medusa-INT/status']);
  });

  it('polls the live output every 4 s without re-rendering the composer, and stops when the route changes', async () => {
    let n = 0;
    const m = mountChat({ map: { '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': () => ({ lines: [`tick ${n++}`] }) } });
    await m.settle();
    assert.equal(m.timers.length, 1);
    assert.equal(m.timers[0].ms, 4000);
    const input = m.doc.getElementById('v6ChatInput');
    await m.timers[0].fn();
    assert.match(m.doc.getElementById('v6ChatPeek').innerHTML, /tick 1/);
    assert.equal(m.doc.getElementById('v6ChatInput'), input, 'a peek refresh leaves the composer element alone');
    m.win.location.hash = '#/settings/';
    await m.settle();
    assert.equal(m.timers[0].cleared, true);
  });

  it('a poll that lands after the operator moved on is dropped', async () => {
    const m = mountChat();
    await m.settle();
    const tick = m.timers[0].fn;
    m.win.location.hash = '#/projects/medusa';
    await m.settle();
    const before = m.root.innerHTML;
    await tick();
    assert.equal(m.root.innerHTML, before);
  });

  it('Refresh reloads the conversation', async () => {
    const m = mountChat();
    await m.settle();
    const statusReads = () => m.calls.filter((u) => u === '/api/sessions/TC-Lane-PM/status').length;
    const first = statusReads();
    m.doc.getElementById('v6ChatRefresh').dispatch('click');
    await m.settle();
    assert.equal(statusReads(), first + 1);
  });

  it('the draft survives a re-render that is not a send', async () => {
    const m = mountChat();
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'half typed';
    input.dispatch('input');
    m.shell.setTelemetry(null);
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*>half typed<\/textarea>/);
  });

  // #3327 item 2: a background poll must defer its full render() while the
  // operator has an active selection ANYWHERE in the shell — the sidebar,
  // Switchboard, Waiting-On, Under the Hood, Workspace panels — not only
  // inside #v6ChatStream/#v6ChatPeek, which is all the original #3287 fix
  // checked.
  it('a background poll defers the full render while an active selection exists anywhere in the shell, then flushes once it clears', async () => {
    const m = mountChat();
    await m.settle();
    m.root.contains = () => true; // stand-in: a selection exists somewhere under root
    m.doc.getSelection = () => ({ isCollapsed: false, rangeCount: 1, anchorNode: {}, focusNode: {} });
    const before = m.root.innerHTML;
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 2, confidence: 'observed' } } });
    assert.equal(m.root.innerHTML, before, 'deferred, not applied, while the selection is active');
    m.doc.getSelection = () => null;
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 3, confidence: 'observed' } } });
    assert.notEqual(m.root.innerHTML, before, 'the next call, with the selection cleared, actually renders');
  });

  // #3327: isPointerSelecting/pointerSelectionCooldownUntil and the
  // mousedown/pointerdown/mouseup/pointerup/copy listeners on `root`,
  // including the exact scenario the production code's own comment
  // names: a mousedown transiently collapses the PREVIOUS selection
  // before a fresh drag extends it, so
  // hasActiveSelectionIn alone would read that instant as "nothing to
  // protect" and let a deferred render through mid-drag.
  it('a mousedown anywhere in the shell defers a background render even while hasActiveSelectionIn sees nothing (mid-drag collapse)', async () => {
    const m = mountChat();
    await m.settle();
    const before = m.root.innerHTML;
    m.doc.getSelection = () => ({ isCollapsed: true, rangeCount: 1, anchorNode: {}, focusNode: {} }); // collapsed: a drag in progress, not yet extended
    m.root.dispatch('mousedown');
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 11, confidence: 'observed' } } });
    assert.equal(m.root.innerHTML, before, 'deferred purely on isPointerSelecting — hasActiveSelectionIn(root) alone would say false here');
  });

  it('mouseup/pointerup clear isPointerSelecting but still defer the very next render, inside the post-release cooldown', async () => {
    const m = mountChat();
    await m.settle();
    const before = m.root.innerHTML;
    m.root.dispatch('mousedown');
    m.win.dispatch('mouseup'); // #3327: release listens on `win`, not `root` — see its own comment
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 12, confidence: 'observed' } } });
    assert.equal(m.root.innerHTML, before, 'still deferred immediately after mouseup, inside the cooldown');

    const m2 = mountChat();
    await m2.settle();
    const before2 = m2.root.innerHTML;
    m2.root.dispatch('pointerdown');
    m2.win.dispatch('pointerup');
    m2.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 13, confidence: 'observed' } } });
    assert.equal(m2.root.innerHTML, before2, 'pointerdown/pointerup behaves the same as mousedown/mouseup');
  });

  it('a release OUTSIDE root (a drag that ends past the shell\'s own edge) still clears isPointerSelecting, not left stuck forever (#3327)', async () => {
    const m = mountChat();
    await m.settle();
    m.root.dispatch('mousedown');
    // The release never reaches `root` at all here — simulating exactly the
    // bug: a drag ending past the shell's own edge, or past the viewport.
    m.win.dispatch('mouseup');
    await new Promise((resolve) => { setTimeout(resolve, 350); }); // > POINTER_SELECTION_COOLDOWN_MS
    const before = m.root.innerHTML;
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 17, confidence: 'observed' } } });
    assert.notEqual(m.root.innerHTML, before, 'cleared and cooldown elapsed — not deferred forever');
  });

  it('losing window focus mid-drag (blur) also clears isPointerSelecting, the fallback for a release that fires neither mouseup nor pointerup', async () => {
    const m = mountChat();
    await m.settle();
    m.root.dispatch('mousedown');
    m.win.dispatch('blur');
    await new Promise((resolve) => { setTimeout(resolve, 350); });
    const before = m.root.innerHTML;
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 18, confidence: 'observed' } } });
    assert.notEqual(m.root.innerHTML, before, 'cleared and cooldown elapsed — not deferred forever');
  });

  it('a copy event arms the same post-release cooldown, deferring the very next background render', async () => {
    const m = mountChat();
    await m.settle();
    const before = m.root.innerHTML;
    m.root.dispatch('copy');
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 14, confidence: 'observed' } } });
    assert.equal(m.root.innerHTML, before, 'deferred immediately after a copy — the selection just made/copied is the one most likely to be disturbed');
  });

  it('once the post-release cooldown genuinely elapses, a later background render is no longer deferred', async () => {
    const m = mountChat();
    await m.settle();
    m.root.dispatch('mousedown');
    m.win.dispatch('mouseup');
    await new Promise((resolve) => { setTimeout(resolve, 350); }); // > POINTER_SELECTION_COOLDOWN_MS (300ms)
    const before = m.root.innerHTML;
    m.shell.setTelemetry({ scope: 'global', metrics: { activeSessions: { value: 15, confidence: 'observed' } } });
    assert.notEqual(m.root.innerHTML, before, 'the cooldown has elapsed, so this one actually renders');
  });

  // #3327 item 3: a 2px-per-tick slow trackpad scroll never crossed the OLD
  // per-event `scrollTop < lastStreamScrollTop - 4` delta threshold, so
  // `streamPinned` stuck `true` no matter how far the operator actually
  // scrolled, and the next poll/resize snapped them straight back to the
  // bottom. The fix detects genuine user-scroll intent directly (a recent
  // 'wheel' on the pane) instead of inferring it from one event's size.
  it('slow trackpad scrolling (2px per tick) unpins the stream instead of being swallowed by a per-event delta threshold', async () => {
    const m = mountChat();
    await m.settle();
    const streamEl = m.doc.getElementById('v6ChatStream');
    streamEl.scrollHeight = 1000;
    streamEl.clientHeight = 200;
    streamEl.scrollTop = 800; // distance from bottom: 0 — pinned
    streamEl.dispatch('wheel');
    for (let i = 0; i < 20; i++) {
      streamEl.scrollTop -= 2; // 20 ticks of 2px = 40px, each below the old 4px-per-event threshold
      streamEl.dispatch('scroll');
    }
    const pill = m.doc.getElementById('v6ChatJumpLatest');
    assert.equal(pill.hidden, false, 'the jump-to-latest pill reappears once unpinned — 40px from the bottom now, all via sub-threshold ticks');
  });

  // #3328: clicking the new top-header toggle flips the drawer between
  // completely hidden (zero space in the center stack) and open/visible,
  // and the choice persists like the drawer's own native toggle already did.
  it('clicking the top-header Under the Hood toggle hides/shows the drawer and persists the choice (#3328)', async () => {
    const m = mountChat();
    await m.settle();
    // The click handler's own direct hidden/open mutation is for the
    // instant before render() runs — render() immediately follows and
    // rebuilds the whole subtree FROM `chatHoodOpen`, so the markup string
    // (not the mini-dom's attribute-blind element, see test/_mini-dom.js's
    // own doc comment) is what actually proves the real end state here.
    assert.match(m.root.innerHTML, /<details id="v6ChatUnderHood"[^>]* hidden>/, 'starts hidden');
    m.doc.getElementById('v6ChatToggleUnderHood').dispatch('click');
    assert.match(m.root.innerHTML, /<details id="v6ChatUnderHood"[^>]* open>/);
    assert.doesNotMatch(m.root.innerHTML, /<details id="v6ChatUnderHood"[^>]* hidden/);
    assert.equal(JSON.parse(m.storage.getItem('tc_v6_chat_under_hood_open')), true);
    m.doc.getElementById('v6ChatToggleUnderHood').dispatch('click');
    assert.match(m.root.innerHTML, /<details id="v6ChatUnderHood"[^>]* hidden>/);
    assert.doesNotMatch(m.root.innerHTML, /<details id="v6ChatUnderHood"[^>]* open/);
    assert.equal(JSON.parse(m.storage.getItem('tc_v6_chat_under_hood_open')), false);
  });

  // #3760: the toggle lives in the docked header (dockChatHeader), visible
  // on every workspace tab -- clicking it while a data tab (Docs, Sprint,
  // Roadmap) is active used to flip a pane sitting behind #v6ShellDetail's
  // own `hidden`, with nothing visible to show for it.
  it('clicking the Under the Hood toggle from a non-Chat workspace tab switches to Chat so the drawer is actually visible (#3760)', async () => {
    const m = mountChat({ initialHash: '#/projects/tc-lane?tab=docs' });
    await m.settle();
    assert.match(m.root.innerHTML, /id="v6ShellDetail"[^>]* hidden/, 'starts on Docs -- the chat/detail pane is hidden');
    assert.match(m.root.innerHTML, /id="v6WorkspaceMode-docs" class="v6-workspace-mode is-active"/);
    m.doc.getElementById('v6ChatToggleUnderHood').dispatch('click');
    assert.doesNotMatch(m.root.innerHTML, /id="v6ShellDetail"[^>]* hidden/, 'switched to Chat -- the detail pane is now visible');
    assert.match(m.root.innerHTML, /id="v6WorkspaceMode-chat" class="v6-workspace-mode is-active"/);
    assert.match(m.root.innerHTML, /<details id="v6ChatUnderHood"[^>]* open>/, 'the drawer the toggle opened is the one now on screen');
  });

  it('closing Under the Hood from elsewhere never force-switches to Chat -- there was nothing visible to close in the first place', async () => {
    const m = mountChat({ initialHash: '#/projects/tc-lane?tab=docs' });
    await m.settle();
    m.doc.getElementById('v6ChatToggleUnderHood').dispatch('click'); // opens, switches to Chat (above)
    m.doc.getElementById('v6WorkspaceMode-docs').dispatch('click'); // operator navigates back to Docs
    m.doc.getElementById('v6ChatToggleUnderHood').dispatch('click'); // closes
    assert.match(m.root.innerHTML, /id="v6WorkspaceMode-docs" class="v6-workspace-mode is-active"/, 'closing does not steal the tab back to Chat');
  });

  // #3330: the header toggle's own busy badge and
  // tucked-count badge were only ever computed on a full render() — #3327's
  // own no-op fix makes that rare, so without this they could freeze for
  // the whole life of a long conversation. setLive() is the ~4s live poll's
  // own targeted update path (never a full render), so proving it reaches
  // these two spans is the real regression test.
  it('a live poll (setLive) keeps the top-header toggle\'s busy badge and tucked count fresh, not only a full render (#3330)', async () => {
    const m = mountChat();
    await m.settle();
    const status = m.doc.getElementById('v6ChatToggleUnderHoodStatus');
    const count = m.doc.getElementById('v6ChatToggleUnderHoodCount');
    // The mini-DOM's innerHTML parser only extracts ids (test/_mini-dom.js's
    // own doc comment) — it never reflects a markup string's `class` onto
    // the element, so the INITIAL class/text is not asserted here; what
    // matters is that setLive's own property writes reach this span.
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'x' }], activity: 'Thinking…' } });
    assert.match(status.className, /v6-uth-status--busy/);
    assert.equal(status.textContent, 'Working');
    m.shell.setLive({ peek: null, live: { turns: [{ role: 'assistant', text: 'x' }], activity: null } });
    assert.doesNotMatch(status.className, /v6-uth-status--busy/);
    assert.equal(status.textContent, '');
    m.shell.setLive({ peek: null, live: { turns: [
      { role: 'assistant', text: 'milestone', trigger: 'switchboard' },
      { role: 'assistant', text: 'chatter', trigger: 'switchboard' }
    ], activity: null } });
    // The header's own copy must track the drawer summary's #v6ChatTuckedCount
    // exactly — same tucked-turns count, same text.
    assert.equal(count.innerHTML, m.doc.getElementById('v6ChatTuckedCount').innerHTML);
    assert.notEqual(count.innerHTML, '', 'and it is not simply empty either');
  });
});

describe('remembered settings without a usable store (#3047)', () => {
  it('a delegate change still takes effect for this page when storage is unavailable', async () => {
    const G = loadV6Shell();
    const rows = LANE_ROWS;
    const api = async (url) => ({
      '/api/projects': { projects: rows },
      '/api/sessions/TC-Lane-PM/status': { active: false },
      '/api/sessions/TC-Lane-A/status': { active: false }
    })[url] || null;
    let route = { view: 'project', projectId: 'tc-lane' };
    const views = [];
    const shell = { setTree() {}, setTelemetry() {}, setTemplates() {}, setAttestation() {}, setProjects() {},
      setDetail(d) { if (d && d.kind === 'conversation') views.push(plain(d.view)); }, getRoute: () => route };
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage: null });
    await live.handleRoute(route);
    assert.equal(views[views.length - 1].project.name, 'TC-Lane-PM');
    await live.changeDelegate('tc-lane', '10');
    assert.equal(views[views.length - 1].project.name, 'TC-Lane-A');
  });
});

describe('the page header holds the Fleet/Classic switcher without overflowing (#3046)', () => {
  const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  it('the base .dash-bar wraps, so the action pills drop a row instead of running off the right edge', () => {
    const body = CSS.match(/(^|\n)\.dash-bar\s*\{([^}]*)\}/)[2];
    assert.match(body, /flex-wrap:\s*wrap/);
  });
});

describe('Project Delegate Chat review fixes (#3047)', () => {
  function mountPair(opts) {
    const o = opts || {};
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = makeFakeWindow(o.initialHash || '#/projects/tc-lane');
    const calls = [];
    let rows = LANE_ROWS;
    const map = {
      '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 1592 },
      '/api/sessions/TC-Lane-A/status': { active: true, sessionId: 1660 },
      '/api/v6/projects/12/sessions/1592/conversation/events': { events: [] },
      '/api/v6/projects/10/sessions/1660/conversation/events': { events: [] },
      // #3360: recordUserEvent's own events-list GET always appends this
      // query string — missing it here (both of this mount's sessions)
      // used to fall through silently to seq=1 rather than fail; the
      // retry/no-silent-wrong-seq hardening below now surfaces that gap
      // as a real failure unless it is actually mapped.
      '/api/v6/projects/12/sessions/1592/conversation/events?includeDeleted=1': { events: [] },
      '/api/v6/projects/10/sessions/1660/conversation/events?includeDeleted=1': { events: [] }
    };
    const api = async (url) => { calls.push(url); if (url === '/api/projects') return { projects: rows }; return map[url] === undefined ? null : map[url]; };
    const mutateCalls = [];
    let release = null;
    const apiMutate = async (url, method, body) => {
      mutateCalls.push({ url, body: plain(body) });
      if (o.hold && url.endsWith('/command')) await new Promise((r) => { release = r; });
      return { ok: true };
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate, storage: null });
    shell = G.tcCreateV6Shell(doc, {
      root, window: win, storage: null,
      onRender: (route) => pending.push(live.handleRoute(route)),
      onSendChat: (text) => pending.push(live.sendChat(text))
    });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); };
    return { shell, root, doc, win, live, calls, mutateCalls, settle, setRows: (r) => { rows = r; }, release: () => release && release() };
  }

  it('an unsent message stays with its own chat and never follows the operator to another one', async () => {
    const m = mountPair();
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'for the PM only';
    input.dispatch('input');
    m.win.location.hash = '#/resources/10/conversation';
    await m.settle();
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-A<\/strong>/);
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*><\/textarea>/, 'the other chat starts empty');
    m.win.location.hash = '#/projects/tc-lane';
    await m.settle();
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*>for the PM only<\/textarea>/, 'the draft is still there on return');
  });

  it('a second Enter or Send while the first is still sending is queued (not dropped), and Send is disabled meanwhile (#3360)', async () => {
    const m = mountPair({ hold: true });
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'once';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    // Restated by #3082 (Ruling A757): the box stays open so Force Send can push an urgent
    // message in meanwhile; Send itself stays disabled, so a plain second send cannot happen.
    assert.doesNotMatch(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*disabled/);
    assert.match(m.root.innerHTML, /<button type="submit"[^>]*disabled/);
    assert.doesNotMatch(m.root.innerHTML, /<button type="button" id="v6ChatForceSend"[^>]*disabled/);
    input.value = 'twice';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    assert.equal(m.mutateCalls.filter((c) => c.url.endsWith('/command')).length, 1, 'still just the first send — the second queued instead');
    // #3360: release the first held /command call, then (a tick later, once
    // the auto-drained second send reaches its own apiMutate) the second.
    m.release();
    await new Promise((r) => setImmediate(r));
    m.release();
    await m.settle();
    assert.equal(m.mutateCalls.filter((c) => c.url.endsWith('/command')).length, 2, 'the queued second message auto-drained once the first settled');
    assert.match(m.root.innerHTML, /Sent to TC-Lane-PM\./);
  });

  it('a message sent while the operator left the chat is not waiting to be sent again on return', async () => {
    const m = mountPair({ hold: true });
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'sent once';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    m.win.location.hash = '#/resources/10/conversation';
    await new Promise((r) => setImmediate(r));
    m.release();
    await m.settle();
    m.win.location.hash = '#/projects/tc-lane';
    await m.settle();
    assert.equal(m.mutateCalls.filter((c) => c.url.endsWith('/command')).length, 1);
    assert.match(m.root.innerHTML, /<textarea id="v6ChatInput"[^>]*><\/textarea>/, 'the sent text does not come back');
  });

  it('a message delivered after the operator left the chat is still recorded, against its own target, and the new chat is untouched', async () => {
    const m = mountPair({ hold: true });
    await m.settle();
    const input = m.doc.getElementById('v6ChatInput');
    input.value = 'record me';
    input.dispatch('input');
    m.doc.getElementById('v6ChatForm').dispatch('submit');
    await new Promise((r) => setImmediate(r));
    m.win.location.hash = '#/resources/10/conversation';
    await new Promise((r) => setImmediate(r));
    m.release();
    await m.settle();
    const commands = m.mutateCalls.filter((c) => c.url.endsWith('/command'));
    const events = m.mutateCalls.filter((c) => c.url.endsWith('/conversation/events'));
    assert.deepEqual(commands.map((c) => c.url), ['/api/sessions/TC-Lane-PM/command']);
    assert.deepEqual(events.map((c) => [c.url, c.body.content, c.body.role]),
      [['/api/v6/projects/12/sessions/1592/conversation/events', 'record me', 'user']]);
    assert.match(m.root.innerHTML, /Talking to: <\/span><strong>TC-Lane-A<\/strong>/, 'the chat on screen is still the one the operator moved to');
    assert.doesNotMatch(m.root.innerHTML, /Sent to TC-Lane-PM/, 'no stale outcome line lands in the other chat');
  });

  it('Refresh hands the freshly read project rows to the sidebar and its engine filter', async () => {
    const m = mountPair();
    await m.settle();
    m.setRows(LANE_ROWS.concat([{ id: 30, name: 'TC-Lane-New', engine: { id: 'codex' } }]));
    await m.live.refresh();
    await m.settle();
    assert.match(m.root.innerHTML, /TC-Lane-New \(30\)/);
    assert.match(m.root.innerHTML, /<option value="codex">codex<\/option>/);
  });
});

describe('Hide Fleet / Show Fleet keep keyboard focus (#3046)', () => {
  it('focus moves to the control that undoes the action, rather than to the page', () => {
    const { doc } = mountShell({ tree: TWO_GROUP_TREE, storage: null });
    const hide = doc.getElementById('v6SidebarCollapse');
    hide.focus();
    hide.dispatch('click');
    assert.equal(doc.activeElement, doc.getElementById('v6SidebarExpand'));
    doc.getElementById('v6SidebarExpand').dispatch('click');
    assert.equal(doc.activeElement, doc.getElementById('v6SidebarCollapse'));
  });
});

describe('tcV6ExtractLiveTurns (#3052)', () => {
  const G = loadV6Shell();
  const run = (engine, known) => plain(G.tcV6ExtractLiveTurns(PANES[engine], engine, known || []));

  it('claude: keeps the replies, drops boilerplate, wakes, tool calls and their output, and the prompt box', () => {
    const out = run('claude');
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'ship the release' },
      { role: 'assistant', text: 'I\'ll check the branch first.\nThe branch is clean.\nShould I push it?' }
    ]);
    assert.equal(out.question, 'Should I push it?');
    assert.equal(out.activity, null);
  });

  it('codex: drops Ran/Thought lines and reports the running spinner as activity', () => {
    const out = run('codex');
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'run the tests' },
      { role: 'assistant', text: 'All 12 tests pass.' }
    ]);
    assert.equal(out.question, null);
    assert.match(out.activity, /Running command/);
  });

  it('antigravity: drops ○/● tool lines, the action fold and the CLI survey', () => {
    const out = run('antigravity');
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'fix the button' },
      { role: 'assistant', text: 'The button now confirms on a second click.\nDoes that match what you wanted?' }
    ]);
    assert.equal(out.question, 'Does that match what you wanted?');
  });

  it('aider: drops token, applied-edit and commit lines', () => {
    const out = run('aider');
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'add a test for the empty case' },
      { role: 'assistant', text: 'I added a regression test for the empty case.' }
    ]);
  });

  it('a prompt already recorded as a user event is not repeated', () => {
    const out = run('claude', ['ship the release']);
    // Restated by #3079 item 6: it keeps its place among the replies, once, marked recorded.
    assert.deepEqual(out.turns, [{ role: 'user', text: 'ship the release', recorded: true },
      { role: 'assistant', text: 'I\'ll check the branch first.\nThe branch is clean.\nShould I push it?' }]);
  });

  it('a question the operator has already answered is no longer pinned', () => {
    const lines = PANES.antigravity.slice(0, 8).concat(['❯ yes, ship it', 'Shipping now.']);
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'antigravity', []));
    assert.equal(out.question, null);
    assert.equal(out.turns[out.turns.length - 1].text, 'Shipping now.');
  });

  it('strips terminal colour codes and keeps any line it does not recognise', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['> hi', '\u001b[32mHello there\u001b[0m', 'An unusual line: 42%'], 'claude', []));
    assert.deepEqual(out.turns[1], { role: 'assistant', text: 'Hello there\nAn unusual line: 42%' });
  });

  it('an unknown engine uses every engine\'s markers; empty or malformed input yields nothing', () => {
    assert.deepEqual(run('antigravity').turns, plain(G.tcV6ExtractLiveTurns(PANES.antigravity, 'mystery', [])).turns);
    // Restated by #3076/#3079: the result also carries the question queue and the switchboard's traffic.
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns(null, 'claude', [])), { turns: [], question: null, questions: [], activity: null, switchboard: [] });
    assert.deepEqual(plain(G.tcV6ExtractLiveTurns([null, 7, '   '], 'claude', [])).turns, []);
  });

  it('activity is reported only while the busy marker is the latest thing on screen', () => {
    const settled = PANES.codex.slice(0, 6).concat(['• Done. Anything else?', '› ']);
    assert.equal(plain(G.tcV6ExtractLiveTurns(settled, 'codex', [])).activity, null);
    const thinking = ['> go', '✶ Thinking… (esc to interrupt)'];
    assert.match(plain(G.tcV6ExtractLiveTurns(thinking, 'claude', [])).activity, /Thinking/);
  });
});

describe('tcV6ExtractLiveTurns unwraps soft-wrapped terminal lines into flowing prose (#3167)', () => {
  const G = loadV6Shell();
  const run = (lines) => plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
  // Below WRAP_WIDTH_THRESHOLD (55, Ruling A864 -- every existing short
  // standalone line fixture in this file is <= 42 chars): the terminal could
  // not have cut these off, so each stays its own line -- the pre-#3167
  // behavior every other describe block in this file relies on.
  const long = (n) => 'x'.repeat(n);

  it('joins a line at least 55 chars with the short line that completes it, with one space', () => {
    const out = run(['> go', `${long(55)} and the rest of the sentence.`]);
    assert.equal(out.turns[1].text, `${long(55)} and the rest of the sentence.`);
  });

  it('leaves two short lines (neither near the pane width) exactly as the engine wrote them', () => {
    const out = run(['> go', 'Short first line.', 'Short second line.']);
    assert.equal(out.turns[1].text, 'Short first line.\nShort second line.');
  });

  // #3167, Ruling A864: the real-world case this threshold was tuned for -- a
  // 4-line bulleted question, each line 60-66 chars once stripped, well under
  // the old 150 threshold (which would have left it entirely unwrapped) but
  // over the new 55. The first line's leading "• " is stripped by the bullet
  // call site before appendReplyLine ever sees it, so hasBullet (passed in
  // separately) is what keeps it starting its own block rather than merging
  // into whatever reply content came before it.
  it('unwraps a real 4-line bulleted wrapped question into one flowing line (Ruling A864)', () => {
    const out = run(['> go', 'Earlier, unrelated reply.', '',
      '• Would you like me to draft a clean patch or GitHub issue to move',
      '  the Fleet Setup Wizard exclusively into its own tab/modal and make',
      '  the project header show the live conversation context in one',
      '  place?']);
    // LIVE_BULLET strips the "• " from the first line before appendReplyLine
    // ever sees it -- hasBullet (passed in separately) is what classification
    // reads instead, so the stripped text itself carries no bullet through.
    assert.equal(out.turns[1].text, 'Earlier, unrelated reply.\n'
      + 'Would you like me to draft a clean patch or GitHub issue to move the Fleet Setup Wizard exclusively into its own tab/modal and make the project header show the live conversation context in one place?');
    assert.equal(out.question, 'Would you like me to draft a clean patch or GitHub issue to move the Fleet Setup Wizard exclusively into its own tab/modal and make the project header show the live conversation context in one place?');
  });

  it('never merges across a blank-line paragraph break, even after a long line', () => {
    const out = run(['> go', long(150), '', 'A new paragraph.']);
    assert.equal(out.turns[1].text, `${long(150)}\nA new paragraph.`);
  });

  it('never merges INTO a heading or a list item, even after a long line', () => {
    const headingOut = run(['> go', long(150), '## A heading']);
    assert.equal(headingOut.turns[1].text, `${long(150)}\n## A heading`);
    const listOut = run(['> go', long(150), '1. First item']);
    assert.equal(listOut.turns[1].text, `${long(150)}\n1. First item`);
  });

  it('never merges INSIDE a fenced code block, however long its lines are', () => {
    const out = run(['> go', '```', long(150), 'const x = 1;', '```']);
    assert.equal(out.turns[1].text, `\`\`\`\n${long(150)}\nconst x = 1;\n\`\`\``);
  });

  it('a long list item\'s own wrapped continuation still folds back into that item', () => {
    const out = run(['> go', `1. ${long(150)}`, 'still part of item 1']);
    assert.equal(out.turns[1].text, `1. ${long(150)} still part of item 1`);
  });

  it('strips the collapsed background-task footer ("↓ N more") out of the reply (#3167)', () => {
    const out = run(['> go', 'Here is the summary.', '↓ 3 more']);
    assert.equal(out.turns[1].text, 'Here is the summary.');
  });

  it('a multi-line question is never truncated to its trailing fragment once unwrapped (#3167)', () => {
    const out = run(['> go', `${long(150)} should we meet at this`, 'place?']);
    assert.equal(out.turns[1].text, `${long(150)} should we meet at this place?`);
    assert.equal(out.question, `${long(150)} should we meet at this place?`);
  });

  // #3355 deliverable 4: a wrapped URL's own column-width break can land
  // right at a real sentence/path boundary, not mid-URL. The pre-fix bug:
  // gluing with no space whenever `prev` merely ENDED mid-URL, with no
  // check for what actually follows — a GitHub PR/Issue URL followed by
  // unrelated prose (or a stray `(` from adjacent markdown) got glued
  // directly onto the URL (`pull/3354(-`) instead of starting a new word.
  // #3775 PRR round 2: this is no longer GitHub-PR-specific — ANY complete-
  // looking URL with a path followed by ordinary prose (no leading /#?=&%)
  // gets a space, never a zero-space glue, even on a long line.
  it('a long URL with a path, followed by ordinary prose, gets a space -- never a zero-space glue (#3775 PRR round 2)', () => {
    const prev = 'Open https://example.com/a/very/long-path-segment-xyz-abc';
    assert.ok(prev.length >= 55);
    const out = run(['> go', prev, 'more.html for details.']);
    assert.equal(out.turns[1].text, `${prev} more.html for details.`,
      'merged into one reply line (long enough to hit WRAP_WIDTH_THRESHOLD), but with a real space — "more.html" is prose, not a continuation of this URL');
  });

  it('a complete GitHub PR URL followed by ordinary prose (no leading punctuation) now gets a space, not glued onto the URL', () => {
    const prev = 'See https://github.com/Jason-Vaughan/TangleClaw/pull/3354';
    assert.ok(prev.length >= 55);
    const out = run(['> go', prev, 'Fixed the bug.']);
    assert.equal(out.turns[1].text, `${prev} Fixed the bug.`);
  });

  it('a complete GitHub PR URL followed by a stray opening paren (the exact #3355 bug shape) gets a space', () => {
    const prev = 'See https://github.com/Jason-Vaughan/TangleClaw/pull/3354';
    assert.ok(prev.length >= 55);
    const out = run(['> go', prev, '(-fix) landed.']);
    assert.equal(out.turns[1].text, `${prev} (-fix) landed.`);
  });

  // #3775 PRR round 2: the same genuine-continuation rule, generalized to
  // ANY URL with a path, not just GitHub PR/Issue ones.
  it('a long, non-GitHub URL with a path, followed by a real path/query continuation, still glues with no space', () => {
    const prev = 'Open https://example.com/a/very/long-path-segment-xyz-abc';
    assert.ok(prev.length >= 55);
    const out = run(['> go', prev, '/more-detail for the full report']);
    assert.equal(out.turns[1].text, `${prev}/more-detail for the full report`);
  });

  it('a complete GitHub PR URL followed by a REAL path/fragment/query continuation still glues with no space', () => {
    const prev = 'See https://github.com/Jason-Vaughan/TangleClaw/pull/3354';
    assert.ok(prev.length >= 55);
    const out = run(['> go', prev, '/files for the diff.']);
    assert.equal(out.turns[1].text, `${prev}/files for the diff.`);
  });

  it('a URL-ending line that already ends in sentence punctuation always gets a space, never glued', () => {
    const prev = 'Open https://example.com/a/very/long-path-segment-xyz-abc.';
    assert.ok(prev.length >= 55);
    const out = run(['> go', prev, 'Next sentence.']);
    assert.equal(out.turns[1].text, `${prev} Next sentence.`);
  });

  // #3775/#3609: a URL ending cleanly -- a bare origin with no path, or a
  // recognized file extension -- is never merged into at all, regardless
  // of line length, since a real column wrap never lands exactly at one of
  // those boundaries.
  it('#3775: a short bare-origin URL is never merged with the unrelated prose on the next line', () => {
    const prev = 'Staging preview: https://stage.casajirafapv.com';
    assert.ok(prev.length < 55, 'well below WRAP_WIDTH_THRESHOLD -- the exact #3775 repro shape');
    const out = run(['> go', prev, 'Audit Preview unavailable.']);
    assert.equal(out.turns[1].text, `${prev}\nAudit Preview unavailable.`, 'kept as two separate lines, the URL never corrupted');
  });

  it('#3609: a long URL ending in a recognized file extension is never merged, even though the line itself is long', () => {
    const prev = 'http://cursatory.tail123678.ts.net:3426/reports/phase2-arxiv-tmlr/tmlr-arxiv-kit.html';
    assert.ok(prev.length >= 55, 'over WRAP_WIDTH_THRESHOLD -- the exact #3609 repro shape, so the length-based trigger alone would still force a merge');
    const out = run(['> go', prev, 'Exact numbers inside.']);
    assert.equal(out.turns[1].text, `${prev}\nExact numbers inside.`, 'the .html URL stays intact, never glued to "Exact"');
  });

  it('other recognized extensions (.pdf, .md) get the same treatment as .html', () => {
    const pdf = 'Report: https://example.com/q3-report.pdf';
    assert.equal(run(['> go', pdf, 'Review it soon.']).turns[1].text, `${pdf}\nReview it soon.`);
    const md = 'Notes: https://example.com/notes.md';
    assert.equal(run(['> go', md, 'See above.']).turns[1].text, `${md}\nSee above.`);
  });

  // #3775 PRR round 3: a bare origin or a recognized-extension URL is
  // "complete" only relative to PROSE following it — a genuine port or
  // query-string continuation on the VERY NEXT line is still the same URL,
  // not separate content, and must still stitch with no space.
  it('a bare origin followed by its own port/path continuation on the next line still stitches with no space', () => {
    const out = run(['> go', 'https://example.com', ':8443/path']);
    assert.equal(out.turns[1].text, 'https://example.com:8443/path');
  });

  it('an extension-ending URL followed by its own query-string continuation on the next line still stitches with no space', () => {
    const out = run(['> go', 'https://example.com/file.html', '?download=1']);
    assert.equal(out.turns[1].text, 'https://example.com/file.html?download=1');
  });

  it('the same bare-origin/extension cases still separate from ORDINARY prose (unaffected by the port/query continuation fix)', () => {
    const origin = run(['> go', 'https://example.com', 'Audit unavailable.']);
    assert.equal(origin.turns[1].text, 'https://example.com\nAudit unavailable.');
    const ext = run(['> go', 'https://example.com/file.html', 'Download it now.']);
    assert.equal(ext.turns[1].text, 'https://example.com/file.html\nDownload it now.');
  });

  // #3775 PRR round 1: a SHORT extensionless-path URL ("/dashboard", no
  // trailing delimiter) is no longer force-merged with the next line either
  // -- the dropped #3291/#3415 force-merge no longer applies just because
  // the URL is short, since the ending isn't mid-token looking.
  it('a SHORT URL with a path ending in an ordinary word character (no extension, no bare origin, no trailing delimiter) is never merged either (#3775)', () => {
    const prev = 'Open https://example.com/dashboard';
    assert.ok(prev.length < 55);
    const out = run(['> go', prev, 'more.html for details.']);
    assert.equal(out.turns[1].text, `${prev}\nmore.html for details.`, 'short, and the URL does not end in a mid-token delimiter -- kept as two separate lines');
  });

  it('a LONG URL ending the same ordinary way still MERGES by default (into one reply line) -- only the SHORT-line force-trigger narrowed, the length-based merge trigger is untouched; the GLUE-vs-space choice is covered by the test above (#3775 PRR round 2)', () => {
    const prev = 'Open https://example.com/a/very/long-path-segment-xyz-abc';
    assert.ok(prev.length >= 55);
    const out = run(['> go', prev, 'more.html for details.']);
    assert.equal(out.turns.length, 2, 'still one reply line (merged), not pushed as two separate lines the way the SHORT case above is');
    assert.equal(out.turns[1].text, `${prev} more.html for details.`);
  });

  it('a SHORT URL ending at a mid-token delimiter (/, -, _, ?, =, &, %, :) still force-merges into one line (#3291/#3415, unchanged)', () => {
    // `?` and `:` are ALSO sentence-ending punctuation to the pre-existing,
    // unrelated `gluePrev` check a few lines below this one (unaffected by
    // this car) -- they still force the merge (one line, not two), just
    // WITH a space, same as "URL-ending line that already ends in sentence
    // punctuation" already covers for `.`. Only the actual glue-or-space
    // choice differs per character; whether to merge AT ALL is this test's
    // own point, and holds for all seven.
    const spaceJoined = new Set(['?', ':']);
    for (const prev of [
      'https://example.com/path/', 'https://example.com/page-', 'https://example.com/q?',
      'https://example.com/a=', 'https://example.com/a&', 'https://example.com/100%', 'https://example.com:'
    ]) {
      assert.ok(prev.length < 55, prev);
      const out = run(['> go', prev, 'x']);
      const sep = spaceJoined.has(prev.slice(-1)) ? ' ' : '';
      assert.equal(out.turns.length, 2, prev);
      assert.equal(out.turns[1].text, `${prev}${sep}x`, prev);
    }
  });
});

describe('tcV6ExtractLiveTurns: terminal-echoed/wrapped prompts never duplicate as assistant turns (#3199)', () => {
  const G = loadV6Shell();

  it('drops a queued-prompt preview row and its send-immediately hint, never reading either as a reply', () => {
    const lines = ['❯ do the next thing', '▸ fix the other bug too', '(alt+m to send immediately)'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.deepEqual(out.turns, [{ role: 'user', text: 'do the next thing' }]);
    // #3330: "(alt+m to send immediately)" is now recognized as positive
    // evidence a turn is actively running with a queued follow-up, not
    // merely dropped chrome — reverses this test's own old expectation.
    assert.match(out.activity, /Working/);
  });

  it('still reads Antigravity/Codex\'s own "▸ Thought for …" recap as chrome (the engine-specific rule), not the new queued-prompt exclusion', () => {
    const out = plain(G.tcV6ExtractLiveTurns(['❯ go', '▸ Thought for 3s, 40 tokens', '⏺ Done.'], 'codex', []));
    assert.deepEqual(out.turns, [{ role: 'user', text: 'go' }, { role: 'assistant', text: 'Done.' }]);
  });

  // At least WRAP_WIDTH_THRESHOLD (55) chars: only a prompt this long could
  // plausibly have been cut off by the terminal's own column width — same
  // signal `appendReplyLine`'s own soft-wrap merging already uses on the
  // REPLY side (#3167). A short prompt like "go" or "do thing one" never
  // enables continuation tracking at all, so every one of THOSE existing
  // fixtures elsewhere in this file is unaffected.
  const LONG_PROMPT = 'please check the deploy script end to end before you ship it';

  it('an unrecorded prompt long enough for the terminal to have wrapped it keeps its INDENTED continuation line as part of the SAME user turn, not a fresh assistant reply', () => {
    const lines = [`❯ ${LONG_PROMPT}`, '  and also update the README while you are at it', '⏺ Checked both.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: `${LONG_PROMPT}\nand also update the README while you are at it` },
      { role: 'assistant', text: 'Checked both.' }
    ]);
  });

  // R-Gate R1 BLOCKING 1 (PRRA-RGATE-V658-W1B-PR3222-3064F473-REVISE): plain,
  // unbulleted assistant prose is ORDINARY across every engine — only a
  // bullet/glyph marks a tool call or thinking recap, never the reply
  // itself — so a long (>=55 char) prompt followed directly by one must
  // ALWAYS start its own `assistant` turn, never be merged into the user's,
  // however little evidence there is to tell the two apart by content alone.
  it('a long (90+ char) prompt followed directly by plain UNINDENTED, unbulleted assistant prose starts a real assistant turn, never swallowed into the user turn', () => {
    const longPrompt = 'please walk through the deploy checklist end to end and confirm every step before you ship it to production';
    assert.ok(longPrompt.length >= 90, `fixture must be >=90 chars, got ${longPrompt.length}`);
    const lines = [`❯ ${longPrompt}`, 'Here is the fix for that issue.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: longPrompt },
      { role: 'assistant', text: 'Here is the fix for that issue.' }
    ]);
  });

  // R-Gate R2 BLOCKING 1 (PRRA-RGATE-V658-W1B-PR3222-35762E41-REVISE):
  // Antigravity's OWN normal reply prose is itself indented by two spaces
  // (`LIVE_ENGINE_NOISE`'s own #3057 comment elsewhere in this file), so
  // its fixture uses that real shape rather than the other 3 engines'
  // plain, column-0 reply — the one case the indent signal cannot tell
  // apart from a genuine continuation, which is exactly why `engine !==
  // 'antigravity'` is required alongside `indented` in the source.
  it('the same long-prompt-then-plain-reply shape holds for every engine (claude, codex, aider plain; antigravity\'s own 2-space-indented reply)', () => {
    const longPrompt = 'please walk through the deploy checklist end to end and confirm every step before you ship it to production';
    for (const engine of ['claude', 'codex', 'aider']) {
      const lines = [`❯ ${longPrompt}`, 'Here is the fix for that issue.'];
      const out = plain(G.tcV6ExtractLiveTurns(lines, engine, []));
      assert.deepEqual(out.turns, [
        { role: 'user', text: longPrompt },
        { role: 'assistant', text: 'Here is the fix for that issue.' }
      ], engine);
    }
    const antigravityLines = [`❯ ${longPrompt}`, '  Plain unbulleted assistant reply that must not be swallowed.'];
    const antigravityOut = plain(G.tcV6ExtractLiveTurns(antigravityLines, 'antigravity', []));
    assert.deepEqual(antigravityOut.turns, [
      { role: 'user', text: longPrompt },
      { role: 'assistant', text: 'Plain unbulleted assistant reply that must not be swallowed.' }
    ]);
  });

  it('a long RECORDED prompt followed by plain UNINDENTED assistant prose also starts a real assistant turn (isOperatorEcho governs the recorded case, unaffected by this car)', () => {
    const lines = [`❯ ${LONG_PROMPT}`, 'Here is the fix for that issue.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [LONG_PROMPT]));
    assert.deepEqual(out.turns, [
      { role: 'user', text: LONG_PROMPT, recorded: true },
      { role: 'assistant', text: 'Here is the fix for that issue.' }
    ]);
  });

  it('a short prompt never enables continuation tracking at all, so its very next line always starts the reply, bulleted or not', () => {
    const lines = ['❯ do thing one', 'Done with thing one.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'do thing one' },
      { role: 'assistant', text: 'Done with thing one.' }
    ]);
  });

  it('a blank line ends a long prompt\'s continuation tracking, so a later plain reply line is not swallowed into it', () => {
    const lines = [`❯ ${LONG_PROMPT}`, '', 'Done with it.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: LONG_PROMPT },
      { role: 'assistant', text: 'Done with it.' }
    ]);
  });

  it('a stray line after a RECORDED prompt that does not match it (isOperatorEcho) is never dropped silently — it surfaces as its own assistant turn', () => {
    const lines = [`❯ ${LONG_PROMPT}`, 'overflow-x', '⏺ Done.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', [LONG_PROMPT]));
    assert.deepEqual(out.turns, [
      { role: 'user', text: LONG_PROMPT, recorded: true },
      { role: 'assistant', text: 'overflow-x\nDone.' }
    ]);
  });

  it('a genuine BULLETED assistant reply line right after a long prompt starts a real reply, never a prompt continuation', () => {
    const lines = [`❯ ${LONG_PROMPT}`, '⏺ Working on it now.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: LONG_PROMPT },
      { role: 'assistant', text: 'Working on it now.' }
    ]);
  });

  it('prose quoting the operator\'s own words INSIDE an active assistant reply (started by a bullet) is kept as reply prose, not treated as a stray prompt continuation', () => {
    const lines = [`❯ ${LONG_PROMPT}`, `⏺ You said "${LONG_PROMPT}" — here is what I found:`, 'Resolved.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.equal(out.turns.length, 2);
    assert.equal(out.turns[0].role, 'user');
    assert.match(out.turns[1].text, /Resolved/);
  });

  it('exports isOperatorEcho for direct testing', () => {
    assert.equal(typeof G.tcV6IsOperatorEcho, 'function');
    assert.equal(G.tcV6IsOperatorEcho('> quoted', new Set(), []), true);
    assert.equal(G.tcV6IsOperatorEcho('totally new text', new Set(), []), false);
  });

  // R-Gate R1 BLOCKING 2: the `recorded` flag `liveView`'s own knownUserTexts
  // feed (pendingSends, lastSentByProject.full) is what gets a live turn
  // marked with has exactly one consumer in this file — `arrangeRecorded` —
  // which is what actually prevents a recorded prompt from being drawn
  // TWICE: once as its own recorded-event bubble, once as its live-pane
  // echo. Proven directly here, since neither `liveTurnsMarkup` nor
  // `pendingMarkup` read the flag at all; this is where feeding
  // `knownUserTexts` from pendingSends/lastSent actually pays off, for the
  // exact race #3199 names — an events fetch that has not yet caught up
  // with a send `liveView`'s own in-memory state already knows about.
  it('arrangeRecorded draws a recorded prompt once, as its live turn — the SAME matching event is excluded from the recorded-events list, never duplicated', () => {
    const events = [{ seq: 1, role: 'user', content: 'please walk through the deploy checklist end to end' }];
    const unmarked = G.tcV6ArrangeRecorded(events, [{ role: 'user', text: 'please walk through the deploy checklist end to end' }], null);
    assert.deepEqual(unmarked.head, events, 'without the flag, the event still renders on its own — the duplicate this mechanism exists to prevent');
    const marked = G.tcV6ArrangeRecorded(events, [{ role: 'user', text: 'please walk through the deploy checklist end to end', recorded: true }], null);
    assert.deepEqual(marked.head, [], 'with the flag, the matching event is excluded — drawn once, via the live turn');
    assert.equal(typeof G.tcV6ArrangeRecorded, 'function');
  });
});

describe('tcV6ExtractLiveTurns: an engine-coalesced second queued prompt under one echo starts its OWN user turn (#3355)', () => {
  const G = loadV6Shell();

  it('a short, fully-recorded second message indented under the first prompt\'s echo gets its own user turn, in order, before the reply', () => {
    const lines = ['> wait', '  just confirmed it. tilt is showing tc sprints.', '⏺ Noted.'];
    const known = ['wait', 'just confirmed it. tilt is showing tc sprints.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', known));
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'wait', recorded: true },
      { role: 'user', text: 'just confirmed it. tilt is showing tc sprints.', recorded: true },
      { role: 'assistant', text: 'Noted.' }
    ]);
  });

  it('does not duplicate the second message\'s turn if the SAME coalesced line repeats (still echoing) before the reply starts', () => {
    const lines = ['> wait', '  just confirmed it. tilt is showing tc sprints.', '  just confirmed it. tilt is showing tc sprints.', '⏺ Noted.'];
    const known = ['wait', 'just confirmed it. tilt is showing tc sprints.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', known));
    assert.deepEqual(out.turns, [
      { role: 'user', text: 'wait', recorded: true },
      { role: 'user', text: 'just confirmed it. tilt is showing tc sprints.', recorded: true },
      { role: 'assistant', text: 'Noted.' }
    ]);
  });

  it('an indented line that is genuinely the SAME recorded message\'s own continuation (not a different coalesced message) is still swallowed as before, unaffected by this fix', () => {
    const longPrompt = 'please check the deploy script end to end before you ship it';
    const lines = [`❯ ${longPrompt}`, '  and also update the README while you are at it', '⏺ Checked both.'];
    const out = plain(G.tcV6ExtractLiveTurns(lines, 'claude', []));
    assert.deepEqual(out.turns, [
      { role: 'user', text: `${longPrompt}\nand also update the README while you are at it` },
      { role: 'assistant', text: 'Checked both.' }
    ]);
  });
});
