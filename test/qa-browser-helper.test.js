'use strict';

/**
 * Unit coverage for `scripts/qa-browser-helper.js` (#3761, plus Architect
 * Ruling A6819-W1D Findings B1-B4). Every real I/O boundary (fetch,
 * WebSocket, `spawn`, `process.kill`, `ps`/`/proc`, the filesystem) is
 * injected via the module's own `io` seam parameter — no real Chrome
 * process, network call, or kill signal is ever exercised here, so this
 * file runs in any CI container with no browser installed. The module's
 * real behavior against a genuine headless Chrome instance was verified by
 * hand during development (see `docs/qa-browser-tooling.md`); that is not
 * repeatable in CI and is not what this file re-proves.
 *
 * @module test/qa-browser-helper
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const helper = require('../scripts/qa-browser-helper');

let tmpDir;
let statePath;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qa-browser-helper-test-'));
  statePath = path.join(tmpDir, 'state.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** A minimal fake `fetch` Response. */
function fakeResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

/**
 * A fake CDP WebSocket: answers every `send`-triggered message by echoing
 * a result keyed to the request's own `id`, exactly as a real CDP endpoint
 * would, so {@link connectTarget}'s id-correlation logic is genuinely
 * exercised rather than assumed. `fireEvent` delivers an id-less CDP EVENT
 * (e.g. `Page.loadEventFired`), exercising `waitForEvent`'s own path.
 * @param {{resultFor?: (method: string, params: object) => object, errorFor?: (method: string) => ({code: number, message: string}|null), onSend?: (method: string, params: object) => void}} [behavior]
 */
function makeFakeWebSocket(behavior = {}) {
  const listeners = { open: [], message: [], error: [], close: [] };
  const sent = [];
  const ws = {
    addEventListener(name, fn) { listeners[name].push(fn); },
    send(raw) {
      sent.push(raw);
      const msg = JSON.parse(raw);
      if (behavior.onSend) behavior.onSend(msg.method, msg.params);
      const err = behavior.errorFor ? behavior.errorFor(msg.method, msg.params) : null;
      queueMicrotask(() => {
        const payload = err
          ? { id: msg.id, error: err }
          : { id: msg.id, result: (behavior.resultFor ? behavior.resultFor(msg.method, msg.params) : {}) };
        for (const fn of listeners.message) fn({ data: JSON.stringify(payload) });
      });
    },
    fireEvent(method, params = {}) {
      queueMicrotask(() => {
        for (const fn of listeners.message) fn({ data: JSON.stringify({ method, params }) });
      });
    },
    fireClose() {
      queueMicrotask(() => { for (const fn of listeners.close) fn({}); });
    },
    fireError(err) {
      queueMicrotask(() => { for (const fn of listeners.error) fn({ error: err }); });
    },
    close() {},
    _sent: sent
  };
  queueMicrotask(() => { for (const fn of listeners.open) fn(); });
  return ws;
}

/**
 * Fast, non-blocking stand-ins for `setTimeout`/`clearTimeout`, fired via
 * `queueMicrotask` — every test in the mobile `openTarget` flow passes
 * these so NO real wall-clock timer (the `Page.loadEventFired` wait or the
 * post-navigate probe's own bounded wait) is ever actually scheduled, not
 * just the one test that exercises the timeout path. A real timer left
 * pending anywhere in this describe block — even one correctly cleared —
 * was observed to trip node:test's own `ERR_TEST_FAILURE: Promise
 * resolution is still pending but the event loop has already resolved`,
 * cancelling every later test in the file.
 */
const FAST_TIMERS = {
  setTimeoutImpl: (fn) => { queueMicrotask(fn); return 'fake-timer'; },
  clearTimeoutImpl: () => {}
};

/** A fake WebSocket wired for a full mobile `open` flow: answers every CDP
 * call the emulate -> navigate -> probe sequence makes, and fires
 * `Page.loadEventFired` right after `Page.navigate` is sent (mirroring a
 * real browser's own ordering). `probeValues` controls what the final
 * `Runtime.evaluate` reports back, so a test can simulate emulation having
 * failed to take effect. */
function makeMobileFlowWebSocket({ probeValues, calls = [] } = {}) {
  const defaultProbe = { w: 375, h: 812, dpr: 2, touch: true, mq: true };
  const ws = makeFakeWebSocket({
    onSend: (method) => {
      calls.push(method);
      if (method === 'Page.navigate') {
        queueMicrotask(() => ws.fireEvent('Page.loadEventFired', {}));
      }
    },
    resultFor: (method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: JSON.stringify(probeValues || defaultProbe) } };
      }
      return {};
    }
  });
  return ws;
}

describe('state file (readState/writeState)', () => {
  it('round-trips instances and targets', () => {
    const state = { instances: [{ port: 1, pid: 2 }], targets: [{ port: 1, targetId: 'a' }] };
    helper.writeState(state, { path: statePath });
    assert.deepEqual(helper.readState({ path: statePath }), { ...state, corrupt: false });
  });

  it('reads a missing file as a legitimate empty first-run state, not corrupt', () => {
    assert.deepEqual(
      helper.readState({ path: path.join(tmpDir, 'nope.json') }),
      { instances: [], targets: [], corrupt: false }
    );
  });

  it('#B4 (A6819-W1D): a file that exists but fails to parse is quarantined and reported corrupt, never read as empty', () => {
    fs.writeFileSync(statePath, '{not json');
    const result = helper.readState({ path: statePath });
    assert.equal(result.corrupt, true);
    assert.match(result.corruptReason, /invalid JSON/);
    assert.deepEqual(result.instances, []);
    assert.deepEqual(result.targets, []);
    // The original file is moved aside, not left in place and not deleted.
    assert.equal(fs.existsSync(statePath), false);
    const quarantined = fs.readdirSync(tmpDir).filter((f) => f.includes('.corrupt-') && !f.endsWith('.corrupt-marker'));
    assert.equal(quarantined.length, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, quarantined[0]), 'utf8'), '{not json');
  });

  it('#B4/PRR-B R2 Finding B1: the corruption signal is DURABLE — it survives the quarantined file being gone on a later read, not just the one read that caught it', () => {
    fs.writeFileSync(statePath, '{not json');
    const first = helper.readState({ path: statePath });
    assert.equal(first.corrupt, true);
    assert.equal(fs.existsSync(statePath), false, 'the corrupt file was moved aside');
    // A second, later read sees the SAME path as a plain ENOENT now (the
    // quarantined copy lives under a different, timestamped name) — the
    // original bug reported this as a fresh, legitimate empty state.
    const second = helper.readState({ path: statePath });
    assert.equal(second.corrupt, true, 'must still report corrupt on a bare ENOENT after quarantine');
    assert.equal(second.corruptReason, first.corruptReason);
    // Even a FRESH, perfectly valid write at the same path doesn't clear it
    // on its own — only an explicit clearCorruptMarker call does.
    helper.writeState({ instances: [{ port: 1, pid: 2 }], targets: [] }, { path: statePath });
    const third = helper.readState({ path: statePath });
    assert.equal(third.corrupt, true, 'a plain write must not silently launder the corruption signal away');
    helper.clearCorruptMarker({ path: statePath });
    const fourth = helper.readState({ path: statePath });
    assert.equal(fourth.corrupt, false, 'an explicit clear is what actually ends it');
    assert.deepEqual(fourth.instances, [{ port: 1, pid: 2 }], 'the data written while corrupt is still there once cleared');
  });

  it('#B4 (A6819-W1D): a file with the wrong shape is quarantined and reported corrupt', () => {
    fs.writeFileSync(statePath, JSON.stringify({ somethingElse: true }));
    const result = helper.readState({ path: statePath });
    assert.equal(result.corrupt, true);
    assert.match(result.corruptReason, /unexpected shape/);
    assert.equal(fs.existsSync(statePath), false);
  });

  it('#B4 (A6819-W1D): a read failure other than ENOENT (e.g. permission denied) is reported corrupt, not empty', () => {
    const err = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    // Simulate via a path whose read we cannot intercept directly: use io.path
    // pointing at a real unreadable condition is awkward to set up portably,
    // so this exercises the same branch through a directory standing in for
    // a file, which readFileSync also refuses with a non-ENOENT code.
    fs.mkdirSync(statePath);
    const result = helper.readState({ path: statePath });
    assert.equal(result.corrupt, true);
    assert.ok(result.corruptReason);
  });

  it('writes atomically: no half-written file is ever left for a concurrent reader', () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp'));
    assert.deepEqual(leftoverTmp, []);
  });

  it('never writes a stray corrupt/corruptReason field even if the caller\'s state object still carries one from a prior read', () => {
    const state = helper.readState({ path: path.join(tmpDir, 'nope.json') });
    state.instances.push({ port: 1, pid: 2 });
    helper.writeState(state, { path: statePath });
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(Object.keys(raw).sort(), ['instances', 'targets']);
  });
});

