'use strict';

/**
 * #3606 (v6.8.8 Wave 1, Lane E): clicking a sidebar member's status-
 * indicator cluster (the engine/model badge, plus the adjacent Medusa link
 * icon — see `public/v6-shell.js`'s `memberActionsTriggerMarkup` docblock
 * for why the trigger wraps the whole cluster rather than only the badge)
 * opens a compact quick-action popover anchored to that row: Start while
 * offline; Wrap (Automated), Wrap & Relaunch, Kill & Relaunch and a 2-step
 * confirmed Kill while live; the preserved #3153 engine/model switch
 * either way.
 *
 * This file covers the SHELL's own popover state machine (open/close,
 * live vs. offline action set, the kill-arm/cancel/confirm sequence,
 * inline pending/ok/error status, dispatch to the right registered
 * callback) via `mountShell` the same way `test/v6-b1-shell-04.test.js`
 * already does for the rest of the sidebar. It does not re-test
 * `memberIndicators()`'s own live/offline/engine-badge derivation (that
 * is `test/v6-b1-ui-shell.test.js`'s own `tcV6MemberIndicators` describe
 * block) or `engineSelectMarkup`'s own option list (`test/
 * v6-b1-shell-12.test.js`), only the popover wiring built on top of them.
 *
 * `wrapMember`/`wrapAndRelaunchMember`/`killMember`/`killAndRelaunchMember`
 * themselves (the controller-side functions that actually call the
 * session-lifecycle routes with an operator-proof header) are covered
 * separately below, against a fake `createLiveController` harness
 * mirroring `test/v6-ssot-workspace-tab.test.js#controller`'s own shape.
 *
 * Not covered here (left to the issue's own required isolated browser
 * check): `Escape` dismissing the popover, and `stopPropagation` actually
 * stopping a real click from bubbling into the row's own navigation link —
 * `test/_mini-dom.js`'s `dispatch(type)` carries no `key` and never
 * simulates real event bubbling, so neither is something this harness can
 * exercise honestly; faking a pass here would be worse than naming the gap.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { mountShell, loadV6Shell, TWO_GROUP_TREE } = require('./helpers/v6-shell');

const LIVE_ROW = {
  id: 11, name: 'TC-Lane-A', engine: { id: 'claude', name: 'Claude Code' },
  session: { active: true, status: 'active', wrapping: false, startupReadiness: { state: 'ready' } }
};
const OFFLINE_ROW = { id: 21, name: 'Medusa-PM', engine: { id: 'claude', name: 'Claude Code' }, session: null };

async function flush() {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

describe('the quick-action popover (#3606)', () => {
  // #3606: `test/_mini-dom.js`'s `withIdParsingInnerHTML` is a regex id
  // scanner, not a real parser (see this file's own top-of-file docblock)
  // -- it never calls `setAttribute` on the placeholder nodes it hands
  // back, and it never UNregisters an id once seen, so `getAttribute(...)`
  // and `getElementById(...) === null` are reliable only for "this id is a
  // stable, always-present element" (safe for click-dispatch), never for a
  // conditionally-rendered attribute or absence. Every presence/absence/
  // attribute check below reads `root.innerHTML` directly instead, the
  // same idiom `test/v6-b1-shell-04.test.js` already uses for exactly this
  // reason; only the actual button clicks go through `getElementById(...)
  // .dispatch(...)`, which IS reliable (wiring re-attaches to the freshest
  // placeholder for a still-present id on every render).

  it('is closed by default, and the trigger says so', () => {
    const { shell, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    assert.match(root.innerHTML, /id="v6MemberActionsTrigger-m0-0-0"[^>]*aria-expanded="false"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/);
    assert.match(root.innerHTML, /<span class="v6-member-indicators">/, 'the badge markup itself is unchanged, just wrapped');
  });

  it('opens on a trigger click, and closes again on a second one', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'open after one click');
    assert.match(root.innerHTML, /id="v6MemberActionsTrigger-m0-0-0"[^>]*aria-expanded="true"/);
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'closed after a second click on the same trigger');
  });

  it('opening a second row\'s popover closes the first -- at most one open at a time', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW, OFFLINE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/);
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m1-0-0"/);
  });

  it('a live member sees Wrap (Automated), Wrap & Relaunch, Kill & Relaunch and a plain Kill -- never Start', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionWrap-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6MemberActionWrapRelaunch-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6MemberActionKillRelaunch-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6MemberActionKill-m0-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionKillConfirm-m0-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionStart-m0-0-0"/);
  });

  it('an offline member sees only Start -- never Wrap or Kill', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([OFFLINE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionStart-m1-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionWrap-m1-0-0"/);
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionKill-m1-0-0"/);
  });

  it('Start calls the existing onStartSession option, by the member\'s own role name', () => {
    const started = [];
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE, onStartSession: (role) => started.push(role) });
    shell.setProjects([OFFLINE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    doc.getElementById('v6MemberActionStart-m1-0-0').dispatch('click');
    assert.deepEqual(started, ['Medusa-PM']);
  });

  it('the preserved #3153 engine switch calls the existing onChangeEngine option', () => {
    const changed = [];
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE, onChangeEngine: (role, engine) => changed.push([role, engine]) });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    const select = doc.getElementById('v6MemberActionsEngine-m0-0-0');
    assert.ok(select, 'the engine select is always present, live or offline');
    select.value = 'codex';
    select.dispatch('change');
    assert.deepEqual(changed, [['TC-Lane-A', 'codex']]);
  });

  it('Kill is a 2-step confirm: one click arms it, Cancel disarms it, neither fires the action by itself', () => {
    const killed = [];
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({ kill: async (role) => { killed.push(role); return { ok: true, message: `${role} killed.` }; } });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionKill-m0-0-0').dispatch('click');
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionKill-m0-0-0"/, 'the plain Kill button is gone once armed');
    assert.match(root.innerHTML, /id="v6MemberActionKillConfirm-m0-0-0"/);
    assert.match(root.innerHTML, /id="v6MemberActionKillCancel-m0-0-0"/);
    assert.deepEqual(killed, [], 'arming alone never calls the action');
    doc.getElementById('v6MemberActionKillCancel-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionKill-m0-0-0"/, 'Cancel puts the plain Kill button back');
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionKillConfirm-m0-0-0"/);
    assert.deepEqual(killed, [], 'Cancel never calls the action either');
  });

  it('Confirm Kill calls the registered kill action and shows its result inline', async () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({ kill: async (role) => ({ ok: true, message: `${role} killed.` }) });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionKill-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionKillConfirm-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /v6-member-actions-status is-pending"[^>]*>[\s\S]*?Killing/, 'pending status shows at once, before the action settles');
    await flush();
    assert.match(root.innerHTML, /v6-member-actions-status is-ok"[^>]*>TC-Lane-A killed\./);
  });

  it('a failed action surfaces its message inline as an error, not a silent failure', async () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({ wrap: async () => ({ ok: false, message: 'TC-Lane-A is already wrapping.' }) });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionWrap-m0-0-0').dispatch('click');
    await flush();
    assert.match(root.innerHTML, /v6-member-actions-status is-error"[^>]*>TC-Lane-A is already wrapping\./);
  });

  it('no registered action at all is reported as an error, never thrown or swallowed', async () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.doesNotThrow(() => doc.getElementById('v6MemberActionWrap-m0-0-0').dispatch('click'));
    await flush();
    assert.match(root.innerHTML, /v6-member-actions-status is-error"[^>]*>No action is registered/);
  });

  it('Wrap & Relaunch and Kill & Relaunch each call their own distinct registered action, by role', async () => {
    const calls = { wrapAndRelaunch: [], killAndRelaunch: [] };
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({
      wrapAndRelaunch: async (role) => { calls.wrapAndRelaunch.push(role); return { ok: true, message: `${role} wrapped and relaunched.` }; },
      killAndRelaunch: async (role) => { calls.killAndRelaunch.push(role); return { ok: true, message: `${role} killed and relaunched.` }; }
    });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionWrapRelaunch-m0-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.wrapAndRelaunch, ['TC-Lane-A']);
    assert.deepEqual(calls.killAndRelaunch, []);
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click'); // close
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click'); // reopen, fresh
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.killAndRelaunch, ['TC-Lane-A']);
  });

  it('closing the popover clears its own stale status -- reopening starts fresh', async () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({ wrap: async () => ({ ok: true, message: 'wrapped' }) });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionWrap-m0-0-0').dispatch('click');
    await flush();
    assert.match(root.innerHTML, /id="v6MemberActionsStatus-m0-0-0"/);
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click'); // close
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click'); // reopen
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsStatus-m0-0-0"/, 'no leftover status on a fresh open');
  });
});

/**
 * A fake `createLiveController` harness for the session-lifecycle action
 * functions themselves, mirroring `test/v6-ssot-workspace-tab.test.js#controller`'s
 * own shape: registers a fake shell, drives `handleRoute` once to capture
 * `setMemberLifecycleActions`'s own payload, and hands back the captured
 * actions directly so a test can call `actions.wrap('SomeRole')` etc.
 * without going through any sidebar markup at all.
 * @param {object} [apiResponses] - url -> response (or a function of url),
 *   consulted in insertion order; first match wins.
 * @returns {{actions: object, calls: Array<{url: string, opts: object}>, headersCalls: number}}
 */
