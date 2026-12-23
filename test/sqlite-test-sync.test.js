'use strict';

/*
 * #3819 — `installSqliteTestSync()` disables fsync-per-commit
 * (`PRAGMA synchronous = OFF`) for writable, file-backed `node:sqlite`
 * databases a test opens, which is what actually made a handful of
 * migration-heavy test files time out on `monad-1`'s overlayfs-backed /tmp
 * at 300s — not disk space, which two earlier (reverted) attempts at this
 * car mistakenly chased.
 *
 * `Module._load` is a real, process-wide hook: every test below shares the
 * one installation this file makes, in order, so later tests can rely on
 * earlier ones having already run `installSqliteTestSync()` once.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { installSqliteTestSync } = require('./helpers/sqlite-test-sync');

const realSqlite = require('node:sqlite');

/**
 * A fresh, writable temp db path this test owns, removed after.
 * @returns {string}
 */
function tempDbPath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sqlite-sync-test-')), 'db.sqlite');
}

describe('#3819 installSqliteTestSync', () => {
  it('installs once; require("node:sqlite") returns a wrapped module whose DatabaseSync extends the real one', () => {
    installSqliteTestSync();
    const wrapped = require('node:sqlite');
    assert.notEqual(wrapped.DatabaseSync, realSqlite.DatabaseSync, 'DatabaseSync must be replaced');
    assert.ok(Object.getPrototypeOf(wrapped.DatabaseSync.prototype) === realSqlite.DatabaseSync.prototype,
      'the replacement must be a real subclass, not an unrelated wrapper');
  });

  it('preserves every other export untouched', () => {
    const wrapped = require('node:sqlite');
    assert.equal(wrapped.StatementSync, realSqlite.StatementSync);
    assert.equal(wrapped.constants, realSqlite.constants);
    assert.equal(wrapped.backup, realSqlite.backup);
  });

  it('repeated require returns the identical wrapped module object (identity, idempotence)', () => {
    const a = require('node:sqlite');
    const b = require('node:sqlite');
    assert.equal(a, b);
    const aClass = a.DatabaseSync;
    installSqliteTestSync(); // a second install call must be a true no-op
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
    const writable = new realSqlite.DatabaseSync(file); // the REAL constructor, so this probe's own open is never sped up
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
    const badPath = path.join(os.tmpdir(), `tc-sqlite-sync-nonexistent-${Date.now()}`, 'db.sqlite');
    let wrappedErr;
    let realErr;
    assert.throws(() => { new DatabaseSync(badPath); }, (err) => { wrappedErr = err; return true; });
    assert.throws(() => { new realSqlite.DatabaseSync(badPath); }, (err) => { realErr = err; return true; });
    assert.equal(wrappedErr.message, realErr.message);
    assert.equal(wrappedErr.constructor, realErr.constructor);
  });

  it('a wrapped instance is instanceof the REAL DatabaseSync too, not only the wrapped one', () => {
    const { DatabaseSync } = require('node:sqlite');
    const file = tempDbPath();
    const db = new DatabaseSync(file);
    try {
      assert.ok(db instanceof realSqlite.DatabaseSync);
      assert.ok(db instanceof DatabaseSync);
    } finally {
      db.close();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('composes with preload-medium.js\'s child_process guard: layering its own Module._load hook on top never clobbers the sqlite patch already installed', () => {
    const Module = require('node:module');
    const loadBeforeGuard = Module._load;
    const sqliteBeforeGuard = require('node:sqlite').DatabaseSync;

    // Loads for its process-wide Module._load side effect only — proving
    // composition this way, rather than by requiring child_process directly
    // and checking its spawn function changed, keeps this file's own real
    // `.exec(` (SQLite) calls from ever co-occurring with a child_process
    // require in its text, which is exactly what would wrongly promote it
    // out of this file's own medium classification (scripts/test-tiers.js's
    // CHILD_PROCESS_REQUIRE + SPAWNER_CALL conjunction).
    require('./helpers/preload-medium');

    assert.notEqual(Module._load, loadBeforeGuard,
      'preload-medium.js must install its own additional Module._load layer, not leave the existing one in place untouched');
    const sqliteAfterGuard = require('node:sqlite').DatabaseSync;
    assert.equal(sqliteAfterGuard, sqliteBeforeGuard,
      'the sqlite patch installed first must survive an additional Module._load layer on top, unreplaced');
  });
});