describe('_acquireStateLock — #B1 concurrency (converged PRR-B finding)', () => {
  it('a second acquirer waits (does not just barge in) until the first releases', async () => {
    const release1 = await helper._acquireStateLock({ path: statePath });
    let acquired2 = false;
    const second = helper._acquireStateLock({
      path: statePath,
      timeoutMs: 2000,
      wait: () => new Promise((r) => queueMicrotask(r)) // no real timer — retries via the microtask queue
    }).then((release2) => {
      acquired2 = true;
      return release2;
    });
    // Let several fake-wait retry iterations actually run (microtask-based,
    // no real timer) before checking that the second acquirer is still
    // blocked — required by `scripts/test-soak-duration-guard.js`'s
    // small/medium ratchet.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(acquired2, false, 'the second acquirer must not have the lock yet');
    release1();
    const release2 = await second;
    assert.equal(acquired2, true);
    release2();
  });

  it('times out with QA_BROWSER_HELPER_LOCK_TIMEOUT rather than waiting forever on a live lock', async () => {
    const release = await helper._acquireStateLock({ path: statePath });
    try {
      let fakeNow = 0;
      await assert.rejects(
        helper._acquireStateLock({ path: statePath, timeoutMs: 300, now: () => fakeNow, wait: async () => { fakeNow += 50; } }),
        (err) => err.code === 'QA_BROWSER_HELPER_LOCK_TIMEOUT'
      );
    } finally {
      release();
    }
  });

  it('steals a stale lock whose owner is CONFIRMED DEAD, rather than waiting it out forever', async () => {
    const lockPath = `${statePath}.lock`;
    fs.writeFileSync(lockPath, '4242:stale-owner-token');
    const past = Date.now() - 60000;
    fs.utimesSync(lockPath, past / 1000, past / 1000);
    const release = await helper._acquireStateLock({
      path: statePath, staleMs: 10000, timeoutMs: 2000,
      isAlive: (pid) => pid !== 4242 // the recorded owner (4242) is confirmed dead
    });
    assert.equal(fs.existsSync(lockPath), true, 'a fresh lock now exists, held by this acquisition');
    release();
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('#B1 (PRR-A/PRR-B/Arc R3 converged): never steals a stale lock whose owner is still ALIVE, merely on age', async () => {
    const lockPath = `${statePath}.lock`;
    fs.writeFileSync(lockPath, '4242:still-alive-owner-token');
    const past = Date.now() - 60000;
    fs.utimesSync(lockPath, past / 1000, past / 1000);
    let fakeNow = Date.now();
    await assert.rejects(
      helper._acquireStateLock({
        path: statePath, staleMs: 10000, timeoutMs: 100,
        now: () => fakeNow,
        isAlive: (pid) => pid === 4242, // the recorded owner is confirmed ALIVE
        wait: async () => { fakeNow += 50; }
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_LOCK_TIMEOUT'
    );
    // The still-alive owner's lock must be untouched.
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '4242:still-alive-owner-token');
  });

  it('#B1 (PRR-A/PRR-B/Arc R3 converged): never steals malformed lock contents, however stale', async () => {
    const lockPath = `${statePath}.lock`;
    fs.writeFileSync(lockPath, 'not-a-pid-token-pair');
    const past = Date.now() - 60000;
    fs.utimesSync(lockPath, past / 1000, past / 1000);
    let fakeNow = Date.now();
    await assert.rejects(
      helper._acquireStateLock({
        path: statePath, staleMs: 10000, timeoutMs: 100,
        now: () => fakeNow,
        isAlive: () => false, // even if this were consulted, the owner should never be confirmed dead from malformed content
        wait: async () => { fakeNow += 50; }
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_LOCK_TIMEOUT'
    );
    assert.equal(fs.readFileSync(lockPath, 'utf8'), 'not-a-pid-token-pair');
  });

  it('#B1 (PRR-A/PRR-B/Arc R3 converged): a replacement that lands between inspecting and removing a dead-owned lock survives', async () => {
    const lockPath = `${statePath}.lock`;
    fs.writeFileSync(lockPath, '4242:dead-owner-token');
    const past = Date.now() - 60000;
    fs.utimesSync(lockPath, past / 1000, past / 1000);
    let firstRead = true;
    let fakeNow = Date.now();
    await assert.rejects(
      helper._acquireStateLock({
        path: statePath, staleMs: 10000, timeoutMs: 100,
        now: () => fakeNow,
        isAlive: (pid) => pid !== 4242, // the ORIGINAL owner is confirmed dead
        readFileSync: () => {
          if (firstRead) { firstRead = false; return '4242:dead-owner-token'; }
          // Every read AFTER the first -- the inspect-immediately-before-
          // removal re-check, and anything later -- sees a DIFFERENT
          // value, simulating a real replacement having taken over in
          // the gap this guard exists to close.
          return '9999:replacement-token';
        },
        wait: async () => { fakeNow += 50; }
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_LOCK_TIMEOUT'
    );
    // The REAL file on disk was never actually unlinked -- this acquirer's
    // re-check never matched, so it never called the real unlinkSync.
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '4242:dead-owner-token');
  });


  it('release() is idempotent-safe: calling it when the lock was already removed does not throw', async () => {
    const release = await helper._acquireStateLock({ path: statePath });
    release();
    assert.doesNotThrow(() => release());
  });

  it('#B2 (Arc A6819-W1D-R1): a paused holder A cannot unlink a stealing holder B\'s lock on its own (late) release, which would wrongly admit a third holder C', async () => {
    const lockPath = `${statePath}.lock`;
    // A acquires, then "pauses" long enough to go stale -- simulated by
    // directly backdating the lock file's mtime rather than a real wait.
    // A's own pid (11111) is confirmed dead ONLY from B's point of view
    // below, matching a real paused-then-crashed holder.
    const releaseA = await helper._acquireStateLock({ path: statePath, ownerPid: 11111, token: 'token-A' });
    const past = Date.now() - 60000;
    fs.utimesSync(lockPath, past / 1000, past / 1000);

    // B sees A's lock as stale AND confirms A's recorded pid (11111) dead,
    // then steals it.
    const releaseB = await helper._acquireStateLock({
      path: statePath, ownerPid: 22222, token: 'token-B', staleMs: 10000, timeoutMs: 2000,
      isAlive: (pid) => pid !== 11111
    });
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '22222:token-B', 'B now genuinely holds the lock');

    // A "resumes" with no idea it was stolen from, and releases what it
    // still believes is its own lock.
    releaseA();

    // B's lock must have survived A's release untouched.
    assert.equal(fs.existsSync(lockPath), true, 'B\'s lock must still be there -- A\'s release must not have removed it');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '22222:token-B');

    // With B's lock intact, a third acquirer C must still be BLOCKED, not
    // wrongly admitted because A's release looked like it freed the lock.
    // C's own isAlive would (if ever consulted) say B (22222) is alive --
    // it must never even get the chance to decide otherwise, since B's
    // lock is fresh, not stale.
    let cAcquired = false;
    const cPromise = helper._acquireStateLock({
      path: statePath, ownerPid: 33333, token: 'token-C', timeoutMs: 2000,
      isAlive: (pid) => pid !== 22222,
      wait: () => new Promise((r) => queueMicrotask(r))
    }).then((release) => { cAcquired = true; return release; });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(cAcquired, false, 'C must not be admitted while B still genuinely holds the lock');

    releaseB();
    const releaseC = await cPromise;
    assert.equal(cAcquired, true);
    releaseC();
  });

  it('#B1 (PRR-A R1 revise, stronger ownership interleaving): a chain of two stale takeovers still leaves only the FINAL legitimate holder able to release its own lock', async () => {
    const lockPath = `${statePath}.lock`;
    const backdate = () => { const past = Date.now() - 60000; fs.utimesSync(lockPath, past / 1000, past / 1000); };

    // A acquires, pauses (goes stale).
    const releaseA = await helper._acquireStateLock({ path: statePath, ownerPid: 11111, token: 'token-A' });
    backdate();

    // B steals from A (confirming A's pid dead), THEN itself pauses (goes
    // stale) before ever releasing -- a second, independent theft in the
    // same chain, not just one level deep.
    const releaseB = await helper._acquireStateLock({
      path: statePath, ownerPid: 22222, token: 'token-B', staleMs: 10000, timeoutMs: 2000,
      isAlive: (pid) => pid !== 11111
    });
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '22222:token-B');
    backdate();

    // C steals from B (confirming B's pid dead) and holds the ONLY
    // genuinely live lock from here on.
    const releaseC = await helper._acquireStateLock({
      path: statePath, ownerPid: 33333, token: 'token-C', staleMs: 10000, timeoutMs: 2000,
      isAlive: (pid) => pid !== 22222
    });
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '33333:token-C');

    // Both earlier, now-stale holders "resume" and release late, in
    // EITHER order -- neither may ever remove C's lock, since neither's
    // pid:token matches what is actually on disk by now.
    releaseA();
    assert.equal(fs.existsSync(lockPath), true, 'A\'s late release must not touch C\'s lock');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '33333:token-C');
    releaseB();
    assert.equal(fs.existsSync(lockPath), true, 'B\'s late release must not touch C\'s lock either');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '33333:token-C');

    // Only C's own, genuinely-matching release actually clears it.
    releaseC();
    assert.equal(fs.existsSync(lockPath), false);
  });
});

