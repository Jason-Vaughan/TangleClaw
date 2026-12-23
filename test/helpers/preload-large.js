'use strict';

/**
 * The Large tier's preload: loaded with `node --test --require` ahead of
 * every test file in the tier, in the runner's child processes too.
 *
 * Unlike `preload-small.js`/`preload-medium.js`, this carries no guard — the
 * Large tier is allowed to spawn subprocesses, open databases and listen on
 * sockets. Its only job (#3819, `A6819-REL-1`) is routing this tier's temp
 * SQLite databases and sockets off the `monad-1` pool's overlayfs-backed
 * `/tmp` onto a tmpfs `/dev/shm` directory, on Linux only, when it is safe
 * to — see `tmpfs-tmpdir.js` for the full fail-safe contract.
 */

const { configureTmpfsTmpdir } = require('./tmpfs-tmpdir');

configureTmpfsTmpdir();
