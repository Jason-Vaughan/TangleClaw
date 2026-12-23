'use strict';

/**
 * The Large tier's preload: loaded with `node --test --require` ahead of
 * every test file in the tier, in the runner's child processes too.
 *
 * Unlike `preload-small.js`/`preload-medium.js`, this carries no guard — the
 * Large tier is allowed to spawn subprocesses, open databases and listen on
 * sockets. Its only job (#3819, `A6819-REL-1`) is disabling fsync-per-commit
 * for this tier's temp SQLite databases — see `sqlite-test-sync.js` for the
 * full contract and why.
 */

const { installSqliteTestSync } = require('./sqlite-test-sync');

installSqliteTestSync();