describe('concurrency — #B1 (A6819-W1D, converged PRR-B finding): unlocked read-modify-write loses records', () => {
  it('8 concurrent openTarget calls against the same state file all survive — verified live to lose up to 6/8 without the lock', async () => {
    // Each call gets a fresh target id via fetchImpl; `openTarget`'s own
    // `await fetchImpl(...)` yields control back to the event loop between
    // creating the target and committing its record, which is exactly the
    // window the lock exists to protect — the same interleaving that, run
    // as 8 real concurrent CLI processes against a real state file, lost
    // up to 6 of 8 records before this fix (see docs/qa-browser-tooling.md).
    const io = { path: statePath, fetchImpl: async () => fakeResponse({ id: `T-${Math.random()}`, webSocketDebuggerUrl: 'ws://x' }) };
    await Promise.all(Array.from({ length: 8 }, (_, i) => helper.openTarget(9222, 'https://example.com', { label: `c${i}` }, io)));
    assert.equal(helper.readState({ path: statePath }).targets.length, 8);
  });
});

describe('resolveChromeBinary', () => {
  const realEnv = process.env.QA_BROWSER_HELPER_CHROME_BIN;
  afterEach(() => {
    if (realEnv === undefined) delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    else process.env.QA_BROWSER_HELPER_CHROME_BIN = realEnv;
  });

  it('prefers an explicit env override over everything else', () => {
    process.env.QA_BROWSER_HELPER_CHROME_BIN = '/custom/chrome';
    assert.equal(helper.resolveChromeBinary(), '/custom/chrome');
  });

  it('on darwin, uses the Chrome.app path when it exists', () => {
    delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    const bin = helper.resolveChromeBinary({ platform: 'darwin', existsSync: () => true });
    assert.equal(bin, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  });

  it('falls through to PATH search when the macOS app is not present', () => {
    delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    const bin = helper.resolveChromeBinary({
      platform: 'darwin', existsSync: () => false, which: (name) => (name === 'chromium' ? '/usr/bin/chromium' : null)
    });
    assert.equal(bin, '/usr/bin/chromium');
  });

  it('throws a named error when nothing is found anywhere', () => {
    delete process.env.QA_BROWSER_HELPER_CHROME_BIN;
    assert.throws(
      () => helper.resolveChromeBinary({ platform: 'linux', existsSync: () => false, which: () => null }),
      (err) => err.code === 'QA_BROWSER_HELPER_NO_CHROME'
    );
  });
});

describe('waitForActivePortFile', () => {
  // Injects a fake clock and a non-blocking `sleep` (no real setTimeout) so
  // this exercises the real polling/deadline logic without an actual wait —
  // required by `scripts/test-soak-duration-guard.js`'s small/medium ratchet.
  it('resolves with the port once the file read succeeds, retrying through earlier failures', async () => {
    const userDataDir = tmpDir;
    let readAttempts = 0;
    const port = await helper.waitForActivePortFile(userDataDir, {
      timeoutMs: 2000,
      now: () => 0,
      sleep: async () => {},
      readFile: () => {
        readAttempts++;
        if (readAttempts < 3) throw new Error('ENOENT');
        return '54321\n/devtools/browser/abc\n';
      }
    });
    assert.equal(port, 54321);
    assert.equal(readAttempts, 3);
  });

  it('throws QA_BROWSER_HELPER_NO_PORT once the fake clock passes the deadline', async () => {
    const userDataDir = tmpDir;
    let fakeNow = 0;
    await assert.rejects(
      helper.waitForActivePortFile(userDataDir, {
        timeoutMs: 300,
        now: () => fakeNow,
        sleep: async () => { fakeNow += 100; },
        readFile: () => { throw new Error('ENOENT'); }
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_NO_PORT'
    );
  });
});

describe('launchChrome', () => {
  it('records the instance in the state file, including its userDataDir', async () => {
    const spawnCalls = [];
    const result = await helper.launchChrome({}, {
      path: statePath,
      spawnImpl: (bin, args) => {
        spawnCalls.push({ bin, args });
        return { pid: 4242, unref() {}, stderr: null, on() {} };
      },
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => 9222,
      waitReady: async () => ({ Browser: 'fake' })
    });
    assert.deepEqual(result, { port: 9222, pid: 4242 });
    const state = helper.readState({ path: statePath });
    assert.equal(state.instances.length, 1);
    assert.equal(state.instances[0].port, 9222);
    assert.equal(state.instances[0].pid, 4242);
    assert.ok(state.instances[0].userDataDir);
    assert.equal(spawnCalls[0].bin, '/fake/chrome');
    assert.ok(spawnCalls[0].args.some((a) => a.startsWith('--remote-debugging-port=')));
  });

  it('passes --headless=new by default, and omits it when headless:false', async () => {
    const seen = [];
    await helper.launchChrome({ headless: false }, {
      path: statePath,
      spawnImpl: (bin, args) => { seen.push(args); return { pid: 1, unref() {}, stderr: null, on() {} }; },
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => 9222,
      waitReady: async () => ({})
    });
    assert.ok(!seen[0].includes('--headless=new'));

    await helper.launchChrome({}, {
      path: path.join(tmpDir, 'state2.json'),
      spawnImpl: (bin, args) => { seen.push(args); return { pid: 2, unref() {}, stderr: null, on() {} }; },
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => 9222,
      waitReady: async () => ({})
    });
    assert.ok(seen[1].includes('--headless=new'));
  });

  it('uses an explicitly requested port directly, skipping DevToolsActivePort polling', async () => {
    let waitPortFileCalled = false;
    const result = await helper.launchChrome({ port: 7777 }, {
      path: statePath,
      spawnImpl: () => ({ pid: 1, unref() {}, stderr: null, on() {} }),
      resolveBinary: () => '/fake/chrome',
      waitPortFile: async () => { waitPortFileCalled = true; return 1234; },
      waitReady: async () => ({})
    });
    assert.equal(result.port, 7777);
    assert.equal(waitPortFileCalled, false);
  });

  describe('compensating cleanup on post-spawn failure (converged PRR-A/PRR-B finding)', () => {
    it('kills the process and removes its profile dir if readiness never comes, and still throws', async () => {
      const killed = [];
      const removed = [];
      const fakeUserDataDir = '/fake/tc-qa-browser-profile-XYZ';
      let aliveCalls = 0;
      await assert.rejects(
        helper.launchChrome({}, {
          path: statePath,
          mkdtempSync: () => fakeUserDataDir,
          spawnImpl: () => ({ pid: 999, unref() {}, stderr: null, on() {} }),
          resolveBinary: () => '/fake/chrome',
          waitPortFile: async () => 9222,
          waitReady: async () => { throw new Error('never became ready'); },
          isAlive: () => { aliveCalls++; return aliveCalls === 1; }, // alive, then confirmed dead after the kill
          readCmdline: () => `/fake/chrome --user-data-dir=${fakeUserDataDir}`,
          killImpl: (pid, signal) => killed.push([pid, signal]),
          rmSync: (p) => removed.push(p),
          wait: async () => {}
        }),
        /never became ready/
      );
      assert.deepEqual(killed, [[999, 'SIGKILL']]);
      assert.deepEqual(removed, [fakeUserDataDir]);
      assert.deepEqual(helper.readState({ path: statePath }).instances, [], 'no record for a process that never got persisted');
    });

    it('kills the process and removes its profile dir if persisting the record fails, and still throws', async () => {
      const killed = [];
      const removed = [];
      const fakeUserDataDir = '/fake/tc-qa-browser-profile-ABC';
      let aliveCalls = 0;
      await assert.rejects(
        helper.launchChrome({}, {
          path: statePath,
          mkdtempSync: () => fakeUserDataDir,
          spawnImpl: () => ({ pid: 998, unref() {}, stderr: null, on() {} }),
          resolveBinary: () => '/fake/chrome',
          waitPortFile: async () => 9222,
          waitReady: async () => ({}),
          timeoutMs: 10,
          openSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
          isAlive: () => { aliveCalls++; return aliveCalls === 1; }, // alive, then confirmed dead after the kill
          readCmdline: () => `/fake/chrome --user-data-dir=${fakeUserDataDir}`,
          killImpl: (pid, signal) => killed.push([pid, signal]),
          rmSync: (p) => removed.push(p),
          wait: async () => {}
        }),
        /EACCES/
      );
      assert.deepEqual(killed, [[998, 'SIGKILL']]);
      assert.deepEqual(removed, [fakeUserDataDir]);
    });

    it('#B3 (Arc A6819-W1D-R1): refuses to signal and records a durable orphan note when identity is unprovable', async () => {
      const killed = [];
      const orphanLogPath = `${statePath}.orphans.log`;
      await assert.rejects(
        helper.launchChrome({}, {
          path: statePath,
          mkdtempSync: () => '/fake/tc-qa-browser-profile-UNPROVABLE',
          spawnImpl: () => ({ pid: 997, unref() {}, stderr: null, on() {} }),
          resolveBinary: () => '/fake/chrome',
          waitPortFile: async () => 9222,
          waitReady: async () => { throw new Error('never became ready'); },
          isAlive: () => true,
          readCmdline: () => null, // unprovable
          killImpl: (pid, signal) => killed.push([pid, signal]),
          wait: async () => {}
        }),
        /never became ready/
      );
      assert.deepEqual(killed, [], 'must never signal a process whose identity could not be confirmed');
      const orphanLog = fs.readFileSync(orphanLogPath, 'utf8');
      assert.match(orphanLog, /"pid":997/);
      assert.match(orphanLog, /"reason":"identity-unprovable"/);
    });

    // The real-async-spawn-ENOENT regression for #B3 (PRR-A R1 revise)
    // lives in test/qa-browser-helper-live-spawn.test.js, not here: it
    // deliberately calls the REAL `child_process.spawn` (no `spawnImpl`
    // override) to exercise Node's genuine async 'error' event, which this
    // file's `small` tier forbids outright -- confirmed live against the
    // Testament pool's own preload guard, not assumed.

    it('a spawnImpl that throws SYNCHRONOUSLY still cleans up the already-created profile dir', async () => {
      const removed = [];
      await assert.rejects(
        helper.launchChrome({}, {
          path: statePath,
          resolveBinary: () => '/fake/chrome',
          spawnImpl: () => { throw new Error('spawn blew up synchronously'); },
          rmSync: (p) => removed.push(p)
        }),
        /spawn blew up synchronously/
      );
      assert.equal(removed.length, 1);
    });
  });
});

describe('openTarget (non-mobile)', () => {
  it('navigates directly via /json/new?<url> and records the target', async () => {
    let createUrl = null;
    const result = await helper.openTarget(9222, 'https://example.com', { label: 'x' }, {
      path: statePath,
      fetchImpl: async (url, opts) => {
        createUrl = url;
        assert.equal(opts.method, 'PUT');
        return fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' });
      }
    });
    assert.ok(createUrl.includes('/json/new?'));
    assert.ok(createUrl.includes(encodeURIComponent('https://example.com')));
    assert.equal(result.targetId, 'T1');
    const state = helper.readState({ path: statePath });
    assert.equal(state.targets.length, 1);
    assert.equal(state.targets[0].mobile, false);
    assert.equal(state.targets[0].label, 'x');
  });

  it('throws QA_BROWSER_HELPER_OPEN_FAILED when Chrome refuses, and records nothing', async () => {
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', {}, {
        path: statePath,
        fetchImpl: async () => fakeResponse(null, { ok: false, status: 500 })
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_OPEN_FAILED'
    );
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });

  it('compensating cleanup (converged PRR-A/PRR-B finding): closes the just-created target if persisting its record fails, and still throws', async () => {
    const closedUrls = [];
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', {}, {
        path: statePath,
        fetchImpl: async (url, opts) => {
          if (opts && opts.method === 'PUT') return fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://x' });
          closedUrls.push(url);
          return fakeResponse({});
        },
        openSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }
      }),
      /EACCES/
    );
    assert.equal(closedUrls.length, 1);
    assert.ok(closedUrls[0].includes('/json/close/T1'));
    assert.deepEqual(helper.readState({ path: statePath }).targets, [], 'no record for a target that never got persisted');
  });

  it('#B2 (PRR-B R2 binding revise): a failed close (HTTP 500) during compensation, confirmed gone via /json/list, still compensates cleanly', async () => {
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', {}, {
        path: statePath,
        fetchImpl: async (url, opts) => {
          if (opts && opts.method === 'PUT') return fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://x' });
          if (url.includes('/json/close/')) return fakeResponse({}, { ok: false, status: 500 });
          if (url.includes('/json/list')) return fakeResponse([]); // T1 not present -> confirmed gone
          throw new Error('unexpected url');
        },
        openSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }
      }),
      (err) => /EACCES/.test(err.message) && !/could not confirm/.test(err.message)
    );
  });

  it('#B2 (PRR-B R2 binding revise): a failed close (HTTP 500) that CANNOT be confirmed augments the real error rather than silently swallowing it', async () => {
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', {}, {
        path: statePath,
        fetchImpl: async (url, opts) => {
          if (opts && opts.method === 'PUT') return fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://x' });
          if (url.includes('/json/close/')) return fakeResponse({}, { ok: false, status: 500 });
          if (url.includes('/json/list')) return fakeResponse([{ id: 'T1' }]); // still present -> unconfirmed
          throw new Error('unexpected url');
        },
        openSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }
      }),
      (err) => /EACCES/.test(err.message) && /could not confirm target T1 on port 9222/.test(err.message)
        && /close it manually/.test(err.message)
    );
  });

  it('refuses to open (QA_BROWSER_HELPER_STATE_CORRUPT) rather than silently writing a fresh record over known-corrupt state', async () => {
    fs.writeFileSync(statePath, '{not json');
    const closedUrls = [];
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', {}, {
        path: statePath,
        fetchImpl: async (url, opts) => {
          if (opts && opts.method === 'PUT') return fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://x' });
          closedUrls.push(url);
          return fakeResponse({});
        }
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_STATE_CORRUPT'
    );
    assert.equal(closedUrls.length, 1, 'the target created before the corrupt check must still be compensated');
  });
});

