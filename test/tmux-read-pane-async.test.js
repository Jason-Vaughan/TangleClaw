'use strict';

/*
 * `tmux.readPaneAsync` (#2086): the pane read that does not block the event
 * loop. A stand-in program takes tmux's place, so these run real child
 * processes: what is under test is that a wedged one is killed and reaped,
 * that the loop keeps turning while it is waited on, and that a session name
 * reaches the program as one argument, never as shell text.
 *
 * `tmux.probeTccServerHealthAsync` (#3987) is held to its blocking twin at the end.
 *
 * Every bound on elapsed time here is loose on purpose. The assertions are
 * about which thing happened, and a loaded machine must not turn them red.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const logger = require('../lib/logger');

const tmux = require('../lib/tmux');

/**
 * The time given to a read whose assertions are about what it answers, not
 * how fast. Generous on purpose: a stand-in that has to start a shell can take
 * seconds to answer on a heavily loaded machine, and that must not read as tmux
 * giving no answer. The cases that test a timeout pass their own short bound.
 */
const ANSWER_TIMEOUT = 60000;

let dir;
let fake;
const saved = { ...tmux._async };

/**
 * Whether a process is still alive.
 * @param {number} pid - Process id
 * @returns {boolean}
 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait until `test` is true or `ms` pass.
 * @param {() => boolean} test - Condition
 * @param {number} ms - Longest wait
 * @returns {Promise<boolean>} Whether it became true
 */
