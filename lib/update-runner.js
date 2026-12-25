'use strict';

/**
 * Runs an update beside the server instead of inside it (#4207).
 *
 * `applyUpdate` calls git and the network synchronously, so in the server it
 * stopped everything for as long as it took. It now runs in a process of its
 * own, `lib/update-apply-child.js`, and this module starts that process, makes
 * the database copy it asks for, and hands its result back unchanged.
 *
 * WHY THE SERVER MAKES THE COPY. The database is in SQLite's rollback-journal
 * mode. While another process copies it, the server cannot commit: a write
 * waits for the whole copy, and fails after `busy_timeout`. Over the server's
 * own connection SQLite copies in small steps, takes the server's writes along,
 * and lets everything else run in between. Such a copy is page for page: it is
 * as large as the database, and free pages in it can still hold deleted rows,
 * as they do in the database itself.
 *
 * What the pause used to hold back now asks `lib/update-gate.js`.
 *
 * @module lib/update-runner
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const sqlite = require('node:sqlite');
const logger = require('./logger');
const applier = require('./update-applier');
const gate = require('./update-gate');
const { redactRemoteOutput } = require('./remote-output');
const serverInfo = require('./server-info');
const store = require('./store');
const { getDb } = require('./store/_db');
const updateChecker = require('./update-checker');
const { OUT_FD, PROTOCOL } = require('./update-apply-child');

const log = logger.createLogger('update-runner');

/** The longest the database copy may take. Half a second is usual for 240 MB. */
const COPY_LIMIT_MS = 2 * 60 * 1000;

/** How many database pages one step of the copy takes. */
const COPY_STEP_PAGES = 100;

/** How long to wait for the last lines of a process that has ended. */
const LAST_WORDS_MS = 1000;

/** The most the update process may say without ending the line. */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

/** Seams for tests. */
const _internal = {
  childPath: path.join(__dirname, 'update-apply-child.js'),
  spawn,
  // Absent before Node 22.16.
  backup: sqlite.backup,
  copyLimitMs: COPY_LIMIT_MS,
  // A test that replaces `applyUpdate` in its own process does not reach the
  // child, which would then update the checkout the tests run in. So under the
  // test runner the child starts only for a test that says it has a scratch one.
  allowed: () => !process.env.NODE_TEST_CONTEXT,
  run: (opts, over) => _runChild(opts, over)
};

/**
 * A result for an update that could not give its own.
 * @param {string} code - The stable code.
 * @param {string} error - What happened, for the operator.
 * @returns {object}
 */
function _failed(code, error) {
  return { ok: false, code, error, fromSha: null, toRef: null, toSha: null };
}

/**
 * Copy the live database, step by step, while the server goes on using it.
 * @param {string} dest - Absolute path of a file that does not exist yet, in
 *   the server's own backup folder.
 * @returns {Promise<void>} Rejects when no complete copy was made; nothing is
 *   left behind then.
 */
async function _copyDatabase(dest) {
  const base = store._getBasePath();
  if (typeof dest !== 'string' || path.dirname(path.resolve(dest)) !== path.resolve(base, 'backups')) {
    throw new Error('the database is copied into the backup folder only');
  }
  // Made here first, so that it is private from its first byte. SQLite takes
  // over an empty file, and gives its journal the same mode.
  fs.closeSync(fs.openSync(dest, 'wx', 0o600));
  try {
    if (typeof _internal.backup !== 'function') {
      log.warn('This version of Node cannot copy the database in steps; the server pauses for the copy (Node 22.16 or later can)');
      applier._internal.vacuumDb(path.join(base, 'tangleclaw.db'), dest);
      return;
    }
    const db = getDb();
    if (!db) throw new Error('the database is not open');
    await _copyInTime(db, dest);
  } catch (err) {
    _removeCopy(dest);
    throw err;
  }
}

/**
 * Copy in steps, and give up at the limit. Another process that keeps writing
 * to the database makes the copy start over each time, and one that holds the
 * database keeps it from taking a step at all, so the limit has its own timer.
 * @param {object} db - The server's connection.
 * @param {string} dest - The empty file to fill.
 * @returns {Promise<void>} Rejects at the limit. SQLite's own part may end
 *   later; what it left is removed then.
 */
