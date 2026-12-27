'use strict';

/*
 * #583 — the wrap-run reattach guards that remain source-level. How a page
 * follows a run (409, dropped POST, reload, lost stream) is executed in
 * test/wrap-run-session-wiring.test.js over the real functions, and the
 * decisions are unit-tested in test/wrap-run-controller.test.js; what is
 * pinned here is the countdown rule, the init call, and the restart guard.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftBody } = require('./helpers/lift');

describe('wrap-run reattach wiring (#583)', () => {
  let sessionSrc;
  let landingSrc;
  let apiHelperSrc;

  before(() => {
    sessionSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
    landingSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
    apiHelperSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
  });

  describe('session.js', () => {
    it('opening the drawer cancels a ticking ended-countdown (#268 rule holds on the reattach race)', () => {
      // On the reattach path the drawer can open AFTER handleSessionEnded
      // started its 10s auto-redirect — the countdown must die, not navigate
      // the report away mid-read.
      const drawerBody = liftBody(sessionSrc, 'function openWrapDrawer(');
      assert.ok(drawerBody.includes('cancelEndedCountdown()'),
        'openWrapDrawer cancels an already-ticking countdown');
      const noticeBody = liftBody(sessionSrc, 'function openWrapDrawerNotice(');
      assert.ok(noticeBody.includes('cancelEndedCountdown()'),
        'the notice variant cancels it too');
      const cancelBody = liftBody(sessionSrc, 'function cancelEndedCountdown()');
      assert.ok(cancelBody.includes('clearInterval(countdownTimer)'),
        'cancel clears the interval, not just the label');
    });

    it('initSession restores the wrap run on load without blocking init on it', () => {
      const body = liftBody(sessionSrc, 'async function initSession()');
      assert.ok(body.includes('restoreWrapRunOnLoad(linkedRunId)'), 'init picks up a running, remembered or linked run');
      assert.ok(!body.includes('await restoreWrapRunOnLoad('), 'and does not wait on a multi-minute wrap');
    });
  });

  describe('the #583 restart guard', () => {
    it('a blocked restart asks, then retries with {force:true} — executed', async () => {
      // The guard's whole value is what it does with the refusal, so this runs
      // the real helper rather than pinning its source: the previous version
      // of this test counted `apiMutate('/api/server/restart'` occurrences in
      // landing.js, which stopped meaning anything the moment the helper moved
      // to api-helper.js (#931) — a pin can go quiet without going red.
      const calls = { confirms: [], bodies: [] };
      const sandbox = {
        console, Response, Headers,
        confirm: (msg) => { calls.confirms.push(msg); return true; },
        fetch: async (url, init) => {
          calls.bodies.push(JSON.parse(init.body));
          return new Response(
            JSON.stringify(calls.bodies.length === 1
              ? { error: 'a wrap is running', code: 'WRAP_RESTART_BLOCKED' }
              : { ok: true }),
            { status: calls.bodies.length === 1 ? 409 : 200,
              headers: { 'Content-Type': 'application/json' } }
          );
        }
      };
      sandbox.window = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(apiHelperSrc, sandbox);
      const resp = await vm.runInContext(`
        const api = tcCreateApi({});
        tcCreateRestartFlow({ api, apiMutate: tcCreateApiMutate(api), win: window })
          .postServerRestart();
      `, sandbox);

      assert.equal(calls.confirms.length, 1, 'forcing past a running wrap is never silent');
      assert.match(calls.confirms[0], /killed mid-pipeline/, 'and says what it costs');
      assert.deepEqual(calls.bodies, [{}, { force: true }], 'the retry carries the force flag');
      assert.equal(resp.ok, true);
    });

    it('offers the way out when an update does not end, and no other refusal (#4207) — executed', async () => {
      for (const [code, asked] of [['UPDATE_RUNNING', 1], ['UPDATE_NEEDS_RECOVERY', 0]]) {
        const confirms = [];
        const bodies = [];
        const sandbox = {
          console, Response, Headers,
          confirm: (msg) => { confirms.push(msg); return true; },
          fetch: async (url, init) => {
            bodies.push(JSON.parse(init.body));
            return new Response(JSON.stringify(bodies.length === 1 ? { error: 'not now', code } : { ok: true }), {
              status: bodies.length === 1 ? 409 : 200, headers: { 'Content-Type': 'application/json' }
            });
          }
        };
        sandbox.window = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(apiHelperSrc, sandbox);
        const resp = await vm.runInContext(`
          const api = tcCreateApi({});
          tcCreateRestartFlow({ api, apiMutate: tcCreateApiMutate(api), win: window })
            .postServerRestart();
        `, sandbox);
        assert.equal(confirms.length, asked, code);
        assert.deepEqual(bodies, asked ? [{}, { force: true }] : [{}]);
        if (asked) assert.match(confirms[0], /half-updated checkout/);
        else assert.equal(resp, null);
      }
    });

    it('declining the force leaves the wrap alone — executed', async () => {
      const bodies = [];
      const sandbox = {
        console, Response, Headers,
        confirm: () => false,
        fetch: async (url, init) => {
          bodies.push(JSON.parse(init.body));
          return new Response(
            JSON.stringify({ error: 'a wrap is running', code: 'WRAP_RESTART_BLOCKED' }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
      };
      sandbox.window = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(apiHelperSrc, sandbox);
      const resp = await vm.runInContext(`
        const api = tcCreateApi({});
        tcCreateRestartFlow({ api, apiMutate: tcCreateApiMutate(api), win: window })
          .postServerRestart();
      `, sandbox);

      assert.deepEqual(bodies, [{}], 'no forced retry');
      assert.equal(resp, null, 'and the caller is told the restart did not happen');
    });

    it('nothing POSTs the restart route outside the shared helper', () => {
      // Both operator flows — the #235 stale-server restart and the #229
      // update-and-restart, which since #931 lives in update-beacon.js and
      // serves BOTH pages — must go through the guard. A direct POST anywhere
      // else is a path that can kill a running wrap without asking.
      const beaconSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'update-beacon.js'), 'utf8');
      for (const [name, src] of [['landing.js', landingSrc], ['session.js', sessionSrc],
        ['update-beacon.js', beaconSrc]]) {
        assert.equal((src.match(/'\/api\/server\/restart'/g) || []).length, 0,
          `${name} must not name the restart route directly`);
      }
      assert.equal((apiHelperSrc.match(/apiMutate\('\/api\/server\/restart'/g) || []).length, 2,
        'exactly the two POSTs inside the helper (initial + forced)');
      assert.ok(liftBody(landingSrc, 'async function triggerServerRestart()')
        .includes('restartFlow.postServerRestart()'), '#235 restart uses the guard helper');
      assert.ok(beaconSrc.includes('restart.postServerRestart()'),
        '#229 update-and-restart uses the guard helper');
    });
  });
});
