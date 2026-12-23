'use strict';

/*
 * #3819 — `configureTmpfsTmpdir()` routes Medium/Large's temp SQLite
 * databases and sockets off the `monad-1` pool's overlayfs-backed `/tmp`
 * onto a tmpfs `/dev/shm` directory, on Linux only, honestly refusing when
 * it is not safe to. Every dependency it touches (`platform`, `env`, `fs`,
 * `onExit`) is injected here, so this suite never touches the real process
 * environment or filesystem.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { configureTmpfsTmpdir, MIN_FREE_BYTES } = require('./helpers/tmpfs-tmpdir');

const SHM = '/dev/shm';
const DIR_STAT = { isDirectory: () => true };
const FILE_STAT = { isDirectory: () => false };

/**
 * A working `fs` stub: `/dev/shm` exists, is a directory, is writable, and
 * reports ample free space. Each method is overridable per test.
 * @param {object} [overrides]
 * @returns {object}
 */
function makeFs(overrides = {}) {
  return {
    constants: { W_OK: 2 },
    statSync: () => DIR_STAT,
    accessSync: () => undefined,
    statfsSync: () => ({ bavail: 1024 * 1024, bsize: 1024 }), // 1 GiB free
    mkdtempSync: (prefix) => `${prefix}abc123`,
    rmSync: () => undefined,
    ...overrides
  };
}

describe('#3819 configureTmpfsTmpdir', () => {
  it('on Linux, with TMPDIR unset, activates a short tmpfs directory and sets env.TMPDIR', () => {
    const env = {};
    const fs = makeFs();
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => {} });
    assert.equal(result.activated, true);
    assert.equal(result.dir, path.join(SHM, 'tc-t-') + 'abc123');
    assert.equal(env.TMPDIR, result.dir);
    // Short enough that a sidecar/ws test's own socket path under it stays
    // well inside the AF_UNIX 104/108-byte limit.
    assert.ok(result.dir.length < 32, `dir too long: ${result.dir} (${result.dir.length} chars)`);
  });

  it('registers exit cleanup that removes ONLY the directory this call created, recursively and forcibly', () => {
    const env = {};
    const fs = makeFs();
    const removed = [];
    fs.rmSync = (p, opts) => removed.push({ p, opts });
    let registered;
    configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: (fn) => { registered = fn; } });
    assert.equal(typeof registered, 'function');
    registered();
    assert.deepEqual(removed, [{ p: path.join(SHM, 'tc-t-') + 'abc123', opts: { recursive: true, force: true } }]);
  });

  it('a cleanup error at exit is swallowed, never thrown', () => {
    const env = {};
    const fs = makeFs({ rmSync: () => { throw new Error('ENOENT: gone already'); } });
    let registered;
    configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: (fn) => { registered = fn; } });
    assert.doesNotThrow(() => registered());
  });

  it('is a complete no-op on a non-Linux platform, leaving env.TMPDIR untouched', () => {
    for (const platform of ['darwin', 'win32']) {
      const env = { TMPDIR: '/whatever' };
      const fs = makeFs();
      const result = configureTmpfsTmpdir({ platform, env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
      assert.equal(result.activated, false, platform);
      assert.match(result.reason, /non-linux|linux only/i, platform);
      assert.equal(env.TMPDIR, '/whatever', platform);
    }
  });

  it('preserves an explicit, already-non-/tmp TMPDIR rather than overriding it', () => {
    const env = { TMPDIR: '/var/my-custom-tmp' };
    const fs = makeFs();
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
    assert.equal(result.activated, false);
    assert.match(result.reason, /already set/);
    assert.equal(env.TMPDIR, '/var/my-custom-tmp');
  });

  it('overrides TMPDIR when it is unset, empty, "/tmp", or "/tmp/"', () => {
    for (const tmpdir of [undefined, '', '/tmp', '/tmp/']) {
      const env = tmpdir === undefined ? {} : { TMPDIR: tmpdir };
      const fs = makeFs();
      const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => {} });
      assert.equal(result.activated, true, JSON.stringify(tmpdir));
      assert.equal(env.TMPDIR, result.dir, JSON.stringify(tmpdir));
    }
  });

  it('falls back honestly, without mutating env.TMPDIR, when /dev/shm does not exist', () => {
    const env = {};
    const fs = makeFs({ statSync: () => { throw new Error('ENOENT: no such file or directory'); } });
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
    assert.equal(result.activated, false);
    assert.match(result.reason, /does not exist|could not be read/);
    assert.equal(env.TMPDIR, undefined);
  });

  it('falls back honestly when /dev/shm exists but is not a directory', () => {
    const env = {};
    const fs = makeFs({ statSync: () => FILE_STAT });
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
    assert.equal(result.activated, false);
    assert.match(result.reason, /not a directory/);
    assert.equal(env.TMPDIR, undefined);
  });

  it('falls back honestly when /dev/shm is not writable', () => {
    const env = {};
    const fs = makeFs({ accessSync: () => { throw new Error('EACCES: permission denied'); } });
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
    assert.equal(result.activated, false);
    assert.match(result.reason, /not writable/);
    assert.equal(env.TMPDIR, undefined);
  });

  it('falls back honestly when statfsSync reports less than the required free space (e.g. a stock 64 MiB Docker /dev/shm already partly used)', () => {
    const env = {};
    // 20 MiB free, under the 32 MiB floor.
    const fs = makeFs({ statfsSync: () => ({ bavail: 20 * 1024, bsize: 1024 }) });
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
    assert.equal(result.activated, false);
    assert.match(result.reason, /free/);
    assert.equal(env.TMPDIR, undefined);
  });

  it('exactly MIN_FREE_BYTES free is enough (the floor is inclusive)', () => {
    const env = {};
    const fs = makeFs({ statfsSync: () => ({ bavail: MIN_FREE_BYTES, bsize: 1 }) });
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => {} });
    assert.equal(result.activated, true);
  });

  it('falls back honestly when statfsSync itself throws', () => {
    const env = {};
    const fs = makeFs({ statfsSync: () => { throw new Error('ENOSYS'); } });
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
    assert.equal(result.activated, false);
    assert.match(result.reason, /statfsSync/);
    assert.equal(env.TMPDIR, undefined);
  });

  it('falls back honestly when mkdtempSync itself throws, never claiming activation', () => {
    const env = {};
    const fs = makeFs({ mkdtempSync: () => { throw new Error('ENOSPC: no space left on device'); } });
    const result = configureTmpfsTmpdir({ platform: 'linux', env, fs, onExit: () => { throw new Error('must not register cleanup'); } });
    assert.equal(result.activated, false);
    assert.match(result.reason, /mkdtempSync/);
    assert.equal(env.TMPDIR, undefined);
  });
});
