'use strict';

/*
 * `lib/scratch-reaper.js` and the watchdog in `server.js` that starts it
 * (#3928): a scratch harness that is killed leaves nothing behind.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const reaper = require('../lib/scratch-reaper');
const { sanitizeEnv } = require('../scripts/with-scratch-server');
const { uniqueSessionName } = require('./_tmux-session-names');

const HARNESS = path.join(__dirname, '..', 'scripts', 'with-scratch-server.js');

/** @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {number} pid
 * @returns {boolean} Whether the process exists.
 */
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Poll until `done()` holds or `ms` has passed.
 * @param {function(): (boolean|Promise<boolean>)} done
 * @param {number} ms
 * @returns {Promise<void>}
 */
async function until(done, ms) {
  const deadline = Date.now() + ms;
  while (!(await done()) && Date.now() < deadline) await sleep(50);
}

/**
 * Start a tmux server where the scratch server's own would be, with one
 * sleeping pane.
 * @param {string} tmuxTmpdir
 * @returns {number[]} The pids of the tmux server and of its pane.
 */
function startTmux(tmuxTmpdir) {
  const sock = path.join(tmuxTmpdir, `tmux-${process.getuid()}`, 'default');
  const env = { ...sanitizeEnv(process.env), TMUX_TMPDIR: tmuxTmpdir };
  const tmux = (args) => execFileSync('tmux', ['-S', sock, ...args], { env, encoding: 'utf8', timeout: 10000 }).trim();
  fs.mkdirSync(path.dirname(sock), { mode: 0o700, recursive: true });
  const name = uniqueSessionName('scratch-reaper');
  tmux(['new-session', '-d', '-s', name, 'sleep 120']);
  const pids = tmux(['list-panes', '-a', '-F', '#{pid} #{pane_pid}']).split(/\s+/).map(Number);
  assert.ok(pids.length === 2 && pids.every((pid) => pid > 1 && isAlive(pid)), 'tmux and its pane are running');
  return pids;
}

/**
 * Run `check` against a real harness in a process of its own, with a tmux
 * server on its private socket. The harness makes its directories inside a
 * folder of this test's own, except that the tmux folder may be elsewhere: a
 * socket path has a length limit. So the tmux folder is counted by the path the
 * harness gives for it, and no shared folder is ever listed.
 * @param {function({harness: import('node:child_process').ChildProcess, scratch: object, pids: number[], left: function(): string[]}): Promise<void>} check -
 *   `scratch` is what the harness gives its callback; `pids` are tmux and its
 *   pane; `left()` lists the harness's directories that still exist.
 * @returns {Promise<void>}
 */
async function withHarness(check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-'));
  const harness = spawn(process.execPath, ['-e', `require(${JSON.stringify(HARNESS)}).withScratchServer(async (scratch) => {
    console.log(JSON.stringify(scratch));
    await new Promise(() => { setInterval(() => {}, 1000); }); // busy, as a harness that drives a browser is
  })`], { env: { ...process.env, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'inherit'] });
  let pids = [];
  let scratch = {};
  const left = () => [...new Set([...fs.readdirSync(dir).map((name) => path.join(dir, name)), scratch.tmuxTmpdir])].filter((entry) => entry && fs.existsSync(entry));
  try {
    scratch = JSON.parse(await new Promise((resolve, reject) => {
      harness.stdout.once('data', resolve);
      harness.once('exit', () => reject(new Error('the harness ended before its server was ready')));
    }));
    pids = startTmux(scratch.tmuxTmpdir);
    assert.equal(left().length, 4, 'the harness made its four directories');
    await check({ harness, scratch, pids, left });
  } finally {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ } }
    harness.kill('SIGKILL');
    for (const entry of [dir, scratch.tmuxTmpdir].filter(Boolean)) fs.rmSync(entry, { recursive: true, force: true });
  }
}

describe('a scratch harness that is killed (#3928)', { concurrency: true }, () => {
  for (const signal of ['SIGKILL', 'SIGHUP']) {
    it(`${signal}: the server, its tmux server, the pane and every directory go`, () => withHarness(async ({ harness, scratch, pids, left }) => {
      harness.kill(signal);
      await until(() => left().length === 0, 20000);
      assert.deepEqual(left(), [], 'no directory is left');
      assert.deepEqual(pids.map(isAlive), [false, false], 'tmux and its pane are gone');
      await assert.rejects(fetch(scratch.baseUrl), 'the server is gone');
    }));
  }

  it('a scratch home that is gone while the harness lives ends only the server: the harness cleans up itself', () => withHarness(async ({ harness, scratch, pids, left }) => {
    fs.rmSync(scratch.homeDir, { recursive: true, force: true });
    await until(() => fetch(scratch.baseUrl).then(() => false, () => true), 10000);
    await assert.rejects(fetch(scratch.baseUrl), 'the server is gone');
    await sleep(1000); // the cleanup takes a fraction of this
    assert.deepEqual(pids.map(isAlive), [true, true], 'tmux is left to the harness');
    assert.ok(fs.existsSync(scratch.projectsDir) && fs.existsSync(scratch.tmuxTmpdir), 'and so are its directories');
    harness.kill('SIGTERM');
    await until(() => left().length === 0, 20000);
    assert.deepEqual([left(), pids.map(isAlive)], [[], [false, false]]);
  }));
});

