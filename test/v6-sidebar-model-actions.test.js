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
  session: { active: true, status: 'active', wrapping: false, startedAt: 't1', startupReadiness: { state: 'ready' } }
};
const OFFLINE_ROW = { id: 21, name: 'Medusa-PM', engine: { id: 'claude', name: 'Claude Code' }, session: null };

/**
 * TC-Lane-A live with its popover open, over a page that has the Kill and
 * Wrap dialogs (#4182).
 * @param {object} actions - The controller's lane actions.
 * @param {(doc: object) => void} [prepare] - Run on the document before the popover opens.
 * @returns {{shell: object, doc: object, root: object, asked: Array<object>, notices: Array<Array<string>>, click: (button: string) => void, trigger: () => void}}
 *   `asked` holds what the page was asked to confirm.
 */
function popover(actions, prepare) {
  const asked = [];
  const notices = [];
  const m = mountShell({
    tree: TWO_GROUP_TREE,
    onConfirmKill: (name, request) => asked.push({ dialog: 'kill', name, request }),
    onConfirmWrap: (name, request) => asked.push({ dialog: 'wrap', name, request }),
    onNotice: (text, kind) => notices.push([text, kind])
  });
  if (prepare) prepare(m.doc);
  m.shell.setMemberLifecycleActions(actions);
  m.shell.setProjects([LIVE_ROW]);
  m.shell.setEngineHealth({ claude: { status: 'operational' } });
  const trigger = () => m.doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
  trigger();
  return { shell: m.shell, doc: m.doc, root: m.root, asked, notices, trigger,
    click: (button) => m.doc.getElementById(`v6MemberAction${button}-m0-0-0`).dispatch('click') };
}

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

  describe('a stopped wrap that waits for an answer (#4312)', () => {
    const stopped = (over, session) => Object.assign({}, LIVE_ROW, {
      session: Object.assign({}, LIVE_ROW.session, { wrapBlocked: Object.assign({ runId: 'r1', step: 'changelog-update', since: 5, failed: false }, over) }, session)
    });
    const open = (row) => {
      const m = mountShell({ tree: TWO_GROUP_TREE });
      m.shell.setProjects([row]);
      m.shell.setEngineHealth({ claude: { status: 'operational' } });
      m.doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
      return m;
    };

    it('says so in words on the row, and offers Resolve wrap first in the menu', () => {
      const m = open(stopped());
      assert.match(m.root.innerHTML, /<span class="v6-status-pill--wrap-stopped" title="[^"]*the wrap stopped at changelog-update[^"]*">wrap blocked<\/span>/);
      assert.match(m.root.innerHTML, /<li class="v6-shell-member is-wrap-stopped">/, 'the row gives the words a line of their own');
      assert.match(m.root.innerHTML, /id="v6MemberActionsWrapStop-m0-0-0"[^>]*>The wrap stopped at changelog-update and needs an answer\. The session is still running\.</);
      assert.match(m.root.innerHTML, /<a id="v6MemberActionResolve-m0-0-0"[^>]*href="\/session\/TC-Lane-A\?wrap=r1"\s+aria-label="Resolve the wrap of TC-Lane-A">Resolve wrap<\/a>/);
      assert.equal(m.doc.activeElement, m.doc.getElementById('v6MemberActionResolve-m0-0-0'), 'the keyboard lands on it');
      assert.match(m.root.innerHTML, /id="v6MemberActionWrap-m0-0-0"/, 'the other actions stay');
      assert.match(open(stopped({ step: null, failed: true })).root.innerHTML, />wrap failed<\/span>/);
    });

    it('is not said of a lane that wraps again, is offline, or has no such wrap', () => {
      for (const row of [stopped({}, { wrapping: { step: 'commit', stale: false } }), stopped({}, { active: false }), stopped({ runId: undefined }), LIVE_ROW]) {
        const m = open(row);
        assert.doesNotMatch(m.root.innerHTML, /v6-status-pill--wrap-stopped|v6MemberActionResolve|v6-shell-member is-wrap-stopped/);
      }
    });

    it('after Wrap & Relaunch it also says that the lane was not started again, for that run only', async () => {
      const p = popover({ relaunchAfterWrap: async () => ({ ok: false, message: 'not started again' }), check: async () => ({ ok: true }) });
      p.click('WrapRelaunch');
      p.asked[0].request.onStarted('r1');
      await flush();
      p.shell.setProjects([stopped()]);
      assert.match(p.root.innerHTML, /It was not started again\.</);
      p.shell.setProjects([stopped({ runId: 'r2' })]);
      assert.doesNotMatch(p.root.innerHTML, /It was not started again\.</);
    });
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

  it('the engine of a seat whose fleet decides it is a button that opens Fleet Settings for that seat, in the sidebar and on the Overview (#4264)', () => {
    const opened = [];
    const changed = [];
    const groups = [{ id: 'g0', name: 'Papers', governed: false }, { id: 'g1', name: 'Site <B>', governed: true }];
    const row = Object.assign({}, LIVE_ROW, { groups, engine: { id: 'codex' } });
    const m = mountShell({ tree: TWO_GROUP_TREE, initialHash: '#/overview', onChangeEngine: (...a) => changed.push(a), onConfigureFleetSeat: (...a) => opened.push(a) });
    Object.assign(m.G, require('./_api-helper-globals')());
    m.shell.setProjects([row, OFFLINE_ROW]);
    m.shell.setEngineHealth({ claude: { status: 'operational' } });
    m.shell.setDetail({ kind: 'overview', view: { tree: TWO_GROUP_TREE, projects: [row, OFFLINE_ROW] } });
    m.doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    for (const id of ['v6MemberActionsEngine-m0-0-0', 'v6OverviewEngine-11']) {
      assert.match(m.root.innerHTML, new RegExp(`<button type="button" id="${id}"[^>]*data-action="open-fleet-seat"\\s*aria-label="Engine of TC-Lane-A: codex\\. Change it in Fleet Settings of &quot;Site &lt;B&gt;&quot;"[^>]*>codex ⚙<`));
      m.doc.getElementById(id).dispatch('click');
      assert.deepEqual(opened.pop(), ['g1', 'Site <B>', 11], id);
    }
    assert.match(m.root.innerHTML, /<select id="v6OverviewEngine-21"/, 'a project no fleet decides keeps its picker');
    m.doc.getElementById('v6OverviewEngine-21').value = 'aider';
    m.doc.getElementById('v6OverviewEngine-21').dispatch('change');
    assert.deepEqual(changed, [['Medusa-PM', 'aider']]);
  });

  it('the first click on Wrap, Wrap & Relaunch, Kill or Kill & Relaunch sends nothing and opens the page\'s dialog (#4182)', async () => {
    const sent = [];
    const p = popover({ kill: async () => sent.push('kill'), start: async () => sent.push('start'), relaunchAfterWrap: async () => sent.push('relaunch') });
    ['Kill', 'KillRelaunch', 'Wrap', 'WrapRelaunch'].forEach((b) => p.click(b));
    await flush();
    assert.deepEqual(sent, []);
    assert.deepEqual(p.asked.map((a) => [a.dialog, a.name, a.request.relaunch, a.request.auto]),
      [['kill', 'TC-Lane-A', false, undefined], ['kill', 'TC-Lane-A', true, undefined], ['wrap', 'TC-Lane-A', false, true], ['wrap', 'TC-Lane-A', true, false]]);
    assert.doesNotMatch(p.root.innerHTML, /Confirm Kill/, 'no second confirmation in the popover');
  });

  it('a confirmed Kill passes on the password, the session it was opened for and the dialog\'s signal, and shows its result', async () => {
    const sent = [];
    const p = popover({ kill: async (...a) => { sent.push(a); return { ok: true, message: 'x' }; } });
    p.click('Kill');
    p.shell.setProjects([Object.assign({}, LIVE_ROW, { session: Object.assign({}, LIVE_ROW.session, { startedAt: 'later' }) })]);
    const out = await p.asked[0].request.kill('s3cret', 'the signal');
    assert.equal(out.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['TC-Lane-A', { password: 's3cret', session: { startedAt: 't1', id: {} }, signal: 'the signal' }]]);
    p.asked[0].request.onKilled();
    assert.match(p.root.innerHTML, /v6-member-actions-status is-ok"[^>]*>TC-Lane-A was killed\./);
    assert.doesNotMatch(p.root.innerHTML, /s3cret/);
  });

  it('Kill & Relaunch starts the lane only once the dialog says that the kill was answered', async () => {
    const started = [];
    const checked = [];
    const p = popover({ kill: async () => ({ ok: true }), start: async (n) => { started.push(n); return { ok: true }; }, check: async (n) => { checked.push(n); return { ok: true }; } });
    p.click('KillRelaunch');
    await p.asked[0].request.kill();
    p.asked[0].request.onUnanswered();
    await flush();
    assert.deepEqual(started, [], 'given up on: never started');
    assert.deepEqual(checked, ['TC-Lane-A']);
    p.asked[0].request.onKilled();
    assert.match(p.root.innerHTML, /was killed\. Starting it again/);
    await flush();
    assert.deepEqual(started, ['TC-Lane-A']);
    assert.match(p.root.innerHTML, /is-ok"[^>]*>TC-Lane-A was killed and started again\./);
  });

  it('a relaunch that is refused says that the kill happened', async () => {
    const p = popover({ start: async () => ({ ok: false, message: 'engine not installed' }) });
    p.click('KillRelaunch');
    p.asked[0].request.onKilled();
    await flush();
    assert.match(p.root.innerHTML, /is-error"[^>]*>TC-Lane-A was killed, but not started again: engine not installed/);
  });

  it('a confirmed Wrap is checked against its session, and says when it runs and how it ended', async () => {
    const seen = [];
    const p = popover({ sameSession: async (...a) => { seen.push(a); return { ok: true }; }, check: async () => ({ ok: true }) });
    p.click('Wrap');
    const hooks = p.asked[0].request;
    assert.equal((await hooks.check('the signal')).ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(seen)), [['TC-Lane-A', { session: { startedAt: 't1', id: {} }, signal: 'the signal' }]]);
    hooks.onStarted('r1');
    assert.match(p.root.innerHTML, /is-ok"[^>]*>TC-Lane-A is wrapping\./);
    hooks.onSettled('tests failed');
    assert.match(p.root.innerHTML, /is-error"[^>]*>TC-Lane-A&#39;s wrap failed: tests failed/);
    hooks.onSettled(null);
    assert.match(p.root.innerHTML, /is-ok"[^>]*>TC-Lane-A&#39;s wrap has finished running/);
  });

  it('Wrap & Relaunch: the lane says that it waits, popover open or closed, until the relaunch is over', async () => {
    const waits = [];
    let finish;
    const p = popover({ check: async () => ({ ok: true }), relaunchAfterWrap: (n, run) => { waits.push([n, run]); return new Promise((r) => { finish = r; }); } });
    p.click('WrapRelaunch');
    const hooks = p.asked[0].request;
    assert.equal(hooks.onSettled, undefined, 'the page does not wait for the same run twice');
    hooks.onStarted('r1');
    assert.deepEqual([waits[0][0], waits[0][1].runId, waits[0][1].stopped()], ['TC-Lane-A', 'r1', false]);
    assert.match(p.root.innerHTML, /id="v6MemberActionsWait-m0-0-0"[^>]*role="status"[\s\S]*?Waiting for TC-Lane-A/);
    p.trigger();
    assert.match(p.root.innerHTML, /class="v6-member-actions-wait"[^>]*aria-label="TC-Lane-A starts again after its wrap"/, 'on the lane itself');
    p.trigger();
    assert.match(p.root.innerHTML, /id="v6MemberActionsWait-m0-0-0"/, 'and in the popover opened again');
    finish({ ok: true, message: 'TC-Lane-A was wrapped and started again.' });
    await flush();
    assert.doesNotMatch(p.root.innerHTML, /v6MemberActionsWait-|v6-member-actions-wait/);
    assert.match(p.root.innerHTML, /is-ok"[^>]*>TC-Lane-A was wrapped and started again\./);
  });

  it('"Don\'t relaunch" stops the waiting', async () => {
    let run;
    const p = popover({ check: async () => ({ ok: true }), relaunchAfterWrap: (n, r) => { run = r; return new Promise(() => {}); } });
    p.click('WrapRelaunch');
    p.asked[0].request.onStarted('r1');
    const find = p.doc.getElementById;
    // As in a browser: what is no longer drawn is not found.
    p.doc.getElementById = (id) => (id.startsWith('v6MemberAction') && !p.root.innerHTML.includes(`id="${id}"`) ? null : find(id));
    p.doc.activeElement = p.doc.getElementById('v6MemberActionStopRelaunch-m0-0-0');
    p.click('StopRelaunch');
    assert.equal(run.stopped(), true);
    assert.equal(p.doc.activeElement && p.doc.activeElement.id, 'v6MemberActionWrap-m0-0-0', 'the button is gone, the focus stays in the popover');
    assert.match(p.root.innerHTML, /id="v6MemberActionsWait-m0-0-0"[\s\S]*?Stopping/);
    assert.doesNotMatch(p.root.innerHTML, /id="v6MemberActionStopRelaunch-/);
  });

  it('what came of it is a page notice once the popover is closed', async () => {
    const p = popover({ check: async () => ({ ok: true }), relaunchAfterWrap: async () => ({ ok: false, message: 'TC-Lane-A was not started again: its wrap was cancelled.' }) });
    p.click('WrapRelaunch');
    p.trigger();
    p.asked[0].request.onStarted('r1');
    await flush();
    assert.deepEqual(p.notices, [['TC-Lane-A was not started again: its wrap was cancelled.', 'warn']]);
  });

  it('the dialog\'s own clicks and Escape leave the popover open behind it; others still close it', () => {
    const p = popover({}, (doc) => makeDocEventCapable(doc));
    const inDialog = { closest: (sel) => (sel === '.modal-backdrop' ? {} : null) };
    p.doc._dispatch('click', { target: inDialog });
    p.doc._dispatch('keydown', { key: 'Escape', target: inDialog });
    assert.match(p.root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/);
    p.doc._dispatch('keydown', { key: 'Escape', target: { closest: () => null } });
    assert.doesNotMatch(p.root.innerHTML, /id="v6MemberActionsPopover-m0-0-0"/);
  });

  it('a failed action surfaces its message inline as an error, not a silent failure', async () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setMemberLifecycleActions({ start: async () => ({ ok: false, message: 'Medusa-PM is already running.' }) });
    shell.setProjects([OFFLINE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m1-0-0').dispatch('click');
    doc.getElementById('v6MemberActionStart-m1-0-0').dispatch('click');
    assert.match(root.innerHTML, /v6-member-actions-status is-pending"[^>]*>[\s\S]*?Starting/, 'pending status shows at once, before the action settles');
    await flush();
    assert.match(root.innerHTML, /v6-member-actions-status is-error"[^>]*>Medusa-PM is already running\./);
  });

  it('a page without the dialogs, or no registered action at all, is reported as an error, never thrown or swallowed', async () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
    shell.setProjects([LIVE_ROW]);
    shell.setEngineHealth({ claude: { status: 'operational' } });
    doc.getElementById('v6MemberActionsTrigger-m0-0-0').dispatch('click');
    assert.doesNotThrow(() => doc.getElementById('v6MemberActionWrap-m0-0-0').dispatch('click'));
    await flush();
    assert.match(root.innerHTML, /v6-member-actions-status is-error"[^>]*>No action is registered/);
  });

  it('closing the popover clears its own stale status -- reopening starts fresh', async () => {
    const { shell, doc, root } = mountShell({ tree: TWO_GROUP_TREE });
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

  const STATUS = '/api/sessions/TC-Lane-A/status';
  const LANE = '/api/sessions/TC-Lane-A';

  it('a kill bound to a session is sent only while the lane still runs that one (#4182)', async () => {
    const run = async (status, id = 7) => {
      const c = await memberActionsController({ [STATUS]: status, [LANE]: { ok: true } });
      const signal = new AbortController().signal;
      const out = await c.actions.kill('TC-Lane-A', { session: { startedAt: 't1', id: Promise.resolve(id) }, password: 's3cret', signal });
      const del = c.calls.find((x) => x.init.method === 'DELETE');
      return { out, del, signal };
    };
    const same = await run({ active: true, sessionId: 7, startedAt: 't1' });
    assert.equal(same.out.ok, true);
    assert.equal(same.del.init.signal, same.signal, 'the dialog can still take it back');
    assert.deepEqual(JSON.parse(same.del.init.body).password, 's3cret');
    assert.equal((await run({ active: null, sessionId: 7, startedAt: 't1' })).out.ok, true, 'a lane whose tmux check timed out can still be killed');
    for (const [status, why] of [[{ active: true, sessionId: 8, startedAt: 't1' }, /another session/], [{ active: true, startedAt: 't2' }, /another session/], [{ active: false }, /no running session/], [null, /could not be checked/]]) {
      const r = await run(status);
      assert.equal(r.out.ok, false);
      assert.match(r.out.message, why);
      assert.match(r.out.message, /^Nothing was sent/);
      assert.equal(r.del, undefined);
      assert.doesNotMatch(r.out.message, /s3cret/);
    }
    assert.equal((await run({ active: true, startedAt: 't1' })).out.ok, true, 'without an id in the answer the start time decides');
    assert.equal((await run({ active: true, sessionId: 7, startedAt: 't1' }, null)).out.ok, true, 'and without one for the dialog');
    assert.equal((await run({ active: true, sessionId: 8, startedAt: 't2' }, null)).out.ok, false);
    const unknown = await memberActionsController({ [STATUS]: { active: true }, [LANE]: { ok: true } });
    for (const session of [undefined, { startedAt: null, id: Promise.resolve(null) }]) {
      assert.equal((await unknown.actions.sameSession('TC-Lane-A', { session })).ok, false, 'a session nobody could name matches nothing');
    }
  });

  it('a dialog learns the id of the session on screen, and of no other (#4182)', async () => {
    const id = async (status, startedAt = 't1') => {
      const c = await memberActionsController({ [STATUS]: status });
      return (await c.actions.identify('TC-Lane-A', { startedAt })).sessionId;
    };
    assert.equal(await id({ active: true, sessionId: 7, startedAt: 't1' }), 7);
    assert.equal(await id({ active: true, sessionId: 7, startedAt: 't1' }, null), 7, 'nothing on screen named one: the one that runs as the dialog opens');
    assert.equal(await id({ active: true, sessionId: 8, startedAt: 't2' }), null, 'the lane has moved on since it was drawn');
    assert.equal(await id({ active: false }), null);
    assert.equal(await id(null), null);
  });

  it('a lane is started again only on proof that its own run ended its session (#4182)', async () => {
    const done = { ok: true, sessionOutcome: 'ended' };
    const run = async (...statuses) => {
      let polls = 0;
      const c = await memberActionsController({
        '/api/sessions/TC-Lane-A/wrap/status': () => { polls += 1; return statuses[Math.min(polls, statuses.length) - 1]; },
        [STATUS]: { active: false }, [LANE]: { ok: true }
      });
      const out = await c.actions.relaunchAfterWrap('TC-Lane-A', { runId: 'r1', stopped: () => false });
      return { out, polls, post: c.calls.filter((x) => x.init.method === 'POST') };
    };
    const running = { runId: 'r1', running: true };
    const long = await run(...Array(400).fill(running), null, { runId: 'r1', running: false, result: done });
    assert.deepEqual([long.out.ok, long.polls, long.post.length], [true, 402, 1], 'however long it takes, and through a failed poll');
    assert.equal((await run(...Array(25).fill([null, null, null, running]).flat(), { runId: 'r1', running: false, result: done })).out.ok, true, 'only ten failed polls in a row end it');
    assert.equal(long.post[0].url, LANE);
    assert.equal(long.post[0].init.headers['X-TC-Operator-Proof'], 'test-proof', 'PRR-A BLOCKING: the relaunch POST must carry an operator-proof header too');
    for (const [status, why] of [
      [{ runId: 'r2', running: true }, /another one took its place/],
      [{ runId: null, running: false, result: null }, /no longer known/],
      [{ runId: 'r1', running: false, stale: true, result: null }, /stopped reporting/],
      [{ runId: 'r1', running: false, interrupted: true, result: null }, /server restart/],
      [{ runId: 'r1', running: false, result: { ok: false, outcome: 'cancelled' } }, /cancelled/],
      [{ runId: 'r1', running: false, result: { ok: false, pipelineResult: {} } }, /blocked/],
      [{ runId: 'r1', running: false, result: { ok: false, error: 'tests failed' } }, /tests failed/],
      [{ runId: 'r1', running: false, wrapBlocked: { runId: 'r1', step: 'commit', failed: false }, result: { ok: false } }, /its wrap stopped at commit and needs an answer/],
      [{ runId: 'r1', running: false, wrapBlocked: { runId: 'r1', step: null, failed: true }, result: { ok: false, error: 'boom' } }, /its wrap failed \(boom\) and needs an answer/],
      [{ runId: 'r1', running: false, result: { ok: true, sessionOutcome: null } }, /not ended by the wrap/],
      [null, /could not be asked/]
    ]) {
      const r = await run(running, status);
      assert.equal(r.out.ok, false, JSON.stringify(status));
      assert.match(r.out.message, /^TC-Lane-A was not started again: /);
      assert.match(r.out.message, why);
      assert.deepEqual(r.post, [], JSON.stringify(status));
    }
  });

  it('stops asking about the wrap as soon as the operator no longer waits for it', async () => {
    let polls = 0;
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap/status': () => { polls += 1; return { runId: polls > 50 ? 'r2' : 'r1', running: true }; }, [STATUS]: { active: true }
    });
    const out = await c.actions.relaunchAfterWrap('TC-Lane-A', { runId: 'r1', stopped: () => polls >= 3 });
    assert.equal(polls, 4, 'three while waiting, and one to look at the lane again');
    assert.match(out.message, /you asked not to/);
  });

  it('a relaunch the operator stopped is not sent, even when the wrap has just ended', async () => {
    let stopped = false;
    const c = await memberActionsController({
      '/api/sessions/TC-Lane-A/wrap/status': () => { stopped = true; return { runId: 'r1', running: false, result: { ok: true, sessionOutcome: 'ended' } }; },
      [STATUS]: { active: false }, [LANE]: { ok: true }
    });
    const out = await c.actions.relaunchAfterWrap('TC-Lane-A', { runId: 'r1', stopped: () => stopped });
    assert.deepEqual({ ok: out.ok, message: out.message }, { ok: true, message: 'TC-Lane-A was not started again: you asked not to.' });
    assert.ok(!c.calls.some((x) => x.init.method === 'POST'));
  });
});
