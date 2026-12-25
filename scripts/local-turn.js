'use strict';

/**
 * One place per machine for a wide local test run (#3959, #4200). Several
 * checkouts share one machine, and several wide runs at once overload it: every
 * run gets slower, and tests fail that are fine alone. So they take turns.
 *
 * Who asks for the place: a tier that the Testament pool did not take or was not
 * asked to take, the touched tests of Stage 2 (which a push runs), the whole
 * suite, the soak files, and the tests `scripts/suite-evidence.js` runs here.
 *
 * The place is a write lock on a SQLite file. The operating system holds it and
 * lets go when the process ends, however it ends, so there is no stale lock to
 * judge or to clear away. The file stays empty and is never deleted: a second
 * file under the same name would be a second place.
 *
 * It holds back the process that runs the suite, not the suite: after a
 * `kill -9` of that process alone, tests it had started may still be running
 * when the next one gets its turn.
 */

const fs = require('node:fs');
const path = require('node:path');
const { TESTAMENT_BATCH_TIMEOUT_S } = require('./test-tiers');

const ROOT = path.join(__dirname, '..');

/** Longest wait for the place: as long as a run on the pool may take. */
const LIMIT_MS = 2 * TESTAMENT_BATCH_TIMEOUT_S * 1000;

/**
 * Set to the lock file's path for everything a run starts while it has the
 * place. A test that starts one of these runs itself must not wait for the run
 * it is part of: that one ends only after the test.
 */
const HELD_ENV = 'TANGLECLAW_LOCAL_TURN_HELD';

/** Set to `1`, no run takes a turn or waits for one. */
const OFF_ENV = 'TANGLECLAW_NO_LOCAL_TURN';

/** How long a process waits before it says again what it is waiting for. */
const REMIND_MS = 60000;

/**
 * How often a waiting process looks whether the place is free. SQLite could wait
 * by itself (`busy_timeout`), but on macOS that takes several times as long as asked.
 */
const POLL_MS = 250;

/** The primary result code of "another process has the lock". */
const SQLITE_BUSY = 5;

/**
 * The file all of this user's checkouts share. It does not depend on `HOME`,
 * `TMPDIR` or `TANGLECLAW_HOME`: lanes on one machine have different ones.
 *
 * @returns {string}
 */
function sharedFile() {
  return path.join('/tmp', `tangleclaw-${process.getuid()}`, 'local-test-run.lock');
}

/**
 * The lock file a run in `root` has to use, or null when it takes no turn: in
 * CI, where nobody shares the machine; when it is switched off; and for a
 * fixture repository, which runs inside a suite that may have the place itself.
 *
 * @param {string} root - The checkout whose tests run
 * @param {{lockFile?: string}} [seam] - A test's own lock file, or none if it has no `lockFile`
 * @returns {string|null}
 */
function fileFor(root, seam) {
  if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true' || process.env[OFF_ENV] === '1') return null;
  if (seam) return seam.lockFile || null;
  return path.resolve(root) === ROOT ? sharedFile() : null;
}

/**
 * Open the lock file in a folder that belongs to this user. `/tmp` is open to
 * everyone, so a folder somebody else put there is refused.
 *
 * @param {string} file
 * @returns {import('node:sqlite').DatabaseSync}
 */
function open(file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid()) throw new Error(`${dir} is not this user's folder`);
  // Here and not at the top: most runs go to the pool and never need it.
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file);
}

/**
 * Who has the place, for people to read. It may be missing or a moment old, so
 * nothing is decided by it.
 *
 * @param {string} file
 * @returns {string} Empty when it is not known
 */
function holder(file) {
  try {
    return fs.readFileSync(`${file}.holder`, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Try to take the lock, without waiting.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {boolean} False when another process has it
 */
function tryLock(db) {
  try {
    db.exec('BEGIN IMMEDIATE');
    return true;
  } catch (e) {
    if ((e.errcode & 0xff) === SQLITE_BUSY) return false;
    throw e;
  }
}

/**
 * Wait for this machine's one place and take it.
 *
 * Never throws and never waits for ever: a push must not depend on it. Without a
 * usable lock file, or after `limitMs`, the caller is told to go on, and why.
 *
 * @param {string} file - The lock file, {@link sharedFile} outside tests
 * @param {object} opts
 * @param {string} opts.what - What is going to run, for the others to read
 * @param {{write: function(string): any}} opts.err - Where the lines go
 * @param {number} [opts.limitMs] - Longest wait
 * @param {number} [opts.remindMs]
 * @returns {{waited: boolean, release: function(): boolean}} Whether another run
 *   was in the place, and how to leave it: true the first time, if it was held
 */
function take(file, { what, err, limitMs = LIMIT_MS, remindMs = REMIND_MS }) {
  const outer = process.env[HELD_ENV];
  if (outer === file) return { waited: false, release: () => false };
  const t0 = Date.now();
  const seconds = () => Math.round((Date.now() - t0) / 1000);
  let db = null;
  let waited = false;
  try {
    db = open(file);
    db.exec('PRAGMA busy_timeout = 0');
    let named = '';
    let saidAt = -Infinity;
    while (!tryLock(db)) {
      waited = true;
      const who = holder(file);
      if (Date.now() - t0 >= limitMs) throw new Error(`waited ${seconds()} s for ${who || 'another run'}`);
      // Again when somebody else has it now, or when the one who has it has only now said so.
      if ((who && who !== named) || Date.now() - saidAt >= remindMs) {
        err.write(`local run: only one at a time on this machine; waiting for ${who || 'another run'} (${seconds()} s so far)\n`);
        named = who;
        saidAt = Date.now();
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
    }
    fs.writeFileSync(`${file}.holder`, `${what}, process ${process.pid}, since ${new Date().toISOString()}\n`);
    process.env[HELD_ENV] = file;
    if (waited) err.write(`local run: it is this run's turn, after ${seconds()} s\n`);
  } catch (e) {
    err.write(`local run: not taking turns on this machine: ${e.message}\n`);
    if (db) db.close();
    db = null;
  }
  return {
    waited,
    release() {
      if (!db) return false;
      if (outer === undefined) delete process.env[HELD_ENV]; else process.env[HELD_ENV] = outer;
      fs.rmSync(`${file}.holder`, { force: true });
      db.close();
      db = null;
      return true;
    }
  };
}

/**
 * Do a wide local run when it is its turn, and leave the place when it is over.
 *
 * @template T
 * @param {string} what - What runs, for the others to read
 * @param {function(): T} run
 * @param {object} [io]
 * @param {string} [io.root] - The checkout whose tests run (this one by default)
 * @param {{write: function(string): any}} [io.err] - Where the lines about waiting go
 * @param {{lockFile?: string, turn?: object}} [io.seam] - A test's own lock file and options for {@link take}
 * @returns {T} What `run` returned
 */
function inTurn(what, run, { root = ROOT, err = process.stderr, seam } = {}) {
  const file = fileFor(root, seam);
  if (!file) return run();
  const turn = take(file, { what: `${what} in ${path.resolve(root)}`, err, ...seam?.turn });
  try {
    return run();
  } finally {
    turn.release();
  }
}

module.exports = { HELD_ENV, OFF_ENV, LIMIT_MS, sharedFile, fileFor, take, inTurn };
