'use strict';

/**
 * Whether an update of this TangleClaw is being applied, and waiting for it to
 * end (#4207).
 *
 * An update used to stop the whole server, so nothing else in it could touch
 * the checkout meanwhile. It now runs in a process of its own, which also
 * outlives a server that is restarted under it. What used to be held back by
 * the pause asks here instead.
 *
 * The answer comes from two places. `begin` says it for the update this server
 * started. The lock file says it for every other one: an update that an earlier
 * server left running, or one run with `scripts/apply-update.js`.
 *
 * THE LOCK FILE names its holder by process id and start time, so a holder that
 * is gone, or whose id now belongs to another process, blocks nothing. A holder
 * that was killed can leave a git process working on the checkout. It has the
 * holder's process group, and as long as it runs the lock counts.
 *
 * A dead holder's file is replaced in one step, never removed first: whoever
 * reads it meanwhile finds the old holder or the new one, and nobody finds the
 * place empty and takes it. Only one process replaces at a time.
 *
 * Small on purpose, and nothing of TangleClaw's is loaded at the top but the
 * logger: the engine layer, the session layer and the updater all ask it.
 *
 * @module lib/update-gate
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createLogger } = require('./logger');

const log = createLogger('update-gate');

const LOCK_FILENAME = 'update.lock';

/**
 * The longest a request waits for an update to end. A tunnel in front of this
 * server gives a request up after about two minutes (Cloudflare does); the
 * operator must have our own answer before that, because it names the way out.
 */
const WAIT_LIMIT_MS = 90 * 1000;

const POLL_MS = 250;

/** What the operator is told when something had to give way to an update. */
const UPDATE_RUNNING_MESSAGE = 'An update of TangleClaw is being applied. Nothing was changed by this request; try again when the update has finished.';

/**
 * Ask `ps`, in a form that does not depend on this process's language or time
 * zone: a start time one process wrote must read the same in another.
 * @param {string[]} args - Its arguments.
 * @returns {{ran: boolean, out: string}} `ran: false` when `ps` could not be
 *   asked at all. Finding no such process is an answer.
 */
function _ps(args) {
  try {
    const out = execFileSync('ps', args, {
      encoding: 'utf8', timeout: 2000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }
    });
    return { ran: true, out };
  } catch (err) {
    return { ran: typeof err.status === 'number', out: String(err.stdout || '') };
  }
}

/** Seams for tests. */
const _internal = {
  home: () => require('./store')._getBasePath(),
  installRoot: () => path.resolve(__dirname, '..'),
  ps: _ps,
  startedAt: _startedAt,
  waitLimitMs: WAIT_LIMIT_MS
};

/**
 * When a process started.
 * @param {number} pid - Process id.
 * @returns {string|null|undefined} `null` when there is no such process,
 *   `undefined` when that could not be found out.
 */