describe('openTarget (mobile) — #B3 (A6819-W1D): emulate before navigate, probe after load', () => {
  it('creates a BLANK target first (never navigates to the real url via /json/new)', async () => {
    let createUrl = null;
    await helper.openTarget(9222, 'https://example.com', { mobile: true, label: 'x' }, {
      path: statePath,
      fetchImpl: async (url, opts) => {
        if (opts && opts.method === 'PUT') createUrl = url;
        return fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' });
      },
      wsFactory: () => makeMobileFlowWebSocket()
    });
    assert.ok(createUrl.includes('about:blank'));
    assert.ok(!createUrl.includes(encodeURIComponent('https://example.com')));
  });

  it('applies emulation and enables Page BEFORE sending Page.navigate, then probes after load fires', async () => {
    const calls = [];
    await helper.openTarget(9222, 'https://example.com', { mobile: true }, {
      path: statePath,
      fetchImpl: async () => fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }),
      wsFactory: () => makeMobileFlowWebSocket({ calls })
    });
    const navigateIdx = calls.indexOf('Page.navigate');
    assert.ok(navigateIdx > -1, 'Page.navigate must be sent');
    assert.ok(calls.indexOf('Emulation.setDeviceMetricsOverride') < navigateIdx, 'device metrics before navigate');
    assert.ok(calls.indexOf('Emulation.setTouchEmulationEnabled') < navigateIdx, 'touch emulation before navigate');
    assert.ok(calls.indexOf('Network.setUserAgentOverride') < navigateIdx, 'UA override before navigate');
    assert.ok(calls.indexOf('Page.enable') < navigateIdx, 'Page.enable before navigate');
    assert.ok(calls.includes('Runtime.evaluate'), 'the bounded probe must run');
    assert.ok(calls.indexOf('Runtime.evaluate') > navigateIdx, 'the probe runs after navigate');
  });

  it('throws QA_BROWSER_HELPER_EMULATION_MISMATCH when the loaded page does not actually observe the mobile viewport', async () => {
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', { mobile: true }, {
        path: statePath,
        fetchImpl: async () => fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }),
        wsFactory: () => makeMobileFlowWebSocket({ probeValues: { w: 1280, h: 800, dpr: 1, touch: false, mq: false } })
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_EMULATION_MISMATCH'
    );
  });

  it('throws QA_BROWSER_HELPER_EVENT_TIMEOUT (bounded) when Page.loadEventFired never arrives', async () => {
    // wsFactory constructs the fake socket LAZILY, inside the factory
    // callback `connectTarget` itself invokes — never a pre-built instance
    // assigned via closure. A pre-built instance's queued 'open' event (see
    // `makeFakeWebSocket`'s own `queueMicrotask` at construction) can fire
    // before `connectTarget` has registered its 'open' listener if an
    // `await` boundary (here, `openTarget`'s own `fetchImpl` call) sits
    // between construction and `connectTarget` actually running, losing
    // the event forever and hanging this connection's promise permanently
    // — confirmed as the actual root cause of an apparent
    // `ERR_TEST_FAILURE: Promise resolution is still pending` failure this
    // test produced before this fix, via a minimal non-node:test repro.
    await assert.rejects(
      helper.openTarget(9222, 'https://example.com', { mobile: true }, {
        path: statePath,
        fetchImpl: async () => fakeResponse({ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }),
        wsFactory: () => makeFakeWebSocket({ resultFor: () => ({}) }), // never fires Page.loadEventFired
        loadTimeoutMs: 1,
        ...FAST_TIMERS
      }),
      (err) => err.code === 'QA_BROWSER_HELPER_EVENT_TIMEOUT'
    );
  });
});

