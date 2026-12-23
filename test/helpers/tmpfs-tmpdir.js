'use strict';

/**
 * Routes `TMPDIR` to a tmpfs directory under `/dev/shm` on Linux, so the
 * Medium/Large tiers' temp SQLite databases and sockets stop paying the
 * `monad-1` pool's overlayfs-backed `/tmp` latency that was timing out
 * Testament batches at 300s (#3819, `A6819-REL-1`).
 *
 * Called explicitly by `preload-medium.js`/`preload-large.js` (not
 * auto-invoked on require) so a test can `require()` this file and call
 * {@link configureTmpfsTmpdir} itself with injected options, with no side
 * effect from the require alone.
 */

const fs = require('node:fs');
const path = require('node:path');

/** Minimum free space `/dev/shm` must report before this activates (bytes). */
const MIN_FREE_BYTES = 32 * 1024 * 1024;

/**
 * Configure `env.TMPDIR` to a fresh tmpfs directory, honestly, or leave it
 * alone and say why not.
 *
 * Every failure path returns `{ activated: false, reason }` and leaves
 * `env.TMPDIR` exactly as it found it — this function never claims
 * activation it did not perform.
 *
 * @param {object} [opts]
 * @param {string} [opts.platform] - `process.platform`'s value; injectable so
 *   a non-Linux platform can be simulated.
 * @param {object} [opts.env] - The environment object to read/mutate
 *   (`process.env` by default); injectable so a test never touches the real
 *   process environment.
 * @param {typeof fs} [opts.fs] - The `fs` module to use; injectable so a test
 *   can simulate a missing/unwritable/full `/dev/shm`, or a `statfsSync`
 *   throw, without a real one.
 * @param {string} [opts.shmPath] - `/dev/shm` by default; injectable for
 *   tests that want a named path in their failure messages without the real
 *   mount.
 * @param {number} [opts.minFreeBytes] - {@link MIN_FREE_BYTES} by default.
 * @param {function(function(): void): void} [opts.onExit] - Registers the
 *   cleanup callback; `process.on('exit', ...)` by default, injectable so a
 *   test can invoke the registered callback itself rather than waiting for
 *   the real process to exit.
 * @returns {{activated: boolean, dir?: string, reason?: string}}
 */
function configureTmpfsTmpdir(opts = {}) {
  const {
    platform = process.platform,
    env = process.env,
    fs: fsImpl = fs,
    shmPath = '/dev/shm',
    minFreeBytes = MIN_FREE_BYTES,
    onExit = (fn) => process.on('exit', fn)
  } = opts;

  if (platform !== 'linux') {
    return { activated: false, reason: `no-op on platform '${platform}', linux only` };
  }

  // Preserve an operator/CI-set TMPDIR that is not pointing at the default
  // /tmp — only the unset-or-default case is ours to override.
  const current = env.TMPDIR;
  const isUnsetOrDefault = !current || current === '/tmp' || current === '/tmp/';
  if (!isUnsetOrDefault) {
    return { activated: false, reason: `TMPDIR already set to '${current}', not the default /tmp — left untouched` };
  }

  let stat;
  try {
    stat = fsImpl.statSync(shmPath);
  } catch (err) {
    return { activated: false, reason: `${shmPath} does not exist or could not be read: ${err.message}` };
  }
  if (!stat.isDirectory()) {
    return { activated: false, reason: `${shmPath} exists but is not a directory` };
  }

  try {
    fsImpl.accessSync(shmPath, fsImpl.constants.W_OK);
  } catch (err) {
    return { activated: false, reason: `${shmPath} is not writable: ${err.message}` };
  }

  let free;
  try {
    const info = fsImpl.statfsSync(shmPath);
    free = info.bavail * info.bsize;
  } catch (err) {
    return { activated: false, reason: `statfsSync(${shmPath}) failed: ${err.message}` };
  }
  if (free < minFreeBytes) {
    return { activated: false, reason: `${shmPath} has only ${free} byte(s) free, need >= ${minFreeBytes}` };
  }

  let dir;
  try {
    // Short prefix (14 chars) + mkdtempSync's own 6-char suffix stays well
    // under the AF_UNIX 104/108-byte socket path limits a sidecar/ws test
    // might build a path under this directory for.
    dir = fsImpl.mkdtempSync(path.join(shmPath, 'tc-t-'));
  } catch (err) {
    return { activated: false, reason: `mkdtempSync under ${shmPath} failed: ${err.message}` };
  }

  env.TMPDIR = dir;
  onExit(() => {
    try {
      fsImpl.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup only — an exit handler must never throw, and a
      // directory this process created under a tmpfs mount that is itself
      // going away (container teardown) is not this process's problem.
    }
  });

  return { activated: true, dir };
}

module.exports = { configureTmpfsTmpdir, MIN_FREE_BYTES };