async function eventually(test, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (test()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return test();
}

before(() => {
  // A timed-out read logs an error by design; these tests make it happen on purpose.
  logger.setConsoleStream({ write: () => {} });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-read-pane-'));
  fake = path.join(dir, 'fake-tmux');
  // A stand-in for tmux. `mode` picks how it behaves; every call appends its
  // pid and its arguments, one per line, to the log. The pid goes first, before
  // reading the mode costs a fork, so a call killed early still leaves its line.
  fs.writeFileSync(fake, `#!/bin/sh
echo "pid $$" >> "${dir}/log"
mode=$(cat "${dir}/mode" 2>/dev/null)
for a in "$@"; do echo "arg $a" >> "${dir}/log"; done
[ "$1" = "-L" ] && shift 2
case "$mode" in
  hang) exec sleep 120 ;;
  absent) [ "$1" = "has-session" ] && { echo "can't find session" >&2; exit 1; } ;;
  down) [ "$1" = "list-sessions" ] && { echo "no server running" >&2; exit 1; } ;;
  slow-each) sleep 0.4 ;;
  no-cursor) [ "$1" = "display-message" ] && { echo ","; exit 0; } ;;
  capture-fails) [ "$1" = "capture-pane" ] && exit 1 ;;
  cursor-shown) [ "$1" = "display-message" ] && { echo "0,3,1,1"; exit 0; } ;;
  cursor-hidden) [ "$1" = "display-message" ] && { echo "0,3,1,0"; exit 0; } ;;
  cursor-flag-odd) [ "$1" = "display-message" ] && { echo "0,3,1,?"; exit 0; } ;;
esac
case "$1" in
  has-session) exit 0 ;;
  display-message) echo "0,3,1" ;;
  capture-pane) printf 'line one\\nline two\\n' ;;
  run-shell) for script; do :; done; exec sh -c "$script" ;;
esac
`, { mode: 0o755 });
});

after(() => {
  logger.setConsoleStream(null);
  Object.assign(tmux._async, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(dir, 'log'), { force: true });
  fs.writeFileSync(path.join(dir, 'mode'), 'ok');
  tmux._async.bin = fake;
});

afterEach(() => { Object.assign(tmux._async, saved); });

/**
 * Set how the stand-in behaves.
 * @param {string} mode - One of the script's modes
 * @returns {void}
 */
const mode = (m) => fs.writeFileSync(path.join(dir, 'mode'), m);

/**
 * The stand-in's log, as lines.
 * @returns {string[]}
 */
const logLines = () => (fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter(Boolean) : []);

describe('readPaneAsync — what it answers', () => {
  it('returns the pane tail and the cursor from four commands', async () => {
    const got = await tmux.readPaneAsync('proj', { lines: 15, timeout: ANSWER_TIMEOUT });
    assert.deepEqual(got.cap, { lines: ['line one', 'line two'], alternateScreen: false });
    assert.equal(got.above, 0, 'it reports no height either, so no row is taken for one above the screen');
    // This stand-in reports no cursor flag, so whether the cursor is shown is "not known".
    assert.deepEqual(got.cursor, { x: 3, y: 1, line: 'line one\nline two', visible: null });
    assert.equal(logLines().filter((l) => l.startsWith('pid ')).length, 4);
    assert.ok(logLines().includes(`arg ${tmux.TCC_SOCKET}`), 'the TCC socket is probed and used directly');
    assert.ok(logLines().includes('arg -15'), 'the tail length is passed to the capture');
  });

  it('says whether the cursor is shown, from the same display-message, and never guesses', async () => {
    mode('cursor-shown');
    assert.equal((await tmux.readPaneAsync('proj', { timeout: ANSWER_TIMEOUT })).cursor.visible, true);
    mode('cursor-hidden');
    assert.equal((await tmux.readPaneAsync('proj', { timeout: ANSWER_TIMEOUT })).cursor.visible, false);
    mode('cursor-flag-odd');
    assert.equal((await tmux.readPaneAsync('proj', { timeout: ANSWER_TIMEOUT })).cursor.visible, null, 'anything but 1 or 0 is not known');
    assert.ok(logLines().includes('arg #{alternate_on},#{cursor_x},#{cursor_y},#{cursor_flag},#{pane_height}'), 'asked in the one query, not a fifth command');
  });

  it('rejects for a session tmux says is absent, and that is not a timeout', async () => {
    mode('absent');
    await assert.rejects(tmux.readPaneAsync('gone', { timeout: ANSWER_TIMEOUT }), (err) => /does not exist/.test(err.message) && !err.tcTimedOut);
  });

  it('answers with no cursor when tmux reports none, and still returns the pane', async () => {
    mode('no-cursor');
    const got = await tmux.readPaneAsync('proj', { timeout: ANSWER_TIMEOUT });
    assert.equal(got.cursor, null);
    assert.deepEqual(got.cap.lines, ['line one', 'line two']);
  });

  it('answers with no lines when the capture fails, as capturePane does', async () => {
    mode('capture-fails');
    const got = await tmux.readPaneAsync('proj', { timeout: ANSWER_TIMEOUT });
    assert.deepEqual(got.cap.lines, []);
  });
});

describe('readPaneAsync — no shell is involved', () => {
  it('a session name full of shell syntax reaches the program as one argument', async () => {
    const marker = path.join(dir, 'pwned');
    const name = `x'; touch ${marker}; echo '$(touch ${marker})`;
    await tmux.readPaneAsync(name, { timeout: ANSWER_TIMEOUT }).catch(() => {});
    assert.equal(fs.existsSync(marker), false, 'nothing in the name was executed');
    assert.ok(logLines().includes(`arg =${name}:`), 'the name arrived whole, as an exact-match target');
  });
});

/**
 * Record the pid of every child the read spawns, from the spawn itself. A
 * wedged read is killed on a deadline, and on a loaded machine that can come
 * before the stand-in has run far enough to log anything, so what was started
 * is counted here and not from the stand-in's log. `afterEach` restores the seam.
 * @returns {number[]} The pids, filled in as children start.
 */
function countSpawns() {
  const pids = [];
  tmux._async.execFile = (...args) => {
    const child = saved.execFile(...args);
    pids.push(child.pid);
    return child;
  };
  return pids;
}

describe('readPaneAsync — a wedged tmux', () => {
  it('rejects as timed out, and the child is killed and gone', async () => {
    mode('hang');
    const pids = countSpawns();
    const started = Date.now();
    await assert.rejects(tmux.readPaneAsync('proj', { timeout: 300 }), (err) => err.tcTimedOut === true);
    assert.ok(Date.now() - started < 10000, 'it did not wait for the program to finish');
    assert.equal(pids.length, 1, 'the read stopped at the first command');
    assert.ok(await eventually(() => !alive(pids[0]), 5000), `process ${pids[0]} is still running`);
  });

  it('the timeout bounds the whole read, not each command', async () => {
    mode('slow-each');
    // Four commands at 0.4 s each would take 1.6 s; the read is given 1 s.
    await assert.rejects(tmux.readPaneAsync('proj', { timeout: 1000 }), (err) => err.tcTimedOut === true);
    assert.ok(logLines().filter((l) => l.startsWith('pid ')).length < 4, 'it did not run all four');
  });

  it('twenty wedged reads leave the event loop turning while they are waited on', async () => {
    mode('hang');
    const pids = countSpawns();
    // Longer than any wait below, so no read can end by itself: each one ends
    // only when the test kills its child. The proof then rests on what is
    // counted while every read is certainly in flight, not on how many timer
    // turns fit in a window, which host load alone can shrink. The guard is
    // where a starved loop fails the test, not a promise that load never can.
    const READ_TIMEOUT_MS = 60000;
    const GUARD_MS = 60000;
    const settled = new Array(20).fill(false);
    let timer = null;
    let outcome = Promise.resolve([]);
    try {
      const guardEnds = performance.now() + GUARD_MS;
      // Each read's settle flag rides the promise that is awaited below, and
      // that one is subscribed at once, so a read that ends early is reported
      // by the assertions and never left as a rejection nobody handles.
      const reads = Array.from({ length: 20 }, (_, i) =>
        tmux.readPaneAsync(`proj${i}`, { timeout: READ_TIMEOUT_MS }).finally(() => { settled[i] = true; }));
      outcome = Promise.allSettled(reads);
      /**
       * For a failure's message: the children that have ended and the reads that have answered.
       * @returns {string}
       */
      const early = () => `ended: [${pids.filter((p) => !alive(p))}], answered: [${settled.flatMap((s, i) => (s ? [i] : []))}]`;

      // Each read spawns its probe before its first await, so every child
      // exists when the calls return. A read that waited on tmux in its call
      // would be over by now.
      assert.equal(pids.length, 20, 'every read started its child inside its call');
      assert.ok(pids.every(alive) && !settled.includes(true), `every read was still in flight when the calls returned (${early()})`);

      let turns = 0;
      timer = setInterval(() => { turns += 1; }, 10);
      const waitStarted = performance.now();
      while (turns < 10 && performance.now() < guardEnds) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      clearInterval(timer);
      const waitMs = Math.round(performance.now() - waitStarted);
      assert.ok(turns >= 10, `the event loop turned ${turns} times in ${waitMs} ms while the reads were wedged`);
      // The turns above happened while every one of the twenty reads was wedged.
      assert.ok(pids.every(alive) && !settled.includes(true), `a read ended before the test released it (${early()})`);

      for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      const results = await outcome;
      assert.ok(results.every((r) => r.status === 'rejected' && r.reason.tcTimedOut === true));
      assert.equal(pids.length, 20, 'each read stopped at its probe');
      assert.ok(await eventually(() => pids.every((p) => !alive(p)), 5000), 'a wedged child outlived its read');
    } finally {
      clearInterval(timer);
      for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      // A failed assertion above leaves the reads unawaited; finish them here.
      await outcome;
    }
  });
});

describe('probeSessionAsync — the three answers', () => {
  it('says live for a session tmux has', async () => {
    assert.deepEqual(await tmux.probeSessionAsync('proj', ANSWER_TIMEOUT), { live: true, answered: true, cause: null });
  });

  it('says not live, and answered, for one tmux says is absent', async () => {
    mode('absent');
    assert.deepEqual(await tmux.probeSessionAsync('gone', ANSWER_TIMEOUT), { live: false, answered: true, cause: null });
  });

  it('says not answered when tmux says nothing in time', async () => {
    mode('hang');
    assert.deepEqual(await tmux.probeSessionAsync('proj', 300), { live: false, answered: false, cause: 'read-timed-out' });
  });

  it('says not answered when tmux cannot be run at all, never that the session is absent', async () => {
    tmux._async.bin = path.join(dir, 'no-such-program');
    assert.deepEqual(await tmux.probeSessionAsync('proj', 2000), { live: false, answered: false, cause: 'probe-failed' });
    await assert.rejects(tmux.readPaneAsync('proj'), (err) => err.tcTimedOut === true && /no answer/.test(err.message));
  });
});

describe('probeTccServerHealthAsync — the health check that does not block (#3987)', () => {
  /** A folder whose name would break any shell text it was not quoted in. */
  let folder;
  before(() => {
    folder = path.join(dir, 'it\'s a "$HOME"; folder');
    fs.mkdirSync(folder);
  });

  /**
   * Run every child under this limit instead of its own, and note its own.
   * @param {number} timeout - Milliseconds each child is really given
   * @returns {number[]} The limits the code under test asked for, filled in as children start.
   */
  function relimit(timeout) {
    const asked = [];
    tmux._async.execFile = (bin, args, options, done) => {
      asked.push(options.timeout);
      return saved.execFile(bin, args, { ...options, timeout }, done);
    };
    return asked;
  }

  /**
   * The blocking twin's answer. It finds the stand-in as `tmux` on the PATH.
   * @param {string} cwd - The folder to ask about
   * @returns {{socket: string, running: boolean, anchorAlive: boolean, readable: boolean|null}}
   */
  function blockingAnswer(cwd) {
    const realPath = process.env.PATH;
    fs.symlinkSync(fake, path.join(dir, 'tmux'));
    process.env.PATH = `${dir}:${realPath}`;
    try {
      const execFn = (command, options) => tmux._exec(command, { ...options, timeout: ANSWER_TIMEOUT });
      return tmux.probeTccServerHealth({ cwd, execFn });
    } finally {
      process.env.PATH = realPath;
      fs.rmSync(path.join(dir, 'tmux'));
    }
  }

  /**
   * Every argument tmux was given, in order, since the last call of this function.
   * @returns {string[]}
   */
  function takeArguments() {
    const args = logLines().filter((l) => !l.startsWith('pid '));
    fs.rmSync(path.join(dir, 'log'), { force: true });
    return args;
  }

  for (const [state, how, suffix, running, anchorAlive, readable, limits] of [
    ['a folder it can read', 'ok', '', true, true, true, [5000, 5000, 1500]],
    ['a folder it cannot read', 'ok', ' that is gone', true, true, false, [5000, 5000, 1500]],
    ['no anchor session', 'absent', '', true, false, null, [5000, 5000]],
    ['no server', 'down', '', false, false, null, [5000]]
  ]) {
    it(`asks tmux what the blocking check asks, and gives its answer: ${state}`, async () => {
      mode(how);
      const cwd = folder + suffix;
      const expected = { socket: tmux.TCC_SOCKET, running, anchorAlive, readable };
      assert.deepEqual(blockingAnswer(cwd), expected);
      const blockingArguments = takeArguments();
      assert.equal(blockingArguments.filter((a) => a === 'arg -L').length, limits.length, 'so there is something to compare');

      const asked = relimit(ANSWER_TIMEOUT);
      assert.deepEqual(await tmux.probeTccServerHealthAsync({ cwd }), expected);
      assert.deepEqual(takeArguments(), blockingArguments);
      assert.deepEqual(asked, limits, 'each question keeps its own time limit');
    });
  }

  it('does not ask about a folder when it is given none', async () => {
    const asked = relimit(ANSWER_TIMEOUT);
    assert.equal((await tmux.probeTccServerHealthAsync()).readable, null, 'not checked, which is not the same as unreadable');
    assert.equal(asked.length, 2);
  });

  it('stops a tmux that hangs, and asks it nothing more', async () => {
    mode('hang');
    const asked = relimit(300);
    assert.deepEqual(await tmux.probeTccServerHealthAsync({ cwd: folder }),
      { socket: tmux.TCC_SOCKET, running: false, anchorAlive: false, readable: null });
    assert.deepEqual(asked, [5000]);
  });
});