describe('connectForAction / screenshotTarget', () => {
  function seedTarget(mobile) {
    helper.writeState({ instances: [], targets: [{ port: 9222, targetId: 'T1', label: null, mobile, createdAt: 'now' }] }, { path: statePath });
  }

  it('re-applies mobile emulation on its OWN connection when the target was opened with mobile:true', async () => {
    seedTarget(true);
    const emulationCalls = [];
    const io = {
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }]),
      wsFactory: () => makeFakeWebSocket({
        resultFor: (method) => { emulationCalls.push(method); return {}; }
      })
    };
    const { conn, tracked } = await helper.connectForAction('T1', io);
    conn.close();
    assert.equal(tracked.mobile, true);
    assert.ok(emulationCalls.includes('Emulation.setDeviceMetricsOverride'));
    assert.ok(emulationCalls.includes('Emulation.setTouchEmulationEnabled'));
    assert.ok(emulationCalls.includes('Network.setUserAgentOverride'));
  });

  it('does NOT apply emulation for a target opened without mobile:true', async () => {
    seedTarget(false);
    const emulationCalls = [];
    const io = {
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }]),
      wsFactory: () => makeFakeWebSocket({ resultFor: (method) => { emulationCalls.push(method); return {}; } })
    };
    const { conn } = await helper.connectForAction('T1', io);
    conn.close();
    assert.deepEqual(emulationCalls, []);
  });

  it('throws QA_BROWSER_HELPER_UNKNOWN_TARGET for an untracked id', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    await assert.rejects(
      helper.connectForAction('nope', { path: statePath }),
      (err) => err.code === 'QA_BROWSER_HELPER_UNKNOWN_TARGET'
    );
  });

  it('#B1 (Arc A6819-W1D-R1): refuses to report UNKNOWN_TARGET over known-corrupt state (never a normal-looking outcome)', async () => {
    fs.writeFileSync(statePath, '{not json');
    await assert.rejects(
      helper.connectForAction('T1', { path: statePath }),
      (err) => err.code === 'QA_BROWSER_HELPER_STATE_CORRUPT'
    );
  });

  it('throws QA_BROWSER_HELPER_TARGET_GONE when tracked but no longer live', async () => {
    seedTarget(false);
    await assert.rejects(
      helper.connectForAction('T1', { path: statePath, fetchImpl: async () => fakeResponse([]) }),
      (err) => err.code === 'QA_BROWSER_HELPER_TARGET_GONE'
    );
  });

  it('screenshotTarget writes the decoded PNG bytes from Page.captureScreenshot', async () => {
    seedTarget(false);
    const outPath = path.join(tmpDir, 'out.png');
    const pngBytes = Buffer.from('fake-png-bytes');
    const io = {
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'T1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1' }]),
      wsFactory: () => makeFakeWebSocket({
        resultFor: (method) => (method === 'Page.captureScreenshot' ? { data: pngBytes.toString('base64') } : {})
      })
    };
    await helper.screenshotTarget('T1', outPath, io);
    assert.deepEqual(fs.readFileSync(outPath), pngBytes);
  });
});

