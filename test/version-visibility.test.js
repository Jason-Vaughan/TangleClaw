'use strict';

/*
 * #744 / #745 — the running version must be visible, and true, everywhere it
 * appears: the dashboard header, the update announcement, and every session's
 * status bar.
 *
 * The bug class these pin down is one-directional rendering — code that shows
 * a thing and has no path that ever takes it back down. Three separate
 * instances shipped together: the version label written once at page load, the
 * update announcement with no hide path, and the stale-server banner with no
 * hide path.
 * Each looks correct in isolation and each lies after a restart the page did
 * not drive.
 *
 * The frontend halves are executed, not grepped — `landing.js` is a browser
 * global rather than a module, so they are sliced out and run against a DOM
 * stub the way test/bind-notice-render.test.js does. A grep can prove the word
 * `hidden` appears; only a run proves the announcement comes down.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tmux = require('../lib/tmux');
const serverInfo = require('../lib/server-info');
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
const SESSION_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
const BEACON_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'update-beacon.js'), 'utf8');

/**
 * The REAL shared answer predicate, lifted from `update-beacon.js`.
 *
 * Landing's manual-check path consults `window.tcUpdateAnswerState` rather than
 * testing the payload itself, so these sandboxes have to supply it. Lifted
 * rather than restated: a hand-written stand-in here would keep passing on the
 * day the real rule changed, which is the entire failure mode sharing the rule
 * was meant to close.
 *
 * @returns {(data: object|null) => boolean}
 */
function realUpdateGlobals() {
  // eslint-disable-next-line no-new-func
  return new Function(`${liftDeclaration(BEACON_SRC, 'function tcIsUpdateAnswer(data)')}\n`
    + `${liftDeclaration(BEACON_SRC, 'function tcUpdateAnswerState(data)')}\n`
    + 'return { tcIsUpdateAnswer, tcUpdateAnswerState };')();
}

/**
 * A DOM stub exposing only what these renderers touch.
 * @param {string[]} ids - Element ids to provide.
 * @returns {{els: object, document: object}}
 */
function makeDom(ids) {
  const els = {};
  for (const id of ids) {
    els[id] = {
      textContent: '',
      innerHTML: '',
      _hidden: true,
      // Non-'hidden' classes are recorded too: the version control signals
      // never-checked / check-failed with a class, because a tooltip cannot be
      // seen on a touch device (#716).
      _classes: new Set(),
      classList: {
        add(...cs) {
          for (const c of cs) {
            if (c === 'hidden') els[id]._hidden = true; else els[id]._classes.add(c);
          }
        },
        remove(...cs) {
          for (const c of cs) {
            if (c === 'hidden') els[id]._hidden = false; else els[id]._classes.delete(c);
          }
        }
      },
      // Render paths wire buttons into markup they have just created, so
      // querySelector must hand back something listenable.
      querySelector: () => ({ addEventListener: () => {}, textContent: '', disabled: false }),
      addEventListener: () => {}
    };
  }
  return { els, document: { getElementById: (id) => els[id] || null } };
}

