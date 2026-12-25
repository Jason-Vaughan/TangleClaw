'use strict';

/**
 * One place per machine for a test run that the Testament pool did not take
 * (#3959). When the pool drops out, every checkout that was waiting on it wants
 * to run its suite here at the same moment, and several full suites at once
 * overload the machine. So they take turns.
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
 * @param {number} opts.limitMs - Longest wait
 * @param {number} [opts.remindMs]
 * @returns {{waited: boolean, release: function(): boolean}} Whether another run
 *   was in the place, and how to leave it: true the first time, if it was held
 */
function take(file, { what, err, limitMs, remindMs = REMIND_MS }) {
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
  } catch (e) {
    err.write(`local run: not taking turns on this machine: ${e.message}\n`);
    if (db) db.close();
    db = null;
  }
  return {
    waited,
    release() {
      if (!db) return false;
      fs.rmSync(`${file}.holder`, { force: true });
      db.close();
      db = null;
      return true;
    }
  };
}

module.exports = { sharedFile, take };
