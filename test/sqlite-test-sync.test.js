'use strict';

/*
 * #3819 — `installSqliteTestSync()` disables fsync-per-commit
 * (`PRAGMA synchronous = OFF`) for writable, file-backed `node:sqlite`
 * databases a test opens, which is what actually made a handful of
 * migration-heavy test files time out on `monad-1`'s overlayfs-backed /tmp
 * at 300s — not disk space, which two earlier (reverted) attempts at this
 * car mistakenly chased.
 *
 * `Module._load` is a real, process-wide hook, and in the real pipeline this
 * file runs under `--require ./test/helpers/preload-medium.js`, which has
 * ALREADY called `installSqliteTestSync()` before this file's own top-level
 * code executes — so `require('node:sqlite')` is already wrapped by the time
 * any test below runs, and Node's own require cache means re-requiring
 * `./helpers/preload-medium` here is a no-op (its top-level code already ran
 * once for this process). Every test below is written to hold either way —
 * whether this file happens to be the one that installs the hook (run
 * standalone) or finds it already installed (run under the real preload) —
 * never assuming a "pristine, not-yet-wrapped" baseline is still reachable.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const { installSqliteTestSync } = require('./helpers/sqlite-test-sync');

installSqliteTestSync(); // idempotent: a true no-op if the ambient preload already called it

/**
 * The real, underlying `DatabaseSync` the current `require('node:sqlite')`
 * export extends — derived structurally (one step up its own prototype
 * chain), never from a separately-captured "before wrapping" reference,
 * which this process may not have one of anymore (see the file doc comment).
 * Falls back to the current export itself when nothing is wrapped yet (its
 * prototype's own parent is the real `node:sqlite` module's base, not a
 * meaningful class to peel).
 * @returns {Function}
 */
function realDatabaseSyncUnderTest() {
  const { DatabaseSync } = require('node:sqlite');
  const parent = Object.getPrototypeOf(DatabaseSync.prototype);
  const parentCtor = parent && parent.constructor;
  return typeof parentCtor === 'function' && parentCtor !== Object ? parentCtor : DatabaseSync;
}

/**
 * A fresh, writable temp db path this test owns, removed after.
 * @returns {string}
 */
function tempDbPath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sqlite-sync-test-')), 'db.sqlite');
}

