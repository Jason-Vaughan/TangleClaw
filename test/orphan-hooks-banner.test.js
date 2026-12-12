'use strict';

/*
 * Frontend regression tests for #145 chunk 2 — the dashboard orphan-hooks
 * banner. landing.js is the host (loadProjects + state init); index.html
 * carries the banner markup; style.css carries the visual treatment.
 *
 * Source-level structural assertions are the pragmatic way to lock in the
 * contract — same pattern used for the silentPrime modal in
 * test/settings-modal-silentprime.test.js.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('Dashboard orphan-hooks banner (#145, chunk 2)', () => {
  let html, css, js;

  before(() => {
    html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    js = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
  });

  describe('markup', () => {
    it('renders an orphanHooksBanner element inside projectsContainer, hidden by default', () => {
      assert.match(html, /<main id="projectsContainer"[\s\S]*?id="orphanHooksBanner"[^>]*class="orphan-banner hidden"/);
    });

    it('banner declares role=alert for assistive tech', () => {
      assert.match(html, /id="orphanHooksBanner"[^>]*role="alert"/);
    });

    it('banner has a Repair All button and a Details button with stable ids', () => {
      assert.match(html, /id="orphanHooksRepairBtn"/);
      assert.match(html, /id="orphanHooksDetailsBtn"/);
    });

    it('banner exposes a text slot for the count message', () => {
      assert.match(html, /id="orphanHooksBannerText"/);
    });
  });

  describe('CSS', () => {
    it('amber warning treatment + .hidden toggling', () => {
      assert.match(css, /\.orphan-banner\s*\{[\s\S]*?background:\s*var\(--amber\)/);
      assert.match(css, /\.orphan-banner\.hidden\s*\{\s*display:\s*none/);
    });
  });

  describe('landing.js wiring', () => {
    /**
     * Run one or more lifted landing.js functions together against a fresh
     * mini-dom + fake state/api/window, and return everything a test might
     * want to inspect.
     * @param {string[]} decls - `liftDeclaration` anchors, e.g. `['function renderOrphanHooksBanner(']`.
     * @param {object} [overrides] - `{state, api, apiMutate, confirmReturns, loadProjectsCalls}`.
     */
    function harness(decls, overrides = {}) {
      const { doc, ids } = makeDocument(['orphanHooksBanner', 'orphanHooksBannerText', 'orphanHooksRepairBtn', 'orphanHooksDetailsBtn']);
      ids.orphanHooksBanner.classList.add('hidden');
      const toasts = [];
      const alerts = [];
      const consoleErrors = [];
      const loadProjectsCalls = [];
      const state = Object.assign({ orphanHooks: null, orphanHooksRepairInFlight: false }, overrides.state);
      const confirmCalls = [];
      const sandbox = {
        document: doc,
        state,
        api: overrides.api || (async () => ({ projectsWithOrphans: [] })),
        apiMutate: overrides.apiMutate || (async () => ({ repaired: [] })),
        showToast: (msg, kind, ms) => toasts.push({ msg, kind, ms }),
        loadProjects: async () => { loadProjectsCalls.push(true); },
        window: {
          confirm: (msg) => { confirmCalls.push(msg); return overrides.confirmReturns === undefined ? true : overrides.confirmReturns; },
          alert: (msg) => alerts.push(msg)
        },
        console: { error: (...a) => consoleErrors.push(a) }
      };
      const names = Object.keys(sandbox);
      const src = decls.map((d) => liftDeclaration(js, d)).join('\n');
      const fns = new Function(...names, `${src}\nreturn { renderOrphanHooksBanner, loadOrphanHooksInventory, repairAllOrphanHooks, showOrphanHooksDetails, wireOrphanHooksBanner };`)(...names.map((k) => sandbox[k]));
      return { fns, state, ids, toasts, alerts, consoleErrors, loadProjectsCalls, confirmCalls };
    }

    const DECLS = [
      // #3655: loadOrphanHooksInventory now coalesces same-tab in-flight
      // callers — a free function/variable reference this lift must
      // supply too.
      'const _inFlightByUrl', 'function coalesceInFlight(',
      'async function loadOrphanHooksInventory(', 'function renderOrphanHooksBanner(',
      'async function repairAllOrphanHooks(', 'function showOrphanHooksDetails(', 'function wireOrphanHooksBanner('];

    it('renderOrphanHooksBanner hides on the null initial state (first-render does not throw)', () => {
      const { fns, ids } = harness(DECLS);
      assert.doesNotThrow(() => fns.renderOrphanHooksBanner());
      assert.equal(ids.orphanHooksBanner.classList.contains('hidden'), true);
    });

    it('loadOrphanHooksInventory fetches the scan endpoint and re-renders the banner', async () => {
      const calls = [];
      const { fns, ids } = harness(DECLS, {
        api: async (url) => { calls.push(url); return { projectsWithOrphans: [{ name: 'p1' }] }; }
      });
      await fns.loadOrphanHooksInventory();
      assert.deepEqual(calls, ['/api/projects/orphan-hooks-scan']);
      assert.equal(ids.orphanHooksBanner.classList.contains('hidden'), false, 'the fetched inventory must re-render the banner');
    });

    it('renderOrphanHooksBanner hides on empty inventory, shows + populates a singular/plural count otherwise', () => {
      const { fns, ids, state } = harness(DECLS);
      state.orphanHooks = { projectsWithOrphans: [] };
      fns.renderOrphanHooksBanner();
      assert.equal(ids.orphanHooksBanner.classList.contains('hidden'), true);

      state.orphanHooks = { projectsWithOrphans: [{ name: 'p1' }] };
      fns.renderOrphanHooksBanner();
      assert.equal(ids.orphanHooksBanner.classList.contains('hidden'), false);
      assert.match(ids.orphanHooksBannerText.text, /^1 project has orphan/);

      state.orphanHooks = { projectsWithOrphans: [{ name: 'p1' }, { name: 'p2' }] };
      fns.renderOrphanHooksBanner();
      assert.match(ids.orphanHooksBannerText.text, /^2 projects have orphan/);
    });

    it('repairAllOrphanHooks POSTs to the repair endpoint then reloads, gated on the confirm dialog', async () => {
      const mutateCalls = [];
      const { fns, state, loadProjectsCalls } = harness(DECLS, {
        state: { orphanHooks: { projectsWithOrphans: [{ name: 'p1' }] } },
        apiMutate: async (url, method, body) => { mutateCalls.push({ url, method, body }); return { repaired: ['p1'], errors: [] }; }
      });
      await fns.repairAllOrphanHooks();
      assert.deepEqual(mutateCalls, [{ url: '/api/projects/repair-orphan-hooks', method: 'POST', body: {} }]);
      assert.equal(loadProjectsCalls.length, 1, 'a successful repair must reload the project list');
      assert.equal(state.orphanHooksRepairInFlight, false, 'the in-flight gate must clear afterward');
    });

    it('does nothing (no confirm, no request) when the inventory is already empty', async () => {
      const { fns, loadProjectsCalls } = harness(DECLS, { state: { orphanHooks: { projectsWithOrphans: [] } } });
      await fns.repairAllOrphanHooks();
      assert.deepEqual(loadProjectsCalls, []);
    });

    it('does nothing when the operator declines the confirm dialog', async () => {
      const mutateCalls = [];
      const { fns } = harness(DECLS, {
        state: { orphanHooks: { projectsWithOrphans: [{ name: 'p1' }] } },
        apiMutate: async () => { mutateCalls.push(true); return {}; },
        confirmReturns: false
      });
      await fns.repairAllOrphanHooks();
      assert.deepEqual(mutateCalls, []);
    });

    it('repair confirm dialog warns about scope (preserves non-orphan hooks + other keys)', async () => {
      const { fns, confirmCalls } = harness(DECLS, {
        state: { orphanHooks: { projectsWithOrphans: [{ name: 'p1' }] } },
        confirmReturns: false // decline, so repair never actually runs — only the prompt text matters here
      });
      await fns.repairAllOrphanHooks();
      assert.equal(confirmCalls.length, 1);
      assert.match(confirmCalls[0], /Non-orphan hooks and all other settings keys are preserved/);
    });

    it('surfaces partial-failure via toast-warn when errors[] is non-empty (Critic M1)', async () => {
      const { fns, toasts } = harness(DECLS, {
        state: { orphanHooks: { projectsWithOrphans: [{ name: 'p1' }, { name: 'p2' }] } },
        apiMutate: async () => ({ repaired: ['p1'], errors: ['p2: EACCES'] })
      });
      await fns.repairAllOrphanHooks();
      assert.equal(toasts.length, 1);
      assert.equal(toasts[0].kind, 'warn');
      assert.match(toasts[0].msg, /Repaired 1, 1 error/);
    });

    it('surfaces no-response failure (api.lastError) distinctly from a successful empty repair (Critic M1)', async () => {
      const api = async () => null;
      api.lastError = 'connection refused';
      const { fns, toasts, loadProjectsCalls } = harness(DECLS, {
        state: { orphanHooks: { projectsWithOrphans: [{ name: 'p1' }] } },
        apiMutate: async () => null,
        api
      });
      await fns.repairAllOrphanHooks();
      assert.equal(toasts.length, 1);
      assert.equal(toasts[0].kind, 'warn');
      assert.match(toasts[0].msg, /Repair failed: connection refused/);
      assert.deepEqual(loadProjectsCalls, [], 'a failed repair must not reload as if it succeeded');
    });

    it('wire handler surfaces thrown errors via console + toast rather than swallowing (Critic M1)', async () => {
      const { fns, ids, toasts, consoleErrors } = harness(DECLS, {
        state: { orphanHooks: { projectsWithOrphans: [{ name: 'p1' }] } },
        apiMutate: async () => { throw new Error('boom'); }
      });
      fns.wireOrphanHooksBanner();
      ids.orphanHooksRepairBtn.dispatch('click');
      await new Promise((r) => setImmediate(r));
      assert.equal(consoleErrors.length, 1);
      assert.equal(consoleErrors[0][0], 'orphan-hooks repair failed');
      assert.equal(toasts.length, 1);
      assert.match(toasts[0].msg, /Repair failed: boom/);
    });

    it('showOrphanHooksDetails surfaces the per-project missing-paths breakdown, naming the file', () => {
      const { fns, alerts } = harness(DECLS, {
        state: {
          orphanHooks: {
            projectsWithOrphans: [{
              name: 'p1',
              orphans: [{ file: 'settings.local.json', event: 'Stop', matcher: 'x', missing: ['hooks/a.sh'] }]
            }]
          }
        }
      });
      fns.showOrphanHooksDetails();
      assert.equal(alerts.length, 1);
      assert.match(alerts[0], /settings\.local\.json/);
      assert.match(alerts[0], /Stop/);
      assert.match(alerts[0], /hooks\/a\.sh/);
    });

    it('wireOrphanHooksBanner wires both buttons so their handlers exist before first render', () => {
      const { fns, ids } = harness(DECLS, { state: { orphanHooks: { projectsWithOrphans: [{ name: 'p1', orphans: [] }] } } });
      fns.wireOrphanHooksBanner();
      assert.equal(ids.orphanHooksDetailsBtn.dispatch('click'), true, 'the details button must have a click handler');
      assert.equal(ids.orphanHooksRepairBtn.dispatch('click'), true, 'the repair button must have a click handler');
    });

    it('wireOrphanHooksBanner is called from init so click handlers exist before first render', () => {
      const initIdx = js.indexOf('async function init()');
      assert.ok(initIdx >= 0);
      const initSlice = js.slice(initIdx, initIdx + 2000);
      assert.match(initSlice, /wireOrphanHooksBanner\(\)/);
    });

    it('loadProjects triggers loadOrphanHooksInventory (non-blocking on failure)', () => {
      // #3655: now threaded with the poll flag, not a bare call.
      assert.match(js, /loadOrphanHooksInventory\(\{ poll \}\)\.catch\(/);
    });
  });
});
