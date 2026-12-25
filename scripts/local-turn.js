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
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { TESTAMENT_BATCH_TIMEOUT_S } = require('./test-tiers');

const ROOT = path.join(__dirname, '..');

/** Longest wait for the place: as long as a run on the pool may take. */
const LIMIT_MS = 2 * TESTAMENT_BATCH_TIMEOUT_S * 1000;

/**
 * Names the run that something was started by, and its lock file: `<id> <file>`.
 * A test that starts one of these runs itself must not wait for the run it is
 * part of: that one ends only after the test. It can be left over in something
 * that outlives its run, so nobody skips a turn because of it alone.
 */
const HELD_ENV = 'TANGLECLAW_LOCAL_TURN_HELD';

/** Set to `1`, no run takes a turn or waits for one. */
const OFF_ENV = 'TANGLECLAW_NO_LOCAL_TURN';

/** Begins the id of a run that went on without the place. */
const BESIDE = 'beside-';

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
 * The lock file of a checkout, whatever the switch says.
 *
 * @param {string} root
 * @param {{lockFile?: string}} [seam] - A test's own lock file
 * @returns {string|null} Null in CI, and for a root that is not this checkout
 */
function placeFor(root, seam) {
  if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') return null;
  if (seam) return seam.lockFile || null;
  return path.resolve(root) === ROOT ? sharedFile() : null;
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
  return process.env[OFF_ENV] === '1' ? null : placeFor(root, seam);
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
 * Who has the place: a line for people to read, then the run's id. It may be
 * missing or a moment old, so on its own it says nothing about the lock.
 *
 * @param {string} file
 * @returns {{who: string, id: string}} Empty when it is not known
 */
function holder(file) {
  try {
    const [who, id = ''] = fs.readFileSync(`${file}.holder`, 'utf8').split('\n');
    return { who, id };
  } catch {
    return { who: '', id: '' };
  }
}

/**
 * Whether a run that went on without the place is still there.
 *
 * @param {string} id - From {@link HELD_ENV}
 * @returns {boolean}
 */
function besideAlive(id) {
  try {
    return process.kill(Number.parseInt(id.slice(BESIDE.length), 10), 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * A process's parent and program.
 *
 * @param {number} pid
 * @returns {{parent: number, name: string}|null} Null when the machine can't say
 */
function processInfo(pid) {
  try {
    if (process.platform === 'linux') {
      const [, name, parent] = /\((.*)\) \S (\d+)/s.exec(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      return { parent: Number(parent), name };
    }
    const [, parent, name] = /^\s*(\d+)\s+(.*?)\s*$/.exec(execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    return { parent: Number(parent), name: path.basename(name) };
  } catch {
    return null;
  }
}

/**
 * Watch whoever this run is for: the process that started it and, when that is
 * a git hook, git itself. A push that was stopped leaves its hook behind, and
 * without this the hook would wait on and then test for nobody.
 *
 * @returns {{git: boolean, gone: function(): boolean}} Whether git started it, and whether one of them has ended
 */
function watchStarter() {
  const parent = process.ppid;
  let git = null;
  let pid = parent;
  for (let up = 0; up < 5 && pid > 1 && !git; up++) {
    const info = processInfo(pid);
    if (info?.name === 'git') git = pid;
    pid = info ? info.parent : 0;
  }
  const gone = () => {
    if (process.ppid !== parent) return true;
    try {
      return git !== null && !process.kill(git, 0);
    } catch {
      return true;
    }
  };
  return { git: git !== null, gone };
}

/**
 * The commit a checkout is on and everything in it that git does not ignore, by
 * content. It writes nothing to the repository: the index is a copy, and new
 * objects go to a folder that is thrown away.
 *
 * @param {string} root
 * @returns {string|null} Null when git can't say
 */
function treeState(root) {
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tree-state-'));
    // Not at the top: that file requires this one.
    const env = require('./test-stage').envForAnyRepo();
    const git = (args, more = {}) => execFileSync('git', args, { cwd: root, env: { ...env, ...more }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const [index, objects] = ['index', 'objects'].map((name) => path.resolve(root, git(['rev-parse', '--git-path', name])));
    const copy = { GIT_INDEX_FILE: path.join(dir, 'index'), GIT_OBJECT_DIRECTORY: path.join(dir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    fs.mkdirSync(copy.GIT_OBJECT_DIRECTORY);
    fs.copyFileSync(index, copy.GIT_INDEX_FILE);
    // An index older than every file makes git read them all instead of trusting their times.
    fs.utimesSync(copy.GIT_INDEX_FILE, 1, 1);
    git(['add', '-A'], copy);
    return `${git(['rev-parse', 'HEAD'])} ${git(['write-tree'], copy)}`;
  } catch {
    return null;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Remember what a checkout holds now. What a run chose to test, and what a push
 * sends, was settled before the wait; after it the files may be others.
 *
 * @param {string} root
 * @returns {function(): string|null} Why a run that waited must not go on, or null when it may
 */
function watchTree(root) {
  const before = treeState(root);
  return () => {
    const now = treeState(root);
    if (before !== null && now === before) return null;
    return `${before === null || now === null ? 'git cannot say whether the checkout changed' : 'the checkout changed'} while this run waited; push again`;
  };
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
 * A run started by the one that has the place, or by one that went on without
 * it, goes on at once. One whose starter ends while it waits must not go on.
 *
 * @param {string} file - The lock file, {@link sharedFile} outside tests
 * @param {object} opts
 * @param {string} opts.what - What is going to run, for the others to read
 * @param {{write: function(string): any}} opts.err - Where the lines go
 * @param {number} [opts.limitMs] - Longest wait
 * @param {number} [opts.remindMs]
 * @returns {{waited: boolean, held: boolean, orphan: boolean, release: function(): boolean}} Whether
 *   another run was in the place, whether this one has it now, whether nobody waits for it any more, and how to leave it when the run is over:
 *   true the first time, if it was held
 */
function take(file, { what, err, limitMs = LIMIT_MS, remindMs = REMIND_MS }) {
  const outer = process.env[HELD_ENV];
  const id = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  /** The run this one was started by, if that used the same place; '' when it is none or left over. */
  let parent = outer?.endsWith(` ${file}`) ? outer.slice(0, -file.length - 1) : '';
  /** Say that `parent` is left over, and forget it. */
  const leftOver = () => {
    err.write(`local run: ${HELD_ENV} is left over from another run; taking a normal turn\n`);
    parent = '';
  };
  const t0 = Date.now();
  const seconds = () => Math.round((Date.now() - t0) / 1000);
  let db = null;
  let waited = false;
  let starter = null;
  try {
    db = open(file);
    db.exec('PRAGMA busy_timeout = 0');
    let named = null;
    let saidAt = -Infinity;
    while (!tryLock(db)) {
      const { who, id: holds } = holder(file);
      if (parent) {
        const beside = parent.startsWith(BESIDE);
        if (!beside && !holds) err.write('local run: cannot read which run has the place; going on, because this one was started by a run that had it\n');
        if (beside ? besideAlive(parent) : !holds || holds === parent) {
          if (beside) err.write(`local run: taking no turn, because process ${Number.parseInt(parent.slice(BESIDE.length), 10)}, which started this run, gave up waiting\n`);
          db.close();
          return { waited: false, held: false, orphan: false, release: () => false };
        }
        leftOver();
      }
      waited = true;
      starter ||= watchStarter();
      if (starter.gone()) break;
      if (Date.now() - t0 >= limitMs) throw new Error(`waited ${seconds()} s for ${who || 'another run'}`);
      // Again when somebody else has it now, or when the one who has it has only now said so.
      if ((who && who !== named) || Date.now() - saidAt >= remindMs) {
        err.write(`local run: only one at a time on this machine; waiting for ${who || 'another run'} (${seconds()} s so far)${named === null ? '. If your command has a short time limit, stop it and push again later, or run it in the background; nothing is left behind' : ''}\n`);
        if (named === null && starter.git) err.write('local run: over SSH, GitHub closes a quiet push after about 6 minutes; once per clone, run: git config core.sshCommand "ssh -o ServerAliveInterval=30"\n');
        named = who;
        saidAt = Date.now();
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
    }
    if (starter?.gone()) {
      db.close();
      return { waited, held: false, orphan: true, release: () => false };
    }
    if (parent && !parent.startsWith(BESIDE)) leftOver();
    fs.writeFileSync(`${file}.holder`, `${what}, process ${process.pid}, since ${new Date().toISOString()}\n${id}\n`);
    process.env[HELD_ENV] = `${id} ${file}`;
    if (waited) err.write(`local run: it is this run's turn, after ${seconds()} s\n`);
  } catch (e) {
    err.write(`local run: not taking turns on this machine: ${e.message}\n`);
    if (db) db.close();
    db = null;
    // What it starts would wait for the same run again, as long as this one did.
    process.env[HELD_ENV] = `${BESIDE}${id} ${file}`;
  }
  let over = false;
  return {
    waited,
    held: db !== null,
    orphan: false,
    release() {
      if (over) return false;
      over = true;
      if (outer === undefined) delete process.env[HELD_ENV]; else process.env[HELD_ENV] = outer;
      if (!db) return false;
      fs.rmSync(`${file}.holder`, { force: true });
      db.close();
      return true;
    }
  };
}

/**
 * Why a run must not go on after {@link take}.
 *
 * @param {{waited: boolean, orphan: boolean}} turn
 * @param {function(): string|null} changed - From {@link watchTree}
 * @returns {string|null} Null when it may
 */
function refusal(turn, changed) {
  if (turn.orphan) return 'the command that started this run ended while it waited; start it again';
  return turn.waited ? changed() : null;
}

/**
 * How a run is named for the others: with its checkout's folder, not the whole
 * path, because these lines are pasted into public places.
 *
 * @param {string} what
 * @param {string} root
 * @returns {string}
 */
function label(what, root) {
  return `${what} in ${path.basename(path.resolve(root))}`;
}

/**
 * Say that the switch keeps a run from taking the turn it would take otherwise.
 *
 * @param {string} root
 * @param {{lockFile?: string}} [seam] - A test's own lock file
 * @param {{write: function(string): any}} err
 */
function sayOff(root, seam, err) {
  if (process.env[OFF_ENV] === '1' && placeFor(root, seam)) err.write(`local run: taking no turn, because ${OFF_ENV}=1\n`);
}

/**
 * Do a wide local run when it is its turn, and leave the place when it is over.
 * After a wait it runs only if the checkout is still what it was.
 *
 * @template T
 * @param {string} what - What runs, for the others to read
 * @param {function(): T} run
 * @param {function(string): T} refused - Makes the red answer for a run that must not go on, from the reason
 * @param {object} [io]
 * @param {string} [io.root] - The checkout whose tests run (this one by default)
 * @param {{write: function(string): any}} [io.err] - Where the lines about waiting go
 * @param {{lockFile?: string, turn?: object}} [io.seam] - A test's own lock file and options for {@link take}
 * @param {function(): string|null} [io.changed] - From {@link watchTree}, when the run settled earlier what it tests
 * @returns {T} What `run` or `refused` returned
 */
function inTurn(what, run, refused, { root = ROOT, err = process.stderr, seam, changed } = {}) {
  const file = fileFor(root, seam);
  if (!file) {
    sayOff(root, seam, err);
    return run();
  }
  const why = changed || watchTree(root);
  const turn = take(file, { what: label(what, root), err, ...seam?.turn });
  try {
    const reason = refusal(turn, why);
    if (reason === null) return run();
    err.write(`local run: REFUSED: ${reason}\n`);
    return refused(reason);
  } finally {
    turn.release();
  }
}

module.exports = { HELD_ENV, OFF_ENV, LIMIT_MS, sharedFile, fileFor, take, treeState, watchTree, refusal, label, sayOff, inTurn };
