'use strict';

/*
 * #4048 — the Release Leases panel's in-flight guard and idempotency key, on
 * the shipped script (public/release-leases.js) as #4047 rebuilt it: one
 * click sends one mint with a fresh client `requestId`; while it is in
 * flight every action button is disabled, Mint reads "Minting…", and a second
 * click sends nothing; after the answer the buttons come back and the next
 * click carries a new key. Small tier: no spawn, no network, no timers.
 *
 * The document is test/_mini-dom.js, the same double the panel's own suite
 * (test/release-leases-panel.test.js) runs on, so what this file proves is
 * the panel the Operator gets, not a sketch of it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'release-leases.js'), 'utf8');

/** @returns {Promise<void>} Lets queued promise callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A fake server: canned answers per `METHOD url`, the mint POST held open
 * until released, every call recorded.
 * @returns {object}
 */
function fakeServer() {
  const calls = [];
  const held = [];
  const answers = {
    'GET /api/auth/me': { ok: true, status: 200, data: { openInstallToken: 'open-token' } },
    'GET /api/release-leases/policy': { ok: true, status: 200, data: { policy: { policyEnabled: true, ratifiedRuleDigest: 'd'.repeat(64) }, active: true, trustedBase: { version: '6.8.22' } } },
    'GET /api/release-leases': { ok: true, status: 200, data: { leases: [{ leaseId: 'L1', state: 'active', approverProjectName: 'TC-Lane-A', baseVersion: '6.8.22', allowedVersions: ['v6.8.23'], uses: 0, maxUses: 1, remainingUses: 1, expiresAt: '2099-01-01T00:00:00Z', exercises: [] }] } },
    'GET /api/release-leases/reviewer-roles': { ok: true, status: 200, data: { grants: [], readiness: { ready: false, prrA: null, prrB: null } } },
    'GET /api/projects': { ok: true, status: 200, data: { projects: [{ id: 1, name: 'TC-Lane-PM', engine: 'claude' }, { id: 2, name: 'TC-Lane-A', engine: 'claude' }] } },
    'GET /api/coordinator-roles': { ok: true, status: 200, data: { roles: [{ projectId: 1, role: 'pm', status: 'active' }] } },
    'POST /api/release-leases': { ok: true, status: 201, data: { lease: { leaseId: 'L2' } } }
  };
  return {
    calls,
    held,
    async tcFetch(url, opts) {
      const method = (opts && opts.method) || 'GET';
      const key = `${method} ${url}`;
      calls.push({ method, url, body: opts && opts.body ? JSON.parse(opts.body) : undefined });
      if (key === 'POST /api/release-leases') await new Promise((resolve) => held.push(resolve));
      const a = answers[key] || { ok: false, status: 404, data: { error: `no route ${key}`, code: 'NOT_FOUND' } };
      return { ok: a.ok, status: a.status, json: async () => JSON.parse(JSON.stringify(a.data)) };
    }
  };
}

/**
 * Load the shipped panel over the mini-DOM with the fake server.
 * @returns {object}
 */
