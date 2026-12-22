'use strict';

/**
 * Unit coverage for `scripts/qa-browser-helper.js`'s `_acquireStateLock` --
 * split out of `test/qa-browser-helper.test.js` (TC-CHARTER-V6819-R8) once
 * the R4 mutex-serialization fix pushed that file's line count past Stage
 * 1's `test-size-guard` cap; a pure move, no coverage added or removed.
 * Every real I/O boundary (the filesystem) is injected via the module's own
 * `io` seam parameter, same convention as the file this split from.
 *
 * @module test/qa-browser-helper-lock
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qa-browser-helper-lock-test-'));
  statePath = path.join(tmpDir, 'state.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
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
    await release1();
    const release2 = await second;
    assert.equal(acquired2, true);
    await release2();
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
      await release();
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
    await release();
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

  /**
   * Counts live holders of `<lockPath>.mut` -- incremented/decremented only
   * around a REAL `openSync('wx')`/`unlinkSync` success, never on a failed
   * (contended) attempt, so a max above 1 is genuine double-holding, not an
   * artifact of counting attempts instead of holds.
   */
  function mutexCounter(lockPath) {
    const mutPath = `${lockPath}.mut`;
    let holders = 0, max = 0, unlinkOriginal = 0;
    const wrap = (base) => ({
      ...base,
      openSync: (p, flags) => {
        const fd = fs.openSync(p, flags);
        if (p === mutPath && flags === 'wx') { holders++; max = Math.max(max, holders); }
        return fd;
      },
      unlinkSync: (p) => {
        fs.unlinkSync(p);
        if (p === mutPath) holders--;
        if (p === lockPath) unlinkOriginal++;
      }
    });
    return { wrap, max: () => max, unlinkOriginal: () => unlinkOriginal };
  }

  it('#B1 (Dual-PRR + Arc R4 FINAL): two simultaneous steal attempts on the same dead lock are serialized by the mutex -- only one ever unlinks the original, the other correctly treats the result as a live (non-stale) lock and waits', async () => {
    const lockPath = `${statePath}.lock`;
    fs.writeFileSync(lockPath, '4242:dead-owner-token');
    const past = Date.now() - 60000;
    fs.utimesSync(lockPath, past / 1000, past / 1000);
    const counter = mutexCounter(lockPath);
    const makeIo = (ownerPid) => counter.wrap({
      path: statePath, staleMs: 10000, timeoutMs: 2000, ownerPid,
      isAlive: (pid) => pid !== 4242, // the original owner is confirmed dead to BOTH acquirers
      wait: () => new Promise((r) => queueMicrotask(r)) // no real timer — retries via the microtask queue
    });

    let bDone = false, cDone = false;
    const bPromise = helper._acquireStateLock(makeIo(22222)).then((r) => { bDone = true; return r; });
    const cPromise = helper._acquireStateLock(makeIo(33333)).then((r) => { cDone = true; return r; });
    for (let i = 0; i < 20; i++) await Promise.resolve(); // let the race play out via the microtask queue

    assert.equal(counter.max(), 1, 'the mutex was never simultaneously held by both acquirers');
    assert.equal(counter.unlinkOriginal(), 1, 'the original dead lock was unlinked exactly once -- only the winner stole it');
    assert.notEqual(bDone, cDone, 'exactly one has acquired so far; the other correctly waits on the (now live) lock');

    const winnerRelease = bDone ? await bPromise : await cPromise;
    await winnerRelease();
    const loserRelease = bDone ? await cPromise : await bPromise;
    assert.equal(cDone && bDone, true, 'the loser eventually acquires once the winner releases -- no deadlock');
    await loserRelease();
  });

  it('#B1 (Dual-PRR + Arc R4 FINAL): a release racing a concurrent steal attempt on the same lock is serialized by the mutex -- no interleaved read/unlink', async () => {
    const lockPath = `${statePath}.lock`;
    const counter = mutexCounter(lockPath);

    // A's lock has gone stale by elapsed time, but A has NOT crashed -- A is
    // about to release it normally, racing a stealer who (from its own
    // point of view) considers A's recorded pid dead: the "paused holder
    // resumes late" shape, engineered to hit the mutex boundary concurrently.
    const releaseA = await helper._acquireStateLock(counter.wrap({ path: statePath, ownerPid: 11111, token: 'token-A' }));
    const past = Date.now() - 60000;
    fs.utimesSync(lockPath, past / 1000, past / 1000);

    let bDone = false;
    const bPromise = helper._acquireStateLock(counter.wrap({
      path: statePath, ownerPid: 22222, token: 'token-B', staleMs: 10000, timeoutMs: 2000,
      isAlive: (pid) => pid !== 11111, // B believes A (11111) is dead
      wait: () => new Promise((r) => queueMicrotask(r))
    })).then((r) => { bDone = true; return r; });

    const releaseAPromise = releaseA();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(counter.max(), 1, 'the mutex was never held by both the release and the steal attempt at once');
    await releaseAPromise;

    // Either order is safe: A-first leaves the lock gone, so B's steal
    // attempt creates a fresh one of its own; B-first leaves A's release
    // seeing B's content, not its own, so it correctly does not touch it.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(bDone, true, 'B eventually acquires either way -- no deadlock from the race');
    const releaseB = await bPromise;
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '22222:token-B');
    await releaseB();
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('release() is idempotent-safe: calling it when the lock was already removed does not throw', async () => {
    const release = await helper._acquireStateLock({ path: statePath });
    await release();
    await assert.doesNotReject(() => release());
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
    await releaseA();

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

    await releaseB();
    const releaseC = await cPromise;
    assert.equal(cAcquired, true);
    await releaseC();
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
    await releaseA();
    assert.equal(fs.existsSync(lockPath), true, 'A\'s late release must not touch C\'s lock');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '33333:token-C');
    await releaseB();
    assert.equal(fs.existsSync(lockPath), true, 'B\'s late release must not touch C\'s lock either');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '33333:token-C');

    // Only C's own, genuinely-matching release actually clears it.
    await releaseC();
    assert.equal(fs.existsSync(lockPath), false);
  });
});
