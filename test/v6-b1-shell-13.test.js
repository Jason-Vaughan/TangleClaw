'use strict';
/*
 * v6.8.24 look-ahead car (#4031): a message you just sent disappears from the
 * chat until the chat reloads. `deliverChat` in `public/v6-shell.js` settles
 * the optimistic "Sending…" bubble as soon as the event is recorded (#3405),
 * and until this car only the conversation reload that follows brought the
 * recorded copy on screen — so for the length of that reload (7.1s measured
 * on a busy Mac) the message was gone unless a pane peek had echoed it. The
 * fix hands the recorded copy to the chat's own list (the controller's view
 * and the shell's on-screen detail, `setRecorded`) before the bubble settles.
 *
 * The harness below is `test/v6-b1-shell-02.test.js`'s own `mountLive` (a
 * real shell wired as `public/ui.js` wires it, over the repo's mini-DOM),
 * carried here because that file sits at the test-size cap.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow } = require('./helpers/v6-shell');

describe('a message just sent stays on screen between settling and the reload (#4031)', () => {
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

  // #4031: once #3405 settled the bubble BEFORE the reload, the recorded
  // copy (which only the reload used to bring on screen) left a gap: the
  // message vanished until `loadConversation` finished its own requests —
  // 7.1s measured on a busy Mac. The recorded copy must join the chat's
  // own list as the send settles, proven with the reload's status read
  // held unresolved exactly as the #3405 case above holds it.
    /** The #3405 fixture: the first status read answers, the reload's stays held until released. */
    function heldReload(extra) {
      let statusCalls = 0;
      let releaseReloadStatus;
      const reloadStatus = new Promise((resolve) => { releaseReloadStatus = resolve; });
      // The server's own list, which the record write below appends to —
      // so the reload, once released, reads the message back as the server
      // would, and the test can tell the local copy from the fetched one.
      const stored = [{ seq: 1, role: 'user', content: 'ship it' }, { seq: 2, role: 'assistant', content: 'Shipping.' }];
      const map = baseMap(Object.assign({
        '/api/v6/projects/11/sessions/501/conversation/events': () => ({ events: stored.slice() }),
        '/api/v6/projects/11/sessions/501/conversation/events?includeDeleted=1': () => ({ events: stored.slice() }),
        '/api/sessions/TC-Lane-B/status': () => {
          statusCalls += 1;
          return statusCalls === 1 ? { active: true, sessionId: 501 } : reloadStatus.then(() => ({ active: true, sessionId: 501 }));
        }
      }, extra || {}));
      return { map, stored, status: () => statusCalls, release: () => releaseReloadStatus() };
    }

    it('draws the recorded copy after the live turns the moment the bubble settles, before the reload resolves', async () => {
      const held = heldReload();
      const { win, root, doc, shell, live, mutateCalls, settle, pending } = mountLive(held.map, {
        mutate: (url) => {
          if (/\/command$/.test(url)) return true;
          if (/\/conversation\/events$/.test(url)) { held.stored.push({ seq: 3, role: 'user', content: 'hello there' }); return true; }
          return null;
        }
      });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      assert.equal(held.status(), 1);
      const sendDone = live.sendChat('hello there');
      pending.push(sendDone);
      try {
        for (let i = 0; i < 10 && held.status() < 2; i++) await new Promise((r) => setImmediate(r));
        assert.equal(held.status(), 2, 'the post-send reload must already have been FIRED');
        assert.deepEqual(plain(shell.getPendingSends()), [], 'the optimistic bubble is already cleared (#3405)');
        // The targeted repaints land on the three lists by id (the mini-DOM
        // registers a stub per id, as the thumbnail cases below read them):
        // the pending list is empty, and the recorded copy is in the TAIL —
        // after the live turns, where the pending bubble just was — as a
        // recorded user bubble, not a pending one.
        const head = doc.getElementById('v6ChatRecorded').innerHTML;
        const tail = doc.getElementById('v6ChatRecordedTail').innerHTML;
        const pend = doc.getElementById('v6ChatPending').innerHTML;
        assert.equal(pend, '', 'no pending bubble remains');
        assert.match(tail, /^\s*<li class="v6-conversation-event is-user">[\s\S]*hello there[\s\S]*<\/li>\s*$/, tail);
        assert.doesNotMatch(tail, /is-pending|Sending…/);
        assert.doesNotMatch(head, /hello there/, 'the earlier recorded events keep their place, ahead of it');
        // The copy carries the sequence number the write used, after the two already recorded.
        const posted = mutateCalls.find((c) => /\/conversation\/events$/.test(c.url));
        assert.equal(posted && posted.body && posted.body.seq, 3);
      } finally {
        held.release();
      }
      await sendDone;
      await settle();
      while (pending.length) await pending.shift();
      // After the reload the server's own list stands: the message is drawn exactly once, still after the earlier events.
      assert.equal((root.innerHTML.match(/hello there/g) || []).length, 1, root.innerHTML);
      assert.match(root.innerHTML, /ship it[\s\S]*Shipping\.[\s\S]*hello there/);
      assert.doesNotMatch(root.innerHTML, /Sending…/);
    });

    it('a send whose chat the operator has left for another project\'s changes nothing on the screen that replaced it', async () => {
      let releaseWrite;
      const writeHeld = new Promise((resolve) => { releaseWrite = resolve; });
      const map = baseMap({
        '/api/v6/projects/11/sessions/501/conversation/events': { events: [{ seq: 1, role: 'user', content: 'ship it' }] },
        '/api/v6/projects/11/sessions/501/conversation/events?includeDeleted=1': { events: [{ seq: 1, role: 'user', content: 'ship it' }] }
      });
      const { win, root, doc, live, settle, pending } = mountLive(map, {
        mutate: (url) => (/\/command$/.test(url) ? true : (/\/conversation\/events$/.test(url) ? writeHeld.then(() => true) : null))
      });
      win.location.hash = '#/resources/11/conversation';
      await settle();
      // Not queued into `pending`: `settle()` below must not wait on the
      // send while its record write is deliberately still held.
      const sendDone = live.sendChat('left behind');
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      // The operator moves to ANOTHER project's chat (the fleet route would
      // not do: it shows its delegate lane's own conversation, this same
      // chat) while the record write is still in flight.
      win.location.hash = '#/resources/10/conversation';
      await settle();
      assert.match(root.innerHTML, /TC-Lane-A/);
      assert.doesNotMatch(root.innerHTML, /ship it/, 'TC-Lane-B\'s conversation is off screen');
      releaseWrite();
      await sendDone;
      await settle();
      while (pending.length) await pending.shift();
      assert.doesNotMatch(root.innerHTML, /left behind|ship it/, root.innerHTML);
      const staleTail = doc.getElementById('v6ChatRecordedTail');
      assert.doesNotMatch(String((staleTail && staleTail.innerHTML) || ''), /left behind/, 'nothing was painted into the chat the operator left');
    });
});