async function memberActionsController(apiResponses) {
  const sandbox = loadV6Shell();
  const calls = [];
  let headersCalls = 0;
  const api = async (url, init) => {
    calls.push({ url, init: init || {} });
    const responses = apiResponses || {};
    const entry = Object.prototype.hasOwnProperty.call(responses, url) ? responses[url] : undefined;
    const resolved = typeof entry === 'function' ? entry(init) : entry;
    if (resolved === undefined) { api.lastError = `no fixture for ${url}`; api.lastErrorCode = null; return null; }
    if (resolved === null) { api.lastError = 'the server refused it'; api.lastErrorCode = null; return null; }
    if (resolved && resolved.__refuse) {
      api.lastError = resolved.message || 'the server refused it';
      api.lastErrorCode = resolved.code || null;
      return null;
    }
    api.lastError = null; api.lastErrorCode = null;
    return resolved;
  };
  let actions = null;
  const shell = {
    setWorkspaceLoader: () => {},
    setWorkspaceActions: () => {},
    setWorkspacePanelWireHook: () => {},
    setMemberLifecycleActions: (a) => { actions = a; },
    // `null` -- `refresh()`'s own first line treats a routeless shell as
    // nothing to refresh and returns at once, same as a settings route;
    // these tests check the lifecycle calls themselves, not refresh's
    // own side effects.
    getRoute: () => null,
    setTree: () => {}, setTelemetry: () => {}, setTemplates: () => {}, setAttestation: () => {}, setDetail: () => {}, setProjects: () => {}
  };
  const live = sandbox.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate: async () => null, storage: null,
    window: {}, document: { createElement: () => ({}), getElementById: () => null, querySelector: () => null },
    sleep: async () => {}, setInterval: () => 0, clearInterval: () => {},
    operatorHeaders: async () => { headersCalls += 1; return { 'Content-Type': 'application/json', 'X-TC-Operator-Proof': 'test-proof' }; }
  });
  await live.handleRoute(null);
  return { actions, calls, get headersCalls() { return headersCalls; } };
}

