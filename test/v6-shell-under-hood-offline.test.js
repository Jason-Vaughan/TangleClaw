'use strict';

/*
 * #3792 (v6.8.18 Wave 1 Car W1-A), live MagicDNS QA follow-up to #3760:
 * clicking "Under the Hood" on an offline/inactive session produced zero
 * visible change (no `#v6ChatUnderHood` existed at all while offline --
 * #3203's own "none of them mean anything with no session" early return)
 * and the console carried a 404 for `GET .../peek`, fired blind at load
 * time by `loadConversation` for every project regardless of known state.
 *
 * Fix, both in `public/v6-shell.js`: (1) `offlineUnderHoodMarkup` gives the
 * header's existing toggle a real `#v6ChatUnderHood` to open onto an honest
 * empty-state line while offline; (2) `loadConversation` skips the blind
 * peek/medusa/decisions pre-fetch when the project's OWN already-known
 * `session.active === false` (never `null`, which stays genuinely unknown
 * per #3405's existing caution) says there is nothing there to read.
 *
 * Harness: the real module via `vm.runInContext`, DOM via
 * `test/_mini-dom.js` -- same pattern as `test/v6-shell-decisions.test.js`.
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

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

/**
 * A shell wired to a live controller for one project, `sessionActive`
 * driving both the sidebar's already-known `session.active` and the
 * `/status` route's own answer (kept consistent, as a real navigation
 * would have them, except where a test deliberately diverges them).
 * @param {boolean|null} sessionActive
 * @param {object} [opts]
 * @returns {object}
 */
function mountChat(sessionActive, opts) {
  const o = opts || {};
  const G = loadV6Shell();
  if (o.notice) {
    G.tcWakeNoticeAfter = () => null;
    G.tcPaintWakeBlock = (_doc, _host, block, resolve) => o.notice(block, resolve);
  }
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = { location: { hash: '#/projects/12' }, addEventListener() {}, removeEventListener() {} };
  const calls = [];
  const statusActive = 'statusActive' in o ? o.statusActive : sessionActive === true;
  const map = Object.assign({
    '/api/projects': { projects: [{ id: 12, name: 'TA-B1', engine: { id: 'claude' }, session: { active: sessionActive } }] },
    '/api/sessions/TA-B1/status': statusActive ? { active: true, sessionId: 900, idle: false } : { active: false, sessionId: null },
    '/api/v6/projects/12/sessions/900/conversation/events': { events: [] },
    '/api/v6/projects/12/sessions/900/attestations': { attestations: [] },
    '/api/sessions/TA-B1/peek?lines=2000&composer=1': { lines: [] },
    '/api/sessions/TA-B1/medusa/status': { enabled: false },
    '/api/sessions/TA-B1/decisions': { requests: [] }
  }, o.map || {});
  const api = async (url) => {
    calls.push(url);
    const v = map[url];
    const out = typeof v === 'function' ? v(url) : (v === undefined ? null : v);
    api.lastError = out ? null : 'not found';
    return out;
  };
  api.lastError = null;
  let shell = null;
  const pending = [];
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate: async () => ({ ok: true }),
    setInterval: () => 1, clearInterval: () => {}
  });
  shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
  pending.push(live.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); await flush(); };
  return { G, shell, root, doc, live, calls, settle };
}