function loadPanel() {
  const { doc } = makeDocument(['fleetRecoveryToggle', 'fleetRecoveryPanel']);
  doc.head = doc.createElement('head');
  const server = fakeServer();
  const sandbox = {
    console, Date, URL, Promise, JSON, Number, Math, Object, Array, String, Map, Set, setImmediate,
    document: doc,
    tcFetch: server.tcFetch,
    showToast() {},
    crypto: { randomUUID: () => `uuid-${Math.random().toString(16).slice(2, 10)}` },
    setInterval: () => 1,
    clearInterval() {}
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const panel = sandbox.tcReleaseLeasesPanel;
  assert.ok(panel, 'the panel exported itself');
  const button = (action, extra) => ({ getAttribute: (n) => Object.assign({ 'data-action': action }, extra || {})[n] || null, disabled: false, parentNode: null });
  const click = (action, extra) => panel._onClick({ target: button(action, extra) });
  const posts = () => server.calls.filter((c) => c.method === 'POST');
  return { panel, ui: panel._ui, state: panel._state, server, click, posts };
}

describe('Release Leases panel — one click, one mint, nothing while it is in flight (#4048, on the #4047 panel)', () => {
  it('sends a fresh requestId with every mint, disables every action button until the answer, and ignores a second click meanwhile', async () => {
    const t = loadPanel();
    t.panel.setOpen(true);
    await settle(); await settle();
    assert.equal(t.state.pending, null);
    assert.equal(t.ui.mintBtn.disabled, false, 'the policy is active: Mint is live');
    assert.equal(t.ui.mintBtn.textContent, 'Mint lease');
    t.ui.mintApprover.value = '2';
    t.ui.mintVersions.value = 'v6.8.23';

    t.click('mint');
    await settle();
    assert.equal(t.posts().length, 1, 'one mint went out');
    const first = t.posts()[0].body;
    assert.match(first.requestId, /^uuid-[0-9a-f]+$/, 'a client-generated key rides along');
    assert.equal(first.approverProjectId, 2);
    assert.deepEqual(Array.from(first.allowedVersions), ['v6.8.23']);
    assert.equal(t.state.pending, 'mint');
    assert.equal(t.ui.mintBtn.disabled, true, 'Mint is disabled in flight');
    assert.equal(t.ui.mintBtn.textContent, 'Minting…', 'and says so');
    assert.equal(t.ui.refreshBtn.disabled, true, 'Refresh waits with it');
    assert.equal(t.ui.policyEnable.disabled, true, 'the policy buttons are disabled');
    assert.equal(t.ui.policyDisable.disabled, true);
    assert.equal(t.ui.roleGrant.disabled, true, 'Grant role is disabled');
    assert.match(t.ui.leases.innerHTML, /data-lease-id="L1" disabled>/, 'Revoke lease is disabled');

    t.click('mint');
    t.click('revoke', { 'data-lease-id': 'L1' });
    t.click('policy-disable');
    t.click('role-grant');
    t.click('renew', { 'data-lease-id': 'L1' });
    assert.equal(t.ui.renewHint.textContent, '', 'Renew does not rewrite a form that is being sent');
    await settle();
    assert.equal(t.posts().length, 1, 'still one request in flight: nothing else was sent');
    assert.equal(t.server.held.length, 1);

    t.server.held[0]();
    await settle(); await settle(); await settle(); await settle();
    assert.equal(t.state.pending, null, 'the answer re-enables the panel');
    assert.equal(t.ui.mintBtn.disabled, false);
    assert.equal(t.ui.mintBtn.textContent, 'Mint lease');
    assert.equal(t.ui.refreshBtn.disabled, false);
    assert.match(t.ui.leases.innerHTML, /data-lease-id="L1">Revoke lease</);
    assert.match(t.ui.notice.textContent, /Release lease minted for TC-Lane-A/);

    // The panel clears the mint form once its own write succeeds (#4047), so
    // the next mint is filled in again, as the Operator would.
    assert.equal(t.ui.mintVersions.value, '', 'the form was cleared by the successful mint');
    t.ui.mintApprover.value = '2';
    t.ui.mintVersions.value = 'v6.8.23';
    t.click('mint');
    await settle();
    assert.equal(t.posts().length, 2, 'the next click is a new mint');
    assert.notEqual(t.posts()[1].body.requestId, first.requestId, 'with a new key');
    t.server.held[1]();
    await settle(); await settle();
  });

  it('a disabled button, or a click with no action, never reaches a write', async () => {
    const t = loadPanel();
    t.panel.setOpen(true);
    await settle(); await settle();
    t.ui.mintApprover.value = '2';
    t.ui.mintVersions.value = 'v6.8.23';
    t.panel._onClick({ target: { getAttribute: (n) => (n === 'data-action' ? 'mint' : null), disabled: true, parentNode: null } });
    t.panel._onClick({ target: { getAttribute: () => null, parentNode: null } });
    t.panel._onClick({ target: null });
    await settle();
    assert.equal(t.posts().length, 0);
  });

  it('the shipped script carries the key and the guard where the ruling put them', () => {
    assert.match(SRC, /requestId: newRequestId\(\)/);
    assert.match(SRC, /if \(state\.pending\) return;/);
    assert.match(SRC, /randomUUID/);
  });
});