describe('#745 status bar names the version the process actually loaded', () => {
  describe('buildStatusLeft', () => {
    it('carries the version beside the brand', () => {
      const s = tmux.buildStatusLeft('4.35.0');
      assert.match(s, /TangleClaw v4\.35\.0/);
    });

    it('degrades to the bare brand rather than inventing a version', () => {
      // getRunningVersion() is null until the server captures startup. A bar
      // reading "v" or "vnull" would be worse than one that declines to say.
      for (const missing of [null, undefined, '', '   ', 42, {}]) {
        const s = tmux.buildStatusLeft(missing);
        assert.match(s, /TangleClaw/);
        assert.doesNotMatch(s, /v(null|undefined|\s|$)/,
          `expected no bogus version for ${JSON.stringify(missing)}, got: ${s}`);
      }
    });

    it('fits the 30-column status-left budget deploy/tmux.conf sets', () => {
      // Overflow truncates silently, and the version is the part on the right.
      const visible = tmux.buildStatusLeft('4.35.0').replace(/#\[[^\]]*\]/g, '');
      assert.ok(visible.length <= 30, `status-left is ${visible.length} cols: "${visible}"`);
    });
  });

  describe('refreshStatusBars', () => {
    const brandedOld = 'status-left "#[fg=#8BC34A,bold] TangleClaw v4.34.0 "';

    /** Build an exec stub that records set-option calls. @returns {object} */
    function harness(sessions, current) {
      const setCalls = [];
      const exec = (cmd) => {
        if (cmd.includes('set-option')) { setCalls.push(cmd); return ''; }
        // Targets are exact-match (`'=name:'`) so tmux cannot prefix-resolve
        // them onto a neighbouring session; strip the `=` and `:` to recover
        // the plain name this fixture is keyed by.
        const name = /-t '?=?([^':]+)/.exec(cmd)[1];
        const val = current[name];
        if (val instanceof Error) throw val;
        return val;
      };
      return {
        setCalls,
        deps: { listSessions: () => sessions, exec, version: () => '4.35.0' }
      };
    }

    it('re-stamps a session that predates the update', () => {
      const h = harness([{ name: 'proj' }], { proj: brandedOld });
      const res = tmux.refreshStatusBars(h.deps);
      assert.deepEqual(res, { updated: 1, skipped: 0, alreadyCurrent: 0, foreign: 0, failed: 0 });
      assert.match(h.setCalls[0], /TangleClaw v4\.35\.0/);
    });

    it('leaves a session TangleClaw did not brand alone', () => {
      // listSessions() returns every tmux session on the host, including ones
      // started by hand. Branding those would be us vandalising someone's shell.
      const h = harness([{ name: 'mine' }], { mine: 'status-left "[my-shell] "' });
      const res = tmux.refreshStatusBars(h.deps);
      assert.deepEqual(res, { updated: 0, skipped: 1, alreadyCurrent: 0, foreign: 1, failed: 0 });
      assert.equal(h.setCalls.length, 0);
    });

    it('does not rewrite a bar that is already current', () => {
      const h = harness([{ name: 'proj' }], { proj: 'status-left "#[x] TangleClaw v4.35.0 "' });
      const res = tmux.refreshStatusBars(h.deps);
      assert.deepEqual(res, { updated: 0, skipped: 1, alreadyCurrent: 1, foreign: 0, failed: 0 });
      assert.equal(h.setCalls.length, 0);
    });

    it('recognises a current bar even if tmux stops quoting the value', () => {
      // The guard used to anchor on a trailing space, which survives _exec's
      // trim only while tmux quotes values containing one. If it ever stopped,
      // every branded bar would be re-stamped on every boot.
      const h = harness([{ name: 'proj' }], { proj: 'status-left #[x] TangleClaw v4.35.0' });
      const res = tmux.refreshStatusBars(h.deps);
      assert.deepEqual(res, { updated: 0, skipped: 1, alreadyCurrent: 1, foreign: 0, failed: 0 });
    });

    it('corrects a version that is a prefix of the current one', () => {
      // `v4.3` is a substring of `v4.35.0`, so a prefix comparison would read
      // this bar as already-current and leave it wrong forever.
      const h = harness([{ name: 'proj' }], { proj: 'status-left "#[x] TangleClaw v4.3 "' });
      const res = tmux.refreshStatusBars(h.deps);
      assert.deepEqual(res, { updated: 1, skipped: 0, alreadyCurrent: 0, foreign: 0, failed: 0 });
      assert.match(h.setCalls[0], /TangleClaw v4\.35\.0/);
    });

    it('keeps going when one session fails', () => {
      // Multi-session hosts are the norm here; one dead session must not
      // strand the rest on a version they no longer run.
      const h = harness(
        [{ name: 'bad' }, { name: 'good' }],
        { bad: new Error('no server running'), good: brandedOld }
      );
      const res = tmux.refreshStatusBars(h.deps);
      assert.deepEqual(res, { updated: 1, skipped: 1, alreadyCurrent: 0, foreign: 0, failed: 1 });
      assert.match(h.setCalls[0], /-t '=good:'/);
    });

    it('does nothing at all when the running version is unknown', () => {
      // Stamping buildStatusLeft(null) here would strip a correct version off
      // every bar — worse than the staleness it exists to fix.
      const h = harness([{ name: 'proj' }], { proj: brandedOld });
      const res = tmux.refreshStatusBars({ ...h.deps, version: () => null });
      assert.deepEqual(res, { updated: 0, skipped: 0, alreadyCurrent: 0, foreign: 0, failed: 0 });
      assert.equal(h.setCalls.length, 0);
    });

    it('counts a mix of every outcome at its own site, not by subtracting from the total', () => {
      // A bare skipped count cannot prove alreadyCurrent/foreign/failed are
      // each attested directly rather than one derived as skipped - the other
      // two: four sessions land in four different buckets simultaneously.
      const h = harness(
        [{ name: 'updateMe' }, { name: 'current' }, { name: 'foreign' }, { name: 'bad' }],
        {
          updateMe: brandedOld,
          current: 'status-left "#[x] TangleClaw v4.35.0 "',
          foreign: 'status-left "[my-shell] "',
          bad: new Error('no server running')
        }
      );
      const res = tmux.refreshStatusBars(h.deps);
      assert.deepEqual(res, { updated: 1, skipped: 3, alreadyCurrent: 1, foreign: 1, failed: 1 });
    });
  });

  describe('getRunningVersion', () => {
    it('holds the startup version when the checkout moves underneath it', () => {
      // The behaviour #745 turns on, so it is asserted by making the two
      // disagree — a self-update checks out the new release while this process
      // keeps serving the old one, and that is exactly when someone reads the
      // status bar. Comparing getRunningVersion() to getServerInfo()'s own copy
      // would pass just as well if this were rewritten to read from disk.
      const realRead = serverInfo._internal.readFileSync;
      try {
        serverInfo.__unsafeResetForTest();
        serverInfo._internal.readFileSync = () => JSON.stringify({ version: '1.1.1' });
        serverInfo.captureStartup();
        assert.equal(serverInfo.getRunningVersion(), '1.1.1');

        // The checkout advances; the running process has not restarted.
        serverInfo._internal.readFileSync = () => JSON.stringify({ version: '9.9.9' });
        assert.equal(serverInfo.getRunningVersion(), '1.1.1',
          'must report what this process loaded, never what is on disk now');
        assert.equal(serverInfo.getServerInfo().diskVersion, '9.9.9',
          'the disk read itself still works — the two are meant to differ here');
      } finally {
        serverInfo._internal.readFileSync = realRead;
        serverInfo.__unsafeResetForTest();
        serverInfo.captureStartup();
      }
    });
  });
});