function _copyInTime(db, dest) {
  return new Promise((resolve, reject) => {
    let late = null;
    const timer = setTimeout(() => {
      late = new Error(`the database copy took longer than ${_internal.copyLimitMs / 1000} seconds`);
      reject(late);
    }, _internal.copyLimitMs);
    /** Settles the copy's own end, in time or not. @param {Error} [err] - Why it failed. @returns {void} */
    const ended = (err) => {
      clearTimeout(timer);
      if (late) _removeCopy(dest);
      // What SQLite's error says when the copy begins inside a write.
      else if (err && /^not an error$/i.test(err.message)) reject(new Error('the database was in the middle of a write; try again'));
      else if (err) reject(err);
      else resolve();
    };
    _internal.backup(db, dest, {
      rate: COPY_STEP_PAGES,
      // Throwing here ends the copy at its next step.
      progress: () => { if (late) throw late; }
    }).then(() => ended(), (err) => ended(err || new Error('the database copy failed')));
  });
}

/**
 * Remove a copy that is not complete, or that nobody will check any more.
 * @param {string} dest - The copy.
 * @returns {void}
 */
function _removeCopy(dest) {
  for (const file of [dest, `${dest}-journal`]) fs.rmSync(file, { force: true });
}

/**
 * The answer for a process that ended without giving one.
 * @param {string} how - How it ended.
 * @param {{fromSha: string|null, fromRef: string|null}|null} begun - Where the
 *   checkout was, when the process had said that it was about to change it.
 * @returns {object}
 */
function _lostResult(how, begun) {
  if (!begun) {
    return _failed('git-error', `the update process ended before it changed anything (${how}); the checkout is as it was`);
  }
  return Object.assign(_failed('recovery-failed',
    `the update process ended in the middle of the update (${how}), and the checkout was not verified afterwards — `
    + 'manual recovery is required; do not update or restart until it is done'), {
    fromSha: begun.fromSha,
    recovery: {
      fromSha: begun.fromSha,
      fromRef: begun.fromRef,
      backup: [],
      failedStep: 'update process',
      observed: { headSha: null, ref: null, fileMatchesOriginal: null, flagsMatchOriginal: null }
    }
  });
}

/**
 * Start the process, serve its request for the copy, and wait for its result.
 * @param {{discardDirty: boolean}} opts - As for `applyUpdate`.
 * @param {() => void} over - Called once, when the process has ended.
 * @returns {Promise<object>} `applyUpdate`'s result. Never rejects.
 */
