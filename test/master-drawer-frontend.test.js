'use strict';

/*
 * Frontend structural tests for chunk G slice 3 (#331) — the in-session
 * Project Master drawer. Same contract as the landing pane (slice 2,
 * test/master-pane-frontend.test.js): the chat surface IS the terminal — a
 * ttyd iframe onto the reserved tmux session `tangleclaw-master`, attached
 * ONLY after POST /api/master/ensure succeeds (ttyd attaches to existing
 * sessions only). The drawer is the "reach it without leaving a session"
 * surface (design decision D7).
 *
 * session.js drives a real iframe/DOM at runtime with no headless harness in
 * this repo, so these are source-level structural assertions — the same
 * pattern as test/master-pane-frontend.test.js.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('Project Master drawer — session page (chunk G slice 3, #331)', () => {
  let html;
  let js;
  let css;
  /** The session.js Project Master Drawer section, isolated so assertions
   *  about what the drawer code must NOT do (e.g. polling) don't trip on
   *  unrelated code. */
  let drawerSection;

  before(() => {
    const pub = path.join(__dirname, '..', 'public');
    html = fs.readFileSync(path.join(pub, 'session.html'), 'utf8');
    js = fs.readFileSync(path.join(pub, 'session.js'), 'utf8');
    css = fs.readFileSync(path.join(pub, 'session.css'), 'utf8');

    const start = js.indexOf('── Project Master Drawer');
    const end = js.indexOf('── Terminal Setup ──');
    assert.ok(start > -1 && end > start, 'session.js has a Project Master Drawer section before Terminal Setup');
    drawerSection = js.slice(start, end);
  });

  describe('markup', () => {
    it('the banner has a Master button wired to the drawer', () => {
      assert.match(html, /id="masterBtn"[^>]*aria-expanded="false"/s);
      assert.match(html, /id="masterBtn"[^>]*aria-controls="masterDrawer"/s);
    });

    it('the drawer carries a status row, retry button, and the iframe', () => {
      assert.match(html, /<aside class="master-drawer" id="masterDrawer" role="dialog"/);
      assert.match(html, /id="masterBackdrop"/);
      // The status row's contents moved into the shared control bar (#768
      // chunk 2), so the PAGE now carries only the mount root and the COMPONENT
      // carries the ids. Asserting both keeps the original guarantee — those
      // controls exist on this page — while proving they come from one
      // implementation rather than a copy that can drift from the dashboard's.
      assert.match(html, /id="masterDrawerBar"/);
      const bar = require('./_api-helper-globals')().tcMasterControlBarMarkup('masterDrawer', {});
      assert.match(bar, /id="masterDrawerDot"/);
      assert.match(bar, /id="masterDrawerStatusText"/);
      assert.match(bar, /id="masterDrawerRetryBtn"/);
      assert.match(html, /id="masterDrawerFrame"/);
    });

    it('the iframe ships WITHOUT a src — attach happens only after ensure', () => {
      const iframeTag = html.match(/<iframe id="masterDrawerFrame"[^>]*>/);
      assert.ok(iframeTag, 'drawer iframe exists');
      assert.ok(!/\ssrc=/.test(iframeTag[0]), 'iframe must not have a static src attribute');
    });
  });

  describe('ensure-then-attach flow', () => {
    /**
     * Lift setMasterDrawerStatus/openMasterDrawer/closeMasterDrawer/
     * ensureMasterDrawerAttached/attachMasterDrawerFrame together (they call
     * each other by bare identifier) and run them for real against a mini-dom
     * + fake api/masterBar/sessionState/window.
     * @param {{apiResult?: object|null, apiLastError?: string, apiLastErrorCode?: string}} [opts]
     */
    function harness({ apiResult = { created: true, engine: null }, apiLastError, apiLastErrorCode } = {}) {
      const { doc, ids } = makeDocument(['masterBackdrop', 'masterDrawer', 'masterBtn', 'masterDrawerFrame']);
      const barCalls = [];
      const wireCalls = [];
      const sessionState = { masterOpen: false, masterEnsuring: false, config: { theme: 'dark' } };
      const apiCalls = [];
      const api = (...args) => { apiCalls.push(args); return Promise.resolve(apiResult); };
      api.lastError = apiLastError;
      api.lastErrorCode = apiLastErrorCode;
      const masterBar = {
        setStatus(...a) { barCalls.push(['setStatus', ...a]); },
        loadModel(...a) { barCalls.push(['loadModel', ...a]); },
        loadAccess(...a) { barCalls.push(['loadAccess', ...a]); }
      };
      const win = {
        tcWireTerminalFrame: (...a) => { wireCalls.push(a); },
        tcAdminRaw(id, opts) {
          assert.equal(opts.target().seat, 'master');
          return ids[id]._adminRaw = { view: () => { ids[id].viewRequested = true; }, stop() {} };
        }
      };
      const sandbox = { document: doc, sessionState, api, masterBar, window: win };
      const names = Object.keys(sandbox);
      const src = ['function setMasterDrawerStatus(', 'function openMasterDrawer(', 'function closeMasterDrawer(',
        'async function ensureMasterDrawerAttached(', 'function attachMasterDrawerFrame(']
        .map((d) => liftDeclaration(js, d)).join('\n');
      const fns = new Function(...names, `${src}\nreturn { openMasterDrawer, closeMasterDrawer, ensureMasterDrawerAttached, attachMasterDrawerFrame };`)(...names.map((k) => sandbox[k]));
      return { fns, ids, sessionState, apiCalls, barCalls, wireCalls };
    }

    it('opening the drawer shows the panel and runs the ensure flow', async () => {
      const { fns, ids, apiCalls, barCalls } = harness();
      const run = fns.openMasterDrawer();
      assert.equal(ids.masterBackdrop.classList.contains('open'), true);
      assert.equal(ids.masterDrawer.classList.contains('open'), true);
      assert.equal(ids.masterBtn.getAttribute('aria-expanded'), 'true');
      assert.deepEqual(barCalls[0], ['setStatus', 'pending', 'Starting the Admin-PM session…', undefined]);
      await run;
      assert.equal(apiCalls.length, 1);
      assert.deepEqual(apiCalls[0], ['/api/master/ensure', { method: 'POST' }]);
    });

    it('attaches the iframe only once ensure succeeds', async () => {
      const { fns, ids, wireCalls } = harness({ apiResult: { created: true, engine: { name: 'claude' } } });
      await fns.ensureMasterDrawerAttached();
      assert.equal(wireCalls.length, 1, 'a successful ensure must wire the terminal frame');
      assert.equal(ids.masterDrawerFrame.src, undefined);
      assert.equal(ids.masterDrawerFrame.viewRequested, true);
    });

    it('invalidates a successful but late ensure on close (#4482)', async () => {
      const { fns, ids, wireCalls } = harness();
      fns.openMasterDrawer();
      fns.closeMasterDrawer();
      await Promise.resolve();
      assert.equal(ids.masterDrawer.inert, true);
      assert.equal(wireCalls.length, 0);
    });

    it('does not attach when ensure fails, and reports the server message with a retry affordance', async () => {
      const { fns, ids, wireCalls, barCalls } = harness({ apiResult: null, apiLastError: 'tmux refused' });
      await fns.ensureMasterDrawerAttached();
      assert.equal(wireCalls.length, 0, 'a failed ensure must never attach');
      assert.equal(ids.masterDrawerFrame.src, undefined, 'no src set on failure');
      assert.deepEqual(barCalls[barCalls.length - 1], ['setStatus', 'down', 'tmux refused', true]);
    });

    it('renders an unestablished liveness as unknown, not down (same code the dashboard branches on)', async () => {
      const { fns, barCalls } = harness({ apiResult: null, apiLastErrorCode: 'MASTER_LIVENESS_UNKNOWN', apiLastError: 'no answer' });
      await fns.ensureMasterDrawerAttached();
      assert.deepEqual(barCalls[barCalls.length - 1], ['setStatus', '', 'no answer', true]);

      // The cross-surface invariant, and the reason the code is also checked
      // here: the dashboard pill and the session badge drifted into different
      // answers about the same release (#931). ui.js's own ensure path is a
      // separate function in a separate file answering the same question, so
      // only a guard that reads BOTH sources catches one moving without the
      // other — it is not something this file's lifted session.js function
      // alone could ever prove.
      const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
      assert.match(uiSrc, /api\.lastErrorCode === 'MASTER_LIVENESS_UNKNOWN'/,
        'ui.js must branch on the same code, not the wording of the message');
    });

    it('the iframe attaches once per page load — a second attach call does not re-wire', async () => {
      const { fns, wireCalls } = harness();
      await fns.ensureMasterDrawerAttached();
      assert.equal(wireCalls.length, 1);
      fns.attachMasterDrawerFrame();
      assert.equal(wireCalls.length, 1, 'already-attached guard must skip a second wire');
    });

    it('re-ensure is re-entrant-guarded — a second call while one is in flight makes no second request', async () => {
      const { fns, apiCalls } = harness();
      const first = fns.ensureMasterDrawerAttached();
      const second = fns.ensureMasterDrawerAttached();
      await Promise.all([first, second]);
      assert.equal(apiCalls.length, 1, 'the in-flight guard must suppress the concurrent call');
    });

    it('closing only hides the surface — the master session persists, no API call', () => {
      const { fns, ids, apiCalls } = harness();
      fns.closeMasterDrawer();
      assert.equal(ids.masterBackdrop.classList.contains('open'), false);
      assert.equal(ids.masterDrawer.classList.contains('open'), false);
      assert.equal(ids.masterBtn.getAttribute('aria-expanded'), 'false');
      assert.deepEqual(apiCalls, [], 'close must not call the API (no kill, no re-ensure)');
    });
  });

  describe('terminal parity (shared pipeline)', () => {
    it('delegates frame wiring to the shared pipeline (theme + #431 + #443 + #445)', async () => {
      const { doc, ids } = makeDocument(['masterDrawerFrame']);
      const wireCalls = [];
      const sessionState = { config: { theme: 'light' } };
      const win = { tcWireTerminalFrame: (...a) => wireCalls.push(a) };
      new Function('document', 'window', 'sessionState',
        `${liftDeclaration(js, 'function attachMasterDrawerFrame(')}\nattachMasterDrawerFrame();`
      )(doc, win, sessionState);
      assert.equal(wireCalls.length, 1);
      const [w, frame, getTheme] = wireCalls[0];
      assert.equal(w, win);
      assert.equal(frame, ids.masterDrawerFrame);

      // Lazy theme getter: config loaded AFTER attach must still win (#431/#443/#445
      // all read theme through this same closure at wire time, not attach time).
      assert.equal(getTheme(), 'light');
      sessionState.config.theme = 'high-contrast';
      assert.equal(getTheme(), 'high-contrast', 'the theme getter must re-read config live, not a captured snapshot');
      sessionState.config = null;
      assert.equal(getTheme(), 'dark', 'missing config falls back to dark');
    });

    it('live theme switches repaint the drawer terminal too', () => {
      const applyCalls = [];
      const term = {};
      const frame = { contentWindow: { term } };
      const doc = { getElementById: (id) => (id === 'masterDrawerFrame' ? frame : null) };
      const win = { tcApplyTerminalTheme: (...a) => applyCalls.push(a) };
      new Function('document', 'window',
        `${liftDeclaration(js, 'function applyTerminalTheme(')}\napplyTerminalTheme('light');`
      )(doc, win);
      assert.deepEqual(applyCalls, [[term, 'light']]);
    });
  });

  describe('bindings + discipline', () => {
    it('open/close/retry wiring is bound', () => {
      assert.match(js, /\$\('masterBtn'\)\.addEventListener\('click', openMasterDrawer\)/);
      assert.match(js, /\$\('masterCloseBtn'\)\.addEventListener\('click', closeMasterDrawer\)/);
      assert.match(js, /\$\('masterBackdrop'\)\.addEventListener\('click', closeMasterDrawer\)/);
      // Retry is the bar's now; the page supplies the handler rather than
      // binding the button itself.
      assert.match(js, /onRetry: ensureMasterDrawerAttached/);
    });

    it('no timer-driven polling in the drawer section (no-UI-timers rule)', () => {
      assert.ok(!/setInterval/.test(drawerSection), 'status repaints on open/ensure only');
    });
  });

  describe('styling + service worker', () => {
    it('the drawer uses the bottom-sheet pattern and the dot has all three states', () => {
      assert.match(css, /\.master-drawer\.open \{/);
      assert.match(css, /\.master-drawer-frame \{/);
      assert.match(css, /\.master-dot\.live \{/);
      assert.match(css, /\.master-dot\.pending \{/);
      assert.match(css, /\.master-dot\.down \{/);
    });
  });
});

describe('Admin attachment retirement (#4482)', () => {
  for (const id of ['masterFrame', 'advisorFrame', 'masterDrawerFrame', 'advisorDrawerFrame']) {
    it(id + ' cancels a late mint without installing a ticket or moving focus', async () => {
      const win = require('./_api-helper-globals')();
      const requests = [];
      let complete;
      let blurred = 0;
      const action = new EventTarget();
      const root = Object.assign(new EventTarget(), {
        classList: { contains: () => false }, getAttribute: () => 'yes'
      });
      const bar = { querySelector: selector => selector === 'button' ? action : {} };
      let frame = {
        isConnected: true, closest: () => null, classList: { add() {} }, removeAttribute() {},
        blur() { blurred++; }, contentDocument: { activeElement: { blur() { blurred++; } } },
        cloneNode() { return { ...this }; }, replaceWith(next) { frame = next; }
      };
      Object.assign(win, {
        AbortController, MutationObserver: class { observe() {} }, addEventListener() {},
        localStorage: { getItem: () => '0' },
        document: { documentElement: root, visibilityState: 'visible', addEventListener() {},
          getElementById(key) { return key === id ? frame : key === id + 'Controls' ? bar : null; } },
        tcFetch(url, opts) {
          assert.equal(url, '/api/admin-fleet/raw-terminal');
          requests.push(JSON.parse(opts.body));
          if (requests.length > 1) return Promise.resolve({});
          return new Promise(resolve => { complete = resolve; });
        }
      });
      const seat = id.startsWith('master') ? 'master' : 'advisor';
      const raw = win.tcAdminRaw(id, { target: () => ({ seat }), current: () => true });
      const pending = raw.view();
      assert.deepEqual(requests, [{ seat, mode: 'view' }]);
      const before = blurred;
      root.dispatchEvent(new Event('tc:raw-stop'));
      assert.equal(blurred, before + 2);
      const view = 'd'.repeat(32);
      complete({ ok: true, json: async () => ({ seat, view, mode: 'view', ticket: 'a'.repeat(64) }) });
      assert.equal(await pending, null);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(requests[1], { cancel: view });
      assert.equal(frame.inert, true);
      assert.equal(frame.tabIndex, -1);
      assert.equal(frame.takeRawTicket, null);
      assert.equal(raw.inspect(), null);
      assert.ok(!frame.src);
    });
  }

  it('blocks both send paths during project and sibling reads, on lookup failure and on replacement (#4482)', async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
    for (const name of ['Admin-Codex', 'demo']) {
      const input = { value: 'keep draft' };
      const posts = [];
      const state = { session: { project: name, active: true, sessionId: 41 } };
      let enabled;
      const win = { tcAdminRaw: (_id, options) => ({
        stop() { enabled = null; },
        inspect: () => enabled && options.current(enabled) ? { mode: 'input' } : null
      }) };
      const ctx = {
        projectName: name, sessionState: state, window: win,
        document: { getElementById: id => id === 'commandInput' ? input : {} },
        buildUpdatePrompt: () => 'update', showBannerActionToast() {}, addToHistory() {}, setTimeout: () => {},
        apiMutate: async (_url, method, body) => { posts.push([method, body.command]); return { ok: true }; }
      };
      const actions = new Function(...Object.keys(ctx), [
        'function bindUtilityTerminal(', 'function canSendSessionCommand(',
        'async function sendCommand(', 'async function injectUpdatePrompt('
      ].map(decl => liftDeclaration(source, decl)).join('\n') +
        '\nreturn {bindUtilityTerminal, sendCommand, injectUpdatePrompt};')(...Object.values(ctx));
      async function attempt() {
        await actions.sendCommand(input.value);
        await actions.injectUpdatePrompt({});
      }
      let finishProject, finishSibling;
      const projectRead = new Promise(r => { finishProject = r; });
      const sibling = new Promise(r => { finishSibling = r; });
      const loading = Promise.all([projectRead, sibling]).then(() => actions.bindUtilityTerminal(state.project));
      await attempt();
      state.project = null;
      await attempt();
      state.project = { name, id: 10, adminUtilitySeat: name === 'demo' ? undefined : 'admin-codex' };
      finishProject();
      await attempt();
      assert.deepEqual(posts, []);
      assert.equal(input.value, 'keep draft');
      finishSibling();
      await loading;
      if (name !== 'demo') {
        await attempt();
        assert.deepEqual(posts, []);
        assert.equal(input.value, 'keep draft');
        enabled = { projectId: 10, sessionId: 41 };
      }
      await attempt();
      assert.deepEqual(posts, [['POST', 'keep draft'], ['POST', 'update']]);
      if (name !== 'demo') {
        state.session.sessionId++;
        input.value = 'next draft';
        await attempt();
        assert.equal(posts.length, 2);
        assert.equal(input.value, 'next draft');
      }
    }
  });

  it('keeps unresolved seats detached through startup, Wrap refresh and reconnect (#4482)', async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
    const name = 'Admin-Codex';
    const state = { project: null, session: { active: true, project: name, sessionId: 41 } };
    const writes = [], frames = [], notices = [], views = [];
    const frame = {
      set src(url) { writes.push(url); },
      contentWindow: { term: { paste: () => assert.fail('input while unresolved') } },
      blur() {}, removeAttribute(key) { assert.equal(key, 'src'); }
    };
    let resume;
    const ctx = {
      sessionState: state, projectName: name,
      document: { getElementById: id => id === 'terminalFrame' ? frame : {} },
      window: {
        location: { search: '' }, tcWireVisualViewport() {}, tcWireTerminalFrame() {},
        tcAdminRaw(_id, options) {
          return {
            stop() { frame.inert = true; }, inspect: () => ({ mode: 'view' }),
            view() { assert.ok(options.current(options.target())); views.push(options.target()); }
          };
        }
      },
      api: async () => null, tcFetch: async () => ({ ok: true, json: async () => ({ releaseMode: 'off' }) }),
      loadSetting: (_key, value) => value, loadEngines: () => new Promise(resolve => { resume = resolve; }),
      loadConfig() {}, loadVersion() {}, loadBannerUser() {}, loadUpdateStatus: async () => null,
      bindEvents() {}, syncWrapReleaseControls() {}, cancelReconnectEpisode() {},
      showBannerActionToast: message => notices.push(message), requestAnimationFrame: fn => frames.push(fn),
      applyWebuiMode() {}, undoWebuiMode() {}
    };
    const decls = ['async function initSession(', 'async function loadProject(', 'async function refreshWrapReleaseMode(',
      'function bindUtilityTerminal(', 'function setupTerminal(', 'function reattachTerminalForStatus(',
      'function _sessionTerm(', 'function insertPasteText(', 'function canSendSessionCommand('];
    const page = new Function(...Object.keys(ctx), 'let terminalSetupStarted = false;\n' +
      decls.map(decl => liftDeclaration(source, decl)).join('\n') +
      '\nreturn {initSession, refreshWrapReleaseMode, bindUtilityTerminal, setupTerminal, reattachTerminalForStatus, insertPasteText, canSendSessionCommand};')(...Object.values(ctx));
    const loading = page.initSession();
    assert.equal(frame.inert, true);
    assert.equal(await page.refreshWrapReleaseMode(), true);
    assert.equal(state.wrapReleaseMode, 'off');
    assert.equal(state.project, null);
    resume();
    await loading;
    assert.match(notices.at(-1), /unavailable.*reload/i);
    for (const partial of [{ releaseMode: 'off' }, { name }, { name, id: '1' }, { name, id: 0 },
      { name, id: -1 }, { name: 'other', id: 1 }]) {
      state.project = partial;
      page.bindUtilityTerminal(partial);
      page.setupTerminal();
      page.reattachTerminalForStatus(state.session);
      page.reattachTerminalForStatus({ sessionMode: 'webui', iframeUrl: '/unverified' });
      assert.equal(frame.inert, true);
      assert.equal(state.terminalAttachedSessionId, null);
      assert.equal(page.insertPasteText('blocked'), false);
      assert.equal(page.canSendSessionCommand(), false);
    }
    assert.deepEqual(frames, []);
    assert.deepEqual(writes, []);
    state.project = { name, id: 18, adminUtilitySeat: 'admin-codex' };
    page.bindUtilityTerminal(state.project);
    page.setupTerminal();
    state.session.sessionId++;
    page.reattachTerminalForStatus(state.session);
    assert.deepEqual(views, [{ projectId: 18, sessionId: 41 }, { projectId: 18, sessionId: 42 }]);
    assert.equal(page.canSendSessionCommand(), false);
    assert.deepEqual(writes, []);
    assert.deepEqual(frames, []);
  });

  it('selects only verified utility projects and fails closed on stale status and collisions', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
    for (const name of ['Admin-Claude', 'Admin-Codex', 'Admin-AGY', 'Admin-Grok', 'Admin-Other']) {
      const project = { name, id: 10 };
      const state = { project, session: { project: name, active: true, sessionId: 41 } };
      const win = { tcAdminRaw: (id, options) => ({ ...options, stop() {} }) };
      const bind = new Function('projectName', 'sessionState', 'window',
        liftDeclaration(source, 'function bindUtilityTerminal(') + '\nreturn bindUtilityTerminal;')(name, state, win);
      bind(project);
      if (name === 'Admin-Other') {
        assert.equal(state.utilityRaw, null);
        continue;
      }
      const raw = state.utilityRaw;
      const target = raw.target();
      assert.equal(raw.current(target), false);
      project.adminUtilitySeat = 'collision';
      assert.equal(raw.current(target), false);
      project.adminUtilitySeat = name.toLowerCase();
      assert.ok(raw.current(target));
      assert.equal(raw.url, '/api/sessions/' + name + '/raw-terminal');
      state.session.sessionId++;
      assert.equal(raw.current(target), false);
      state.session.active = false;
      assert.equal(raw.current(raw.target()), false);
    }
  });
});