describe('Under the Hood on an offline session (#3792, live runtime path)', () => {
  it('the toggle has a real #v6ChatUnderHood to open while offline, hidden until clicked', async () => {
    const m = await (async () => { const x = mountChat(false); await x.settle(); return x; })();
    assert.match(m.root.innerHTML, /id="v6ChatUnderHood" class="v6-chat-under-hood is-offline" hidden/);
    assert.match(m.root.innerHTML, /This session is not running, so there is nothing to show here yet\./);
  });

  it('clicking the header toggle actually opens it — a real click, not just a markup assertion', async () => {
    const m = mountChat(false);
    await m.settle();
    const btn = m.doc.getElementById('v6ChatToggleUnderHood');
    assert.ok(btn, 'the header toggle exists even while offline');
    btn.dispatch('click');
    assert.match(m.root.innerHTML, /id="v6ChatUnderHood" class="v6-chat-under-hood is-offline" open/);
    assert.doesNotMatch(m.root.innerHTML, /id="v6ChatUnderHood"[^>]* hidden/);
  });

  it('a known-offline session (session.active === false) never fires the peek/medusa/decisions pre-fetch', async () => {
    const m = mountChat(false);
    await m.settle();
    assert.ok(!m.calls.includes('/api/sessions/TA-B1/peek?lines=2000&composer=1'), 'no 404-bound peek call');
    assert.ok(!m.calls.includes('/api/sessions/TA-B1/medusa/status'));
    assert.ok(!m.calls.includes('/api/sessions/TA-B1/decisions'));
    // The route still confirms through /status, same as a live session would.
    assert.ok(m.calls.includes('/api/sessions/TA-B1/status'));
  });

  it('an UNKNOWN session (session.active === null, #3405\'s transient-probe case) still fires blind, same as before #3792', async () => {
    const m = mountChat(null, { statusActive: false });
    await m.settle();
    assert.ok(m.calls.includes('/api/sessions/TA-B1/peek?lines=2000&composer=1'), 'still fired — null is not evidence of offline');
    assert.ok(m.calls.includes('/api/sessions/TA-B1/medusa/status'));
    assert.ok(m.calls.includes('/api/sessions/TA-B1/decisions'));
  });

  it('a live session (session.active === true) still fires blind and renders normally — the #3206 R3 optimization is untouched', async () => {
    const m = mountChat(true);
    await m.settle();
    assert.ok(m.calls.includes('/api/sessions/TA-B1/peek?lines=2000&composer=1'));
    assert.doesNotMatch(m.root.innerHTML, /is offline/);
    assert.doesNotMatch(m.root.innerHTML, /v6-chat-under-hood-offline-empty/);
  });

  it('a NEVER-LAUNCHED or killed project (session: null entirely, not {active: false}) is ALSO known-offline — never fires the peek/medusa/decisions pre-fetch (#3808)', async () => {
    // lib/projects.js#enrichProject leaves `session` literally `null`
    // (never an object at all) once there is no active-session row to
    // read — confirmed directly against the server source, not assumed —
    // the single most common offline shape (never started, or killed).
    // The pre-#3808 `Boolean(project.session && ...)` guard required
    // `project.session` to be truthy first, so this exact shape fell
    // through and fired peek/medusa/decisions blind, 404ing on peek —
    // live-reproduced on cursatory.tail123678.ts.net against a killed
    // project ("SGM-Lane-B"), not a hypothetical.
    const m = mountChat(false, { map: {
      '/api/projects': { projects: [{ id: 12, name: 'TA-B1', engine: { id: 'claude' }, session: null }] }
    } });
    await m.settle();
    assert.ok(!m.calls.includes('/api/sessions/TA-B1/peek?lines=2000&composer=1'), 'no 404-bound peek call');
    assert.ok(!m.calls.includes('/api/sessions/TA-B1/medusa/status'));
    assert.ok(!m.calls.includes('/api/sessions/TA-B1/decisions'));
    assert.ok(m.calls.includes('/api/sessions/TA-B1/status'), 'the route still confirms through /status, same as every other offline shape');
  });

  it('a stale sidebar false that status itself then contradicts (session just started) still renders the LIVE view: /status wins', async () => {
    // Pathological but real: the sidebar's last-known row said offline,
    // the session started in the time it took to navigate here. The
    // optimization skips the pre-fetch on the stale hint, but /status is
    // always awaited regardless, and its answer is what actually decides
    // the branch -- so this never strands the operator on an offline view
    // of a session that is, in fact, live (just missing one peek/medusa
    // round trip on this one load, self-healing on the next 3s poll).
    const m = mountChat(false, { statusActive: true });
    await m.settle();
    assert.doesNotMatch(m.root.innerHTML, /is offline/);
    assert.ok(!m.calls.includes('/api/sessions/TA-B1/peek?lines=2000&composer=1'), 'skipped on the stale hint, as designed');
  });
});

