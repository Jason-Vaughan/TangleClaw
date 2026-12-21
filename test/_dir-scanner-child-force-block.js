'use strict';

/**
 * Preload (`fork(..., { execArgv: ['--require', thisFile] })`) that makes the
 * REAL `lib/dir-scanner-child.js` process occupy one genuine libuv threadpool
 * thread before its own code ever runs — for proving #3575's fix (the
 * production disconnect handler self-SIGKILLs rather than `process.exit(0)`)
 * against the actual shipped file, not a stand-in.
 *
 * Opening a reader-less FIFO for read blocks until a writer appears, on the
 * threadpool, exactly like the TCC-protected read this whole module exists to
 * survive (see `lib/dir-scanner-child.js`'s own header, and
 * `test/_dir-scanner-hang-child.js`'s, for why a FIFO stands in for it: a FIFO
 * answers `readdir` immediately, but blocks `open`/`read`, which is portable
 * and CI-safe). Done here, as a preload, rather than by adding a test-only
 * "hang on demand" op to the real file — this repo deliberately keeps that
 * capability out of production code (`lib/dir-scanner-child.js` has none; only
 * the dedicated fixture does), so the block is injected from OUTSIDE instead.
 *
 * Reads `TC_TEST_FIFO` from the environment; a no-op when it is unset, so
 * `lib/dir-scanner-child.js` can still be forked normally by every other test
 * and by the real server without this file doing anything.
 */

if (process.env.TC_TEST_FIFO) {
  require('node:fs').promises.readFile(process.env.TC_TEST_FIFO).catch(() => {});
}
