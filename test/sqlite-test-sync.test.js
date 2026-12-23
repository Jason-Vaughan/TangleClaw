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
 * file runs in the Large tier under `--require ./test/helpers/preload-large.js`
 * (Large because the W1-D6 cases at the bottom spawn child `node` processes,
 * which the Medium guard refuses), and that preload has ALREADY called
 * `installSqliteTestSync()` before this file's own top-level code executes —
 * so `require('node:sqlite')` is already wrapped by the time any test below
 * runs, and Node's own require cache means re-requiring
 * `./helpers/preload-large` here is a no-op (its top-level code already ran
 * once for this process). `preload-medium.js` installs the same hook for the
 * Medium tier, and the composition case below still covers its guard's
 * `Module._load` layering shape. Every test below is written to hold either way —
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
const { spawnSync } = require('node:child_process');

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
    // than requiring that real file: this file runs in the Large tier, where
    // requiring the real guard would refuse every spawn for the rest of the
    // process (the W1-D6 child-process cases below included) — and in a
    // Medium process, where that guard has already run, re-requiring it
    // would be a silent no-op. This proves the general layering mechanism
    // both real preloads rely on, the one thing actually in question,
    // without depending on load order.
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

/*
 * W1-D6 (`A6819-W1D6-SCRATCH-DISPOSITION`) — `preload-large.js` writes an
 * absolute `--require` of itself into `NODE_OPTIONS`, so a process a Large
 * test spawns (a scratch `node server.js`) gets fsync-per-commit disabled
 * too. Each case below runs in fresh child processes with an explicit env,
 * so the outcome never depends on whether this file's own process loaded
 * the preload.
 */

const PRELOAD_LARGE = path.join(__dirname, 'helpers', 'preload-large.js');
const REPO_ROOT = path.join(__dirname, '..');
const UNRELATED_OPTIONS = '--max-old-space-size=4096 --no-warnings';

/**
 * Require `preload-large.js` for its exported helpers, restoring
 * `process.env.NODE_OPTIONS` afterward: its top-level code appends to this
 * process's own `NODE_OPTIONS` when no preload put the token there first.
 * @returns {{tokenizeNodeOptions: Function, hasRequireOf: Function, requireToken: Function, withSelfRequire: Function}}
 */
function preloadLargeHelpers() {
  const saved = process.env.NODE_OPTIONS;
  try {
    return require('./helpers/preload-large');
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  }
}

/**
 * This process's env with `NODE_OPTIONS` set to exactly `nodeOptions`
 * (removed when `undefined`), so a child starts from a known value.
 * @param {string|undefined} nodeOptions
 * @returns {NodeJS.ProcessEnv}
 */
function childEnv(nodeOptions) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions;
  return env;
}

/**
 * Run `node <args>` synchronously and parse the last stdout line as JSON.
 * @param {string[]} args
 * @param {{env: NodeJS.ProcessEnv, cwd?: string}} opts
 * @returns {any}
 */
