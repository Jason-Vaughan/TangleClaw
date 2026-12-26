'use strict';

/**
 * A single, isolated regression for `scripts/qa-browser-helper.js` Finding
 * B3 (PRR-A R1 revise, PR #3811): a missing/non-executable Chrome binary
 * made Node's real `child_process.spawn` report the failure asynchronously
 * via an `'error'` event on the returned `ChildProcess` — with no listener
 * attached, that crashed the ENTIRE CLI process with an uncaught exception,
 * verified live, never reaching `launchChrome`'s own compensation at all.
 *
 * This is kept in its OWN file, separate from `test/qa-browser-helper.test.js`,
 * because it deliberately calls the REAL `spawn` (no `spawnImpl` override)
 * against a path that cannot possibly exist — exactly the real async
 * behavior under test — which the `small` tier's preload guard forbids
 * outright. Every other test for this module injects a fake `spawnImpl`
 * and stays in the fast `small`-tier file; this is the one exception, and
 * splitting it out is cheaper than slowing down all 83 of the others.
 *
 * @module test/qa-browser-helper-live-spawn
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const helper = require('../scripts/qa-browser-helper');

describe('launchChrome — #B3 (PRR-A R1 revise): a real spawn failure never crashes the process', () => {
  it('a real async spawn ENOENT rejects cleanly instead of crashing the process with an unhandled \'error\' event', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qa-browser-helper-live-spawn-'));
    const statePath = path.join(tmpDir, 'state.json');
    try {
      let profileDir;
      await assert.rejects(
        helper.launchChrome({}, {
          path: statePath,
          mkdtempSync: () => { profileDir = fs.mkdtempSync(path.join(tmpDir, 'profile-')); return profileDir; },
          resolveBinary: () => '/definitely/does/not/exist/qa-browser-helper-test-chrome-binary',
          waitPortFile: () => new Promise(() => {}), // would hang forever on its own -- must lose the race to the spawn error
          waitReady: () => new Promise(() => {})
        }),
        (err) => err.code === 'ENOENT'
      );
      assert.ok(profileDir, 'the profile dir was created before the spawn attempt');
      assert.equal(fs.existsSync(profileDir), false, 'and it must still be cleaned up');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
