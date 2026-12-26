'use strict';

/*
 * UI-3B8N — the dashboard (landing.js) wrap trigger must be single-flight,
 * mirroring the session.js fix (#519 / VRF-wrap-single-flight).
 *
 * Regression: landing.js `confirmWrap` awaited `POST /wrap` without disabling
 * the confirm button, so a double-click fired two concurrent wraps (double
 * commit / pipeline race), and Cancel or a backdrop click could dismiss the
 * modal mid-wrap. This pins the guard structurally — landing.js is a browser
 * global script, not a require()-able module, so we assert against source the
 * same way test/session-wrapper.test.js pins the session-page fix and
 * test/auth-status-warning.test.js pins its landing surface.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftBody, liftDeclaration, stopDialogSource } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('UI-3B8N dashboard wrap trigger is single-flight', () => {
  let landing;

  before(() => {
    const root = path.resolve(__dirname, '..');
    landing = fs.readFileSync(path.join(root, 'public/landing.js'), 'utf8');
  });

  /**
   * Run the real confirmWrap/closeWrapModal/syncWrapConfirmButton together
   * (they share `wrapInFlight` and call each other by bare identifier)
   * against a mini-dom + fake collaborators.
   * @param {{apiMutateResult?: object|null, apiLastErrorCode?: string, apiLastBody?: object, apiLastError?: string, failure?: string|null}} [opts]
   */
  function harness({ apiMutateResult = { runId: 'r1' }, apiLastErrorCode, apiLastBody, apiLastError, failure = null } = {}) {
    const { doc, ids } = makeDocument(['wrapModal', 'wrapConfirmBtn', 'wrapCancelBtn', 'wrapPassword', 'wrapPasswordGroup', 'wrapStrandedConfirm', 'wrapKeepRunning', 'wrapError']);
    ids.wrapModal.classList.add('open');
    ids.wrapConfirmBtn.textContent = 'Wrap';
    const mutateCalls = [];
    const loadProjectsCalls = [];
    const strandedCalls = [];
    const api = () => {};
    api.lastErrorCode = apiLastErrorCode;
    api.lastBody = apiLastBody;
    api.lastError = apiLastError;
    const sandbox = {
      document: doc,
      wrapTarget: 'proj-1',
      wrapStrandedItems: null,
      apiMutate: async (...a) => { mutateCalls.push(a); return apiMutateResult; },
      api,
      encodeURIComponent,
      tcStrandedKeys: (items) => items,
      awaitDashboardWrapFailure: async () => failure,
      loadProjects: async () => { loadProjectsCalls.push(true); },
      showWrapStranded: (items) => strandedCalls.push(items)
    };
    const names = Object.keys(sandbox);
    const src = 'let wrapInFlight = false;\nlet wrapHooks = null;\n' + stopDialogSource()
      + [liftDeclaration(landing, 'function syncWrapConfirmButton('), liftDeclaration(landing, 'function closeWrapModal('),
        liftDeclaration(landing, 'async function confirmWrap(')].join('\n');
    const fns = new Function(...names, `${src}\nreturn { confirmWrap, closeWrapModal, syncWrapConfirmButton, get wrapInFlight() { return wrapInFlight; } };`)(...names.map((k) => sandbox[k]));
    return { fns, ids, mutateCalls, loadProjectsCalls, strandedCalls };
  }

  it('confirmWrap guards re-entrancy, locks both buttons during the request, and resets in finally', async () => {
    const { fns, ids, mutateCalls } = harness();
    const run = fns.confirmWrap();
    assert.equal(ids.wrapConfirmBtn.disabled, true, 'Confirm must disable immediately');
    assert.equal(ids.wrapCancelBtn.disabled, true, 'Cancel must disable immediately');
    assert.equal(ids.wrapConfirmBtn.text, 'Wrapping…');
    assert.equal(fns.wrapInFlight, true);

    // A second confirm while the first is in flight must be a no-op (no second POST).
    await fns.confirmWrap();
    assert.equal(mutateCalls.length, 1, 'the re-entrancy guard must suppress a concurrent second click');

    await run;
    assert.equal(fns.wrapInFlight, false, 'finally must reset the flag so a later wrap can run');
    assert.equal(ids.wrapConfirmBtn.disabled, false);
    assert.equal(ids.wrapCancelBtn.disabled, false);
    assert.equal(ids.wrapConfirmBtn.text, 'Wrap', 'the prior label must be restored');
  });

  it('closeWrapModal blocks user closes while a wrap is in flight (strict force check), but confirmWrap force-closes on success', async () => {
    const { fns, ids } = harness();
    const run = fns.confirmWrap();
    fns.closeWrapModal(); // backdrop click — no force argument
    assert.equal(ids.wrapModal.classList.contains('open'), true, 'a plain close must not dismiss mid-wrap');
    fns.closeWrapModal({ type: 'click' }); // Cancel's handler passes the click Event — still not `true`
    assert.equal(ids.wrapModal.classList.contains('open'), true);

    await run;
    assert.equal(ids.wrapModal.classList.contains('open'), false, 'confirmWrap must force-close on success');
  });

  it('a failure after the 202 reopens the error and never force-closes', async () => {
    const { fns, ids, loadProjectsCalls } = harness({ failure: 'wrap pipeline threw: boom' });
    await fns.confirmWrap();
    assert.equal(ids.wrapModal.classList.contains('open'), true, 'a named failure must not close the modal');
    assert.equal(ids.wrapError.text, 'wrap pipeline threw: boom');
    assert.equal(ids.wrapError.classList.contains('hidden'), false);
    assert.equal(loadProjectsCalls.length, 1, 'the project list still refreshes so the card reflects the failed wrap');
  });

  it('a box that could not show the setting is a choice only when it is ticked (#4300)', async () => {
    for (const [unread, checked, sent] of [[true, false, undefined], [true, true, true], [false, false, false], [false, true, true]]) {
      const { fns, ids, mutateCalls } = harness();
      ids.wrapKeepRunning._tcUnread = unread;
      ids.wrapKeepRunning.checked = checked;
      await fns.confirmWrap();
      assert.equal((mutateCalls[0][2].options || {}).keepSessionRunning, sent, `${unread} ${checked}`);
    }
  });

  it('a POST refusal surfaces the server reason inline and re-enables, without closing', async () => {
    const { fns, ids } = harness({ apiMutateResult: null, apiLastError: 'tmux busy' });
    await fns.confirmWrap();
    assert.equal(ids.wrapError.text, 'tmux busy');
    assert.equal(ids.wrapModal.classList.contains('open'), true);
    assert.equal(ids.wrapConfirmBtn.disabled, false, 'finally must still re-enable on a refusal');
  });

  it('a STRANDED_WRAPS refusal shows the stranded list instead of a plain error', async () => {
    const { fns, strandedCalls } = harness({
      apiMutateResult: null, apiLastErrorCode: 'STRANDED_WRAPS', apiLastBody: { items: [{ pr: 1 }] }
    });
    await fns.confirmWrap();
    assert.deepEqual(strandedCalls, [[{ pr: 1 }]]);
  });

  it('has no timer-driven lifecycle (state tracks the request, not a clock)', () => {
    const body = liftBody(landing, 'async function confirmWrap()');
    assert.ok(!/setTimeout|setInterval/.test(body),
      'confirmWrap must not use timers (no timer-driven UI lifecycle)');
  });
});