describe('wake warning in a conversation (#4457)', () => {
  it('passes a live warning to the shared notice without opening or attaching a terminal', async () => {
    const block = { reason: 'input', since: '2026-12-30T04:00:00Z', observedAt: '2026-12-30T04:02:00Z' };
    const notices = [];
    const m = mountChat(true, {
      map: {
        '/api/sessions/TA-B1/status': { active: true, sessionId: 900, wakeBlock: block },
        '/api/sessions/TA-B1/medusa/status': { enabled: true, state: 'listening', unread: 2 }
      },
      notice: (value, resolve) => { if (value) notices.push({ value, resolve }); }
    });
    await m.settle();
    assert.ok(notices.length > 0);
    for (const notice of notices) {
      assert.equal(notice.value.reason, 'input');
      assert.equal(notice.resolve(), null);
    }
    assert.equal(m.doc.getElementById('v6ChatHoodTerminal'), null);
    assert.ok(!m.calls.some((url) => /ensure|input|terminal|command|acknowledge/.test(url)));
  });
});

describe('Inspect CLI on a live Modern attachment (#4457, #4448)', () => {
  function fixture() {
    const g = require('./_api-helper-globals')();
    const { doc, ids } = makeDocument(['alert']);
    const host = ids.alert;
    host.isConnected = true;
    doc.visibilityState = 'visible';
    doc.documentElement = doc.body;
    doc.body.setAttribute('data-tc-raw-allowed', 'yes');
    g.URL = URL;
    g.location = { origin: 'https://local.test' };
    g.localStorage = { getItem: () => '0' };
    const calls = [];
    const rawView = 'a'.repeat(32);
    const url = g.location.origin + '/raw-terminal/' + rawView + '/';
    const frame = Object.assign(doc.createElement('iframe'), {
      src: url, isConnected: true, contentDocument: { readyState: 'complete' },
      contentWindow: { location: { href: url }, term: { options: {} } },
      scrollIntoView() { calls.push('scroll'); }, focus() { calls.push('focus'); }
    });
    frame.setAttribute('data-raw-mode', 'view');
    const target = { frame, rawView, arg: 'example', binding: {}, mode: 'view', reveal: () => calls.push('reveal') };
    const block = { reason: 'input', since: new Date(Date.now() - 90000).toISOString(), observedAt: new Date().toISOString() };
    const paint = () => g.tcPaintWakeBlock(doc, host, block, () => target);
    return { doc, host, target, frame, calls, paint };
  }

  it('only scrolls and keeps the view label out of text and the notice key', () => {
    const m = fixture();
    m.paint();
    const button = m.host.childNodes[0];
    m.paint();
    assert.equal(m.host.childNodes[0], button);
    assert.ok(!(m.host.textContent + button.textContent + m.host._wakeNotice.key).includes(m.target.rawView));
    button.dispatch('click');
    assert.deepEqual(m.calls, ['scroll']);
  });

  for (const [reason, change] of Object.entries({
    mask: m => m.doc.body.setAttribute('data-tc-raw-allowed', 'no'),
    hidden: m => { m.frame.hidden = true; },
    mode: m => { m.target.mode = 'input'; },
    label: m => { m.target.rawView = 'c'.repeat(32); },
    query: m => { m.frame.contentWindow.location.href += '?extra'; },
    switched: m => { m.target.binding = {}; },
    expired: m => { m.frame.isConnected = false; }
  })) {
    it('withdraws Inspect when evidence changes before click — ' + reason, () => {
      const m = fixture();
      m.paint();
      const button = m.host.childNodes[0];
      change(m);
      button.dispatch('click');
      assert.deepEqual(m.calls, []);
      assert.ok(!m.host._wakeNotice?.frame);
    });
  }
});
