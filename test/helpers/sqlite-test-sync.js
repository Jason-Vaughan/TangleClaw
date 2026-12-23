'use strict';

/**
 * Speeds up the Medium/Large tiers' SQLite writes by disabling fsync-per-commit
 * (`PRAGMA synchronous = OFF`) for every writable, file-backed database a test
 * opens. SQLite's own default (`FULL`) fsyncs on every commit and migration
 * step; that is what made a handful of migration-heavy test files time out on
 * `monad-1`'s overlayfs-backed `/tmp` at 300s (#3819, `A6819-REL-1`) — not disk
 * space, which two earlier (reverted) attempts at this car mistakenly chased.
 * Durability doesn't matter for a throwaway test database the process deletes
 * on exit; it matters a great deal for the real product. The REAL product
 * runtime is unaffected — this hook is installed only by the Medium/Large
 * tiers' own test-process preloads, never by the server process a real
 * deployment actually runs. But `lib/store.js`'s own `DatabaseSync` import,
 * when its code runs INSIDE one of those test processes (which is the normal
 * case: a test that calls `store.init()` does exactly this), is intentionally
 * wrapped too — that is the actual target of this fix, not an accident to
 * disclaim, since `lib/store.js#init()`'s `new DatabaseSync(_dbFile)` is
 * precisely the call site whose default `fsync`-per-commit timed out tests
 * on `monad-1` in the first place.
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
    // Only `node:sqlite` — the bare `'sqlite'` specifier is not this built-in
    // at all (requiring it throws MODULE_NOT_FOUND unless some unrelated
    // third-party package by that name is installed); treating it as an
    // alias would silently hijack that package's own require instead.
    if (request === 'node:sqlite') return patchSqliteModule(mod);
    return mod;
  };
}

module.exports = { installSqliteTestSync };