describe('connectTarget — mid-command disconnect (converged PRR-A/PRR-B finding)', () => {
  it('a close while a send() is still pending rejects it with QA_BROWSER_HELPER_CONNECTION_CLOSED, not a hang', async () => {
    const ws = makeFakeWebSocket({ resultFor: () => null, onSend: () => {} });
    // Override send to never answer, so the only way `send()` ever settles
    // is via the disconnect handling under test.
    ws.send = () => {};
    const conn = await helper.connectTarget('ws://x', { wsFactory: () => ws });
    const pending = conn.send('Page.enable');
    ws.fireClose();
    await assert.rejects(pending, (err) => err.code === 'QA_BROWSER_HELPER_CONNECTION_CLOSED');
  });

  it('a close while a waitForEvent() is still pending rejects it the same way', async () => {
    const ws = makeFakeWebSocket();
    const conn = await helper.connectTarget('ws://x', { wsFactory: () => ws });
    const pending = conn.waitForEvent('Page.loadEventFired', 10000);
    ws.fireClose();
    await assert.rejects(pending, (err) => err.code === 'QA_BROWSER_HELPER_CONNECTION_CLOSED');
  });

  it('a send() made AFTER the connection already closed rejects immediately, never reaching the socket', async () => {
    const ws = makeFakeWebSocket();
    const conn = await helper.connectTarget('ws://x', { wsFactory: () => ws });
    ws.fireClose();
    await new Promise((r) => queueMicrotask(r));
    const sentBefore = ws._sent.length;
    await assert.rejects(conn.send('Page.enable'), (err) => err.code === 'QA_BROWSER_HELPER_CONNECTION_CLOSED');
    assert.equal(ws._sent.length, sentBefore, 'must not attempt to send on a known-closed socket');
  });

  it('an error arriving AFTER open (not just the initial connect) also rejects every pending call', async () => {
    // Never answers a send, so the command genuinely stays pending for the
    // error to actually catch — the default fake WS answers every send
    // immediately via its own queued microtask, which would resolve this
    // call before the later-queued fireError ever got a chance to run.
    const ws = makeFakeWebSocket();
    ws.send = () => {};
    const conn = await helper.connectTarget('ws://x', { wsFactory: () => ws });
    const pending = conn.send('Page.enable');
    ws.fireError(new Error('socket reset'));
    await assert.rejects(pending, (err) => err.code === 'QA_BROWSER_HELPER_CONNECTION_CLOSED');
  });

  it('a normal connection with no disconnect is unaffected', async () => {
    const ws = makeFakeWebSocket({ resultFor: () => ({ ok: true }) });
    const conn = await helper.connectTarget('ws://x', { wsFactory: () => ws });
    const result = await conn.send('Page.enable');
    assert.deepEqual(result, { ok: true });
    conn.close();
  });
});

describe('listTargets', () => {
  it('reports live:true for a target its port still lists, and live:false for one it does not', async () => {
    helper.writeState({
      instances: [],
      targets: [
        { port: 9222, targetId: 'alive', label: null, mobile: false },
        { port: 9222, targetId: 'gone', label: null, mobile: false }
      ]
    }, { path: statePath });
    const targets = await helper.listTargets({
      path: statePath,
      fetchImpl: async () => fakeResponse([{ id: 'alive' }])
    });
    assert.deepEqual(targets.map((t) => [t.targetId, t.live]).sort(), [['alive', true], ['gone', false]]);
  });

  it('treats an unreachable port as nothing live, never as an error', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9999, targetId: 'x', label: null, mobile: false }] }, { path: statePath });
    const targets = await helper.listTargets({ path: statePath, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.equal(targets[0].live, false);
  });

  it('#B1 (Arc A6819-W1D-R1): refuses to report an empty list over known-corrupt state', async () => {
    fs.writeFileSync(statePath, '{not json');
    await assert.rejects(
      helper.listTargets({ path: statePath }),
      (err) => err.code === 'QA_BROWSER_HELPER_STATE_CORRUPT'
    );
  });
});

describe('closeTarget — #B1 (A6819-W1D): fail-open removal is forbidden', () => {
  it('a clean (2xx) close removes the record immediately, not ambiguous', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }] }, { path: statePath });
    let closedUrl = null;
    const result = await helper.closeTarget('T1', {
      path: statePath,
      fetchImpl: async (url) => { closedUrl = url; return fakeResponse({}); }
    });
    assert.deepEqual(result, { closed: true, alreadyGone: false, ambiguous: false, corrupt: false });
    assert.ok(closedUrl.includes('/json/close/T1'));
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });

  it('an untracked target with NO --port reports alreadyGone without touching the network', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    let fetchCalled = false;
    const result = await helper.closeTarget('nope', { path: statePath, fetchImpl: async () => { fetchCalled = true; return fakeResponse({}); } });
    assert.deepEqual(result, { closed: false, alreadyGone: true, ambiguous: false, corrupt: false });
    assert.equal(fetchCalled, false);
  });

  describe('#B2 (PRR-A R3): an untracked target WITH an explicit port still attempts the real network close', () => {
    it('end-to-end, matching the live reproduction: removed state record, advertised --port close, network close attempted, target confirmed absent', async () => {
      // Mirrors exactly what was reproduced live: a target opened, then its
      // state record wiped (simulating an orphan a failed persistence left
      // behind), then the EXACT command this module's own error messages
      // advertise as the recovery path.
      helper.writeState({ instances: [], targets: [] }, { path: statePath }); // no record at all
      const closedUrls = [];
      const result = await helper.closeTarget('orphan-target', {
        path: statePath, port: 9222,
        fetchImpl: async (url) => {
          closedUrls.push(url);
          return fakeResponse({}); // a clean 2xx close
        }
      });
      assert.deepEqual(result, { closed: true, alreadyGone: false, ambiguous: false, corrupt: false });
      assert.equal(closedUrls.length, 1);
      assert.ok(closedUrls[0].includes('/json/close/orphan-target'));
    });

    it('confirms absence via /json/list when the close response itself is not clean', async () => {
      helper.writeState({ instances: [], targets: [] }, { path: statePath });
      const result = await helper.closeTarget('orphan-target', {
        path: statePath, port: 9222,
        fetchImpl: async (url) => {
          if (url.includes('/json/close/')) return fakeResponse({}, { ok: false, status: 500 });
          if (url.includes('/json/list')) return fakeResponse([]); // not present -> confirmed gone
          throw new Error('unexpected url');
        }
      });
      assert.deepEqual(result, { closed: true, alreadyGone: true, ambiguous: false, corrupt: false });
    });

    it('returns ambiguous/failure with a usable diagnostic when absence cannot be confirmed -- never a false alreadyGone', async () => {
      const result = await helper.closeTarget('orphan-target', {
        path: statePath, port: 9222,
        fetchImpl: async (url) => {
          if (url.includes('/json/close/')) return fakeResponse({}, { ok: false, status: 500 });
          if (url.includes('/json/list')) return fakeResponse([{ id: 'orphan-target' }]); // still present
          throw new Error('unexpected url');
        }
      });
      assert.equal(result.closed, false);
      assert.equal(result.alreadyGone, false);
      assert.equal(result.ambiguous, true);
      assert.match(result.diagnostic, /orphan-target/);
      assert.match(result.diagnostic, /port 9222/);
    });
  });

  it('#B1 (Arc A6819-W1D-R1): refuses to report alreadyGone over known-corrupt state, reports corrupt instead', async () => {
    fs.writeFileSync(statePath, '{not json');
    let fetchCalled = false;
    const result = await helper.closeTarget('T1', { path: statePath, fetchImpl: async () => { fetchCalled = true; return fakeResponse({}); } });
    assert.equal(result.corrupt, true);
    assert.match(result.corruptReason, /invalid JSON/);
    assert.equal(result.alreadyGone, false, 'must not claim the target is already gone -- it is genuinely unknown');
    assert.equal(fetchCalled, false);
  });

  it('a failed close (non-2xx), confirmed gone via an independent /json/list check, removes the record', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }] }, { path: statePath });
    const result = await helper.closeTarget('T1', {
      path: statePath,
      fetchImpl: async (url) => {
        if (url.includes('/json/close/')) return fakeResponse({}, { ok: false, status: 500 });
        if (url.includes('/json/list')) return fakeResponse([]); // T1 not present -> confirmed gone
        throw new Error('unexpected url');
      }
    });
    assert.deepEqual(result, { closed: true, alreadyGone: true, ambiguous: false, corrupt: false });
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });

  it('a failed close where /json/list shows the target STILL present is ambiguous — the record is RETAINED, never dropped', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }] }, { path: statePath });
    const result = await helper.closeTarget('T1', {
      path: statePath,
      fetchImpl: async (url) => {
        if (url.includes('/json/close/')) return fakeResponse({}, { ok: false, status: 500 });
        if (url.includes('/json/list')) return fakeResponse([{ id: 'T1' }]); // still there
        throw new Error('unexpected url');
      }
    });
    assert.deepEqual(result, { closed: false, alreadyGone: false, ambiguous: true, corrupt: false });
    assert.deepEqual(helper.readState({ path: statePath }).targets, [{ port: 9222, targetId: 'T1', label: null, mobile: false }]);
  });

  it('a close fetch EXCEPTION, with the port totally unreachable for /json/list too, is ambiguous when the owning instance is alive', async () => {
    helper.writeState({
      instances: [{ port: 9222, pid: 123 }],
      targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }]
    }, { path: statePath });
    const result = await helper.closeTarget('T1', {
      path: statePath,
      isAlive: () => true,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    assert.deepEqual(result, { closed: false, alreadyGone: false, ambiguous: true, corrupt: false });
    assert.equal(helper.readState({ path: statePath }).targets.length, 1, 'record must be retained, not dropped');
  });

  it('a close fetch EXCEPTION with the port unreachable is confirmed gone ONLY when the owning instance pid is confirmed dead', async () => {
    helper.writeState({
      instances: [{ port: 9222, pid: 123 }],
      targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }]
    }, { path: statePath });
    const result = await helper.closeTarget('T1', {
      path: statePath,
      isAlive: () => false,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    assert.deepEqual(result, { closed: true, alreadyGone: true, ambiguous: false, corrupt: false });
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });

  it('a close fetch EXCEPTION with the port unreachable and NO tracked instance for it stays ambiguous (unprovable)', async () => {
    helper.writeState({ instances: [], targets: [{ port: 9999, targetId: 'T1', label: null, mobile: false }] }, { path: statePath });
    const result = await helper.closeTarget('T1', { path: statePath, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.deepEqual(result, { closed: false, alreadyGone: false, ambiguous: true, corrupt: false });
    assert.equal(helper.readState({ path: statePath }).targets.length, 1);
  });
});