function _runChild(opts, over) {
  if (!_internal.allowed()) {
    over();
    return Promise.resolve(_failed('git-error', 'no update is started under the test runner'));
  }
  return new Promise((resolve) => {
    let begun = null;
    let answered = false;
    let ended = false;
    /**
     * Answer once; a result that has been reported counts, whatever follows.
     * @param {object} result - The result.
     * @returns {void}
     */
    const answer = (result) => {
      if (answered) return;
      answered = true;
      resolve(result);
    };
    /**
     * The process has ended: answer for it if it did not.
     * @param {string} how - How it ended.
     * @returns {void}
     */
    const end = (how) => {
      if (ended) return;
      ended = true;
      if (!answered) {
        log.error('The update process ended without a result', { how, begun });
        answer(_lostResult(how, begun));
      }
      over();
    };

    const child = _internal.spawn(process.execPath, ['--no-warnings', _internal.childPath], {
      // Its log lines go where the server's own go.
      stdio: ['pipe', 'inherit', 'inherit', 'pipe'],
      // Its own process group: a server that is killed or restarted by force
      // must not take git down in the middle of a checkout.
      detached: true
    });
    /**
     * Send the process one line.
     * @param {object} message - What to say.
     * @returns {void}
     */
    const say = (message) => { child.stdin.write(`${JSON.stringify(message)}\n`); };
    // A process that is gone is reported by its `exit`; writing to it is not a second fault.
    child.stdin.on('error', (err) => log.debug('Could not write to the update process', { error: err.message }));

    /**
     * Copy the database for the process and tell it.
     * @param {string} dest - Where to.
     * @returns {Promise<void>}
     */
    const copy = async (dest) => {
      try {
        await _copyDatabase(dest);
      } catch (err) {
        log.warn('The database copy for the update failed', { error: err.message });
        say({ copied: false, error: err.message });
        return;
      }
      // Nobody is left to check it.
      if (ended) _removeCopy(dest);
      else say({ copied: true });
    };

    /**
     * Act on one line from the process.
     * @param {object} message - The parsed line.
     * @returns {void}
     */
    const hear = (message) => {
      if (message.begun) {
        begun = message.begun;
      } else if (message.copyTo) {
        copy(message.copyTo);
      } else if (message.busy) {
        answer(_failed('update-running', gate.UPDATE_RUNNING_MESSAGE));
      } else if (message.protocol !== undefined) {
        answer(_failed('git-error', 'the update code on disk is from another version than the running server, so nothing was changed. '
          + 'Restart TangleClaw, then update again'));
      } else if (message.result) {
        updateChecker.adoptStatus(message.status);
        answer(message.result);
      }
      // Nothing more is said to a process that has given its answer.
      if (answered) child.stdin.end();
    };

    const out = child.stdio[OUT_FD];
    let unread = '';
    if (out) {
      out.setEncoding('utf8');
      out.on('data', (chunk) => {
        const lines = (unread + chunk).split('\n');
        unread = lines.pop();
        try {
          for (const line of lines) hear(JSON.parse(line));
          if (unread.length > MAX_LINE_CHARS) throw new Error('a line without an end');
        } catch (err) {
          // Its exit is still waited for, and answered as one without a result.
          log.error('The update process sent something that is not a message', { error: redactRemoteOutput(err.message) });
          unread = '';
          // It may have been the line that says the checkout is about to change.
          begun = begun || { fromSha: null, fromRef: null };
        }
      });
    }

    child.on('error', (err) => {
      // An upgrade of Node can remove the program this server was started with.
      if (err.code === 'ENOENT') {
        answer(_failed('git-error', 'the Node program this server was started with is no longer there, probably because Node was upgraded, '
          + 'so nothing was changed. Restart TangleClaw, then update again'));
      }
      end(err.message);
    });
    child.on('exit', (code, signal) => {
      const how = signal ? `ended by ${signal}` : `exit code ${code}`;
      // Its last lines can arrive after its exit. The pipe's end is not waited
      // for alone: a git process left running in the background may hold it.
      if (answered || out.readableEnded) return end(how);
      const timer = setTimeout(() => end(how), LAST_WORDS_MS);
      out.once('end', () => { clearTimeout(timer); end(how); });
    });

    say({
      protocol: PROTOCOL,
      discardDirty: opts.discardDirty === true,
      basePath: store._getBasePath(),
      runningVersion: serverInfo.getRunningVersion(),
      logLevel: logger.getLevel()
    });
  });
}

let _brokeAt = null;

/**
 * Has an update ended since then that left a checkout nobody should start?
 * @param {number} since - Epoch milliseconds.
 * @returns {boolean}
 */
function brokeSince(since) {
  return _brokeAt !== null && _brokeAt >= since;
}

/**
 * Apply the latest release without stopping the server.
 *
 * While it runs, `lib/update-gate.js` says so. If the process was killed, the
 * lock file goes on saying it for as long as a git command it left behind runs.
 * @param {{discardDirty?: boolean}} [opts] - As for `applyUpdate`.
 * @returns {Promise<object>} `applyUpdate`'s result, unchanged, or a refusal
 *   with code `update-running`.
 */
async function applyUpdate(opts = {}) {
  if (gate.isUpdating()) return _failed('update-running', gate.UPDATE_RUNNING_MESSAGE);
  const over = gate.begin();
  try {
    const result = await _internal.run({ discardDirty: opts.discardDirty === true }, over);
    if (result.code === 'recovery-failed') _brokeAt = Date.now();
    return result;
  } catch (err) {
    over();
    throw err;
  }
}

module.exports = { applyUpdate, brokeSince, _internal };