describe('#744 both writers of the version label agree by construction', () => {
  /**
   * Run the real, lifted `_getVersion()` from server.js against a stubbed
   * `serverInfo` and disk read — executed, not grepped, same as the frontend
   * halves elsewhere in this file.
   * @param {object} opts
   * @param {string|null} opts.running - What `serverInfo.getRunningVersion()` answers.
   * @param {function(): string} opts.readFileSync - Disk read stub.
   * @returns {{result: string, readFileSyncCalls: number}}
   */
  function runGetVersion({ running, readFileSync }) {
    let readFileSyncCalls = 0;
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const ctx = vm.createContext({
      serverInfo: { getRunningVersion: () => running },
      path: { join: (...parts) => parts.join('/') },
      fs: { readFileSync: (...args) => { readFileSyncCalls++; return readFileSync(...args); } },
      __dirname: '/fake',
      _cachedVersion: null
    });
    const result = vm.runInContext(`${liftDeclaration(serverSrc, 'function _getVersion(')}\n_getVersion();`, ctx);
    return { result, readFileSyncCalls };
  }

  it('/api/version answers with the running version, not the disk read', () => {
    // The header is written from GET /api/version at page load and from
    // /api/server-info's runningVersion on every poll. Those are two endpoints
    // answering one question, and they used to derive it differently — so the
    // label could change under the operator 60 seconds after load with nothing
    // having happened. The disk read must not even run once the running
    // version is known, or a self-update's checkout would be confirmed before
    // this process ever restarts onto it.
    const { result, readFileSyncCalls } = runGetVersion({
      running: '1.1.1',
      readFileSync: () => JSON.stringify({ version: '9.9.9' })
    });
    assert.equal(result, '1.1.1', 'must prefer the running version over the disk');
    assert.equal(readFileSyncCalls, 0, 'must not fall through to the disk read once the running version is known');
  });

  it('falls back to version.json only for the window before startup is captured', () => {
    const { result, readFileSyncCalls } = runGetVersion({
      running: null,
      readFileSync: () => JSON.stringify({ version: '2.0.0' })
    });
    assert.equal(result, '2.0.0');
    assert.equal(readFileSyncCalls, 1);
  });
});

describe('#744 the update check asks about the code that is running', () => {
  it('compares against the loaded version, not the checkout', () => {
    // Otherwise the checker contradicts the server it reports on: after a
    // self-update's checkout, version.json already reads the new number while
    // the old code still serves, so the checker would answer "up to date" and
    // the dashboard would take the pill down for a server that has not
    // restarted onto it.
    const updateChecker = require('../lib/update-checker');
    const realRead = serverInfo._internal.readFileSync;
    try {
      serverInfo.__unsafeResetForTest();
      serverInfo._internal.readFileSync = () => JSON.stringify({ version: '2.0.0' });
      serverInfo.captureStartup();
      assert.equal(updateChecker._getCurrentVersion(), '2.0.0');

      // The checkout advances past the running process.
      serverInfo._internal.readFileSync = () => JSON.stringify({ version: '3.0.0' });
      assert.equal(updateChecker._getCurrentVersion(), '2.0.0',
        'the checker must keep comparing against the code that is running');
    } finally {
      serverInfo._internal.readFileSync = realRead;
      serverInfo.__unsafeResetForTest();
      serverInfo.captureStartup();
    }
  });
});

