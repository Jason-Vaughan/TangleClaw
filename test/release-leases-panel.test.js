'use strict';

/*
 * #4036 — the Release Leases panel (public/release-leases.js) on a mini DOM:
 * fleet / seat / lane wording, seat dropdowns populated from the live project
 * list with ineligible seats greyed and explained, the in-flight state and
 * the toast on every write, the re-read after a write, and the one that bit
 * the Operator — a background refresh that never wipes what is being typed,
 * selected or focused. Plus the Rule #541 (replaces #292) prose rename in
 * every file the dispatch names. Small tier: no spawn, no network, no timers.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument } = require('./_mini-dom');

const root = (...p) => path.join(__dirname, '..', ...p);
const read = (...p) => fs.readFileSync(root(...p), 'utf8');
const SRC = read('public', 'release-leases.js');
const RULE = 'Rule #541 (replaces #292)';

/** @returns {Promise<void>} Lets queued promise callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A fake server behind `tcFetch`: canned answers per route, every call
 * recorded, writes optionally held open until the test releases them.
 * @param {object} [over] - Per-route answer overrides `{ 'METHOD url': {ok, status, data} }`
 * @returns {{tcFetch: Function, calls: object[], hold: Function}}
 */
function fakeServer(over) {
  const calls = [];
  let holdNext = null;
  const answers = Object.assign({
    'GET /api/auth/me': { ok: true, status: 200, data: { openInstallToken: 'open-token' } },
    'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: false, ratifiedRuleDigest: null }, active: false, trustedBase: { version: '6.8.22' } } },
    'GET /api/release-leases': { ok: true, status: 200, data: { leases: [] } },
    'GET /api/release-leases/reviewer-roles': { ok: true, status: 200, data: {
      grants: [{ projectId: 3, projectName: 'TC-Lane-PRR-A', role: 'prr-a', status: 'active', createdBy: 'operator', createdAt: '2026-12-24T10:00:00Z' }],
      readiness: { ready: false, prrA: { projectId: 3, projectName: 'TC-Lane-PRR-A', role: 'prr-a' }, prrB: null }
    } },
    'GET /api/projects': { ok: true, status: 200, data: { projects: [
      { id: 1, name: 'TC-Lane-PM', engine: 'claude' },
      { id: 2, name: 'TC-Lane-A', engine: 'claude' },
      { id: 3, name: 'TC-Lane-PRR-A', engine: 'claude' },
      { id: 4, name: 'TC-Lane-Arc', engine: 'claude' },
      { id: 5, name: 'Solo', engine: 'codex' },
      { id: 6, name: 'Old-Thing', engine: 'claude', archived: 1 }
    ] } },
    'GET /api/coordinator-roles': { ok: true, status: 200, data: { roles: [
      { projectId: 4, role: 'architect', status: 'active' },
      { projectId: 1, role: 'pm', status: 'active' },
      { projectId: 2, role: 'architect', status: 'revoked' }
    ] } },
    'POST /api/release-leases/reviewer-roles': { ok: true, status: 201, data: { grant: { ok: true } } },
    'POST /api/release-leases': { ok: true, status: 201, data: { lease: { leaseId: 'L1' } } },
    'PUT /api/release-leases/policy': { ok: true, status: 200, data: { policy: {} } }
  }, over || {});
  return {
    calls,
    /** Hold the next matching write open; returns a release function. */
    hold(key) { let release; const gate = new Promise((done) => { release = done; }); holdNext = { key, gate }; return () => release(); },
    async tcFetch(url, opts) {
      const method = (opts && opts.method) || 'GET';
      const key = `${method} ${url}`;
      calls.push({ method, url, body: opts && opts.body ? JSON.parse(opts.body) : undefined, headers: opts && opts.headers });
      if (holdNext && holdNext.key === key) { const gate = holdNext.gate; holdNext = null; await gate; }
      const a = answers[key] || { ok: false, status: 404, data: { error: `no route ${key}`, code: 'NOT_FOUND' } };
      return { ok: a.ok, status: a.status, json: async () => JSON.parse(JSON.stringify(a.data)) };
    }
  };
}

/**
 * Load the panel script in a sandbox over a mini DOM with the two anchors
 * it mounts beside; the script mounts itself (readyState is not 'loading').
 * @param {object} [over] - Fake server overrides
 * @returns {object}
 */