describe('harnessDirs: only what a harness made is ever removed (#3928)', () => {
  /**
   * The four directories of a harness, and the environment its server gets.
   * @param {function({dir: string, env: object, projects: string}): void} check
   */
  function withDirs(check) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-reaper-dirs-'));
    const make = (kind) => fs.mkdtempSync(path.join(dir, `tc-scratch-${kind}-`));
    try {
      const projects = make('projects');
      const env = { TANGLECLAW_HOME: make('home'), HOME: make('os-home'), TMUX_TMPDIR: make('tmux') };
      fs.writeFileSync(path.join(env.TANGLECLAW_HOME, 'config.json'), JSON.stringify({ projectsDir: projects }));
      check({ dir, env, projects });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('names all four, the projects directory from the scratch config', () => {
    withDirs(({ env, projects }) => {
      assert.deepEqual(reaper.harnessDirs(env), {
        tmux: env.TMUX_TMPDIR,
        all: [env.TANGLECLAW_HOME, projects, env.HOME, env.TMUX_TMPDIR]
      });
    });
  });

  it('leaves out every directory that is not the harness\'s own, whichever variable names it', () => {
    withDirs(({ dir, env, projects }) => {
      const own = path.join(dir, 'Projects');
      fs.mkdirSync(own);
      const link = path.join(dir, 'tc-scratch-tmux-aaaaaa');
      fs.symlinkSync(own, link);
      const file = path.join(dir, 'tc-scratch-tmux-bbbbbb');
      fs.writeFileSync(file, '');
      const wrong = [undefined, '', '/', '/tmp', own, link, file, path.join(dir, 'tc-scratch-tmux-cccccc'),
        path.relative(process.cwd(), env.TMUX_TMPDIR), path.join(env.TMUX_TMPDIR, 'tmux-501'), projects];
      for (const value of wrong) {
        const dirs = reaper.harnessDirs({ ...env, TMUX_TMPDIR: value });
        assert.equal(dirs.tmux, null, `TMUX_TMPDIR=${value}`);
        assert.deepEqual(dirs.all, [env.TANGLECLAW_HOME, projects, env.HOME], `TMUX_TMPDIR=${value}`);
      }
      fs.writeFileSync(path.join(env.TANGLECLAW_HOME, 'config.json'), JSON.stringify({ projectsDir: own }));
      assert.deepEqual(reaper.harnessDirs({ ...env, HOME: os.homedir() }).all, [env.TANGLECLAW_HOME, env.TMUX_TMPDIR],
        'a projects directory and a home of the user\'s own');
    });
  });

  it('another user\'s directory is not the harness\'s', (t) => {
    withDirs(({ env }) => {
      const uid = process.getuid();
      t.mock.method(process, 'getuid', () => uid + 1);
      assert.deepEqual(reaper.harnessDirs(env), { tmux: null, all: [] });
    });
  });

  it('an empty environment, or a home without a readable config, removes nothing it cannot place', () => {
    assert.deepEqual(reaper.harnessDirs({}), { tmux: null, all: [] });
    withDirs(({ env }) => {
      fs.writeFileSync(path.join(env.TANGLECLAW_HOME, 'config.json'), '{');
      assert.deepEqual(reaper.harnessDirs(env).all, [env.TANGLECLAW_HOME, env.HOME, env.TMUX_TMPDIR]);
    });
  });
});

describe('start: the server ends even when the cleanup cannot stop it (#3928)', () => {
  /** A child process that has started and says nothing more. */
  const quietChild = () => Object.assign(new EventEmitter(), { unref() {} });

  it('when the cleanup never gets that far', async () => {
    await new Promise((resolve) => reaper.start(resolve, { spawn: quietChild, timeoutMs: 20 }));
  });

  it('at once when it cannot start', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = quietChild();
    let exits = 0;
    reaper.start(() => { exits += 1; }, { spawn: () => child });
    child.emit('error', new Error('EAGAIN'));
    assert.equal(exits, 1);
  });

  it('when starting it throws', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let exits = 0;
    assert.throws(() => reaper.start(() => { exits += 1; }, { spawn: () => { throw new Error('E2BIG'); } }), /E2BIG/);
    t.mock.timers.tick(5000);
    assert.equal(exits, 1);
  });
});