describe('#744 the dashboard stops advertising a version it is not running', () => {
  /**
   * Run loadServerInfo against a stubbed /api/server-info payload.
   * @param {object} payload - The server-info response.
   * @param {object} [seed] - Initial `state` values.
   * @returns {Promise<{els: object, state: object, updateChecks: number}>}
   */
  async function runServerInfo(payload, seed = {}) {
    const dom = makeDom(['version', 'staleServerBanner', 'staleServerBannerText',
      'restartBtn', 'staleServerRestartBtn']);
    let updateChecks = 0;
    let unknownBanners = 0;
    const noted = [];
    const state = { restartMechanism: null, serverStartedAt: null, ...seed };
    const ctx = vm.createContext({
      document: dom.document,
      state,
      api: async () => payload,
      // Module-level state renderRunningVersion consults so a manual check's
      // transient result (#716) is not overwritten mid-display by this poll.
      // Seeded false: no check result is showing in these scenarios.
      _versionLabelHeld: false,
      _lastRenderedVersion: null,
      loadUpdateStatus: async () => { updateChecks++; },
      noteServerVersion: (v) => { noted.push(v); },
      renderAuthUser: () => {},
      renderAuthStatus: () => {},
      renderBindNotice: () => {},
      renderCaddyDriftBanner: () => {},
      renderLaunchIdentityBanner: () => {},
      renderRecoveryNotice: () => {},
      renderBehindOriginBanner: () => {},
      renderMedusaEscalationBanner: () => {},
      renderLiveCheckoutBanner: () => {},
      renderStaleServerBanner: () => { dom.els.staleServerBanner.classList.remove('hidden'); },
      renderStaleUnknownBanner: () => { unknownBanners++; dom.els.staleServerBanner.classList.remove('hidden'); },
      esc: (s) => String(s)
    });
    const src = [
      // #3655: loadServerInfo now coalesces same-tab in-flight callers —
      // a free function/variable reference this lift must supply too.
      liftDeclaration(SRC, 'const _inFlightByUrl'),
      liftDeclaration(SRC, 'function coalesceInFlight('),
      liftDeclaration(SRC, 'async function loadServerInfo('),
      liftDeclaration(SRC, 'function renderRunningVersion('),
      liftDeclaration(SRC, 'function hideStaleServerBanner('), 'loadServerInfo();'].join('\n');
    await vm.runInContext(src, ctx);
    return { els: dom.els, state, updateChecks, noted, unknownBanners: () => unknownBanners };
  }

  it('hands every version it is told to the reload banner, except one from before a restart it has seen (#4242)', async () => {
    const at = '2026-12-25T10:00:00.000Z';
    const seen = async (payload) => { const r = await runServerInfo(payload, { serverStartedAt: at }); return [r.noted, r.els.version.textContent]; };
    assert.deepEqual(await seen({ runningVersion: '6.8.26', startedAt: at }), [['6.8.26'], 'v6.8.26']);
    assert.deepEqual(await seen({ runningVersion: '6.8.27', startedAt: '2026-12-25T10:05:00.000Z' }), [['6.8.27'], 'v6.8.27']);
    // Another tab's answer may be 90 seconds old, from the process before this page's own first read.
    assert.deepEqual(await seen({ runningVersion: '6.8.25', startedAt: '2026-12-25T09:00:00.000Z' }), [[], '']);
    assert.deepEqual(await seen({ startedAt: at }), [[], '']);
  });

  it('tracks the running version on every poll, not just at page load', async () => {
    const { els } = await runServerInfo({ runningVersion: '4.35.0', startedAt: 'T1' });
    assert.equal(els.version.textContent, 'v4.35.0');
  });

  it('leaves the label alone when the server does not report a version', async () => {
    // An older server predating the field should read as unchanged, not blank.
    const dom = await runServerInfo({ startedAt: 'T1' });
    assert.equal(dom.els.version.textContent, '');
  });

  it('re-checks for updates when the process it is talking to changed', async () => {
    // The restart this page did not drive: a terminal apply-update.js, a
    // launchctl kickstart, a launchd respawn.
    const { updateChecks } = await runServerInfo(
      { runningVersion: '4.35.0', startedAt: 'T2' }, { serverStartedAt: 'T1' }
    );
    assert.equal(updateChecks, 1);
  });

  it('does not re-check when the same process answers again', async () => {
    const { updateChecks } = await runServerInfo(
      { runningVersion: '4.35.0', startedAt: 'T1' }, { serverStartedAt: 'T1' }
    );
    assert.equal(updateChecks, 0);
  });

  it('does not re-check on the first poll of a fresh page', async () => {
    // No baseline means nothing changed — treating it as a restart would fire
    // a redundant check on every page load.
    const { updateChecks, state } = await runServerInfo({ runningVersion: '4.35.0', startedAt: 'T1' });
    assert.equal(updateChecks, 0);
    assert.equal(state.serverStartedAt, 'T1');
  });

  it('takes the stale-server banner down once the restart resolves it', async () => {
    const { els } = await runServerInfo({ runningVersion: '4.35.0', startedAt: 'T1', isStale: false });
    assert.equal(els.staleServerBanner._hidden, true);
  });

  it('still raises the banner while the server really is stale', async () => {
    const { els } = await runServerInfo({ runningVersion: '4.34.0', startedAt: 'T1', isStale: true });
    assert.equal(els.staleServerBanner._hidden, false);
  });

  it('isStale=null routes to the cannot-determine banner, never the hide path (#1118)', async () => {
    // `null` is falsy — the old bare `!data.isStale` check is exactly how an
    // undetectable server rendered as healthy.
    const { els, unknownBanners } = await runServerInfo(
      { runningVersion: '4.35.0', startedAt: 'T1', isStale: null, staleUnknownReason: 'probe failed' }
    );
    assert.equal(unknownBanners(), 1, 'the unknown variant must render');
    assert.equal(els.staleServerBanner._hidden, false, 'unknown must not hide the banner as all-clear');
  });

  // Since #931 the dashboard does not decide what an available update looks
  // like — the beacon does, from one module shared with the session page, and
  // `test/update-beacon.test.js` drives every one of those decisions by
  // execution (including the two #716 cases this block used to pin: a cold
  // cache and a failed request must not take the announcement down). What
  // `loadUpdateStatus` still owes is narrower and is what is asserted here:
  // it must hand the beacon EVERY answer, including the non-answers, and
  // filter none of them itself. The per-version dismiss these tests also
  // covered is deliberately gone — see CHANGELOG.
  describe('every answer reaches the beacon, including the non-answers', () => {
    /**
     * Run loadUpdateStatus with a recording beacon.
     * @param {object|null} payload - The stubbed /api/update-status response.
     * @returns {Promise<object[]>} What was handed to `beacon.render`.
     */
    async function runUpdateStatus(payload) {
      const dom = makeDom(['version']);
      const rendered = [];
      const ctx = vm.createContext({
        document: dom.document,
        api: async () => payload,
        // The refresh path (#716) goes through apiMutate; stubbed to the same
        // payload so a test can drive either without changing its expectation.
        apiMutate: async () => payload,
        updateBeacon: { render: (d) => { rendered.push(d); } },
      window: realUpdateGlobals(),
        esc: (s) => String(s)
      });
      await vm.runInContext(
        `${liftDeclaration(SRC, 'function _agoLabel(')}\n${liftDeclaration(SRC, 'function renderVersionCheckHint(')}\n`
        + `${liftDeclaration(SRC, 'async function loadUpdateStatus(')}\nloadUpdateStatus();`,
        ctx
      );
      return rendered;
    }

    it('hands over a measured "no update" — the state a restart lands in', async () => {
      const payload = {
        updateAvailable: false, currentVersion: '4.35.0', checkedAt: '2026-07-28T00:00:00Z'
      };
      assert.deepEqual(await runUpdateStatus(payload), [payload]);
    });

    it('hands over a not-checked-yet answer rather than resolving it here', async () => {
      const payload = { updateAvailable: false, latestVersion: null, checkedAt: null };
      assert.deepEqual(await runUpdateStatus(payload), [payload],
        'the beacon is the one place that knows a cold cache is not an answer');
    });

    it('hands over a failed request too', async () => {
      // api() returns null on any non-OK response. Absence of an answer is not
      // an answer of absence — and the beacon, not this function, is what
      // knows that.
      for (const nothing of [null, undefined]) {
        const rendered = await runUpdateStatus(nothing);
        assert.equal(rendered.length, 1, 'the beacon is still told');
        assert.ok(!rendered[0], 'and told that nothing came back');
      }
    });

    it('hands over a genuine update, version and all', async () => {
      const payload = {
        updateAvailable: true, latestVersion: '4.36.0', checkedAt: '2026-07-28T00:00:00Z'
      };
      assert.deepEqual(await runUpdateStatus(payload), [payload]);
    });

    it('re-asks on a schedule, so a provisional answer is not the last word', async () => {
      // Two of its answers are deliberately left showing rather than hidden.
      // Without a retry the pill would stay up for the life of the page.
      // Executed, not grepped: the real startPolling/loop closures are run
      // against a setTimeout stub that captures each scheduled tick rather
      // than firing it, so the test drives the loop itself instead of reading
      // its source text.
      const scheduled = [];
      let loadUpdateStatusCalls = 0;
      const noop = async () => {};
      const ctx = vm.createContext({
        document: { addEventListener: () => {} },
        loadStats: noop,
        loadPorts: noop,
        loadProjects: noop,
        loadModelStatus: noop,
        loadGroups: noop,
        loadOpenclawConnections: noop,
        loadServerInfo: noop,
        loadSystemHealth: noop,
        loadUpdateStatus: async () => { loadUpdateStatusCalls++; },
        setTimeout: (fn, ms) => { scheduled.push({ fn, ms }); }
      });
      vm.runInContext(`${liftDeclaration(SRC, 'function startPolling(')}\nstartPolling();`, ctx);

      let entry = scheduled.find((s) => s.ms === 300000);
      assert.ok(entry, 'loadUpdateStatus must be in the polling loop, or a provisional answer is permanent');

      // Chase three real ticks through the real loop/tick closures: each one
      // must run loadUpdateStatus and reschedule itself at the same interval.
      for (let i = 0; i < 3; i++) {
        await entry.fn();
        entry = scheduled[scheduled.length - 1];
        assert.equal(entry.ms, 300000, 'each tick must reschedule at the same interval');
      }
      assert.equal(loadUpdateStatusCalls, 3,
        'loadUpdateStatus must run on every scheduled tick, not just the first');
    });
  });
});