describe('cleanupAllTargets (#3761 Rule #535)', () => {
  it('closes every tracked target regardless of which port it is on, bucketing closed vs. confirmed-gone-via-list', async () => {
    helper.writeState({
      instances: [{ port: 9999, pid: 1 }],
      targets: [
        { port: 9222, targetId: 'alive-1', label: null, mobile: false },
        { port: 9999, targetId: 'confirmed-gone', label: null, mobile: false },
        { port: 9222, targetId: 'alive-2', label: null, mobile: false }
      ]
    }, { path: statePath });
    const result = await helper.cleanupAllTargets({
      path: statePath,
      isAlive: () => false, // the 9999 instance's pid is confirmed dead
      fetchImpl: async (url) => {
        if (url.includes('9999')) throw new Error('ECONNREFUSED');
        return fakeResponse({});
      }
    });
    assert.deepEqual(result.closed.sort(), ['alive-1', 'alive-2']);
    assert.deepEqual(result.alreadyGone, ['confirmed-gone']);
    assert.deepEqual(result.ambiguous, []);
    assert.equal(result.corrupt, false);
    assert.deepEqual(helper.readState({ path: statePath }).targets, []);
  });

  it('#B1 (A6819-W1D): an ambiguous close is reported, not silently merged into closed/alreadyGone, and the record survives', async () => {
    helper.writeState({
      instances: [{ port: 9999, pid: 1 }],
      targets: [{ port: 9999, targetId: 'stuck', label: null, mobile: false }]
    }, { path: statePath });
    const result = await helper.cleanupAllTargets({
      path: statePath,
      isAlive: () => true, // instance still alive -- port-unreachable alone is not proof
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    assert.deepEqual(result.closed, []);
    assert.deepEqual(result.alreadyGone, []);
    assert.deepEqual(result.ambiguous, ['stuck']);
    assert.equal(helper.readState({ path: statePath }).targets.length, 1);
  });

  it('#B4 (A6819-W1D): a corrupt state file is reported, not silently treated as nothing-to-clean', async () => {
    fs.writeFileSync(statePath, '{not json');
    const result = await helper.cleanupAllTargets({ path: statePath });
    assert.equal(result.corrupt, true);
    assert.match(result.corruptReason, /invalid JSON/);
    assert.deepEqual(result.closed, []);
    assert.deepEqual(result.alreadyGone, []);
    assert.deepEqual(result.ambiguous, []);
  });

  it('is a genuine no-op, not an error, when nothing is tracked', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    const result = await helper.cleanupAllTargets({ path: statePath, fetchImpl: async () => fakeResponse({}) });
    assert.deepEqual(result, { closed: [], alreadyGone: [], ambiguous: [], corrupt: false });
  });
});

describe('shutdownInstance — #B2 (A6819-W1D): identity-bound before signaling', () => {
  it('a confirmed-identity (matching userDataDir) process is SIGTERMed, waited for, and cleaned up', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({
      instances: [{ port: 9222, pid: 4242, userDataDir }],
      targets: [{ port: 9222, targetId: 'T1', label: null, mobile: false }, { port: 1111, targetId: 'other-port', label: null, mobile: false }]
    }, { path: statePath });
    const killed = [];
    let aliveCallCount = 0;
    const removed = [];
    const result = await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: (pid, signal) => killed.push([pid, signal]),
      isAlive: () => { aliveCallCount++; return aliveCallCount < 2; },
      readCmdline: () => `/fake/chrome --user-data-dir=${userDataDir}`,
      rmSync: (p) => removed.push(p),
      wait: async () => {}
    });
    assert.deepEqual(result, { shutdown: true, signaled: true, reason: 'terminated' });
    assert.deepEqual(killed, [[4242, 'SIGTERM']]);
    assert.deepEqual(removed, [userDataDir]);
    const state = helper.readState({ path: statePath });
    assert.deepEqual(state.instances, []);
    assert.deepEqual(state.targets.map((t) => t.targetId), ['other-port']);
  });

  it('a PID already dead (OS says not alive) is never signaled, and is cleaned up directly', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({ instances: [{ port: 9222, pid: 4242, userDataDir }], targets: [] }, { path: statePath });
    const killed = [];
    const result = await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: (pid, signal) => killed.push([pid, signal]),
      isAlive: () => false,
      readCmdline: () => { throw new Error('should not be called when already dead'); },
      rmSync: () => {},
      wait: async () => {}
    });
    assert.deepEqual(result, { shutdown: true, signaled: false, reason: 'already-dead' });
    assert.deepEqual(killed, []);
  });

  it('a REUSED pid (alive, but cmdline does not match our userDataDir) is NEVER signaled — cleaned up without touching the unrelated process', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({ instances: [{ port: 9222, pid: 4242, userDataDir }], targets: [] }, { path: statePath });
    const killed = [];
    const removed = [];
    const result = await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: (pid, signal) => killed.push([pid, signal]),
      isAlive: () => true,
      readCmdline: () => '/usr/bin/some-unrelated-process --flag', // does not contain userDataDir
      rmSync: (p) => removed.push(p),
      wait: async () => {}
    });
    assert.deepEqual(result, { shutdown: true, signaled: false, reason: 'pid-reused' });
    assert.deepEqual(killed, [], 'the unrelated process holding the reused pid must never be signaled');
    assert.deepEqual(removed, [userDataDir]);
  });

  it('an UNPROVABLE identity (cmdline unreadable) refuses to signal AND refuses to delete anything, keeping the record', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({ instances: [{ port: 9222, pid: 4242, userDataDir }], targets: [] }, { path: statePath });
    const killed = [];
    const removed = [];
    const result = await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: (pid, signal) => killed.push([pid, signal]),
      isAlive: () => true,
      readCmdline: () => null, // cannot determine
      rmSync: (p) => removed.push(p),
      wait: async () => {}
    });
    assert.deepEqual(result, { shutdown: false, signaled: false, reason: 'identity-unprovable' });
    assert.deepEqual(killed, []);
    assert.deepEqual(removed, []);
    assert.equal(helper.readState({ path: statePath }).instances.length, 1, 'record must be retained, not dropped');
  });

  it('escalates to SIGKILL (re-confirming identity first) when SIGTERM alone does not end it, then cleans up', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({ instances: [{ port: 9222, pid: 4242, userDataDir }], targets: [] }, { path: statePath });
    const killed = [];
    // Alive (per the signals sent so far) through the whole SIGTERM wait —
    // a fake, independently-advancing clock is what actually exhausts that
    // wait's deadline, not a call-count budget on isAlive itself, which
    // would be exhausted mid-loop before the SIGKILL re-check is ever
    // reached. Dies only once SIGKILL has actually been sent.
    let fakeNow = 0;
    const result = await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: (pid, signal) => killed.push([pid, signal]),
      isAlive: () => !killed.some(([, signal]) => signal === 'SIGKILL'),
      readCmdline: () => `/fake/chrome --user-data-dir=${userDataDir}`,
      rmSync: () => {},
      wait: async () => { fakeNow += 100; },
      now: () => fakeNow
    });
    assert.deepEqual(killed, [[4242, 'SIGTERM'], [4242, 'SIGKILL']]);
    assert.deepEqual(result, { shutdown: true, signaled: true, reason: 'terminated' });
  });

  it('refuses to delete anything if the process is STILL alive after SIGKILL — a genuine failure, reported honestly', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({ instances: [{ port: 9222, pid: 4242, userDataDir }], targets: [] }, { path: statePath });
    const removed = [];
    // A fake, independently-advancing clock drives BOTH deadline loops
    // (SIGTERM's 5000ms, SIGKILL's 2000ms) to their ends without any real
    // wall-clock wait — injecting only a no-op `wait` while leaving
    // `now()` as the real `Date.now` would busy-spin for the full real
    // 7 seconds, since the loop's exit condition reads the wall clock
    // directly, not the injected `wait`.
    let fakeNow = 0;
    const result = await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: () => {},
      isAlive: () => true, // never dies
      readCmdline: () => `/fake/chrome --user-data-dir=${userDataDir}`,
      rmSync: (p) => removed.push(p),
      wait: async () => { fakeNow += 100; },
      now: () => fakeNow
    });
    assert.deepEqual(result, { shutdown: false, signaled: true, reason: 'still-alive-after-sigkill' });
    assert.deepEqual(removed, [], 'must not delete the profile dir out from under a still-live process');
    assert.equal(helper.readState({ path: statePath }).instances.length, 1, 'record must be retained');
  });

  it('retries profile-dir removal rather than giving up on the first failure (verified live: an immediate rmSync can race Chrome helper processes still releasing files)', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({ instances: [{ port: 9222, pid: 1, userDataDir }], targets: [] }, { path: statePath });
    let attempts = 0;
    await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: () => {},
      isAlive: () => false,
      rmSync: () => { attempts++; if (attempts < 3) throw new Error('EBUSY'); },
      wait: async () => {}
    });
    assert.equal(attempts, 3);
  });

  it('does nothing destructive for a port with no tracked instance', async () => {
    helper.writeState({ instances: [], targets: [] }, { path: statePath });
    const result = await helper.shutdownInstance(9999, { path: statePath, killImpl: () => { throw new Error('should not be called'); } });
    assert.deepEqual(result, { shutdown: true, signaled: false, reason: 'not-tracked' });
    assert.deepEqual(helper.readState({ path: statePath }), { instances: [], targets: [], corrupt: false });
  });

  it('#B4 (A6819-W1D): refuses to act on a corrupt state file rather than guessing', async () => {
    fs.writeFileSync(statePath, '{not json');
    const result = await helper.shutdownInstance(9222, { path: statePath, killImpl: () => { throw new Error('should not be called'); } });
    assert.equal(result.shutdown, false);
    assert.equal(result.reason, 'state-corrupt');
    assert.match(result.corruptReason, /invalid JSON/);
  });

  it('#B3 (PRR-B R2 binding revise): never erases a REPLACEMENT instance/target that reused the same port while the SIGTERM/SIGKILL wait was running', async () => {
    const userDataDir = fs.mkdtempSync(path.join(tmpDir, 'profile-'));
    helper.writeState({
      instances: [{ port: 9222, pid: 4242, userDataDir }],
      targets: [{ port: 9222, targetId: 'old-target', label: null, mobile: false }]
    }, { path: statePath });
    let aliveCalls = 0;
    const killed = [];
    const result = await helper.shutdownInstance(9222, {
      path: statePath,
      killImpl: (pid, signal) => killed.push([pid, signal]),
      // Alive for the first two checks (the top-level dead-check, then the
      // SIGTERM wait loop's own first check, which is what actually enters
      // the loop body and calls `wait` below), then confirmed dead --
      // simulating the original pid genuinely exiting during the wait.
      isAlive: () => { aliveCalls++; return aliveCalls <= 2; },
      readCmdline: () => `/fake/chrome --user-data-dir=${userDataDir}`,
      rmSync: () => {},
      wait: async () => {
        // Mid-wait, a DIFFERENT, concurrent process shuts the old instance
        // down and launches a brand-new one that reuses the exact same
        // port, with its own new pid and its own new target -- exactly
        // the race window this fix protects.
        const concurrent = helper.readState({ path: statePath });
        if (!concurrent.instances.some((i) => i.pid === 9999)) {
          concurrent.instances.push({ port: 9222, pid: 9999, userDataDir: '/tmp/unrelated' });
          concurrent.targets.push({ port: 9222, targetId: 'new-replacement-target', label: null, mobile: false });
          helper.writeState(concurrent, { path: statePath });
        }
      },
      now: () => 0 // deadline math is irrelevant once isAlive itself exits the wait loop
    });
    assert.equal(result.shutdown, true);
    const finalState = helper.readState({ path: statePath });
    // The ORIGINAL instance/target are gone...
    assert.equal(finalState.instances.some((i) => i.pid === 4242), false);
    assert.equal(finalState.targets.some((t) => t.targetId === 'old-target'), false);
    // ...but the REPLACEMENT that landed on the same port mid-wait survives.
    assert.equal(finalState.instances.some((i) => i.pid === 9999), true, 'the concurrent replacement instance must survive');
    assert.equal(finalState.targets.some((t) => t.targetId === 'new-replacement-target'), true, 'the concurrent replacement target must survive');
  });
});