describe('dashboard wrap waits for the run it started and names a failure (POST answers 202)', () => {
  const vm = require('node:vm');
  const landing = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
  const decl = 'async function awaitDashboardWrapFailure(name, runId, noteStop)';
  const fnSrc = `${decl} ${liftBody(landing, decl)}`;

  /**
   * Run the real function against scripted status payloads, one per poll.
   * @param {Array<object|null>} statuses - `null` is a poll that could not run
   * @returns {Promise<{answer: string|null, polls: number}>}
   */
  async function drive(statuses) {
    let polls = 0;
    const ctx = vm.createContext({
      DASHBOARD_WRAP_POLL_MS: 0,
      setTimeout: (fn) => fn(),
      encodeURIComponent,
      tcFetch: async () => {
        const s = statuses[Math.min(polls, statuses.length - 1)];
        polls += 1;
        if (s === null) throw new Error('offline');
        return { ok: true, json: async () => s };
      }
    });
    vm.runInContext(`${fnSrc}\nthis.f = awaitDashboardWrapFailure;`, ctx);
    const stops = [];
    const answer = await ctx.f('demo', 'r1', (stop) => stops.push(stop));
    return { answer, polls, stops };
  }

  it('the confirm handler waits on the run the 202 names before closing', () => {
    const body = liftBody(landing, 'async function confirmWrap()');
    assert.ok(body.indexOf('awaitDashboardWrapFailure(') < body.indexOf('closeWrapModal(true)'));
  });

  it('polls through a running run and a failed poll, and closes on a report', async () => {
    const out = await drive([
      { runId: 'r1', running: true },
      null,
      { runId: 'r1', running: false, result: { ok: false, pipelineResult: { blockedAt: 'test' } } }
    ]);
    assert.equal(out.answer, null, 'a blocked report lives on the session page; the modal closes');
    assert.equal(out.polls, 3);
  });

  it('tells a caller that asks about a run that stopped and waits for an answer (#4312)', async () => {
    const stop = { runId: 'r1', step: 'test', since: 5, failed: false };
    const out = await drive([{ runId: 'r1', running: false, wrapBlocked: stop, result: { ok: false, pipelineResult: { blockedAt: 'test' } } }]);
    assert.deepEqual([out.answer, out.stops], [null, [stop]]);
    const done = await drive([{ runId: 'r1', running: false, wrapBlocked: null, result: { ok: true, pipelineResult: {} } }]);
    assert.deepEqual([done.answer, done.stops], [null, []]);
  });

  it('names the error of a run that failed without a report', async () => {
    const out = await drive([{ runId: 'r1', running: false, result: { ok: false, error: 'wrap pipeline threw: boom' } }]);
    assert.equal(out.answer, 'wrap pipeline threw: boom');
  });

  it('a stalled run is unknown, not dead; a run the server no longer holds is a restart', async () => {
    assert.match((await drive([{ runId: 'r1', running: false, stale: true, result: null }])).answer, /stopped reporting/);
    assert.match((await drive([{ runId: null, running: false, result: null }])).answer, /server restart/);
    assert.match((await drive([{ runId: 'other', running: true, result: null }])).answer, /server restart/);
  });
});