/*
 * #716 — the absence of an update pill must be falsifiable.
 *
 * The pill only exists when an update exists, so "no pill" previously covered
 * three different facts an operator acts on differently: checked and current,
 * never checked, and the check failed. Measured on this repo 2026-07-29 — a
 * release published 37 minutes after the server's only check stayed invisible,
 * because GET /api/update-status is a pure cache read and nothing re-measured.
 */
describe('#716 update checks happen when they matter', () => {
  /**
   * Run loadUpdateStatus and hand back the version element's tooltip plus which
   * transport was used.
   * @param {object|null} payload - The stubbed response.
   * @param {object} [opts] - Passed through to loadUpdateStatus.
   * @returns {Promise<{els: object, calls: string[]}>}
   */
  async function runHint(payload, opts) {
    const dom = makeDom(['version']);
    const calls = [];
    const ctx = vm.createContext({
      document: dom.document,
      api: async () => { calls.push('GET'); return payload; },
      apiMutate: async (url, method, body) => {
        calls.push(`${method} ${url} manual=${body && body.manual}`);
        return payload;
      },
      updateBeacon: { render: () => {} },
      window: realUpdateGlobals(),
      esc: (s) => String(s)
    });
    await vm.runInContext(
      `${liftDeclaration(SRC, 'function _agoLabel(')}\n${liftDeclaration(SRC, 'function renderVersionCheckHint(')}\n`
      + `${liftDeclaration(SRC, 'async function loadUpdateStatus(')}\n`
      + `loadUpdateStatus(${opts ? JSON.stringify(opts) : ''});`,
      ctx
    );
    return { els: dom.els, calls };
  }

  it('distinguishes "never checked" from "checked and current"', async () => {
    const cold = await runHint({ updateAvailable: false, latestVersion: null, checkedAt: null });
    assert.match(cold.els.version.title, /not checked/i,
      'a cold cache must not read as up to date — it is the state every restart lands in');

    const measured = await runHint({
      updateAvailable: false, latestVersion: null, checkOk: true,
      checkedAt: new Date().toISOString()
    });
    assert.match(measured.els.version.title, /up to date/i);
    assert.doesNotMatch(measured.els.version.title, /not checked/i);
  });

  it('says a failed check failed, rather than reporting it as up to date', async () => {
    // The failure path and the no-tags-found path built byte-identical payloads
    // before `checkOk` existed, so an offline box claimed it was current.
    const { els } = await runHint({
      updateAvailable: false, latestVersion: null, checkOk: false,
      checkedAt: new Date().toISOString()
    });
    assert.match(els.version.title, /failed/i);
    assert.doesNotMatch(els.version.title, /up to date/i);
  });

  it('reports an unreachable server rather than silently keeping a stale hint', async () => {
    const { els } = await runHint(null);
    assert.match(els.version.title, /couldn't reach|could not reach/i);
  });

  it('falls back to the cached read when the server predates the new route', async () => {
    // This repo IS the live install: a merge — or a self-update, where the
    // checkout lands before the restart — puts new client files on disk while
    // the running process still serves the old routes. Probed on the running
    // install during review: POST /api/update/check returned 404 NOT_FOUND.
    // Reading that as "the check failed" would raise the failure marker on
    // every page load until someone restarted, which is a false alarm from the
    // one feature built to stop misreporting update state.
    const dom = makeDom(['version']);
    const calls = [];
    // The real pre-route shape: `checkOk` and the POST route shipped in one
    // commit, so a server that 404s the POST never sends `checkOk` either.
    const cached = {
      updateAvailable: false, latestVersion: null,
      checkedAt: new Date().toISOString()
    };
    const api = async (url) => { calls.push(`GET ${url}`); return cached; };
    api.lastErrorCode = 'NOT_FOUND';
    const ctx = vm.createContext({
      document: dom.document,
      api,
      apiMutate: async (url) => { calls.push(`POST ${url}`); return null; },
      updateBeacon: { render: () => {} },
      window: realUpdateGlobals(),
      esc: (s) => String(s)
    });
    await vm.runInContext(
      `${liftDeclaration(SRC, 'function _agoLabel(')}\n${liftDeclaration(SRC, 'function renderVersionCheckHint(')}\n`
      + `${liftDeclaration(SRC, 'async function loadUpdateStatus(')}\nloadUpdateStatus({ refresh: true });`,
      ctx
    );
    assert.deepEqual(calls, ['POST /api/update/check', 'GET /api/update-status'],
      'a 404 on the new route must fall back, not be reported as a failed check');
    assert.match(dom.els.version.title, /Cached answer from/,
      'the cached answer is named as cached — an old server cannot vouch for it');
    assert.doesNotMatch(dom.els.version.title, /up to date/i);
    assert.equal(dom.els.version._classes.has('check-failed'), false,
      'an old server is not a failed check');
  });

  it('does NOT swallow a genuine failure as if the route were missing', async () => {
    // The fallback keys on NOT_FOUND specifically. A real network failure or a
    // 500 must still surface — otherwise the fallback would resurrect the very
    // "silently report up to date" bug this branch removed.
    const dom = makeDom(['version']);
    const calls = [];
    const api = async (url) => { calls.push(`GET ${url}`); return null; };
    api.lastErrorCode = null;
    const ctx = vm.createContext({
      document: dom.document,
      api,
      apiMutate: async (url) => { calls.push(`POST ${url}`); return null; },
      updateBeacon: { render: () => {} },
      window: realUpdateGlobals(),
      esc: (s) => String(s)
    });
    await vm.runInContext(
      `${liftDeclaration(SRC, 'function _agoLabel(')}\n${liftDeclaration(SRC, 'function renderVersionCheckHint(')}\n`
      + `${liftDeclaration(SRC, 'async function loadUpdateStatus(')}\nloadUpdateStatus({ refresh: true });`,
      ctx
    );
    assert.deepEqual(calls, ['POST /api/update/check'], 'no fallback without NOT_FOUND');
    assert.ok(dom.els.version._classes.has('check-failed'), 'a real failure still reports');
  });

  it('marks the abnormal states visibly, because a tooltip does not exist on touch', async () => {
    // `title` and `:hover` are desktop-only affordances, and this dashboard is
    // read mostly from a phone. Without a rendered marker, "never checked" and
    // "check failed" look identical to "you are current" — the exact
    // indistinguishability this work exists to remove.
    const cold = await runHint({ updateAvailable: false, latestVersion: null, checkedAt: null });
    assert.ok(cold.els.version._classes.has('check-unknown'));

    const failed = await runHint({
      updateAvailable: false, latestVersion: null, checkOk: false,
      checkedAt: new Date().toISOString()
    });
    assert.ok(failed.els.version._classes.has('check-failed'));

    // Silent when healthy — the operator chose no permanent chrome.
    const healthy = await runHint({
      updateAvailable: false, latestVersion: null, checkOk: true,
      checkedAt: new Date().toISOString()
    });
    assert.equal(healthy.els.version._classes.has('check-unknown'), false);
    assert.equal(healthy.els.version._classes.has('check-failed'), false);
  });

  it('ships CSS for those markers and a touch-sized tap target', () => {
    // A class nothing styles is a marker nobody sees.
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.dash-version\.check-unknown::after/);
    assert.match(css, /\.dash-version\.check-failed::after/);
    assert.match(css, /@media \(pointer: coarse\)[\s\S]{0,900}\.dash-version\s*\{[^}]*min-height: 44px/,
      'a ~14px label is not a usable tap target on the primary platform');
  });

  it('reads the cache by default and measures only when asked', async () => {
    const cached = await runHint({ updateAvailable: false, checkOk: true, checkedAt: new Date().toISOString() });
    assert.deepEqual(cached.calls, ['GET'],
      'the 5-minute poll must stay a cache read — refreshing it would be a git ls-remote every 5 minutes per tab');

    const refreshed = await runHint(
      { updateAvailable: false, checkOk: true, checkedAt: new Date().toISOString() },
      { refresh: true, manual: true }
    );
    assert.deepEqual(refreshed.calls, ['POST /api/update/check manual=true']);
  });

  it('carries the manual flag only when the operator actually asked', async () => {
    // The flag selects the tighter staleness floor server-side; an automatic
    // refresh claiming to be manual would defeat the throttle it exists for.
    const auto = await runHint(
      { updateAvailable: false, checkOk: true, checkedAt: new Date().toISOString() },
      { refresh: true }
    );
    assert.deepEqual(auto.calls, ['POST /api/update/check manual=false']);
  });

  it('wires the load, the refocus, and the operator gesture', () => {
    // Each of the three is a separate reason the answer goes stale; a grep here
    // is honest because the behaviors themselves are exercised above and in
    // update-checker.test.js.
    assert.match(SRC, /loadUpdateStatus\(\{ refresh: true \}\)[\s\S]{0,500}loadServerInfo\(\)\]\)/,
      'page load must measure, not read a four-hour-old cache');
    // A rejection inside that Promise.all would abandon startPolling and the
    // rest of init, so the load-time check must not be able to throw out.
    assert.match(SRC, /loadUpdateStatus\(\{ refresh: true \}\)\.catch\(/,
      'the load-time check must not be able to abort init');
    assert.match(SRC, /visibilitychange/,
      'returning to the tab is when the page is most likely stale');
    // Both halves, in that order. Refreshing the update answer without the
    // running version leaves the header contradicting the pill beside it
    // (observed 2026-07-29: a suspended tab read 4.36.0 against a server
    // running 4.37.0). And they must be sequenced — loadServerInfo re-asks for
    // update status with a cached GET when it sees a restart, which would
    // otherwise land after the fresh measurement and repaint the older answer.
    assert.match(SRC, /await loadServerInfo\(\);\s*\n\s*await loadUpdateStatus\(\{ refresh: true \}\);/,
      'refocus must refresh the version first, then measure — sequenced, not raced');
    assert.match(SRC, /function wireVersionCheck\(/,
      'the operator needs a control, or "no pill" stays unfalsifiable');
  });

  /**
   * Wire the version control and fire its click, returning what the label did.
   * @param {object|null} payload - Stubbed response, or an Error to throw.
   * @param {object} [opts] - `oldServer: true` makes the POST 404 the way a
   *   server that predates `/api/update/check` does, so the click falls back
   *   to the cached GET (#1061) and `payload` is what that GET answers.
   * @returns {Promise<{label: string, title: string, live: string}>}
   */
  async function clickVersion(payload, opts = {}) {
    const handlers = {};
    const version = {
      textContent: 'v4.37.0',
      title: '',
      addEventListener: (ev, fn) => { handlers[ev] = fn; },
      classList: { add() {}, remove() {} },
      querySelector: () => ({ addEventListener: () => {}, textContent: '', disabled: false })
    };
    const versionCheckLive = { textContent: '' };
    const ctx = vm.createContext({
      document: { getElementById: (id) => ({ version, versionCheckLive })[id] || null },
      api: Object.assign(async () => payload, { lastErrorCode: null }),
      apiMutate: async () => {
        if (payload instanceof Error) throw payload;
        if (opts.oldServer) { ctx.api.lastErrorCode = 'NOT_FOUND'; return null; }
        return payload;
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      updateBeacon: { render: () => {} },
      // The shared answer rule, as the page really resolves it — a global that
      // `update-beacon.js` publishes and `landing.js` consults.
      window: realUpdateGlobals(),
      esc: (s2) => String(s2),
      console: { error: () => {} },
      // The restore is scheduled, never run here — the assertion is about what
      // the operator sees when the check resolves, not 4s later.
      setTimeout: () => 1,
      clearTimeout: () => {},
      _versionLabelHeld: false,
      _lastRenderedVersion: '4.37.0',
      _versionLabelRestore: null,
      _versionCheckInFlight: false,
      VERSION_RESULT_HOLD_MS: 4000
    });
    await vm.runInContext(
      `${liftDeclaration(SRC, 'function _showVersionLabel(')}\n${liftDeclaration(SRC, 'function _agoLabel(')}\n`
      + `${liftDeclaration(SRC, 'function renderVersionCheckHint(')}\n`
      + `${liftDeclaration(SRC, 'async function loadUpdateStatus(')}\n`
      + `${liftDeclaration(SRC, 'function wireVersionCheck(')}\nwireVersionCheck();`,
      ctx
    );
    await handlers.click();
    return { label: version.textContent, title: version.title, live: versionCheckLive.textContent };
  }

  it('does not say "up to date" for an older server\'s cached answer it could not re-check (#1061)', async () => {
    // The POST 404s on a server that predates the route; the fallback GET
    // answers from a cache whose payload carries no `checkOk`. The answer is
    // real, but no check ran on this click.
    const r = await clickVersion({
      updateAvailable: false, latestVersion: null,
      checkedAt: new Date(Date.now() - 5 * 60000).toISOString()
    }, { oldServer: true });
    assert.doesNotMatch(r.label, /up to date/i, 'a cached answer is not a measurement');
    assert.match(r.label, /cached 5m ago — not re-checked/);
    assert.match(r.title, /Cached answer from 5m ago/, 'the durable tooltip says the same');
    assert.doesNotMatch(r.title, /Up to date/);
  });

  it('says "not checked yet" — the same thing the marker says — for an older server\'s cold cache (#1061)', async () => {
    const r = await clickVersion({
      updateAvailable: false, latestVersion: null, checkedAt: null
    }, { oldServer: true });
    assert.match(r.label, /not checked yet/i);
    assert.doesNotMatch(r.label, /up to date/i);
    assert.match(r.title, /Not checked for updates yet/, 'label and tooltip agree');
  });

  it('answers an operator who asks, so no-pill stops being unfalsifiable', async () => {
    const r = await clickVersion({
      updateAvailable: false, latestVersion: null, checkOk: true,
      checkedAt: new Date().toISOString()
    });
    assert.match(r.label, /up to date/i);
  });

  it('says so when the check could not be made', async () => {
    const r = await clickVersion({
      updateAvailable: false, latestVersion: null, checkOk: false,
      checkedAt: new Date().toISOString()
    });
    assert.match(r.label, /couldn't check/i);
    assert.doesNotMatch(r.label, /up to date/i);
  });

  it('never strands the label on "checking…" when something throws', async () => {
    // The hold flag that protects a result from the 60s poll also blocks
    // renderRunningVersion from correcting it, so an unhandled throw here would
    // freeze the header for the life of the page.
    const r = await clickVersion(new Error('render blew up'));
    assert.doesNotMatch(r.label, /checking/i);
    assert.match(r.label, /couldn't check/i);
  });

  it('does not leave a tooltip claiming success after a throw', async () => {
    // The label reverts after the hold; the title does not, so it is the
    // durable record. A stale "Up to date" surviving a failed check is the
    // longer-lived lie of the two.
    const r = await clickVersion(new Error('render blew up'));
    assert.doesNotMatch(r.title, /up to date/i);
    assert.match(r.title, /couldn't reach|could not reach/i);
  });

  it('announces the outcome from a live region, not from the button', async () => {
    const r = await clickVersion({
      updateAvailable: false, latestVersion: null, checkOk: true,
      checkedAt: new Date().toISOString()
    });
    assert.match(r.live, /up to date/i, 'the result must reach assistive tech');

    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const versionBtn = /<button[^>]*id="version"[^>]*>/.exec(html);
    assert.ok(versionBtn, 'the version control should be a real button');
    assert.doesNotMatch(versionBtn[0], /aria-live/,
      'a live region on a control whose text IS its accessible name re-announces on every '
      + 'version poll and double-announces on activation');
    assert.match(html, /id="versionCheckLive"[^>]*aria-live="polite"|aria-live="polite"[^>]*id="versionCheckLive"/,
      'the outcome needs its own polite live region');
  });

  it('does not rewrite the version label when nothing changed', () => {
    // #version sits beside a live region and is written on every 60s poll.
    // A no-op rewrite is churn at best; assistive tech that re-reads on
    // mutation would narrate the version forever.
    let writes = 0;
    const el = {
      _text: 'v4.37.0',
      get textContent() { return this._text; },
      set textContent(v) { writes++; this._text = v; }
    };
    const ctx = vm.createContext({
      document: { getElementById: () => el },
      noteServerVersion: () => {},
      _versionLabelHeld: false,
      _lastRenderedVersion: null
    });
    vm.runInContext(
      `${liftDeclaration(SRC, 'function renderRunningVersion(')}\n`
      + 'renderRunningVersion("4.37.0"); renderRunningVersion("4.37.0");',
      ctx
    );
    assert.equal(writes, 0, 'an unchanged version must not touch the DOM');

    vm.runInContext('renderRunningVersion("4.38.0");', ctx);
    assert.equal(writes, 1, 'a real change still lands');
    assert.equal(el._text, 'v4.38.0');
  });
});

describe('#4242 a page left open across an update offers a reload, and never reloads by itself', () => {
  /**
   * One page's own `noteServerVersion` over a mini DOM.
   * @param {'landing'|'session'} page
   * @returns {{note: function(*): void, banner: function(): object|null, button: function(): object, reloads: function(): number}}
   */
  function mountPage(page) {
    const { doc } = makeDocument([]);
    const find = (el, id) => (el.id === id ? el : el.childNodes.reduce((hit, c) => hit || find(c, id), null));
    doc.getElementById = (id) => find(doc.body, id);
    doc.body.insertBefore = (el) => doc.body.appendChild(el);
    const add = (id, tag, parent) => { const el = doc.createElement(tag); el.id = id; parent.appendChild(el); return el; };
    if (page === 'landing') {
      const banner = add('reloadPageBanner', 'div', doc.body);
      banner.classList.add('hidden');
      add('reloadPageBannerText', 'span', banner);
      add('reloadPageBtn', 'button', banner);
    } else {
      add('launchBlockerBanner', 'div', doc.body);
    }
    let reloads = 0;
    const win = { location: { reload: () => { reloads++; } } };
    const note = page === 'landing'
      ? new Function('document', 'window', `let _pageVersion = null;\n${liftDeclaration(SRC, 'function noteServerVersion(')}\nreturn noteServerVersion;`)(doc, win)
      : new Function('document', 'window', `let _pageVersion = null;\n${liftDeclaration(SESSION_SRC, 'function noteServerVersion(')}\nreturn noteServerVersion;`)(doc, win);
    const banner = () => doc.getElementById('reloadPageBanner');
    return { note, banner, button: () => banner().querySelector('button'), reloads: () => reloads };
  }
  const shown = (page) => Boolean(page.banner()) && !page.banner().classList.contains('hidden');

  for (const name of ['landing', 'session']) {
    it(`${name}: shows the banner while the server's version differs from the first one seen`, () => {
      const page = mountPage(name);
      const words = () => page.banner().querySelector('span').textContent.trim();
      for (const v of [null, undefined, '', '6.8.25', '6.8.25', null]) { page.note(v); assert.equal(shown(page), false, `after ${v}`); }
      page.note('6.8.26');
      assert.equal(shown(page), true);
      assert.equal(words(), 'TangleClaw is now v6.8.26, but this page still runs v6.8.25. Reload it to update.');
      page.note(undefined);
      assert.equal(shown(page), true, 'a failed answer says nothing about the version');
      page.note('6.8.27');
      assert.match(words(), /now v6\.8\.27, but this page still runs v6\.8\.25/);
      page.note('6.8.25');
      assert.equal(shown(page), false, 'the server went back to the page\'s own version');
      page.note('6.8.26');
      assert.equal(shown(page), true);
    });

    it(`${name}: only the button reloads the page`, () => {
      const page = mountPage(name);
      ['6.8.25', '6.8.26', '6.8.27'].forEach(page.note);
      assert.equal(page.reloads(), 0);
      const btn = page.button();
      if (btn.onclick) btn.onclick(); else btn.dispatch('click');
      assert.equal(page.reloads(), 1);
    });
  }

  it('session: the page\'s own update check brings the banner up', async () => {
    const page = mountPage('session');
    let running = '6.8.25';
    const asked = [];
    // Only the route the page is meant to ask knows the running version.
    const apiMutate = async (url, method) => { asked.push(`${method} ${url}`); return url === '/api/update/check' ? { currentVersion: running } : null; };
    const check = new Function('api', 'apiMutate', 'updateBeacon', 'noteServerVersion', 'window',
      `let _lastUpdateCheckAt = 0, _updateIntervalMs = 0; const UPDATE_CHECK_INTERVAL_MS = 2, UPDATE_RETRY_INTERVAL_MS = 1;
      ${liftDeclaration(SESSION_SRC, 'async function loadUpdateStatus(')}\nreturn loadUpdateStatus;`
    )(async () => null, apiMutate, { render() {} }, page.note, { tcIsUpdateAnswer: () => true });
    await check();
    await check();
    assert.equal(shown(page), false, 'the same version twice');
    running = '6.8.26';
    await check();
    assert.equal(shown(page), true, asked.join(', '));
    assert.equal(page.button().className, 'btn btn-small', 'the 44px button');
  });

  it('the banner is in the dashboard page outside both views, and starts hidden', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const places = ['</header>', '<div id="reloadPageBanner" class="orphan-banner hidden" role="status">', 'id="reloadPageBannerText"',
      'id="reloadPageBtn">Reload</button>', '<div class="main-scroll">'].map((part) => html.indexOf(part));
    assert.ok(!places.includes(-1), String(places));
    assert.deepEqual(places, [...places].sort((x, y) => x - y), 'between the header and the part a view can hide');
  });

  it('the version the page opens with is the first one seen', async () => {
    const noted = [];
    const version = {};
    const load = new Function('api', 'document', 'noteServerVersion', `${liftDeclaration(SRC, 'async function loadVersion(')}\nreturn loadVersion;`);
    await load(async () => ({ version: '6.8.25' }), { getElementById: () => version }, (v) => noted.push(v))();
    await load(async () => null, { getElementById: () => version }, (v) => noted.push(v))();
    assert.deepEqual([noted, version.textContent], [['6.8.25'], 'v6.8.25']);
  });
});