describe('#3819 installSqliteTestSync', () => {
  it('require("node:sqlite") returns a DatabaseSync that is a real subclass of the underlying implementation', () => {
    const { DatabaseSync } = require('node:sqlite');
    const real = realDatabaseSyncUnderTest();
    assert.notEqual(DatabaseSync, real, 'the export must be a wrapper, not the base implementation itself');
    assert.equal(Object.getPrototypeOf(DatabaseSync.prototype), real.prototype,
      'the wrapper must be a real subclass (prototype chain), not an unrelated replacement');
  });

  it('preserves every other export — present, and the expected shape, regardless of whatever wrapped DatabaseSync', () => {
    const wrapped = require('node:sqlite');
    assert.equal(typeof wrapped.StatementSync, 'function');
    assert.equal(typeof wrapped.constants, 'object');
    assert.equal(typeof wrapped.backup, 'function');
  });

  it('repeated require returns the identical module object, and a second install() call is a true no-op (identity, idempotence)', () => {
    const a = require('node:sqlite');
    const b = require('node:sqlite');
    assert.equal(a, b);
    const aClass = a.DatabaseSync;
    installSqliteTestSync();
    const c = require('node:sqlite');
    assert.equal(c, a, 'a second install() must not re-wrap or replace the memoized module');
    assert.equal(c.DatabaseSync, aClass);
  });

  it('a writable, file-backed open gets PRAGMA synchronous = OFF (0), where the real default is FULL (2)', () => {
    const { DatabaseSync } = require('node:sqlite');
    const file = tempDbPath();
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 0);
    } finally {
      db.close();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('an in-memory database is skipped — synchronous stays at the real default', () => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    try {
      assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
    } finally {
      db.close();
    }
  });

  it('a readOnly connection is skipped — synchronous stays at the real default, even though the pragma itself would not have thrown', () => {
    const { DatabaseSync } = require('node:sqlite');
    const file = tempDbPath();
    const writable = new DatabaseSync(file); // setup only; whether THIS connection is sped up is irrelevant below
    writable.exec('CREATE TABLE t (x)');
    writable.close();
    const ro = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(ro.prepare('PRAGMA synchronous').get().synchronous, 2);
    } finally {
      ro.close();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('{ open: false } is skipped at construction — never throws "database is not open", and synchronous stays default once opened', () => {
    const { DatabaseSync } = require('node:sqlite');
    const file = tempDbPath();
    const db = new DatabaseSync(file, { open: false });
    try {
      assert.doesNotThrow(() => db.open());
      assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
    } finally {
      db.close();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('a pragma failure is swallowed, not surfaced from the constructor, and the instance stays usable', () => {
    const { DatabaseSync } = require('node:sqlite');
    const file = tempDbPath();
    class ThrowsOnPragma extends DatabaseSync {
      exec(sql) {
        if (sql === 'PRAGMA synchronous = OFF') throw new Error('simulated pragma failure');
        return super.exec(sql);
      }
    }
    assert.doesNotThrow(() => {
      const db = new ThrowsOnPragma(file);
      db.exec('CREATE TABLE t (x)'); // the instance is still fully usable afterward
      db.close();
    });
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('the real constructor\'s own throw behavior is preserved exactly — a bad path throws before any pragma is attempted', () => {
    const { DatabaseSync } = require('node:sqlite');
    const real = realDatabaseSyncUnderTest();
    const badPath = path.join(os.tmpdir(), `tc-sqlite-sync-nonexistent-${Date.now()}`, 'db.sqlite');
    let wrappedErr;
    let realErr;
    assert.throws(() => { new DatabaseSync(badPath); }, (err) => { wrappedErr = err; return true; });
    assert.throws(() => { new real(badPath); }, (err) => { realErr = err; return true; });
    assert.equal(wrappedErr.message, realErr.message);
    assert.equal(wrappedErr.constructor, realErr.constructor);
  });

  it('a wrapped instance is instanceof the real underlying DatabaseSync too, not only the wrapped export', () => {
    const { DatabaseSync } = require('node:sqlite');
    const real = realDatabaseSyncUnderTest();
    const file = tempDbPath();
    const db = new DatabaseSync(file);
    try {
      assert.ok(db instanceof real);
      assert.ok(db instanceof DatabaseSync);
    } finally {
      db.close();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('composes with a sibling Module._load layer the way preload-medium.js\'s own child_process guard does: layering a second hook on top never clobbers the sqlite patch already installed, and vice versa', () => {
    // A synthetic stand-in for preload-medium.js's own guard shape, rather
    // than requiring that real file: Node only runs a module's top-level
    // code once per process, and in the real pipeline preload-medium.js has
    // already run (it is what installs this very hook) before this file
    // ever loads, so re-requiring it here would be a silent no-op — this
    // proves the general layering mechanism both real preloads rely on,
    // the one thing actually in question, without depending on load order.
    const sqliteBefore = require('node:sqlite').DatabaseSync;
    const loadBefore = Module._load;
    const originalLoad = Module._load;
    let fakeChildProcessRequests = 0;
    Module._load = function fakeSiblingGuard(request) {
      const mod = originalLoad.apply(this, arguments);
      if (request === '__tc_test_fake_child_process__') {
        fakeChildProcessRequests += 1;
        return { ...mod, spawn: () => { throw new Error('fake refusal'); } };
      }
      return mod;
    };
    try {
      assert.notEqual(Module._load, loadBefore, 'the new layer must actually replace Module._load');
      assert.equal(require('node:sqlite').DatabaseSync, sqliteBefore,
        'the sqlite patch installed first must survive an additional Module._load layer on top, unreplaced');
      require('node:fs').constants; // an unrelated request must still fall through correctly
      assert.equal(fakeChildProcessRequests, 0);
    } finally {
      Module._load = originalLoad;
    }
  });
});