describe('parseArgv', () => {
  it('splits command, positional args, and --flags (value or boolean)', () => {
    assert.deepEqual(
      helper.parseArgv(['open', 'https://x.test', '--mobile', '--label', 'my label', '--port', '9222']),
      { command: 'open', positional: ['https://x.test'], flags: { mobile: true, label: 'my label', port: '9222' } }
    );
  });

  it('a flag immediately followed by another flag is boolean, not swallowing the next flag as its value', () => {
    assert.deepEqual(
      helper.parseArgv(['open', '--mobile', '--port', '9222']),
      { command: 'open', positional: [], flags: { mobile: true, port: '9222' } }
    );
  });

  it('with no argv at all, command is null', () => {
    assert.deepEqual(helper.parseArgv([]), { command: null, positional: [], flags: {} });
  });
});

describe('main (CLI)', () => {
  function collect() {
    const lines = { out: [], err: [] };
    return { streams: { stdout: { write: (s) => lines.out.push(s) }, stderr: { write: (s) => lines.err.push(s) } }, lines };
  }

  it('an unknown command prints usage and exits 2', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['bogus'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage:/);
  });

  it('open with no url prints usage and exits 2, touching no I/O', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['open'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: open/);
  });

  it('screenshot with no --out prints usage and exits 2', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['screenshot', 'T1'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: screenshot/);
  });

  it('shutdown with no --port prints usage and exits 2', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['shutdown'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: shutdown/);
  });

  it('close with no targetId prints usage and exits 2', async () => {
    const { streams, lines } = collect();
    const code = await helper.main(['close'], streams);
    assert.equal(code, 2);
    assert.match(lines.err[0], /usage: close/);
  });
});