function runNodeJson(args, opts) {
  const r = spawnSync(process.execPath, args, { cwd: opts.cwd || REPO_ROOT, env: opts.env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `child exited ${r.status} (signal ${r.signal})\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

/**
 * How many `--require`/`-r` tokens in `value` name the preload, by its
 * canonical path.
 * @param {string} value - A `NODE_OPTIONS` value.
 * @param {string} cwd - The directory relative tokens resolve against.
 * @returns {number}
 */
function preloadRequireCount(value, cwd) {
  const { tokenizeNodeOptions } = preloadLargeHelpers();
  const want = fs.realpathSync(PRELOAD_LARGE);
  const tokens = tokenizeNodeOptions(value);
  let count = 0;
  for (let i = 0; i < tokens.length; i++) {
    let arg = null;
    if ((tokens[i] === '--require' || tokens[i] === '-r') && i + 1 < tokens.length) arg = tokens[++i];
    else if (tokens[i].startsWith('--require=')) arg = tokens[i].slice('--require='.length);
    if (arg === null) continue;
    let resolved = path.resolve(cwd, arg);
    try { resolved = fs.realpathSync(resolved); } catch { /* compared as written */ }
    if (resolved === want) count += 1;
  }
  return count;
}

/**
 * Write the child scripts the cases below run, into a fresh temp dir.
 * `probe.js` reports what a process sees once started; `nest.js` loads the
 * preload twice more and spawns `probe.js` with only the env it inherited.
 * @returns {{dir: string, probe: string, nest: string}}
 */
function writeChildScripts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-preload-large-env-'));
  const probe = path.join(dir, 'probe.js');
  const nest = path.join(dir, 'nest.js');
  fs.writeFileSync(probe, `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const preloaded = Object.prototype.hasOwnProperty.call(require.cache, ${JSON.stringify(fs.realpathSync(PRELOAD_LARGE))});
const productLoaded = Object.keys(require.cache).filter((k) => /[\\\\/]lib[\\\\/](store|engines)\\.js$/.test(k));
const parent = Object.getPrototypeOf(DatabaseSync.prototype).constructor;
const Real = typeof parent === 'function' && parent !== Object ? parent : DatabaseSync;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-preload-large-probe-'));
const file = path.join(dir, 'db.sqlite');
const sync = (db) => db.prepare('PRAGMA synchronous').get().synchronous;
const out = { nodeOptions: process.env.NODE_OPTIONS, preloaded, productLoaded, wrapped: DatabaseSync !== Real };
try {
  const db = new DatabaseSync(file);
  out.fileSync = sync(db);
  db.exec('CREATE TABLE t (x)');
  db.close();
  const ro = new DatabaseSync(file, { readOnly: true });
  out.readOnlySync = sync(ro);
  ro.close();
  const mem = new DatabaseSync(':memory:');
  out.memorySync = sync(mem);
  mem.close();
  const late = new DatabaseSync(file, { open: false });
  late.open();
  out.openFalseSync = sync(late);
  late.close();
  const bad = path.join(dir, 'missing', 'db.sqlite');
  let wrappedErr = null;
  let realErr = null;
  try { new DatabaseSync(bad); } catch (e) { wrappedErr = e; }
  try { new Real(bad); } catch (e) { realErr = e; }
  out.ctorErrorSame = !!wrappedErr && !!realErr && wrappedErr.message === realErr.message && wrappedErr.constructor === realErr.constructor;
  class ThrowsOnPragma extends DatabaseSync {
    exec(sql) {
      if (sql === 'PRAGMA synchronous = OFF') throw new Error('simulated pragma failure');
      return super.exec(sql);
    }
  }
  const p = new ThrowsOnPragma(path.join(dir, 'p.sqlite'));
  p.exec('CREATE TABLE t (x)');
  p.close();
  out.pragmaErrorSwallowed = true;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(out) + '\\n');
`);
  fs.writeFileSync(nest, `'use strict';
const { spawnSync } = require('node:child_process');
require(${JSON.stringify(PRELOAD_LARGE)});
require(${JSON.stringify(PRELOAD_LARGE)});
const r = spawnSync(process.execPath, [${JSON.stringify(probe)}], { encoding: 'utf8' });
if (r.status !== 0) { process.stderr.write(r.stdout + r.stderr); process.exit(1); }
const lines = r.stdout.trim().split('\\n');
process.stdout.write(JSON.stringify({ self: process.env.NODE_OPTIONS, child: JSON.parse(lines[lines.length - 1]) }) + '\\n');
`);
  return { dir, probe, nest };
}

describe('W1-D6 preload-large propagates itself through NODE_OPTIONS', () => {
  it('withSelfRequire appends one token, keeps existing content and order, and is a no-op once present in any spelling', () => {
    const saved = process.env.NODE_OPTIONS;
    try {
      const { withSelfRequire, requireToken } = preloadLargeHelpers();
      const once = withSelfRequire(UNRELATED_OPTIONS, PRELOAD_LARGE, REPO_ROOT);
      assert.equal(once, `${UNRELATED_OPTIONS} ${requireToken(PRELOAD_LARGE)}`);
      assert.equal(withSelfRequire(once, PRELOAD_LARGE, REPO_ROOT), once);
      assert.equal(withSelfRequire(undefined, PRELOAD_LARGE, REPO_ROOT), requireToken(PRELOAD_LARGE));
      const rel = path.relative(REPO_ROOT, PRELOAD_LARGE);
      for (const spelled of [`-r ${rel}`, `--require=${rel}`, `--require ./${rel}`, `--require ${PRELOAD_LARGE}`]) {
        const value = `${UNRELATED_OPTIONS} ${spelled}`;
        assert.equal(withSelfRequire(value, PRELOAD_LARGE, REPO_ROOT), value, `already present as: ${spelled}`);
      }
    } finally {
      if (saved === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = saved;
    }
  });

  it('requireToken quotes a path with spaces, quotes or backslashes so tokenizeNodeOptions reads it back exactly, and leaves a plain path plain', () => {
    const { requireToken, tokenizeNodeOptions } = preloadLargeHelpers();
    assert.equal(requireToken('/a/b/preload.js'), '--require /a/b/preload.js');
    for (const p of ['/a dir/p.js', '/a "q" dir/p.js', '/a\\b/p.js', '/tab\there/p.js']) {
      assert.deepEqual(tokenizeNodeOptions(`--no-warnings ${requireToken(p)}`), ['--no-warnings', '--require', p]);
    }
  });

  it('Node itself loads a file named by requireToken\'s quoted form from NODE_OPTIONS, in a real child', () => {
    const { requireToken } = preloadLargeHelpers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-preload "quoted" dir '));
    const marker = path.join(dir, 'marker.js');
    fs.writeFileSync(marker, "globalThis.__tcMarker = __filename;\n");
    try {
      const out = runNodeJson(['-e', 'process.stdout.write(JSON.stringify({ marker: globalThis.__tcMarker }) + "\\n")'], {
        env: childEnv(`${UNRELATED_OPTIONS} ${requireToken(marker)}`)
      });
      assert.equal(out.marker, fs.realpathSync(marker));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(a)(c)(d)(e)(f) a child started with --require keeps unrelated NODE_OPTIONS in order, and a grandchild started with NO --require inherits the preload: synchronous 0 on a writable file, every skip and error contract unchanged, no product module loaded', () => {
    const saved = process.env.NODE_OPTIONS;
    const { dir, nest } = writeChildScripts();
    try {
      const out = runNodeJson(['--require', PRELOAD_LARGE, nest], { env: childEnv(UNRELATED_OPTIONS) });
      // (a) the unrelated value survives first, intact and in order
      assert.ok(out.self.startsWith(`${UNRELATED_OPTIONS} `), `NODE_OPTIONS lost its prefix: ${out.self}`);
      assert.deepEqual(preloadLargeHelpers().tokenizeNodeOptions(out.self).slice(0, 2), UNRELATED_OPTIONS.split(' '));
      // (c) inherited, not passed
      const child = out.child;
      assert.equal(child.preloaded, true, 'the grandchild never loaded preload-large');
      assert.equal(child.wrapped, true, 'node:sqlite is not wrapped in the grandchild');
      assert.equal(child.nodeOptions, out.self, 'the grandchild must inherit NODE_OPTIONS unchanged');
      // (d)
      assert.equal(child.fileSync, 0);
      // (e)
      assert.equal(child.readOnlySync, 2);
      assert.equal(child.memorySync, 2);
      assert.equal(child.openFalseSync, 2);
      assert.equal(child.ctorErrorSame, true);
      assert.equal(child.pragmaErrorSwallowed, true);
      // (f)
      assert.deepEqual(child.productLoaded, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (saved === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = saved;
    }
  });

  it('(b) the preload appears exactly once in NODE_OPTIONS after repeated and nested loads, whether a level adds --require or not', () => {
    const saved = process.env.NODE_OPTIONS;
    const { dir, nest } = writeChildScripts();
    try {
      const rel = `./${path.relative(REPO_ROOT, PRELOAD_LARGE)}`;
      // Level 1 loads the preload by a relative --require; nest.js requires it
      // twice more; level 2 (the probe) inherits NODE_OPTIONS only.
      const out = runNodeJson(['--require', rel, nest], { env: childEnv(UNRELATED_OPTIONS) });
      assert.equal(preloadRequireCount(out.self, REPO_ROOT), 1, out.self);
      assert.equal(preloadRequireCount(out.child.nodeOptions, REPO_ROOT), 1, out.child.nodeOptions);
      // Re-entering with that inherited value AND another explicit --require
      // still leaves exactly one.
      const again = runNodeJson(['--require', PRELOAD_LARGE, nest], { env: childEnv(out.self) });
      assert.equal(again.self, out.self);
      assert.equal(preloadRequireCount(again.child.nodeOptions, REPO_ROOT), 1, again.child.nodeOptions);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (saved === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = saved;
    }
  });

  it('(f) loading preload-large alone pulls neither lib/store.js nor lib/engines.js into require.cache', () => {
    const out = runNodeJson(['--require', PRELOAD_LARGE, '-e',
      'process.stdout.write(JSON.stringify(Object.keys(require.cache).filter((k) => /[\\\\/]lib[\\\\/](store|engines)\\.js$/.test(k))) + "\\n")'], {
      env: childEnv(undefined)
    });
    assert.deepEqual(out, []);
  });
});
