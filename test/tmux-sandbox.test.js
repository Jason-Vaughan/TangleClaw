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
const { execFileSync } = require('node:child_process');
const { createTmuxSandbox } = require('./helpers/tmux-sandbox');

describe('tmux-sandbox start() failure path', () => {
  it('does not leave an orphaned private server/child when the post-new-session verification fails', () => {
    const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
    let capturedPid = null;
    let capturedSocket = null;
    const sandbox = createTmuxSandbox({
      realpathSync(p) {
        // The real flow's first realpathSync call receives the probed
        // socket path, with the real session (and its exec'd `sleep 600`
        // child) already alive on it. Capture the child's real pid through
        // that socket directly (`-S`, no env routing needed) before
        // forcing the failure `start()` must recover from.
        if (!capturedSocket) {
          capturedSocket = p;
          capturedPid = Number(
            execFileSync('tmux', ['-S', p, 'list-panes', '-a', '-F', '#{pane_pid}'], { encoding: 'utf8', timeout: 10000 }).trim()
          );
        }
        throw new Error('forced test failure: socket verification');
      }
    });

    assert.throws(() => sandbox.start(), /forced test failure/);

    assert.ok(Number.isInteger(capturedPid) && capturedPid > 0, 'the live child pid was captured before the forced failure');
    assert.throws(() => process.kill(capturedPid, 0), /ESRCH/,
      'the backgrounded sleep 600 child must actually be dead, not merely unreachable');

    assert.equal(process.env.TMUX, saved.TMUX, 'TMUX is restored to its pre-call value');
    assert.equal(process.env.TMUX_TMPDIR, saved.TMUX_TMPDIR, 'TMUX_TMPDIR is restored to its pre-call value');

    // The captured socket lives at <root>/tmux-<uid>/<name>; its root is
    // the mkdtemp directory start() created and must be gone too.
    const root = path.dirname(path.dirname(capturedSocket));
    assert.equal(fs.existsSync(root), false, 'the temp root is removed even though start() failed');
  });
});