function _startedAt(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    // Settles it without `ps`, which may not be there to ask.
    if (err.code === 'ESRCH') return null;
  }
  try {
    // Linux: field 22, counted after the name, which can hold spaces. `ps` there
    // works the time out from the clock, and setting the clock would change it.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
    return `ticks ${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
  } catch {
    if (fs.existsSync('/proc/self/stat')) return null;
  }
  const answer = _internal.ps(['-p', String(pid), '-o', 'lstart=']);
  return answer.ran ? answer.out.trim() || null : undefined;
}

// The group last named in the log: it is asked about several times a second.
let _toldGroup = null;

/**
 * Is a git command still running in this process group? git's own background
 * daemons do not count: they stay for good and touch no checkout.
 * @param {number} group - Process group id.
 * @returns {boolean}
 */
function _gitRunsIn(group) {
  try {
    process.kill(-group, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
  }
  const pids = _internal.ps(['-A', '-o', 'pgid=,pid=,args=']).out.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)(.*)$/.exec(line);
    return m && Number(m[1]) === group && /^git/.test(path.basename(m[3])) && !/--daemon/.test(m[3] + m[4]) ? [Number(m[2])] : [];
  });
  if (pids.length && _toldGroup !== group) {
    _toldGroup = group;
    log.warn('An update process is gone, but its git command still runs and holds updates and restarts back. '
      + 'If it never ends, end these processes', { pids });
  }
  return pids.length > 0;
}

/**
 * @returns {string} Absolute path of the lock file.
 */
function _lockPath() {
  return path.join(_internal.home(), LOCK_FILENAME);
}

let _judged = null;

/**
 * Read a lock file and judge its holder.
 * @param {string} file - The lock file.
 * @param {{shared?: boolean}} [opts] - `shared: true` takes the judgement that
 *   was made of the same text in the same moment. All waiting requests ask at
 *   once, and a judgement can take a run of `ps`.
 * @returns {{raw: string|null, held: boolean}} `raw` is the file's text, `null`
 *   when there is none.
 */
function _readLock(file, opts = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { raw: null, held: false };
    throw err;
  }
  if (opts.shared && _judged && _judged.raw === raw) return _judged;
  _judged = { raw, held: _isHeld(raw) };
  setImmediate(() => { _judged = null; });
  return _judged;
}

/**
 * Judge a lock's text.
 * @param {string} raw - The text.
 * @returns {boolean} Is its holder, or a git command the holder left, at work?
 */
function _isHeld(raw) {
  let lock;
  try { lock = JSON.parse(raw); } catch { lock = null; }
  // It is created whole, so anything else in it was not written here.
  if (!lock || !Number.isInteger(lock.pid) || lock.pid <= 1) return false;
  const now = _internal.startedAt(lock.pid);
  if (now === null) return lock.group === true && _gitRunsIn(lock.pid);
  // An unknown start time proves nothing against the holder.
  return now === undefined || !lock.startedAt || now === lock.startedAt;
}

/**
 * Take the lock for this process.
 * @param {{group?: boolean}} [opts] - `group: true` when this process leads a
 *   process group of its own.
 * @returns {(() => void)|null} Gives the lock back; `null` when another update
 *   holds it.
 */
function acquire(opts = {}) {
  const file = _lockPath();
  const text = JSON.stringify({ pid: process.pid, startedAt: _internal.startedAt(process.pid) || null, group: opts.group === true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return _take(file, text);
}

/**
 * Take one lock file.
 *
 * WHO MAY CHANGE IT. An absent file is taken by a link, which fails when another
 * process was faster. A living holder's file is removed by that holder alone. A
 * dead holder's file is replaced only by the process that holds the lock beside
 * it, `<file>.replace`, and only after judging it again there: it may have been
 * replaced since it was judged first.
 *
 * WHEN THAT PROCESS IS KILLED. The lock beside it is taken in this same way, so a
 * dead one is replaced like any other, under the lock beside that. There are at
 * most as many of them as replacements that were killed one after the other, and
 * the first that succeeds removes them all. A killed process can also leave its
 * own `<file>.<pid>`, which no other process reads.
 * @param {string} file - The lock file.
 * @param {string} text - What names this process.
 * @returns {(() => void)|null} Gives the lock back; `null` when a living process
 *   holds it, or is replacing a dead holder's right now.
 */
function _take(file, text) {
  const mine = `${file}.${process.pid}`;
  /** Gives the lock back. @returns {void} */
  const release = () => {
    try {
      if (fs.readFileSync(file, 'utf8') === text) fs.unlinkSync(file);
    } catch (err) {
      log.debug('The update lock was already gone', { error: err.message });
    }
  };
  fs.rmSync(mine, { force: true });
  fs.writeFileSync(mine, text, { mode: 0o600, flag: 'wx' });
  try {
    for (let i = 0; i < 5; i++) {
      try {
        // A link, so that the file is never there without its text.
        fs.linkSync(mine, file);
        return release;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      const found = _readLock(file);
      if (found.held) return null;
      if (found.raw === null) continue;
      const endReplacing = _take(`${file}.replace`, text);
      if (!endReplacing) return null;
      try {
        const { raw, held } = _readLock(file);
        if (held) return null;
        if (raw === null) continue;
        fs.renameSync(mine, file);
        log.info('Replaced the lock of an update that is no longer running');
        return release;
      } finally {
        endReplacing();
      }
    }
    return null;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

let _own = 0;

/**
 * Say that this server is applying an update.
 * @returns {() => void} Says that it has ended.
 */
function begin() {
  _own++;
  let over = false;
  return () => {
    if (!over) _own--;
    over = true;
  };
}

let _atWork = 0;

/**
 * Say that something is at work in the checkout this server runs from, or is
 * changing what runs in it. An update starts only when no such work is left: a
 * model switch wraps, ends the session and launches the next one, and an update
 * between the last two would leave no session. The background check for new
 * commits counts too, because its fetch and the update's can refuse each other
 * a ref.
 * @returns {() => void} Says that it has finished.
 */
function beginWork() {
  _atWork++;
  let over = false;
  return () => {
    if (!over) _atWork--;
    over = true;
  };
}

/**
 * Is such work still going on?
 * @returns {boolean}
 */
function isAtWork() {
  return _atWork > 0;
}

/**
 * Is an update being applied right now, by this server or by anyone else?
 * @returns {boolean}
 */
function isUpdating() {
  if (_own > 0) return true;
  try {
    return _readLock(_lockPath(), { shared: true }).held;
  } catch (err) {
    // Without an answer the lock must not stop the whole install.
    log.warn('Could not read the update lock', { error: err.message });
    return false;
  }
}

const _realPaths = new Map();

/**
 * A directory's own path, without symbolic links and in the letter case it has
 * on the disk. Looked up once: this is asked for every project in a row, and a
 * project does not move while the server runs.
 * @param {string} dir - A directory.
 * @returns {string} The path as given when the directory cannot be found.
 */
function _realPath(dir) {
  if (!_realPaths.has(dir)) {
    try {
      _realPaths.set(dir, fs.realpathSync.native(dir));
    } catch {
      return path.resolve(dir);
    }
  }
  return _realPaths.get(dir);
}

/**
 * Does this directory hold the checkout the server runs from? A project can be
 * registered through a symbolic link to it.
 * @param {string|null|undefined} dir - A project's path.
 * @returns {boolean}
 */
function isInstallCheckout(dir) {
  return typeof dir === 'string' && dir !== '' && _realPath(dir) === _realPath(_internal.installRoot());
}

/**
 * Must a write into this directory wait for an update?
 * @param {string|null|undefined} dir - A project's path.
 * @returns {boolean}
 */
function holdsBack(dir) {
  // The path is asked last: a project's folder can lie on a drive that never answers.
  return isUpdating() && isInstallCheckout(dir);
}

let _look = null;

/**
 * The moment at which everybody who waits looks again.
 * @returns {Promise<void>}
 */
function _nextLook() {
  _look = _look || new Promise((resolve) => {
    setTimeout(() => {
      _look = null;
      resolve();
    }, POLL_MS);
  });
  return _look;
}

/**
 * Wait until nothing is in the way.
 * @param {object} [opts]
 * @param {() => string|null} [opts.reason] - What is in the way, as a sentence
 *   for the operator, or null. An update by default.
 * @param {{destroyed?: boolean}|null} [opts.res] - The response of the request
 *   that waits. Nobody waits any more once it is closed.
 * @param {number} [opts.limitMs] - The longest to wait.
 * @returns {Promise<{outcome: 'free'|'busy'|'gone', reason: string|null, waited: boolean}>}
 */
async function waitUntilFree(opts = {}) {
  const inTheWay = opts.reason || (() => (isUpdating() ? UPDATE_RUNNING_MESSAGE : null));
  const deadline = Date.now() + (opts.limitMs === undefined ? _internal.waitLimitMs : opts.limitMs);
  for (let waited = false; ; waited = true) {
    if (waited && opts.res && opts.res.destroyed) return { outcome: 'gone', reason: null, waited };
    const reason = inTheWay();
    if (!reason) return { outcome: 'free', reason: null, waited };
    if (Date.now() >= deadline) return { outcome: 'busy', reason, waited };
    await _nextLook();
  }
}

module.exports = {
  acquire,
  begin,
  beginWork,
  isAtWork,
  isUpdating,
  isInstallCheckout,
  holdsBack,
  waitUntilFree,
  UPDATE_RUNNING_MESSAGE,
  _internal
};