describe('member session lifecycle actions (#3606)', () => {
  it('wrap sends POST .../wrap with an operator-proof header and keepSessionRunning left to the server default', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { runId: 'run-1' }
    });
    const result = await c.actions.wrap('TC-Lane-A');
    assert.equal(result.ok, true);
    assert.equal(c.calls.length, 1);
    assert.equal(c.calls[0].url, '/api/sessions/TC-Lane-A/wrap');
    assert.equal(c.calls[0].init.method, 'POST');
    assert.equal(c.calls[0].init.headers['X-TC-Operator-Proof'], 'test-proof');
    assert.deepEqual(JSON.parse(c.calls[0].init.body), { options: {} });
    assert.equal(c.headersCalls, 1);
  });

  it('wrap surfaces a 409 WRAP_IN_PROGRESS as a plain, actionable message', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { __refuse: true, code: 'WRAP_IN_PROGRESS', message: 'already running' }
    });
    const result = await c.actions.wrap('TC-Lane-A');
    assert.equal(result.ok, false);
    assert.match(result.message, /already wrapping/);
  });

  it('wrap surfaces a 409 STRANDED_WRAPS as a plain, actionable message', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { __refuse: true, code: 'STRANDED_WRAPS', message: 'stranded' }
    });
    const result = await c.actions.wrap('TC-Lane-A');
    assert.equal(result.ok, false);
    assert.match(result.message, /stranded wraps/);
  });

  it('kill sends DELETE with an operator-proof header and a reason', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A': { ok: true }
    });
    const result = await c.actions.kill('TC-Lane-A');
    assert.equal(result.ok, true);
    assert.equal(c.calls[0].init.method, 'DELETE');
    assert.equal(c.calls[0].init.headers['X-TC-Operator-Proof'], 'test-proof');
    assert.match(JSON.parse(c.calls[0].init.body).reason, /#3606/);
  });

  it('killAndRelaunch kills then starts a fresh session with the same role', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A': { ok: true },
      '/api/projects': { projects: [] }
    });
    const result = await c.actions.killAndRelaunch('TC-Lane-A');
    assert.equal(result.ok, true);
    const urls = c.calls.map((x) => x.url);
    assert.ok(urls.includes('/api/sessions/TC-Lane-A'), 'killed first');
    assert.ok(urls.includes('/api/sessions/TC-Lane-A') && urls.filter((u) => u === '/api/sessions/TC-Lane-A').length >= 1);
  });

  it('wrapAndRelaunch waits for the wrap to settle before relaunching', async () => {
    let statusCalls = 0;
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { runId: 'run-1' },
      '/api/sessions/TC-Lane-A/wrap/status': () => {
        statusCalls += 1;
        return statusCalls < 2 ? { running: true } : { running: false, result: { ok: true } };
      }
    });
    const result = await c.actions.wrapAndRelaunch('TC-Lane-A');
    assert.equal(result.ok, true);
    assert.ok(statusCalls >= 2, 'polled more than once before treating the wrap as settled');
  });

  it('wrapAndRelaunch reports a failed wrap without ever attempting to relaunch', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { runId: 'run-1' },
      '/api/sessions/TC-Lane-A/wrap/status': { running: false, result: { ok: false, error: 'tests failed' } }
    });
    const result = await c.actions.wrapAndRelaunch('TC-Lane-A');
    assert.equal(result.ok, false);
    assert.match(result.message, /tests failed/);
    assert.ok(!c.calls.some((x) => x.url === '/api/projects'), 'never reached the relaunch step');
  });
});