function loadPanel(over) {
  const { doc } = makeDocument(['fleetRecoveryToggle', 'fleetRecoveryPanel']);
  doc.head = doc.createElement('head');
  const server = fakeServer(over);
  const toasts = [];
  const timers = [];
  const sandbox = {
    console, Date, URL, Promise, JSON, Number, Math, Object, Array, String, Map, Set,
    document: doc,
    tcFetch: server.tcFetch,
    showToast: (text, kind, ms) => toasts.push({ text, kind, ms }),
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearInterval: () => {},
    setImmediate
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const panel = sandbox.tcReleaseLeasesPanel;
  assert.ok(panel, 'the panel exported itself');
  return { doc, server, toasts, timers, panel, ui: panel._ui, state: panel._state, click: (node) => panel._onClick({ target: node }) };
}

/** @param {object} select @returns {object[]} Every option, through optgroups. */
function optionsOf(select) {
  const out = [];
  for (const child of select.childNodes) {
    if (child.tagName === 'OPTGROUP') for (const o of child.childNodes) out.push(Object.assign({ group: child.getAttribute('label') }, o));
    else out.push(Object.assign({ group: null }, child));
  }
  return out.map((o) => ({ value: o.value, label: o.textContent, disabled: Boolean(o.disabled), group: o.group, title: o.getAttribute('title') || '' }));
}

/** @param {object} node @returns {string} The node's own text plus its descendants'. */
const textOf = (node) => node.text;

describe('Release Leases panel (#4036) — wording, dropdowns, feedback, refresh-safe forms', () => {
  it('mounts beside the Recovery anchors, builds the forms once, and speaks in seats and lanes', async () => {
    const { doc, ui, panel } = loadPanel();
    const toggle = doc.getElementById('releaseLeasesToggle');
    assert.ok(toggle && toggle.textContent === 'Leases');
    assert.match(toggle.title, /named seat \(lane\) approve/);
    assert.equal(ui.built, true);
    const panelNode = doc.getElementById('releaseLeasesPanel');
    const text = textOf(panelNode);
    assert.match(text, /Seat \(lane\)/);
    assert.match(text, /Approver seat \(lane\)/);
    assert.doesNotMatch(text, /project name/i, 'the Operator no longer reads "project" where a seat is meant');
    assert.match(text, new RegExp(RULE.replace(/[()]/g, '\\$&')));
    assert.doesNotMatch(text, /Rule #292 policy gate/);
    assert.equal(ui.roleSeat.tagName, 'SELECT');
    assert.equal(ui.mintApprover.tagName, 'SELECT');
    assert.equal(ui.roleSeat.getAttribute('id'), 'rlRoleProject');
    assert.equal(ui.mintApprover.getAttribute('id'), 'rlMintApprover');
    assert.equal(ui.roleNote.getAttribute('placeholder'), 'why this seat reviews');
    // A second render never rebuilds: the same nodes stay.
    const before = ui.mintVersions;
    panel.render();
    assert.equal(ui.mintVersions, before);
  });

  it('populates both seat dropdowns from the live project list, grouped by fleet, with the ineligible seats greyed and explained', async () => {
    const { panel, ui, server } = loadPanel();
    panel.setOpen(true);
    await settle(); await settle();
    assert.ok(server.calls.some((c) => c.url === '/api/projects'), 'the seat list is read');
    assert.ok(server.calls.some((c) => c.url === '/api/coordinator-roles'), 'the coordinator roles are read');
    const roleOpts = optionsOf(ui.roleSeat);
    assert.equal(roleOpts[0].value, '');
    assert.match(roleOpts[0].label, /Choose a seat/);
    const names = roleOpts.slice(1).map((o) => o.label.split(' ')[0]);
    assert.deepEqual(names, ['TC-Lane-A', 'TC-Lane-Arc', 'TC-Lane-PM', 'TC-Lane-PRR-A', 'Solo'], 'TC-Lane seats first in their fleet group, the lone seat after; the archived one is gone');
    const byName = (n) => roleOpts.find((o) => o.label.startsWith(`${n} `) || o.label === n);
    assert.equal(byName('TC-Lane-A').group, 'TC-Lane Fleet', 'named as the sidebar names it');
    assert.equal(byName('TC-Lane-PRR-A').group, 'TC-Lane Fleet', 'a two-dash seat name still lands in its fleet (the sidebar\'s head + common-prefix rule)');
    assert.equal(byName('Solo').group, null);
    assert.equal(byName('TC-Lane-Arc').disabled, true, 'an Architect cannot be a PRR reviewer');
    assert.match(byName('TC-Lane-Arc').title, /Architect may not also be a PRR reviewer/);
    assert.match(byName('TC-Lane-Arc').label, /Architect — ineligible/);
    assert.match(byName('TC-Lane-PM').label, /\(PM\)/, 'the PM is annotated, not greyed');
    assert.equal(byName('TC-Lane-PM').disabled, false);
    // Granting prr-a (the default): the current prr-a holder is marked, not greyed.
    assert.equal(byName('TC-Lane-PRR-A').disabled, false);
    assert.match(byName('TC-Lane-PRR-A').title, /already holds prr-a/);
    // Switching the role to prr-b: the prr-a holder would be refused (one role per seat).
    ui.roleKind.value = 'prr-b';
    ui.roleKind.dispatch('change');
    const afterSwitch = optionsOf(ui.roleSeat).find((o) => o.label.startsWith('TC-Lane-PRR-A'));
    assert.equal(afterSwitch.disabled, true);
    assert.match(afterSwitch.title, /holds prr-a; revoke it first/);
    // The approver dropdown: reviewers and the Architect cannot approve their own gate.
    const appr = optionsOf(ui.mintApprover);
    const a = (n) => appr.find((o) => o.label.startsWith(n));
    assert.match(appr[0].label, /Choose the approver seat/);
    assert.equal(a('TC-Lane-PRR-A').disabled, true);
    assert.match(a('TC-Lane-PRR-A').title, /PRR-A reviewer may not approve/);
    assert.equal(a('TC-Lane-Arc').disabled, true);
    assert.equal(a('TC-Lane-A').disabled, false);
    assert.equal(a('TC-Lane-PM').disabled, false);
    assert.match(ui.mintHint.textContent, /cannot approve its own gate/);
    assert.deepEqual([...panel.fleetOf([{ name: 'Medusa-PM' }, { name: 'Medusa-INT' }, { name: 'Solo' }, { name: 'TC-Lane-PRR-A' }, { name: 'TC-Lane-PRR-B' }]).entries()], [['Medusa-PM', 'Medusa'], ['Medusa-INT', 'Medusa'], ['TC-Lane-PRR-A', 'TC-Lane-PRR'], ['TC-Lane-PRR-B', 'TC-Lane-PRR']]);
    assert.equal(panel.commonDashPrefix(['TC-Lane-PM', 'TC-Lane-PRR-A']), 'TC-Lane');
  });

  it('a background refresh never wipes what the Operator is typing, has selected or has focused (addendum)', async () => {
    const { panel, ui, doc } = loadPanel();
    panel.setOpen(true);
    await settle(); await settle();
    ui.mintApprover.value = '2';
    ui.mintVersions.value = 'v6.8.23, v6.8.24';
    ui.mintNote.value = 'Gate 0 cut, typed slowly';
    ui.mintUses.value = '3';
    ui.roleSeat.value = '5';
    ui.roleNote.value = 'half a sentence';
    ui.policyDigest.value = 'c0ffee';
    ui.mintVersions.focus();
    assert.equal(doc.activeElement, ui.mintVersions);
    const nodesBefore = [ui.mintApprover, ui.mintVersions, ui.mintNote, ui.roleSeat, ui.roleNote, ui.policyDigest];
    // The 30 s poll and a manual Refresh both run refresh().
    await panel.refresh();
    await panel.refresh();
    assert.equal(ui.mintVersions.value, 'v6.8.23, v6.8.24', 'the exact typed value survives');
    assert.equal(ui.mintNote.value, 'Gate 0 cut, typed slowly');
    assert.equal(ui.mintUses.value, '3');
    assert.equal(ui.roleNote.value, 'half a sentence');
    assert.equal(ui.policyDigest.value, 'c0ffee');
    assert.equal(ui.mintApprover.value, '2', 'the selected approver survives the options being rebuilt');
    assert.equal(ui.roleSeat.value, '5');
    assert.equal(doc.activeElement, ui.mintVersions, 'focus stays where it was');
    assert.deepEqual([ui.mintApprover, ui.mintVersions, ui.mintNote, ui.roleSeat, ui.roleNote, ui.policyDigest], nodesBefore, 'the same nodes, never replaced');
    assert.equal(ui.mintVersions.parentNode.parentNode.parentNode, ui.mintCard, 'and still on the panel');
    // A selection the refreshed list no longer offers as eligible falls back to none, nothing else moves.
    ui.mintApprover.value = '3';
    await panel.refresh();
    assert.equal(ui.mintApprover.value, '', 'a now-ineligible pick is not silently kept');
    assert.equal(ui.mintVersions.value, 'v6.8.23, v6.8.24');
  });

  it('a refresh that brings the same seat list leaves the dropdown DOM untouched; a changed list rebuilds it once (#4151)', async () => {
    const { panel, ui, state } = loadPanel();
    panel.setOpen(true);
    await settle(); await settle();
    // The double has no removeChild (clearChildren truncates childNodes), so a
    // rebuild shows as appends plus new node identities; a no-op as neither.
    const watch = (select) => {
      const counts = { append: 0 };
      const append = select.appendChild.bind(select);
      select.appendChild = (child) => { counts.append += 1; return append(child); };
      return counts;
    };
    const nodesOf = (select) => select.childNodes.slice();
    const approverBefore = nodesOf(ui.mintApprover);
    const seatBefore = nodesOf(ui.roleSeat);
    assert.ok(approverBefore.length > 1 && seatBefore.length > 1, 'both dropdowns were populated by the first paint');
    const approverWrites = watch(ui.mintApprover);
    const seatWrites = watch(ui.roleSeat);
    ui.mintApprover.value = '2';
    // The 30 s poll: same answers, same list.
    await panel.refresh();
    await panel.refresh();
    assert.deepEqual(approverWrites, { append: 0 }, 'an unchanged approver list is not rebuilt');
    assert.deepEqual(seatWrites, { append: 0 }, 'an unchanged seat list is not rebuilt');
    assert.ok(nodesOf(ui.mintApprover).every((n, i) => n === approverBefore[i]), 'the very same option nodes are still there');
    assert.ok(nodesOf(ui.roleSeat).every((n, i) => n === seatBefore[i]));
    assert.equal(ui.mintApprover.value, '2', 'and the selection stands');
    // A seat joins: the list differs, so the options are rebuilt, once per dropdown.
    state.seats.push({ id: 7, name: 'TC-Lane-B', engine: 'codex' });
    panel._paint();
    assert.ok(approverWrites.append > 0, 'a changed list is rebuilt');
    assert.ok(nodesOf(ui.mintApprover).every((n) => !approverBefore.includes(n)), 'with fresh option nodes');
    assert.ok(optionsOf(ui.mintApprover).some((o) => o.value === '7' && o.label.startsWith('TC-Lane-B')), 'with the new seat offered');
    assert.equal(ui.mintApprover.value, '2', 'the selection survives the rebuild');
    const afterRebuild = { ...approverWrites };
    panel._paint();
    assert.deepEqual(approverWrites, afterRebuild, 'and the next paint of the same list is again a no-op');
    // A changed label (a seat gains a role) is a change too, even with the same values.
    state.coordinatorRoles.push({ projectId: 7, role: 'architect', status: 'active' });
    panel._paint();
    assert.ok(approverWrites.append > afterRebuild.append, 'a label or eligibility change rebuilds');
    assert.ok(optionsOf(ui.mintApprover).some((o) => o.value === '7' && o.disabled), 'and the new Architect is greyed');
  });

  it('granting a role: the seat id from the dropdown is sent, the button says it is working and the form is disabled until the answer, then a toast, an inline confirmation, a cleared form and a re-read', async () => {
    const { panel, ui, server, toasts, state, click } = loadPanel();
    panel.setOpen(true);
    await settle(); await settle();
    const readsBefore = server.calls.filter((c) => c.url === '/api/release-leases/policy').length;
    ui.roleSeat.value = '2';
    ui.roleKind.value = 'prr-b';
    ui.roleNote.value = 'second reviewer';
    const release = server.hold('POST /api/release-leases/reviewer-roles');
    click(ui.roleGrant);
    await settle();
    assert.equal(state.pending, 'role-grant');
    assert.equal(ui.roleGrant.textContent, 'Granting…');
    assert.equal(ui.roleGrant.getAttribute('aria-busy'), 'true');
    assert.ok(ui.roleGrant.disabled && ui.roleSeat.disabled && ui.mintBtn.disabled && ui.policyEnable.disabled, 'every form control waits');
    assert.equal(ui.roleNote.value, 'second reviewer', 'nothing is cleared before the answer');
    release();
    await settle(); await settle(); await settle();
    const post = server.calls.find((c) => c.method === 'POST' && c.url === '/api/release-leases/reviewer-roles');
    assert.deepEqual(post.body, { projectId: 2, role: 'prr-b', note: 'second reviewer' }, 'the id, not a typed name');
    assert.equal(post.headers['X-TC-Open-Token'], 'open-token');
    assert.equal(state.pending, null);
    assert.equal(ui.roleGrant.textContent, 'Grant role');
    assert.equal(ui.roleGrant.disabled, false);
    assert.equal(ui.roleSeat.value, '', 'the grant form is cleared after success');
    assert.equal(ui.roleNote.value, '');
    assert.match(ui.notice.textContent, /Reviewer role prr-b granted to TC-Lane-A/);
    assert.equal(ui.notice.className, 'rl-notice ok');
    assert.deepEqual(toasts.map((t) => [t.kind, t.text]), [['ok', 'Reviewer role prr-b granted to TC-Lane-A.']]);
    assert.ok(server.calls.filter((c) => c.url === '/api/release-leases/policy').length > readsBefore, 'the panel re-read itself after the write');
  });

  it('a refused mint: the server\'s words inline and in a warning toast, and the form keeps what was typed', async () => {
    const { panel, ui, server, toasts, click } = loadPanel({
      'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: true }, active: true, trustedBase: { version: '6.8.22' } } },
      'POST /api/release-leases': { ok: false, status: 403, data: { error: 'Sign in to mint a release lease.', code: 'FORBIDDEN', recovery: 'sign in as the Operator' } }
    });
    panel.setOpen(true);
    await settle(); await settle();
    assert.equal(ui.mintBtn.disabled, false, 'the policy is active, so minting is offered');
    ui.mintApprover.value = '1';
    ui.mintVersions.value = 'v6.8.23';
    ui.mintNote.value = 'keep me';
    click(ui.mintBtn);
    await settle(); await settle(); await settle();
    const post = server.calls.find((c) => c.method === 'POST' && c.url === '/api/release-leases');
    assert.equal(post.body.approverProjectId, 1);
    assert.deepEqual(post.body.allowedVersions, ['v6.8.23']);
    assert.equal(post.body.ttlMs, 24 * 3600 * 1000);
    assert.match(ui.notice.textContent, /FORBIDDEN: Sign in to mint a release lease\. — sign in as the Operator/);
    assert.equal(ui.notice.className, 'rl-notice error');
    assert.equal(toasts[toasts.length - 1].kind, 'warn');
    assert.equal(ui.mintVersions.value, 'v6.8.23', 'a refused form is not cleared');
    assert.equal(ui.mintNote.value, 'keep me');
    assert.equal(ui.mintApprover.value, '1');
    assert.equal(ui.mintBtn.textContent, 'Mint lease');
  });

  it('a mint or a grant without a chosen seat is refused locally, before any request', async () => {
    const { panel, ui, server, toasts, click } = loadPanel({
      'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: true }, active: true, trustedBase: { version: '6.8.22' } } }
    });
    panel.setOpen(true);
    await settle(); await settle();
    const writes = () => server.calls.filter((c) => c.method !== 'GET').length;
    click(ui.mintBtn);
    await settle();
    assert.equal(writes(), 0);
    assert.match(ui.notice.textContent, /Choose the approver seat \(lane\) first/);
    click(ui.roleGrant);
    await settle();
    assert.equal(writes(), 0);
    assert.match(ui.notice.textContent, /Choose the seat \(lane\) to grant the role to/);
    assert.equal(toasts.length, 2);
    assert.ok(toasts.every((t) => t.kind === 'warn'));
  });

  it('when the seat list cannot be read the panel still works and says so beside the dropdowns', async () => {
    const { panel, ui } = loadPanel({
      'GET /api/projects': { ok: false, status: 403, data: { error: 'Not permitted', code: 'FORBIDDEN' } }
    });
    panel.setOpen(true);
    await settle(); await settle();
    assert.equal(panel._state.error, null, 'the panel itself is not in error');
    assert.match(ui.rolesHint.textContent, /Seat list unavailable: FORBIDDEN: Not permitted/);
    assert.equal(optionsOf(ui.roleSeat).length, 1);
    assert.match(optionsOf(ui.roleSeat)[0].label, /Seat list unavailable/);
  });

  it('when the coordinator roles cannot be read it says so, keeps the last ones it read, and stops saying it once they are back', async () => {
    const roles = { ok: true, status: 200, data: { roles: [{ projectId: 4, role: 'architect', status: 'active' }] } };
    const { panel, ui } = loadPanel({ 'GET /api/coordinator-roles': roles });
    const arc = () => optionsOf(ui.roleSeat).find((o) => o.label.startsWith('TC-Lane-Arc'));
    await panel.refresh();
    assert.equal(arc().disabled, true);
    Object.assign(roles, { ok: false, status: 503, data: { error: 'Store is busy', code: 'BUSY' } });
    await panel.refresh();
    assert.equal(panel._state.error, null, 'the panel itself is not in error');
    for (const hint of [ui.rolesHint, ui.mintHint]) assert.match(hint.textContent, /^Coordinator roles unavailable: BUSY: Store is busy — an Architect's seat may not be greyed/);
    assert.equal(arc().disabled, true, 'a failed read does not make the Architect look eligible');
    Object.assign(roles, { ok: true, status: 200, data: { roles: [] } });
    await panel.refresh();
    for (const hint of [ui.rolesHint, ui.mintHint]) assert.doesNotMatch(hint.textContent, /unavailable/);
    assert.equal(arc().disabled, false);
  });

  it('the revoke buttons in the tables show their own in-flight label and the Refresh button waits with them', async () => {
    const { panel, ui, server, state, click } = loadPanel({
      'GET /api/release-leases': { ok: true, status: 200, data: { leases: [{ leaseId: 'L7', state: 'active', approverProjectName: 'TC-Lane-PM', baseVersion: '6.8.22', allowedVersions: ['v6.8.23'], uses: 0, maxUses: 1, remainingUses: 1, expiresAt: '2099-01-01T00:00:00Z', exercises: [] }] } },
      'POST /api/release-leases/L7/revoke': { ok: true, status: 200, data: { lease: {} } }
    });
    panel.setOpen(true);
    await settle(); await settle();
    assert.match(ui.leases.innerHTML, /Revoke lease/);
    assert.match(ui.leases.innerHTML, /<th>Approver seat<\/th>/);
    const fakeButton = { getAttribute: (n) => ({ 'data-action': 'revoke', 'data-lease-id': 'L7' })[n] || null, disabled: false, parentNode: null };
    const release = server.hold('POST /api/release-leases/L7/revoke');
    click(fakeButton);
    await settle();
    assert.equal(state.pending, 'revoke:L7');
    assert.match(ui.leases.innerHTML, /Revoking…/);
    assert.equal(ui.refreshBtn.disabled, true);
    release();
    await settle(); await settle(); await settle();
    assert.equal(state.pending, null);
    assert.equal(ui.refreshBtn.disabled, false);
    assert.match(ui.notice.textContent, /Lease L7 revoked/);
  });

  it('an exercised lease shows the shipped audit line from the fields the server sends, and a revoked lease shows its reason or a dash (PRR-B R1 B1 + N2)', async () => {
    // THE MUTATION THIS CATCHES: reading a field `_rowToExercise` does not
    // expose (`exercisedBy`) renders "by undefined" for every exercise.
    const exercise = { exerciseId: 'X1', leaseId: 'L8', decisionId: 'D-42', callerProjectId: 7, requesterProjectId: 1, prNumber: 4047, headSha: '64d2f6c8b3fb2d62e8e1f25038a3a7286708fd82', treeSha: '575b1650b7f8601766214cfbc603a12edff70b1e', version: 'v6.8.23', receiptIds: { prrA: 'R-A1', prrB: 'R-B1', architect: 'R-ARC1' }, recordedAt: '2026-12-24T19:00:00Z' };
    const { panel, ui } = loadPanel({
      'GET /api/release-leases': { ok: true, status: 200, data: { leases: [
        { leaseId: 'L8', state: 'exhausted', approverProjectName: 'TC-Lane-PM', baseVersion: '6.8.22', allowedVersions: ['v6.8.23'], uses: 1, maxUses: 1, remainingUses: 0, expiresAt: '2099-01-01T00:00:00Z', revokedAt: null, revokeReason: null, exercises: [exercise] },
        { leaseId: 'L9', state: 'revoked', approverProjectName: 'TC-Lane-PM', baseVersion: '6.8.22', allowedVersions: ['v6.8.23'], uses: 0, maxUses: 1, remainingUses: 1, expiresAt: '2099-01-01T00:00:00Z', revokedAt: '2026-12-24T20:00:00Z', revokeReason: 'wrong approver seat', exercises: [] },
        { leaseId: 'L10', state: 'revoked', approverProjectName: 'TC-Lane-PM', baseVersion: '6.8.22', allowedVersions: ['v6.8.23'], uses: 0, maxUses: 1, remainingUses: 1, expiresAt: '2099-01-01T00:00:00Z', revokedAt: '2026-12-24T20:30:00Z', revokeReason: null, exercises: [] },
        { leaseId: 'L11', state: 'expired', approverProjectName: 'TC-Lane-PM', baseVersion: '6.8.22', allowedVersions: ['v6.8.23'], uses: 0, maxUses: 1, remainingUses: 1, expiresAt: '2020-01-01T00:00:00Z', revokedAt: null, revokeReason: null, exercises: [] }
      ] } }
    });
    panel.setOpen(true);
    await settle(); await settle();
    const html = ui.leases.innerHTML;
    assert.match(html, /2026-12-24T19:00:00Z — <code>v6\.8\.23<\/code> PR #4047 head <code>64d2f6c8b3fb<\/code> tree <code>575b1650b7f8<\/code> by project 7 for decision <code>D-42<\/code> \(receipts R-A1, R-B1, R-ARC1\)/);
    assert.doesNotMatch(html, /undefined/, 'no field the server does not send is read');
    assert.match(html, /revoked 2026-12-24T20:00:00Z — wrong approver seat/);
    assert.match(html, /revoked 2026-12-24T20:30:00Z<\/td>/, 'a revoked lease with no reason shows the time alone');
    assert.match(html, /<td>—<\/td>/, 'an expired, never-revoked lease shows a dash, not an empty cell');
  });

  it('a coordinator seat the server reports as project-manager is labelled PM, like one reported as pm (PRR-A note)', async () => {
    const { panel, ui } = loadPanel({
      'GET /api/coordinator-roles': { ok: true, status: 200, data: { roles: [
        { projectId: 1, role: 'project-manager', status: 'active' },
        { projectId: 4, role: 'architect', status: 'active' }
      ] } }
    });
    panel.setOpen(true);
    await settle(); await settle();
    const pm = optionsOf(ui.roleSeat).find((o) => /TC-Lane-PM/.test(o.label));
    assert.ok(pm, 'the PM seat is listed');
    assert.match(pm.label, /\bPM\b/);
    assert.doesNotMatch(pm.label, /project-manager/);
  });

  it('bare X.Y.Z versions get their v before the POST, the hint previews it as typed, and anything else is left for the server (addendum #2)', async () => {
    const { panel, ui, server, click } = loadPanel({
      'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: true }, active: true, trustedBase: { version: '6.8.22' } } }
    });
    // Arrays cross the vm realm: compare their contents, not their prototype.
    const norm = (raw) => Array.from(panel.normalizeVersionTokens(raw));
    assert.deepEqual(norm('6.8.23, v6.8.24 ,6.8.23  6.8.25'), ['v6.8.23', 'v6.8.24', 'v6.8.25']);
    assert.deepEqual(norm(' 6.8 , v6.8.26-rc1, ,'), ['6.8', 'v6.8.26-rc1'], 'what is not a bare X.Y.Z is sent as typed');
    assert.deepEqual(norm(''), []);
    panel.setOpen(true);
    await settle(); await settle();
    assert.match(ui.versionsHint.textContent, /Versions as vX\.Y\.Z/);
    ui.mintVersions.value = '6.8.23, v6.8.24';
    ui.mintVersions.dispatch('input');
    assert.equal(ui.versionsHint.textContent, 'Will send: v6.8.23, v6.8.24 (a bare X.Y.Z gets its v)');
    ui.mintVersions.value = 'v6.8.23';
    ui.mintVersions.dispatch('input');
    assert.equal(ui.versionsHint.textContent, 'Will send: v6.8.23');
    ui.mintVersions.value = '6.8.23, 6.8.24';
    ui.mintApprover.value = '2';
    click(ui.mintBtn);
    await settle(); await settle(); await settle();
    const post = server.calls.find((c) => c.method === 'POST' && c.url === '/api/release-leases');
    assert.deepEqual(post.body.allowedVersions, ['v6.8.23', 'v6.8.24'], 'the server receives vX.Y.Z');
    // A token the server will refuse is sent as typed; the refusal is the server's.
    const refused = loadPanel({
      'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: true }, active: true, trustedBase: { version: '6.8.22' } } },
      'POST /api/release-leases': { ok: false, status: 400, data: { error: 'Refused allowed version: "6.8" is not an exact vX.Y.Z version.', code: 'RELEASE_LEASE_VERSION_REFUSED' } }
    });
    refused.panel.setOpen(true);
    await settle(); await settle();
    refused.ui.mintVersions.value = '6.8';
    refused.ui.mintApprover.value = '2';
    refused.click(refused.ui.mintBtn);
    await settle(); await settle(); await settle();
    const bad = refused.server.calls.find((c) => c.method === 'POST' && c.url === '/api/release-leases');
    assert.deepEqual(bad.body.allowedVersions, ['6.8']);
    assert.match(refused.ui.notice.textContent, /RELEASE_LEASE_VERSION_REFUSED/);
    assert.equal(refused.ui.mintVersions.value, '6.8', 'kept for correction');
  });

  it('every seat picker on the panel is a select; the only text inputs are the non-picker fields (reinforcement)', () => {
    const { doc } = loadPanel();
    const panelNode = doc.getElementById('releaseLeasesPanel');
    const inputs = [];
    const walk = (n) => { for (const c of n.childNodes || []) { if (c.tagName === 'INPUT') inputs.push(c.getAttribute('id') || c.getAttribute('type')); walk(c); } };
    walk(panelNode);
    assert.deepEqual(inputs.sort(), ['rlMintNote', 'rlMintTtl', 'rlMintUses', 'rlMintVersions', 'rlPolicyDigest', 'rlPolicyReceipt', 'rlRoleNote'].sort());
    const selects = [];
    const walkS = (n) => { for (const c of n.childNodes || []) { if (c.tagName === 'SELECT') selects.push(c.getAttribute('id')); walkS(c); } };
    walkS(panelNode);
    assert.deepEqual(selects.sort(), ['rlMintApprover', 'rlRoleKind', 'rlRoleProject']);
  });

  it('the page script never names the old rule alone, and reads seats from the two routes the panel declares', () => {
    assert.doesNotMatch(SRC.replace(/replaces #292/g, ''), /#292/);
    assert.match(SRC, /'\/api\/projects'/);
    assert.match(SRC, /'\/api\/coordinator-roles'/);
    assert.doesNotMatch(SRC, /panel\.innerHTML\s*=/, 'the panel is never rebuilt wholesale after mount');
  });
});

describe('Release Leases panel (#4254) — Renew fills the Mint form and sends nothing', () => {
  const HOUR = 3600 * 1000;
  /**
   * A lease row as the route sends it: minted on 6.8.20 for 48 hours.
   * @param {object} [over]
   * @returns {object}
   */
  const lease = (over) => ({
    leaseId: 'L1', state: 'exhausted', approverProjectId: 2, approverProjectName: 'TC-Lane-A', baseVersion: '6.8.20',
    allowedVersions: ['v6.8.21', 'v6.8.23', 'v6.8.24'], uses: 3, maxUses: 3, remainingUses: 0,
    createdAt: '2026-12-20T10:00:00.000Z', expiresAt: '2026-12-22T10:00:00.000Z', revokedAt: null, revokeReason: null, exercises: [], ...over
  });

  /**
   * An open panel over these leases, policy active, trusted base 6.8.22.
   * @param {object[]} leases
   * @param {object} [over] - Fake server overrides
   * @returns {Promise<object>} The panel plus `renew(id)` and `writes()`
   */
  async function open(leases, over) {
    const t = loadPanel({
      'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: true }, active: true, trustedBase: { version: '6.8.22' } } },
      'GET /api/release-leases': { ok: true, status: 200, data: { leases } }, ...over
    });
    t.panel.setOpen(true);
    await settle(); await settle();
    t.renew = (id) => t.click({ getAttribute: (n) => ({ 'data-action': 'renew', 'data-lease-id': id })[n] || null, disabled: false, parentNode: null });
    t.writes = () => t.server.calls.filter((c) => c.method !== 'GET');
    return t;
  }

  it('offers Renew on every lease, whatever its state, and disables it while a write is in flight', async () => {
    const states = ['active', 'exhausted', 'expired', 'revoked'];
    const { ui, state, panel } = await open(states.map((s) => lease({ leaseId: `L-${s}`, state: s })));
    for (const s of states) {
      assert.match(ui.leases.innerHTML, new RegExp(`data-action="renew" data-lease-id="L-${s}"[^>]*nothing is sent">Renew</button>`));
    }
    assert.doesNotMatch(ui.leases.innerHTML, /data-action="renew"[^>]* disabled>/);
    state.pending = 'mint';
    panel._paint();
    assert.equal((ui.leases.innerHTML.match(/data-action="renew"[^>]* disabled>/g) || []).length, states.length);
  });

  it('fills approver, versions still ahead of the live base, uses and duration, says what it left out, and sends no request until Mint is pressed', async () => {
    const t = await open([lease({ allowedVersions: ['v6.8.21', 'v6.8.22', 'v6.8.23', 'v6.8.24', 'v6.9.30', 'v7.8.30'] })]);
    const before = t.server.calls.length;
    t.ui.mintNote.value = 'typed before';
    t.renew('L1');
    await settle(); await settle();
    assert.equal(t.server.calls.length, before, 'Renew itself asks the server nothing');
    assert.equal(t.ui.mintApprover.value, '2');
    assert.equal(t.ui.mintVersions.value, 'v6.8.23, v6.8.24');
    assert.equal(t.ui.mintUses.value, '3', 'the old limit, not what was left of it');
    assert.equal(t.ui.mintTtl.value, '48');
    assert.equal(t.ui.mintNote.value, 'typed before', 'the note is the Operator\'s');
    assert.match(t.ui.renewHint.textContent, /Filled in from lease L1\. Nothing has been sent/);
    assert.match(t.ui.renewHint.textContent, /Left out, not a forward patch of the trusted base 6\.8\.22: v6\.8\.21, v6\.8\.22, v6\.9\.30, v7\.8\.30\./);
    assert.match(t.ui.versionsHint.textContent, /^Will send: v6\.8\.23, v6\.8\.24/);
    assert.equal(t.doc.activeElement, t.ui.mintCard, 'the keyboard and a screen reader land on the form');

    // The 30 s poll keeps the filled form and its explanation.
    await t.panel.refresh();
    assert.equal(t.ui.mintVersions.value, 'v6.8.23, v6.8.24');
    assert.equal(t.ui.mintApprover.value, '2');
    assert.match(t.ui.renewHint.textContent, /Filled in from lease L1/);

    t.click(t.ui.mintBtn);
    await settle(); await settle(); await settle();
    assert.equal(t.writes().length, 1, 'one mint, sent by the Mint button');
    const { requestId, ...body } = t.writes()[0].body;
    assert.ok(requestId, 'a new lease, with a request id of its own');
    assert.deepEqual(body, { approverProjectId: 2, allowedVersions: ['v6.8.23', 'v6.8.24'], maxUses: 3, ttlMs: 48 * HOUR, note: 'typed before' });
    assert.equal(t.ui.renewHint.textContent, '', 'the explanation goes with the form it was about');
  });

  it('leaves the approver empty, with the reason, when that seat may not approve or is gone', async () => {
    const t = await open([
      lease({ leaseId: 'L-prr', approverProjectId: 3, approverProjectName: 'TC-Lane-PRR-A' }),
      lease({ leaseId: 'L-gone', approverProjectId: 99, approverProjectName: null })
    ]);
    t.ui.mintApprover.value = '1';
    t.renew('L-prr');
    assert.equal(t.ui.mintApprover.value, '', 'an earlier pick does not stand in for it');
    assert.match(t.ui.renewHint.textContent, /TC-Lane-PRR-A cannot approve now \(a PRR-A reviewer may not approve its own gate\)/);
    t.renew('L-gone');
    assert.equal(t.ui.mintApprover.value, '');
    assert.match(t.ui.renewHint.textContent, /Project 99 is not in the seat list any more/);
    const unread = await open([lease()], { 'GET /api/projects': { ok: false, status: 403, data: { error: 'Not permitted' } } });
    unread.renew('L1');
    assert.match(unread.ui.renewHint.textContent, /The seat list cannot be read/);
  });

  it('fills in no version, and says why, when none is ahead of the base or the base cannot be read', async () => {
    const t = await open([lease({ allowedVersions: ['v6.8.21'] })]);
    t.ui.mintVersions.value = 'v6.8.30';
    t.renew('L1');
    assert.equal(t.ui.mintVersions.value, '');
    assert.match(t.ui.renewHint.textContent, /Left out[^.]*6\.8\.22: v6\.8\.21\. No version is left/);
    const blind = await open([lease()], { 'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: true }, active: true, trustedBase: { version: null, error: 'unreadable' } } } });
    blind.renew('L1');
    assert.equal(blind.ui.mintVersions.value, '', 'without a base no version can be called a forward patch');
    assert.match(blind.ui.renewHint.textContent, /The trusted base cannot be read/);
  });

  it('keeps the hours inside what the form allows, and falls back to 24 when the old lease\'s dates cannot be read', async () => {
    const t = await open([
      lease({ leaseId: 'L-long', expiresAt: '2027-12-20T10:00:00.000Z' }),
      lease({ leaseId: 'L-short', expiresAt: '2026-12-20T10:45:00.000Z' }),
      lease({ leaseId: 'L-odd', createdAt: undefined })
    ]);
    const hours = (id) => { t.renew(id); return t.ui.mintTtl.value; };
    assert.equal(hours('L-long'), '720');
    assert.equal(hours('L-short'), '1');
    assert.equal(hours('L-odd'), '24');
    assert.match(t.ui.renewHint.textContent, /the TTL is the usual 24 hours/);
  });
});

describe('Rule #541 (replaces #292) — the prose rename (#4036, A6822-G4 C5)', () => {
  const NOTE = 'ratified as Rule #541, replacing #292';
  for (const f of ['public/release-leases.js', 'lib/release-leases.js', 'lib/decision-routing.js']) {
    it(`${f} says "${RULE}" and never a bare Rule #292`, () => {
      const text = read(...f.split('/'));
      assert.ok(text.includes(RULE), `${f} carries the new wording`);
      assert.doesNotMatch(text.replace(/replaces #292/g, ''), /Rule #292|#292 (?:policy|gate|amendment|digest)/);
    });
  }
  // Release notes are history: their "Rule #292" wording stays as it shipped,
  // and a ratification note sits beside it (Architect pre-R-Gate note).
  for (const f of ['docs/releases/v6.8.20.md', 'docs/releases/v6.8.21.md', 'docs/releases/v6.8.22.md']) {
    it(`${f} keeps its historical Rule #292 wording and carries the ratification note`, () => {
      const text = read(...f.split('/'));
      assert.match(text, /Rule #292 amendment/, 'the shipped wording is untouched');
      assert.ok(text.includes(NOTE), `${f} carries "${NOTE}"`);
      assert.ok(text.includes('2026-12-24'), 'the note is dated');
    });
  }
  it('FEATURES.md is not edited on a lane branch (A-CHANGELOG-1): its note travels in the PR description', () => {
    // The branch leaves the file as main has it; the one-line rename is pasted into the PR for W-REC.
    assert.match(read('FEATURES.md'), /Operator-minted Release Leases, off by default \(#3831\)/);
  });
  it('the gate\'s logic is untouched: the policy field names and refusal codes are as before', () => {
    const lib = read('lib', 'release-leases.js');
    assert.match(lib, /ratifiedRuleDigest/);
    assert.match(lib, /RELEASE_LEASE_POLICY_DISABLED/);
    const routing = read('lib', 'decision-routing.js');
    assert.match(routing, /route\('PUT', '\/api\/release-leases\/policy'/);
  });
});
