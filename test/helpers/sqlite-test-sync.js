'use strict';

/**
 * Speeds up the Medium/Large tiers' SQLite writes by disabling fsync-per-commit
 * (`PRAGMA synchronous = OFF`) for every writable, file-backed database a test
 * opens. SQLite's own default (`FULL`) fsyncs on every commit and migration
 * step; that is what made a handful of migration-heavy test files time out on
 * `monad-1`'s overlayfs-backed `/tmp` at 300s (#3819, `A6819-REL-1`) — not disk
 * space, which two earlier (reverted) attempts at this car mistakenly chased.
 * Durability doesn't matter for a throwaway test database the process deletes
 * on exit; it matters a great deal for the real product, which this module
 * never touches — `lib/store.js`'s own `DatabaseSync` import is unaffected,
 * since this patches only the copy `node:sqlite` hands back to a process this
 * preload has already loaded into.
 *
 * Called explicitly by `preload-medium.js`/`preload-large.js` (not
 * auto-invoked on require), same convention as this suite's other tier
 * preloads.
 */

const Module = require('node:module');

let installed = false;
const patched = new WeakMap();

/**
 * Whether `new DatabaseSync(location, options)`'s own arguments describe a
 * database worth speeding up: a real file (never `:memory:` or an empty
 * in-memory location), opened immediately (`options.open` is not explicitly
 * `false` — a not-yet-open database throws on any `exec()`), and writable
 * (`options.readOnly` is not `true` — durability is moot on a connection that
 * cannot commit anything).
 * @param {unknown[]} args - The exact arguments the real constructor saw.
 * @returns {boolean}
 */
function shouldSpeedUp(args) {
  const location = args[0];
  if (typeof location !== 'string' || location === '' || location === ':memory:') return false;
  const options = args[1];
  if (options && options.readOnly === true) return false;
  if (options && options.open === false) return false;
  return true;
}

/**
 * Wrap `node:sqlite`'s exported `DatabaseSync` with a subclass that applies
 * `PRAGMA synchronous = OFF` right after a successful, writable, file-backed
 * open. Every other export passes through untouched, and the wrapped module
 * is memoized per real module object, so a repeated `require('node:sqlite')`
 * in the same process returns the identical wrapped object (`instanceof`
 * checks and object identity across multiple requires stay consistent, the
 * same memoization shape `preload-medium.js`/`preload-small.js` already use
 * for their own guarded `child_process`).
 * @param {object} mod - The real `node:sqlite` module.
 * @returns {object}
 */
function patchSqliteModule(mod) {
  if (!patched.has(mod)) {
    const RealDatabaseSync = mod.DatabaseSync;

    class SpeedyDatabaseSync extends RealDatabaseSync {
      constructor(...args) {
        // Never wrapped: a constructor that throws (a bad path, a corrupt
        // file, a real permission problem) must throw exactly as the real
        // one does, before any code of ours runs.
        super(...args);
        if (shouldSpeedUp(args)) {
          try {
            this.exec('PRAGMA synchronous = OFF');
          } catch {
            // Swallowed on purpose: a pragma that fails for some reason
            // (an unusual sqlite build, a connection already in a strange
            // state) must never replace whatever error the test's own
            // subsequent real use of this database would otherwise
            // surface — this constructor still returns a normal, usable
            // instance either way.
          }
        }
      }
    }

    patched.set(mod, { ...mod, DatabaseSync: SpeedyDatabaseSync });
  }
  return patched.get(mod);
}

/**
 * Install the `Module._load` hook, once per process. Idempotent: a second
 * call is a no-op, so `preload-medium.js`/`preload-large.js` and this file's
 * own test suite can both call it freely without layering redundant hooks.
 * @returns {void}
 */
function installSqliteTestSync() {
  if (installed) return;
  installed = true;
  const originalLoad = Module._load;
  Module._load = function sqliteTestSyncLoad(request) {
    const mod = originalLoad.apply(this, arguments);
    if (request === 'node:sqlite' || request === 'sqlite') return patchSqliteModule(mod);
    return mod;
  };
}

module.exports = { installSqliteTestSync };
