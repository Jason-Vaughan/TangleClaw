'use strict';

/**
 * Applies an update in a process of its own (#4207), so the server goes on
 * answering meanwhile. It runs `applyUpdate` as it is: the guards, their order,
 * the codes and the result are that function's, and it stays the only
 * implementation of an update (ADR 0010).
 *
 * One thing it does not do itself is copy the database. The database is in
 * SQLite's rollback-journal mode, where a copy made by another process keeps
 * the server from committing anything until the copy is finished. So it asks
 * the server for the copy and waits; `lib/update-runner.js` makes it over the
 * server's own connection. The finished copy is checked here.
 *
 * It says what it has to say as one JSON line each on file descriptor 3, and
 * reads the answers from standard input. Both are synchronous because
 * `applyUpdate` is. It does not need the server after the copy: if the server
 * goes away, an update that has begun to move the checkout still finishes, or
 * puts it back.
 *
 * @module lib/update-apply-child
 */

const fs = require('node:fs');
const path = require('node:path');
const logger = require('./logger');
const applier = require('./update-applier');
const gate = require('./update-gate');
const { redactRemoteOutput } = require('./remote-output');
const updateChecker = require('./update-checker');

/** The file descriptor the server reads this process's lines from. */
const OUT_FD = 3;

/**
 * Raised when a message between the server and this process changes. This file
 * is read from disk for each update, and the server may have loaded an older or
 * a newer `lib/update-runner.js`.
 */
const PROTOCOL = 1;

const log = logger.createLogger('update-applier');

/**
 * Run a synchronous read or write again while the pipe is not ready for it.
 * @param {() => number} op - The call.
 * @returns {number} What it returned.
 */
function _whenReady(op) {
  for (;;) {
    try {
      return op();
    } catch (err) {
      if (err.code !== 'EAGAIN') throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/**
 * Send the server one line.
 * @param {object} message - What to say.
 * @returns {void}
 */
function _say(message) {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
  for (let at = 0; at < bytes.length;) at += _whenReady(() => fs.writeSync(OUT_FD, bytes, at));
}

let _unread = Buffer.alloc(0);

/**
 * Wait for the server's next line.
 * @returns {object}
 */
function _hear() {
  const chunk = Buffer.alloc(65536);
  for (;;) {
    const end = _unread.indexOf(0x0a);
    if (end >= 0) {
      const line = _unread.subarray(0, end).toString('utf8');
      _unread = _unread.subarray(end + 1);
      return JSON.parse(line);
    }
    const n = _whenReady(() => fs.readSync(0, chunk, 0, chunk.length, null));
    if (n === 0) throw new Error('the server is gone');
    _unread = Buffer.concat([_unread, chunk.subarray(0, n)]);
  }
}

/**
 * Ask the server for the copy of the database and wait for it.
 * @param {string} _from - The database; the server knows its own.
 * @param {string} dest - Where the copy goes.
 * @returns {void}
 */
function _copyByServer(_from, dest) {
  try {
    _say({ copyTo: dest });
    const answer = _hear();
    if (!answer.copied) throw new Error(answer.error || 'the server did not copy the database');
  } catch (err) {
    // A server that went away in the middle leaves part of a copy.
    for (const file of [dest, `${dest}-journal`]) fs.rmSync(file, { force: true });
    throw err;
  }
}

/**
 * Tell the server that the checkout is about to change, and where it was.
 * @param {{fromSha: string|null, fromRef: string|null}} from - Where it was.
 * @returns {void}
 */
function _sayBegun(from) {
  try {
    _say({ begun: { fromSha: from.fromSha, fromRef: from.fromRef } });
  } catch (err) {
    log.warn('The server is gone; the update goes on without it', { error: err.message });
  }
}

/**
 * Load what the updater loads only where it needs it. By then this process has
 * moved the checkout, and it would load the new release's code into the old
 * one's. Loaded now, it is the same version as everything else.
 * @returns {void}
 */
function _loadAhead() {
  require('./store');
  require('./engines');
  require('./wrap-steps/_tc-owned-paths');
  require('./server-info');
  require('./checkout-freshness');
}

/**
 * Take the request, apply the update and report it.
 * @returns {void}
 */
function main() {
  const request = _hear();
  if (request.protocol !== PROTOCOL) {
    _say({ protocol: PROTOCOL });
    return;
  }
  gate._internal.home = () => request.basePath;
  logger.setLevel(request.logLevel);
  try {
    // rotate: false, because the server holds this file open.
    logger.initFileLogging(path.join(request.basePath, 'logs'), { rotate: false });
  } catch (err) {
    log.warn('The update cannot write to the log file', { error: err.message });
  }

  const release = gate.acquire({ group: true });
  if (!release) {
    _say({ busy: true });
    return;
  }
  try {
    _loadAhead();
    // The server's own paths and the version it is running. `version.json` is the
    // version on disk: after an update without a restart it says "up to date".
    applier._internal.getDbPath = () => path.join(request.basePath, 'tangleclaw.db');
    applier._internal.backupDir = () => path.join(request.basePath, 'backups');
    applier._internal.vacuumDb = _copyByServer;
    applier._internal.beforeChange = _sayBegun;
    if (request.runningVersion) updateChecker._internal.currentVersion = () => request.runningVersion;

    const result = applier.applyUpdate({ discardDirty: request.discardDirty === true });
    try {
      _say({ result, status: updateChecker.getCachedStatus() });
    } catch (err) {
      log.warn('The server did not hear how the update ended', { error: err.message, ok: result.ok, code: result.code });
    }
  } finally {
    release();
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) { // prawduct:allow prawduct/broad-except -- the process boundary: an uncaught error would print unredacted text to the server's log
    log.error('The update process failed', { error: redactRemoteOutput(String((err && err.message) || err)).slice(0, 2000) });
    process.exitCode = 1;
  }
}

module.exports = { OUT_FD, PROTOCOL };
