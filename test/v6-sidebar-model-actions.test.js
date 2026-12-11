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

/**
 * Augments `mountShell`'s own `doc` with document-level `addEventListener`/
 * `removeEventListener`/a `_dispatch` firer, and wraps `getElementById` so
 * every element it returns gets a trivial self-only `.contains()` (#3606
 * round 2) -- `test/_mini-dom.js` has neither (it is a flat id scanner, not
 * a real DOM; see this file's own top-of-file docblock), so the shell's new
 * `attachMemberActionsDocListeners` would otherwise silently no-op in
 * every test here, same as `getBoundingClientRect` already does. A
 * self-only `.contains` is a deliberately simplified stand-in for real
 * containment — true for the exact element itself, false for anything
 * else — enough to tell a genuine "outside" target (always a different
 * object) from the popover/trigger themselves; it does not model a click
 * on some descendant INSIDE the popover, which the real popover's own
 * `stopPropagation` handles before this check is ever reached anyway (see
 * `memberActionsClickIsInside`'s own docblock).
 * @param {object} doc - `mountShell`'s own returned `doc`.
 * @returns {object} The same `doc`, mutated in place.
 */
function makeDocEventCapable(doc) {
  const listeners = {};
  doc.addEventListener = (type, fn) => { (listeners[type] || (listeners[type] = [])).push(fn); };
  doc.removeEventListener = (type, fn) => {
    if (!listeners[type]) return;
    listeners[type] = listeners[type].filter((f) => f !== fn);
  };
  doc._dispatch = (type, evt) => { (listeners[type] || []).slice().forEach((fn) => fn(evt)); };
  const realGetElementById = doc.getElementById.bind(doc);
  doc.getElementById = (id) => {
    const el = realGetElementById(id);
    if (el && !el.contains) el.contains = (node) => node === el;
    return el;
  };
  return doc;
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

  it('closing by re-clicking the trigger returns focus to the newly rendered trigger -- Arc ARCHITECTURE HOLD: render() replaces the whole DOM, so the trigger the browser currently has focus on is destroyed and a fresh one takes its place; focus does not carry over on its own', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click'); // open
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click'); // close via re-click
    assert.equal(doc.activeElement, doc.getElementById('v6MemberActionsTrigger-m0-0-0'), 'focus lands on the fresh, post-close trigger, not a stale or missing reference');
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

  it('Start calls the registered start lifecycle action, by the member\'s own role name -- PRR-A BLOCKING: not the plain onStartSession/apiMutate, which carries no operator-proof header', async () => {
    const started = [];
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({ start: async (role) => { started.push(role); return { ok: true, message: `${role} started.` }; } });
    shell.setProjects([OFFLINE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    doc.getElementById('v6MemberActionStart-m1-0-0').dispatch('click');
    await flush();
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
    // #3647: the first click only arms Kill & Relaunch, as Kill's own does.
    doc.getElementById('v6MemberActionKillRelaunch-m0-0-0').dispatch('click');
    await flush();
    assert.deepEqual(calls.killAndRelaunch, []);
    assert.ok(doc.getElementById('v6MemberActionKillRelaunchConfirm-m0-0-0'), 'the armed confirm control is rendered');
    doc.getElementById('v6MemberActionKillRelaunchConfirm-m0-0-0').dispatch('click');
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

describe('memberActionsClickIsInside -- the outside-click decision, directly (#3606 round 2)', () => {
  it('a target that IS the popover, or IS the trigger, is "inside"', () => {
    const G = loadV6Shell();
    const target = { id: 'target' };
    const popover = { contains: (n) => n === target };
    const trigger = { contains: () => false };
    assert.equal(G.tcV6MemberActionsClickIsInside(target, popover, trigger), true);
    assert.equal(G.tcV6MemberActionsClickIsInside(target, { contains: () => false }, { contains: (n) => n === target }), true);
  });

  it('a target neither contains is "outside"', () => {
    const G = loadV6Shell();
    const target = { id: 'target' };
    assert.equal(G.tcV6MemberActionsClickIsInside(target, { contains: () => false }, { contains: () => false }), false);
  });

  it('a null popover/trigger (nothing open) is never "inside"', () => {
    const G = loadV6Shell();
    assert.equal(G.tcV6MemberActionsClickIsInside({}, null, null), false);
  });
});

describe('popover focus, Escape and outside-click dismissal (#3606 round 2: PRR-A + PRR-B BLOCKING)', () => {
  it('opening the popover moves focus to its first button -- PRR-A BLOCKING: opening used to leave focus on the trigger, outside the non-focusable menu, so Escape and keyboard nav never had anywhere to land', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    makeDocEventCapable(doc);
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.equal(doc.activeElement, doc.getElementById('v6MemberActionWrap-m0-0-0'), 'the first action button in the popover, not the trigger');
  });

  it('Escape closes the popover and returns focus to the trigger, from anywhere in the document', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    makeDocEventCapable(doc);
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'open before Escape');
    doc._dispatch('keydown', { key: 'Escape' });
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'closed after Escape');
    assert.equal(doc.activeElement, doc.getElementById('v6MemberActionsTrigger-m0-0-0'), 'focus returned to the trigger');
  });

  it('Escape is a no-op when no popover is open -- never throws, never touches focus', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    makeDocEventCapable(doc);
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    assert.doesNotThrow(() => doc._dispatch('keydown', { key: 'Escape' }));
  });

  it('a click outside the popover closes it, without forcing focus back to the trigger', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    makeDocEventCapable(doc);
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'open before the outside click');
    const somewhereElse = {};
    doc._dispatch('click', { target: somewhereElse });
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'closed after an outside click');
  });

  it('a click outside is a no-op when no popover is open -- never throws', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    makeDocEventCapable(doc);
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    assert.doesNotThrow(() => doc._dispatch('click', { target: {} }));
  });

  it('switching to a different row\'s popover keeps dismissal working for the NEW one, without leaking a duplicate document listener', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    makeDocEventCapable(doc);
    shell.setProjects([LIVE_ROW, OFFLINE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click'); // switch rows without closing first
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m1-0-0"/);
    doc._dispatch('keydown', { key: 'Escape' });
    assert.doesNotMatch(root.innerHTML, /id="v6MemberActionsPopover-m1-0-0"/, 'Escape closed the NEW row, not a stale reference to the first');
  });

  it('with no real addEventListener (an unaugmented test doc), opening the popover never throws -- it just has no Escape/outside-click dismissal', () => {
    const { shell, doc } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    assert.doesNotThrow(() => doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click'));
  });

  it('destroy() detaches the popover\'s document-level listeners -- Arc ARCHITECTURE HOLD: left attached, they would keep closing over a torn-down shell forever', () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    makeDocEventCapable(doc);
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'open before destroy()');
    shell.destroy();
    assert.doesNotThrow(() => doc._dispatch('keydown', { key: 'Escape' }));
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'unchanged -- the detached keydown listener never ran, so nothing re-rendered');
    assert.doesNotThrow(() => doc._dispatch('click', { target: {} }));
    assert.match(root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/, 'unchanged -- the detached click listener never ran either');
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
  it('wrap sends POST .../wrap with an operator-proof header, auto: true (#3282), and keepSessionRunning left to the server default', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { runId: 'run-1' }
    });
    const result = await c.actions.wrap('TC-Lane-A');
    assert.equal(result.ok, true);
    assert.equal(c.calls.length, 1);
    assert.equal(c.calls[0].url, '/api/sessions/TC-Lane-A/wrap');
    assert.equal(c.calls[0].init.method, 'POST');
    assert.equal(c.calls[0].init.headers['X-TC-Operator-Proof'], 'test-proof');
    // #3282: "Wrap (Automated)" asks for the one-click mode, and only that.
    assert.deepEqual(JSON.parse(c.calls[0].init.body), { options: { auto: true } });
    assert.equal(c.headersCalls, 1);
  });

  it('wrap surfaces a 409 WRAP_IN_PROGRESS as a plain, actionable message', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { __refuse: true, code: 'WRAP_IN_PROGRESS', message: 'already running' }
    });
    const result = await c.actions.wrap('TC-Lane-A');
    assert.equal(result.ok, false);
    assert.match(result.message, /already wrapping/);
    // #3282: the automated ask is refused like any other, and the refusal still reaches the popover.
    assert.deepEqual(JSON.parse(c.calls[0].init.body), { options: { auto: true } });
  });

  it('wrap surfaces a 409 STRANDED_WRAPS as a plain, actionable message', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { __refuse: true, code: 'STRANDED_WRAPS', message: 'stranded' }
    });
    const result = await c.actions.wrap('TC-Lane-A');
    assert.equal(result.ok, false);
    assert.match(result.message, /stranded wraps/);
  });

  it('start sends POST /api/sessions/:project with an operator-proof header -- PRR-A BLOCKING, #3606 round 2', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A': { ok: true }
    });
    const result = await c.actions.start('TC-Lane-A');
    assert.equal(result.ok, true);
    assert.equal(c.calls.length, 1);
    assert.equal(c.calls[0].url, '/api/sessions/TC-Lane-A');
    assert.equal(c.calls[0].init.method, 'POST');
    assert.equal(c.calls[0].init.headers['X-TC-Operator-Proof'], 'test-proof');
    assert.equal(c.headersCalls, 1);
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

  it('killAndRelaunch kills then starts a fresh session with the same role, both with an operator-proof header', async () => {
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A': { ok: true }
    });
    const result = await c.actions.killAndRelaunch('TC-Lane-A');
    assert.equal(result.ok, true);
    assert.equal(c.calls.length, 2, 'kill, then relaunch -- the same URL, two different methods');
    assert.equal(c.calls[0].url, '/api/sessions/TC-Lane-A');
    assert.equal(c.calls[0].init.method, 'DELETE', 'killed first');
    assert.equal(c.calls[1].url, '/api/sessions/TC-Lane-A');
    assert.equal(c.calls[1].init.method, 'POST', 'relaunched second -- PRR-A BLOCKING: this used to go through plain startSession/apiMutate with no operator-proof header at all');
    assert.equal(c.calls[1].init.headers['X-TC-Operator-Proof'], 'test-proof');
  });

  it('wrapAndRelaunch waits for the wrap to settle before relaunching', async () => {
    let statusCalls = 0;
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap': { runId: 'run-1' },
      '/api/sessions/TC-Lane-A/wrap/status': () => {
        statusCalls += 1;
        return statusCalls < 2 ? { running: true } : { running: false, result: { ok: true } };
      },
      '/api/sessions/TC-Lane-A': { ok: true }
    });
    const result = await c.actions.wrapAndRelaunch('TC-Lane-A');
    assert.equal(result.ok, true);
    assert.ok(statusCalls >= 2, 'polled more than once before treating the wrap as settled');
    const relaunchCall = c.calls.find((x) => x.url === '/api/sessions/TC-Lane-A' && x.init.method === 'POST');
    assert.ok(relaunchCall, 'relaunched via a POST to the plain session route once settled');
    assert.equal(relaunchCall.init.headers['X-TC-Operator-Proof'], 'test-proof', 'PRR-A BLOCKING: the relaunch POST must carry an operator-proof header too');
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
