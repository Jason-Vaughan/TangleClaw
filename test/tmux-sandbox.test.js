'use strict';

/*
 * test/helpers/tmux-sandbox.js's own failure path (PRR-A P3, PR #3559):
 * `start()` can succeed at `new-session` and then fail a later step
 * (display-message, or the realpath privacy check) before the socket is
 * ever stored. The real tmux server and its backgrounded child must not
 * survive that failure — this file forces exactly that failure point,
 * against a real server, and proves the child is actually dead rather
 * than merely unreachable once the temp root is removed.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { createTmuxSandbox } = require('./helpers/tmux-sandbox');
const { uniqueSessionName } = require('./_tmux-session-names');

/**
 * Poll until `pid` is confirmed dead (ESRCH) or `deadlineMs` elapses.
 * Avoids asserting the instant after `kill-session` returns, which races
 * the kernel actually reaping the process.
 * @param {number} pid
 * @param {number} deadlineMs
 * @returns {Promise<boolean>} true once confirmed dead.
 */
async function pollDead(pid, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return true;
      throw err;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('tmux-sandbox start() failure path', () => {
  it('refuses low or unmeasurable macOS PTY headroom before invoking tmux', () => {
    for (const result of [
      { ok: false, headroom: 50, minimum: 100 },
      { ok: false, headroom: null, minimum: 100, cause: 'measurement-failed' }
    ]) {
      let calls = 0;
      const sandbox = createTmuxSandbox({
        evaluatePtyHeadroom: () => result,
        execFileSync: () => { calls += 1; throw new Error('tmux must not run'); }
      });
      assert.throws(
        () => sandbox.start(),
        (err) => err.code === 'TMUX_TEST_PTY_HEADROOM' && /refusing to start/.test(err.message)
      );
      assert.equal(calls, 0, 'headroom refusal happens before any tmux process');
    }
  });

  it('starts only through an explicit isolated socket, installs cleanup hooks, and refuses a sixth local session for every accepted new-session spelling', () => {
    const calls = [];
    const processRef = new EventEmitter();
    processRef.pid = 4242;
    processRef.kill = (pid, signal) => calls.push({ signal, pid });
    const fakeExec = (_bin, args) => {
      calls.push(args);
      if (args.includes('display-message')) {
        return `${args[1]}\n`;
      }
      if (args.includes('list-sessions')) return 'one\ntwo\nthree\nfour\nfive\n';
      return '';
    };
    const sandbox = createTmuxSandbox({
      evaluatePtyHeadroom: () => ({ ok: true, headroom: 200, minimum: 100 }),
      execFileSync: fakeExec,
      realpathSync: (p) => p,
      processRef
    });
    sandbox.start();
    try {
      const launch = calls.find(Array.isArray);
      assert.equal(launch[0], '-S');
      assert.equal(launch[1], sandbox.socketPath());
      assert.match(launch[1], /\/tmux-\d+\/default$/);
      assert.equal(processRef.listenerCount('exit'), 1);
      assert.equal(processRef.listenerCount('SIGINT'), 1);
      assert.equal(processRef.listenerCount('SIGTERM'), 1);
      const canonicalSixth = uniqueSessionName('sandbox-sixth-new-session');
      assert.throws(
        () => sandbox.run(['-T', 'xterm-256color', 'new-session', '-d', '-s', canonicalSixth]),
        (err) => err.code === 'TMUX_TEST_SESSION_LIMIT' && /Testament --no-fallback/.test(err.message),
        'new-session after -T <features> must enforce the five-session cap'
      );
      for (const command of ['new', 'new-s', 'new-se', 'new-ses', 'new-sess', 'new-sessi', 'new-sessio']) {
        const sixth = uniqueSessionName(`sandbox-sixth-${command}`);
        assert.throws(
          () => sandbox.run(['-T', 'xterm-256color', command, '-d', '-s', sixth]),
          (err) => err.code === 'TMUX_TEST_SESSION_LIMIT' && /Testament --no-fallback/.test(err.message),
          `${command} after -T <features> must enforce the same five-session cap`
        );
      }
      processRef.emit('SIGTERM');
      assert.deepEqual(calls.at(-1), { pid: 4242, signal: 'SIGTERM' });
      assert.equal(processRef.listenerCount('SIGTERM'), 0, 'signal cleanup unregisters every hook');
    } finally {
      sandbox.stop();
    }
  });

  it('does not leave an orphaned private server/child when the post-new-session verification fails', async () => {
    const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
    let capturedPid = null;
    let capturedSocket = null;
    let capturedProbeSession = null;
    // start()'s own catch requests this root's removal; recorded rather
    // than acted on, so the socket inside it stays reachable for THIS
    // test's own finally to attempt cleanup through -- otherwise, by the
    // time any caller regains control from start(), the real removal has
    // already run, and no socket-based cleanup (session-kill or
    // kill-server) could ever reach a server whose root is already gone.
    // A raw-pid signal could reach it even then, but not safely (pid
    // reuse): this keeps the fallback socket-based instead.
    let deferredRemoveRoot = null;
    const sandbox = createTmuxSandbox({
      removeFailedStartRoot(p) {
        deferredRemoveRoot = p;
      },
      realpathSync(p) {
        // The real flow's first realpathSync call receives the probed
        // socket path, with the real session (and its exec'd `sleep 600`
        // child) already alive on it. One atomic snapshot through that
        // socket (`-S`, no env routing needed), before forcing the failure
        // `start()` must recover from -- two separate list-panes calls
        // could not be paired reliably if this socket ever turned out to
        // have more than one pane (no ordering guarantee across calls, and
        // no safe way to tell which row is "ours").
        if (!capturedSocket) {
          capturedSocket = p;
          // `::` rather than a tab: tmux's own -F format engine silently
          // substitutes a tab (and other control characters) with `_`,
          // which would make a session name and a pid indistinguishable.
          const raw = execFileSync('tmux', ['-S', p, 'list-panes', '-a', '-F', '#{session_name}::#{pane_pid}'],
            { encoding: 'utf8', timeout: 10000 });
          const records = raw.split('\n').map((l) => l.trim()).filter(Boolean);
          // Only the expected private-test shape -- exactly one pane, on a
          // server this call just created -- is treated as a cleanup
          // identity. Zero, more than one, or a malformed record means this
          // socket is NOT provably the single fresh pane this test made
          // (most plausibly a TMUX_TMPDIR collision with some pre-existing,
          // already-populated server), and nothing here may guess which
          // row, if any, is ours: both captured* identities stay null, and
          // the finally below takes no action at all for this run.
          if (records.length === 1 && /^[^:]+::\d+$/.test(records[0])) {
            const [sessionName, pidStr] = records[0].split('::');
            capturedProbeSession = sessionName;
            capturedPid = Number(pidStr);
          }
        }
        throw new Error('forced test failure: socket verification');
      }
    });

    try {
      assert.throws(() => sandbox.start(), /forced test failure/);

      assert.ok(Number.isInteger(capturedPid) && capturedPid > 0, 'the live child pid was captured before the forced failure');

      // start() asked to remove exactly the root its own socket lives
      // under -- not some other path, and not nothing. Resolved on both
      // sides: mkdtempSync's raw path and tmux's own reported socket path
      // can disagree only on a symlinked /tmp (e.g. macOS's /private/tmp),
      // never on which directory they actually name.
      const expectedRoot = fs.realpathSync(path.dirname(path.dirname(capturedSocket)));
      assert.equal(fs.realpathSync(deferredRemoveRoot), expectedRoot, 'the deferred removal request names the socket\'s own root');

      // Bounded poll, not an immediate single check: kill-session returning
      // does not guarantee the kernel has reaped the child yet. If the
      // production fix is working, the real kill already ran inside
      // start()'s own catch, before it ever reached removeFailedStartRoot
      // -- this observes that, unaffected by the root removal being
      // deferred below.
      assert.ok(await pollDead(capturedPid, 2000),
        'the backgrounded sleep 600 child must actually be dead, not merely unreachable');

      assert.equal(process.env.TMUX, saved.TMUX, 'TMUX is restored to its pre-call value');
      assert.equal(process.env.TMUX_TMPDIR, saved.TMUX_TMPDIR, 'TMUX_TMPDIR is restored to its pre-call value');
    } finally {
      // The real removal was deferred above specifically so the socket is
      // still reachable here: an exact-session kill through it, by the
      // identity the single-record capture already proved was ours --
      // never kill-server, never a signal by pid (a liveness probe only
      // proves SOME process exists at that pid right now, not that it is
      // still the one this test captured; the OS is free to reuse a dead
      // child's pid for an unrelated process before this block runs).
      // This is a genuine safety net, not a decorative one: if the
      // production fix is broken, this is what actually cleans up the
      // orphan, because the socket has not yet been deleted out from
      // under it.
      if (capturedSocket && capturedProbeSession) {
        try { execFileSync('tmux', ['-S', capturedSocket, 'kill-session', '-t', `=${capturedProbeSession}`], { stdio: 'ignore', timeout: 10000 }); } catch { /* already gone */ }
      }
      if (deferredRemoveRoot) {
        fs.rmSync(deferredRemoveRoot, { recursive: true, force: true });
        assert.equal(fs.existsSync(deferredRemoveRoot), false, 'the temp root is removed once this test completes its own deferred cleanup');
      }
    }
  });
});
