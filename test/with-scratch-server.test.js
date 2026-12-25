'use strict';

/*
 * `scripts/with-scratch-server.js` (#2596, A473-A3's isolated browser-check
 * pass).
 *
 * The one property that matters most: a scratch server must never see the
 * operator's real `~/Documents/Projects` or real database (#2604). The
 * "real server up and answering" tests here spawn an actual child process
 * and do real network I/O, so they belong in the medium tier, not small.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execSync, execFile, execFileSync } = require('node:child_process');
const net = require('node:net');

const scratch = require('../scripts/with-scratch-server');
const tmux = require('../lib/tmux');
const { uniqueSessionName } = require('./_tmux-session-names');

/**
 * Find a process whose PPID is `parentPid` and whose command line mentions
 * `needle`, by shelling out to `ps` -- this test needs to find the real OS
 * child the harness (not this test) spawned, so there is no API to ask
 * instead.
 * @param {number} parentPid
 * @param {string} needle
 * @returns {number|null}
 */
function findChildPid(parentPid, needle) {
  const out = execSync('ps -Ao pid,ppid,command').toString();
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, ppid, command] = m;
    if (Number(ppid) === parentPid && command.includes(needle)) return Number(pid);
  }
  return null;
}

/**
 * Whether a pid is still alive, probed with signal 0 (sends nothing, just
 * checks permission/existence).
 * @param {number} pid
 * @returns {boolean}
 */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * GET a URL and parse the body as JSON.
 * @param {string} url
 * @returns {Promise<any>}
 */
function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    }).on('error', reject);
  });
}

describe('seedConfig', () => {
  it('writes a config.json naming the isolated projectsDir, setupComplete true, and bindAllInterfaces false (#3666)', () => {
    const homeDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tc-scratch-seed-test-'));
    try {
      scratch.seedConfig(homeDir, '/some/isolated/projects');
      const written = JSON.parse(fs.readFileSync(path.join(homeDir, 'config.json'), 'utf8'));
      assert.equal(written.projectsDir, '/some/isolated/projects');
      assert.equal(written.setupComplete, true);
      // #3666: explicit, not left to lib/bind-policy.js's legacy-install
      // migration heuristic -- a setupComplete:true config with no
      // bindAllInterfaces key is indistinguishable from a real legacy
      // install and can resolve to a wide bind depending on store.hasPriorUse()
      // timing at boot.
      assert.equal(written.bindAllInterfaces, false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('sanitizeEnv (#3666)', () => {
  it('strips every TANGLECLAW_* variable and TMUX, keeping everything else', () => {
    const out = scratch.sanitizeEnv({
      PATH: '/usr/bin',
      HOME: '/Users/operator',
      TMUX: '/private/tmp/tmux-501/tc-tcc,1234,0',
      TANGLECLAW_API: 'http://localhost:3102',
      TANGLECLAW_PROJECT_ID: 'proj-live',
      TANGLECLAW_LAUNCH_ID: 'launch-live',
      TANGLECLAW_BRIDGE_CREDENTIAL: 'super-secret',
      TANGLECLAW_HOME: '/Users/operator/.tangleclaw'
    });
    assert.deepEqual(out, { PATH: '/usr/bin', HOME: '/Users/operator' });
  });

  it('returns a new object and does not mutate its input', () => {
    const input = { TMUX: 'x', TANGLECLAW_API: 'y', PATH: '/usr/bin' };
    const out = scratch.sanitizeEnv(input);
    assert.notEqual(out, input);
    assert.deepEqual(input, { TMUX: 'x', TANGLECLAW_API: 'y', PATH: '/usr/bin' });
  });

  it('is a no-op on an env with neither TMUX nor any TANGLECLAW_* key', () => {
    const input = { PATH: '/usr/bin', LANG: 'en_US.UTF-8' };
    assert.deepEqual(scratch.sanitizeEnv(input), input);
  });
});

describe('freePort', () => {
  it('resolves a port number and releases the probe socket', async () => {
    const port = await scratch.freePort();
    assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  });
});

describe('waitForReady', () => {
  it('resolves once a listener answers, whatever its status code', async () => {
    const http2 = require('node:http');
    const srv = http2.createServer((req, res) => { res.writeHead(404); res.end(); });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
      await scratch.waitForReady(port, 2000);
    } finally {
      srv.close();
    }
  });

  it('rejects on timeout when nothing is listening', async () => {
    // A port nothing listens on; connection refused every attempt.
    const deadPort = await scratch.freePort();
    await assert.rejects(
      () => scratch.waitForReady(deadPort, 300),
      /never answered within 300ms/
    );
  });
});

describe('withScratchServer: a real isolated server, start to finish', () => {
  it('spawns, answers, reports its own isolated projectsDir, and cleans up on success', async () => {
    let seenHomeDir;
    let seenProjectsDir;
    let seenTmuxDir;
    // #3913 (A6 test 4): with no socket under tmuxTmpdir, tmux is never invoked.
    const argv = [];
    const io = { execFile: (file, args, opts, cb) => { argv.push([file, ...args]); return execFile(file, args, opts, cb); } };
    const result = await scratch.withScratchServer(async ({ baseUrl, homeDir, projectsDir, tmuxTmpdir }) => {
      seenHomeDir = homeDir;
      seenProjectsDir = projectsDir;
      seenTmuxDir = tmuxTmpdir;
      assert.ok(fs.existsSync(tmuxTmpdir), 'tmuxTmpdir (#3913, A5) must exist while the callback runs');
      assert.ok(fs.existsSync(homeDir), 'homeDir must exist while the callback runs');
      assert.ok(fs.existsSync(projectsDir), 'projectsDir must exist while the callback runs');
      assert.notEqual(projectsDir, '~/Documents/Projects');

      const config = await getJson(`${baseUrl}/api/config`);
      // The deciding assertion (#2604): the server's OWN reported config,
      // not just the file this helper wrote, names the isolated directory.
      assert.equal(config.projectsDir, projectsDir, 'the running server must report the isolated projectsDir, proving it actually loaded it');
      // #3666: the server's OWN bind classification, not just the file this
      // helper wrote, must read loopback-only -- confirms the explicit
      // `bindAllInterfaces: false` seed actually took effect at boot, rather
      // than being overridden by the legacy-install migration heuristic.
      assert.equal(config.bindAllInterfaces, false, 'the running server must report bindAllInterfaces: false');
      assert.equal(config.bindState.wide, false, 'the running server must classify its own bind as loopback-only, not wide');
      assert.equal(config.bindState.grace, false, 'a scratch server must never read as a legacy install in the wide-bind grace state');
      return 'callback-return-value';
    }, { io });
    assert.equal(result, 'callback-return-value', 'withScratchServer resolves to the callback\'s own return value');
    assert.equal(fs.existsSync(seenHomeDir), false, 'homeDir must be removed after teardown');
    assert.equal(fs.existsSync(seenProjectsDir), false, 'projectsDir must be removed after teardown');
    assert.equal(fs.existsSync(seenTmuxDir), false, 'tmuxTmpdir must be removed after teardown');
    assert.deepEqual(argv.filter((a) => a[0] === 'tmux'), [], 'no socket under tmuxTmpdir: tmux was never invoked (#3913, A6 test 4)');
  });

  it('tears down (process killed, temp dirs removed) even when the callback throws', async () => {
    let seenHomeDir;
    await assert.rejects(
      scratch.withScratchServer(async ({ homeDir }) => {
        seenHomeDir = homeDir;
        throw new Error('deliberate callback failure');
      }),
      /deliberate callback failure/
    );
    assert.equal(fs.existsSync(seenHomeDir), false, 'homeDir must still be removed after a thrown callback');
  });

  it('a seed that throws starts no server and leaves no directory behind (#4034)', async () => {
    let seen;
    await assert.rejects(
      scratch.withScratchServer(async () => assert.fail('the server must not start'), {
        seed: (dirs) => { seen = dirs; throw new Error('deliberate seed failure'); }
      }),
      /deliberate seed failure/
    );
    assert.deepEqual([fs.existsSync(seen.homeDir), fs.existsSync(seen.projectsDir)], [false, false]);
  });

  it('each run gets its own fresh, distinct temp directories', async () => {
    const seen = [];
    for (let i = 0; i < 2; i++) {
      await scratch.withScratchServer(async ({ homeDir, projectsDir }) => {
        seen.push({ homeDir, projectsDir });
      });
    }
    assert.notEqual(seen[0].homeDir, seen[1].homeDir);
    assert.notEqual(seen[0].projectsDir, seen[1].projectsDir);
  });
});

describe('withScratchServer: SIGINT/SIGTERM teardown leaves zero leaked tc-scratch-* directories (#3754)', () => {
  /**
   * The full path of every `tc-scratch-*` directory one helper process has on
   * disk now: those in its own `TMPDIR`, and the tmux folder it named, which is
   * in `/tmp` when the temp root's path is too long (#4015). Never a listing of
   * a shared root, so a scratch server another test is running at the same time
   * is not counted (#4080).
   * @param {string} dir - The helper's `TMPDIR`
   * @param {string} helperOut - What the helper has printed, `tmux:<path>` included
   * @returns {string[]}
   */
  function scratchEntries(dir, helperOut) {
    const own = fs.readdirSync(dir).filter((n) => n.startsWith('tc-scratch-')).map((n) => path.join(dir, n));
    const tmuxDir = /^tmux:(.+)$/m.exec(helperOut);
    return [...new Set(tmuxDir ? [...own, tmuxDir[1]] : own)].filter((entry) => fs.existsSync(entry));
  }

  /**
   * Spawn a helper process that calls the real `withScratchServer` and
   * parks forever (the same simulated-harness shape as the orphan
   * self-termination test below), send it `signal` once its scratch
   * server is up, and prove every `tc-scratch-*` directory THIS run
   * created is gone once the helper exits. The helper's `TMPDIR` is its
   * own `helperDir` and it names its tmux folder, so the count never sees
   * another concurrent test's (#4080).
   * @param {'SIGINT'|'SIGTERM'} signal
   * @returns {Promise<void>}
   */
  async function assertSignalLeavesNoLeak(signal) {
    const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-scratch-sigtest-helper-${signal}-`));
    const helperFile = path.join(helperDir, 'helper.js');
    const scratchModulePath = path.join(__dirname, '..', 'scripts', 'with-scratch-server.js');
    fs.writeFileSync(helperFile, [
      `const { withScratchServer } = require(${JSON.stringify(scratchModulePath)});`,
      'withScratchServer(async ({ tmuxTmpdir }) => {',
      "  process.stdout.write(`tmux:${tmuxTmpdir}\\nready\\n`);",
      '  await new Promise(() => {});', // only the signal below ends this
      '}).catch(() => {});'
    ].join('\n'));

    // TMPDIR scopes the helper's `os.tmpdir()` to helperDir, so its homeDir,
    // projectsDir and osHomeDir are made there, and its tmuxTmpdir there or in
    // `/tmp` (#4015). A scratch server another test runs at the same time is in
    // a shared root, which the counts below never list (#4080).
    const helper = spawn(process.execPath, [helperFile], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: helperDir } });
    let helperOut = '';
    helper.stdout.on('data', (d) => { helperOut += d.toString(); });

    try {
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 20000;
        const check = () => {
          if (helperOut.includes('ready')) { resolve(); return; }
          if (Date.now() > deadline) { reject(new Error('helper process never reported ready')); return; }
          setTimeout(check, 100);
        };
        check();
      });

      const created = scratchEntries(helperDir, helperOut);
      assert.ok(created.length >= 4, `expected at least 4 tc-scratch-* dirs of the helper's own, saw ${created.length}: ${created.join(', ')}`);

      helper.kill(signal);

      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const check = () => {
          if (helper.exitCode !== null || helper.signalCode !== null) { resolve(); return; }
          if (Date.now() > deadline) { reject(new Error(`helper never exited after ${signal}`)); return; }
          setTimeout(check, 100);
        };
        check();
      });

      const stillPresent = scratchEntries(helperDir, helperOut);
      assert.deepEqual(stillPresent, [], `every tc-scratch-* dir this run created must be gone after ${signal} teardown`);
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) {
        try { helper.kill('SIGKILL'); } catch (_err) { /* already gone */ }
      }
      for (const entry of [...scratchEntries(helperDir, helperOut), helperDir]) fs.rmSync(entry, { recursive: true, force: true });
    }
  }

  it('SIGINT to the harness removes every tc-scratch-* temp directory it created, zero leaked', async () => {
    await assertSignalLeavesNoLeak('SIGINT');
  });

  it('SIGTERM to the harness removes every tc-scratch-* temp directory it created, zero leaked', async () => {
    await assertSignalLeavesNoLeak('SIGTERM');
  });

  it('a second SIGINT while the first teardown is still in flight does not race ahead of fs.rmSync -- zero leaked (#3754 R1 REVISE)', async () => {
    const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-sigtest-helper-double-'));
    const helperFile = path.join(helperDir, 'helper.js');
    const scratchModulePath = path.join(__dirname, '..', 'scripts', 'with-scratch-server.js');
    fs.writeFileSync(helperFile, [
      `const { withScratchServer } = require(${JSON.stringify(scratchModulePath)});`,
      'withScratchServer(async ({ tmuxTmpdir }) => {',
      "  process.stdout.write(`tmux:${tmuxTmpdir}\\nready\\n`);",
      '  await new Promise(() => {});', // only the signals below end this
      '}).catch(() => {});'
    ].join('\n'));

    // The helper's TMPDIR is its own helperDir, as in the single-signal
    // tests above, so the counts below see only this run's dirs (#4080).
    const helper = spawn(process.execPath, [helperFile], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: helperDir } });
    let helperOut = '';
    helper.stdout.on('data', (d) => { helperOut += d.toString(); });

    try {
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 20000;
        const check = () => {
          if (helperOut.includes('ready')) { resolve(); return; }
          if (Date.now() > deadline) { reject(new Error('helper process never reported ready')); return; }
          setTimeout(check, 100);
        };
        check();
      });

      const created = scratchEntries(helperDir, helperOut);
      assert.ok(created.length >= 4, `expected at least 4 tc-scratch-* dirs of the helper's own, saw ${created.length}: ${created.join(', ')}`);

      // Fire a SECOND SIGINT a short, fixed delay after the first -- long
      // enough for the first signal to be delivered and its handler to
      // start (setting the in-flight cleanup state), far short of either
      // the real child's exit or SHUTDOWN_GRACE_MS. This reproduces the
      // race deterministically rather than by luck: a repeat call that
      // merely early-returns resolves on the very next microtask, so its
      // `process.exit(0)` always wins against the first call's
      // macrotask-gated `fs.rmSync` below -- every run, not only
      // sometimes -- which is exactly what made the single-signal tests
      // above blind to this bug.
      helper.kill('SIGINT');
      await new Promise((r) => setTimeout(r, 50));
      helper.kill('SIGINT');

      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const check = () => {
          if (helper.exitCode !== null || helper.signalCode !== null) { resolve(); return; }
          if (Date.now() > deadline) { reject(new Error('helper never exited after double SIGINT')); return; }
          setTimeout(check, 100);
        };
        check();
      });

      const stillPresent = scratchEntries(helperDir, helperOut);
      assert.deepEqual(stillPresent, [], 'every tc-scratch-* dir this run created must be gone even after a second SIGINT lands mid-teardown');
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) {
        try { helper.kill('SIGKILL'); } catch (_err) { /* already gone */ }
      }
      for (const entry of [...scratchEntries(helperDir, helperOut), helperDir]) fs.rmSync(entry, { recursive: true, force: true });
    }
  });
});

describe('withScratchServer: orphan self-termination (#3315)', () => {
  it('the scratch server.js child self-terminates within a few seconds when its harness is SIGKILLed', async () => {
    // A minimal helper process that itself calls the real withScratchServer
    // and then parks forever -- simulating the actual harness this bug
    // comes from. SIGKILLing THIS helper (not this test process) skips its
    // `finally` entirely, exactly like a killed pane/agent, so the question
    // becomes: does the orphaned grandchild (the real server.js) notice on
    // its own and exit?
    const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-orphan-helper-'));
    const helperFile = path.join(helperDir, 'helper.js');
    const scratchModulePath = path.join(__dirname, '..', 'scripts', 'with-scratch-server.js');
    fs.writeFileSync(helperFile, [
      `const { withScratchServer } = require(${JSON.stringify(scratchModulePath)});`,
      'withScratchServer(async ({ tmuxTmpdir }) => {',
      "  process.stdout.write(`tmux:${tmuxTmpdir}\\nready\\n`);",
      '  await new Promise(() => {});', // never resolves -- SIGKILL is the only way out
      '}).catch(() => {});'
    ].join('\n'));

    // A harness killed with SIGKILL cannot remove its directories, so they are
    // made inside this test's own, which the `finally` below removes (#3997).
    // The tmux folder can be in `/tmp` instead (#4015), so the helper names it.
    const helper = spawn(process.execPath, [helperFile], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: helperDir } });
    let helperOut = '';
    helper.stdout.on('data', (d) => { helperOut += d.toString(); });

    try {
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 20000;
        const check = () => {
          if (helperOut.includes('ready')) { resolve(); return; }
          if (Date.now() > deadline) { reject(new Error('helper process never reported ready')); return; }
          setTimeout(check, 100);
        };
        check();
      });

      const childPid = findChildPid(helper.pid, 'server.js');
      assert.ok(childPid, 'the real scratch server.js process must be discoverable as the helper\'s own OS child');
      assert.ok(isAlive(childPid), 'the scratch server.js child must be alive before the harness is killed');

      helper.kill('SIGKILL');

      // server.js's scratch-mode watchdog polls parent liveness every
      // ~1000ms -- give it up to 5s, per the acceptance criterion.
      const deadline = Date.now() + 5000;
      let alive = true;
      while (Date.now() < deadline) {
        alive = isAlive(childPid);
        if (!alive) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(alive, false, 'the orphaned scratch server.js child must self-terminate within 5s of its harness dying');
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) {
        try { helper.kill('SIGKILL'); } catch (_err) { /* already gone */ }
      }
      fs.rmSync(helperDir, { recursive: true, force: true });
      const tmuxDir = /^tmux:(.+)$/m.exec(helperOut);
      if (tmuxDir) fs.rmSync(tmuxDir[1], { recursive: true, force: true });
    }
  });
});

describe('withScratchServer: programs the server left running are stopped before its directories go (#3997)', () => {
  /**
   * Run the harness with a server that starts one more program, too late for
   * the teardown's own SIGTERM. That program is slow to end: it ignores
   * SIGTERM and runs on for half a second. Then it writes into the scratch
   * home the way `gh` does when it starts, which creates the directory again
   * if it is gone by then.
   * @param {string} when - Code run inside the server; it calls `startLate()`.
   * @param {function({env: object}): Promise<any>} run - Runs the harness with these options.
   * @returns {Promise<{pid: number, home: string}>} The late program, and the scratch home it was given.
   */
  async function runWithLateProgram(when, run) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-late-program-'));
    const report = path.join(dir, 'late.json');
    const preload = path.join(dir, 'preload.js');
    const program = 'trap "" TERM; sleep 0.5; mkdir -p "$HOME/.local/state/gh" && : > "$HOME/.local/state/gh/device-id"';
    fs.writeFileSync(preload, [
      "if (/server\\.js$/.test(process.argv[1] || '')) {",
      '  const startLate = () => {',
      `    const late = require('node:child_process').spawn('sh', ['-c', ${JSON.stringify(program)}], { stdio: 'ignore' });`,
      `    require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: late.pid, home: process.env.HOME }));`,
      '  };',
      `  ${when}`,
      '}'
    ].join('\n'));
    const nodeOptions = [process.env.NODE_OPTIONS, `--require ${JSON.stringify(preload)}`].filter(Boolean).join(' ');
    try {
      await run({ env: { ...process.env, NODE_OPTIONS: nodeOptions } });
      return JSON.parse(fs.readFileSync(report, 'utf8'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('a program the server starts after the stop signal is gone once the harness resolves, and the scratch home stays removed', async () => {
    const late = await runWithLateProgram("process.prependListener('SIGTERM', startLate);",
      (opts) => scratch.withScratchServer(async () => {}, opts));
    assert.equal(isAlive(late.pid), false, 'the harness waited until the late program had ended');
    assert.equal(fs.existsSync(late.home), false, 'the scratch home is gone');
  });

  it('the same when the server ends by itself before it answers', async () => {
    const late = await runWithLateProgram('startLate(); process.exit(3);',
      (opts) => assert.rejects(scratch.withScratchServer(async () => {}, opts), /exited before answering \(code 3/));
    assert.equal(isAlive(late.pid), false);
    assert.equal(fs.existsSync(late.home), false);
  });

  /**
   * Start a shell script in a process group of its own, wait until it says
   * `ready`, and hand it to `stopServerGroup`.
   * @param {string} script
   * @param {number} graceMs
   * @returns {Promise<{pid: number, stopped: boolean, out: string}>} What it printed after `ready` is in `out`.
   */
  async function stopScript(script, graceMs) {
    const child = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const closed = new Promise((resolve) => { child.once('close', resolve); });
    try {
      await new Promise((resolve) => { child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) resolve(); }); });
      const stopped = await scratch.stopServerGroup(child.pid, graceMs);
      if (stopped) await closed;
      return { pid: child.pid, stopped, out: out.replace('ready\n', '') };
    } finally {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  it('SIGTERM comes first, so a program can still clean up after itself', async () => {
    const { pid, stopped, out } = await stopScript('trap "echo cleaned up; exit" TERM; echo ready; while :; do sleep 0.05; done', 5000);
    assert.equal(stopped, true);
    assert.equal(out, 'cleaned up\n');
    assert.equal(isAlive(pid), false);
  });

  it('a program that ignores SIGTERM is killed after the grace', async () => {
    const { pid, stopped } = await stopScript('trap "" TERM; echo ready; while :; do sleep 0.05; done', 100);
    assert.equal(stopped, true);
    assert.equal(isAlive(pid), false);
  });
});

describe('withScratchServer: every tmux socket path fits the operating system\'s limit (#4015)', () => {
  /** The path tmux itself uses for the longer of the two servers' sockets: it resolves links first. */
  const longestSocket = (dir) => path.join(fs.realpathSync(dir), `tmux-${process.getuid()}`, 'tangleclaw-tcc-authorized');

  it('makes the tmux folder in the temp root when the path fits there, and in /tmp when it does not', () => {
    const base = fs.mkdtempSync('/tmp/tc-scratch-root-');
    const long = path.join(base, 'x'.repeat(60));
    fs.mkdirSync(long);
    const made = [];
    try {
      for (const root of [base, long]) made.push(scratch.makeTmuxTmpdir(root));
      assert.deepEqual(made.map((dir) => path.dirname(dir)), [base, '/tmp']);
      for (const dir of made) {
        assert.ok(Buffer.byteLength(longestSocket(dir)) <= 103, `macOS allows 103 bytes: ${longestSocket(dir)}`);
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'only this user can open it');
      }
    } finally {
      for (const dir of [...made, base]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets TangleClaw confirm that a session on the scratch tmux server was stopped, which is how it stops the Project Master', async () => {
    const saved = process.env.TMUX_TMPDIR;
    await scratch.withScratchServer(async ({ tmuxTmpdir }) => {
      const sock = path.join(tmuxTmpdir, `tmux-${process.getuid()}`, 'default');
      fs.mkdirSync(path.dirname(sock), { mode: 0o700, recursive: true });
      const name = uniqueSessionName('scratch-stop');
      execFileSync('tmux', ['-S', sock, '-f', '/dev/null', 'new-session', '-d', '-s', name, 'sleep 120'], { env: scratch.sanitizeEnv(process.env), timeout: 10000, stdio: 'ignore' });
      process.env.TMUX_TMPDIR = tmuxTmpdir;
      try {
        // false when either tmux server gives no usable answer: the route then says MASTER_LIVENESS_UNKNOWN.
        assert.equal(tmux.killSession(name), true);
      } finally {
        if (saved === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = saved;
      }
    });
  });
});

describe('withScratchServer: the scratch tmux server and its panes are stopped at teardown (#3913, A6822-LA-WAVE6)', () => {
  /** The environment a scratch-owned tmux call runs with: the harness's sanitized env plus its own TMUX_TMPDIR. */
  const tmuxEnvFor = (tmuxTmpdir) => ({ ...scratch.sanitizeEnv(process.env), TMUX_TMPDIR: tmuxTmpdir });
  /** One tmux call against one socket, by bare name on PATH (through the lane's role-guard wrapper). */
  const tmuxAt = (sock, args, env) => execFileSync('tmux', ['-S', sock, ...args], { env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  /**
   * Start a detached tmux server at `sock` running `command` in one pane and
   * return the server pid and the pane pid, the way `list-panes` reports them.
   * @param {string} sock
   * @param {object} env
   * @param {string} [command]
   * @returns {{server: number, pane: number}}
   */
  function startProbe(sock, env, command = 'sleep 120') {
    fs.mkdirSync(path.dirname(sock), { mode: 0o700, recursive: true });
    // The session lives on the scratch server's own socket (never the host's),
    // and its name still comes from the factory, as every real session in a test does (#1983).
    const name = uniqueSessionName('scratch-probe');
    tmuxAt(sock, ['new-session', '-d', '-s', name, command], env);
    const [server, pane] = tmuxAt(sock, ['list-panes', '-a', '-F', '#{pid} #{pane_pid}'], env).split(/\s+/).map(Number);
    assert.ok(Number.isInteger(server) && server > 1 && Number.isInteger(pane) && pane > 1, 'the probe server and its pane have pids');
    return { server, pane };
  }
  /** Poll until none of `pids` is alive or `ms` has passed. */
  async function waitDead(pids, ms) {
    const deadline = Date.now() + ms;
    while (pids.some(isAlive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }
  /** A recording `execFile` seam that still runs the real command. */
  const recordingIo = (argv) => ({ execFile: (file, args, opts, cb) => { argv.push([file, ...args]); return execFile(file, args, opts, cb); } });
  /** The production socket path inside a scratch TMUX_TMPDIR: `tmux-<uid>/default`. */
  const productionSocket = (tmuxTmpdir) => path.join(tmuxTmpdir, `tmux-${process.getuid()}`, 'default');

  it('(1) a tmux server started at the production socket path under the scratch TMUX_TMPDIR is gone, with its pane, once the callback resolves; every tmux call addressed it by -S (A6 1 + 5)', async () => {
    const argv = [];
    let ids;
    let seenTmuxDir;
    await scratch.withScratchServer(async ({ tmuxTmpdir }) => {
      seenTmuxDir = tmuxTmpdir;
      ids = startProbe(productionSocket(tmuxTmpdir), tmuxEnvFor(tmuxTmpdir));
      assert.ok(isAlive(ids.server) && isAlive(ids.pane), 'the probe is running while the callback runs');
    }, { io: recordingIo(argv) });
    await waitDead([ids.server, ids.pane], 2000);
    assert.equal(isAlive(ids.server), false, 'the scratch tmux server is dead');
    assert.equal(isAlive(ids.pane), false, 'the process in its pane is dead');
    assert.equal(fs.existsSync(seenTmuxDir), false, 'tmuxTmpdir is gone');
    const tmuxCalls = argv.filter((a) => a[0] === 'tmux');
    assert.ok(tmuxCalls.some((a) => a.includes('list-panes')) && tmuxCalls.some((a) => a.includes('kill-server')), 'list-panes then kill-server ran');
    for (const call of tmuxCalls) {
      assert.equal(call[1], '-S', `every tmux call names its socket first: ${call.join(' ')}`);
      assert.ok(call[2].startsWith(seenTmuxDir + path.sep), `the socket is inside tmuxTmpdir: ${call[2]}`);
      assert.ok(!call.includes('-L'), 'never -L');
    }
  });

  it('(2) the same teardown when the callback throws: server dead, pane dead, directory gone (A6 2)', async () => {
    let ids;
    let seenTmuxDir;
    await assert.rejects(scratch.withScratchServer(async ({ tmuxTmpdir }) => {
      seenTmuxDir = tmuxTmpdir;
      ids = startProbe(productionSocket(tmuxTmpdir), tmuxEnvFor(tmuxTmpdir));
      throw new Error('deliberate callback failure with a tmux server up');
    }), /deliberate callback failure/);
    await waitDead([ids.server, ids.pane], 2000);
    assert.equal(isAlive(ids.server), false);
    assert.equal(isAlive(ids.pane), false);
    assert.equal(fs.existsSync(seenTmuxDir), false);
  });

  it('(3) a symlink inside tmuxTmpdir to an OUTSIDE directory holding a real second tmux server is never followed: that server is still alive after teardown (A6 3)', async () => {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-probe-'));
    const outsideSock = path.join(probeDir, 'default');
    let outside;
    let inside;
    let seenTmuxDir;
    try {
      await scratch.withScratchServer(async ({ tmuxTmpdir }) => {
        seenTmuxDir = tmuxTmpdir;
        outside = startProbe(outsideSock, { ...scratch.sanitizeEnv(process.env), TMUX_TMPDIR: probeDir });
        fs.symlinkSync(probeDir, path.join(tmuxTmpdir, 'outside'));
        inside = startProbe(productionSocket(tmuxTmpdir), tmuxEnvFor(tmuxTmpdir));
      });
      await waitDead([inside.server, inside.pane], 2000);
      assert.equal(isAlive(inside.server), false, 'the inside server is stopped');
      assert.equal(isAlive(inside.pane), false);
      assert.equal(fs.existsSync(seenTmuxDir), false);
      assert.equal(isAlive(outside.server), true, 'the server behind the symlink was never addressed: still alive');
      assert.equal(isAlive(outside.pane), true, 'and so is its pane');
      assert.ok(fs.existsSync(outsideSock), 'its socket still exists');
    } finally {
      // The test owns the outside server: stop it the same way, then by pid if the wrapper refuses.
      try { tmuxAt(outsideSock, ['kill-server'], { ...scratch.sanitizeEnv(process.env), TMUX_TMPDIR: probeDir }); } catch { /* fall through */ }
      if (outside) {
        await waitDead([outside.server, outside.pane], 2000);
        for (const pid of [outside.pane, outside.server]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
        await waitDead([outside.server, outside.pane], 2000);
        assert.equal(isAlive(outside.server), false, 'the test cleaned its own outside server up');
      }
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
  });

  /**
   * A seam-driven teardown with no tmux at all: a real unix socket file under
   * tmuxTmpdir (so the walk finds one), `list-panes` answered by the seam with
   * the pids of detached `sleep` children this test owns, and a `kill-server`
   * that behaves as `behaviour` says.
   * @param {{killServer: 'refused'|'ok', listPanes?: 'enoent', ps?: Function, kill?: Function}} behaviour
   * @returns {Promise<{sleeps: number[], argv: string[][], tmuxDir: string}>}
   */
  async function seamRun(behaviour) {
    const sleeps = [];
    const argv = [];
    let tmuxDir;
    let listener = null;
    const io = {
      execFile: (file, args, opts, cb) => {
        argv.push([file, ...args]);
        if (file !== 'tmux') return execFile(file, args, opts, cb);
        if (args.includes('list-panes')) {
          if (behaviour.listPanes === 'enoent') return cb(Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }), '');
          return cb(null, sleeps.map((pid) => `${pid} ${pid}`).join('\n') + '\n');
        }
        if (args.includes('kill-server')) return cb(behaviour.killServer === 'ok' ? null : Object.assign(new Error('tmux: refused [TMUX_KILL_SERVER_FORBIDDEN]'), { code: 1 }), '');
        return cb(new Error(`unexpected tmux call ${args.join(' ')}`), '');
      },
      ps: behaviour.ps,
      kill: behaviour.kill
    };
    try {
      await scratch.withScratchServer(async ({ tmuxTmpdir }) => {
        tmuxDir = tmuxTmpdir;
        const sockDir = path.join(tmuxTmpdir, `tmux-${process.getuid()}`);
        fs.mkdirSync(sockDir, { mode: 0o700, recursive: true });
        listener = net.createServer();
        await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(path.join(sockDir, 'default'), resolve); });
        for (let i = 0; i < (behaviour.listPanes === 'enoent' ? 0 : 2); i++) {
          const child = spawn('sleep', ['120'], { detached: true, stdio: 'ignore' });
          child.unref();
          sleeps.push(child.pid);
        }
      }, { io });
    } finally {
      if (listener) await new Promise((resolve) => listener.close(() => resolve()));
    }
    return { sleeps, argv, tmuxDir };
  }

  it('(6a) a kill-server the wrapper refuses is not an error: the pids are still reaped through the signal path', async () => {
    const { sleeps, argv, tmuxDir } = await seamRun({ killServer: 'refused' });
    await waitDead(sleeps, 2000);
    assert.equal(sleeps.length, 2);
    for (const pid of sleeps) assert.equal(isAlive(pid), false, `pid ${pid} was reaped by signal`);
    assert.equal(fs.existsSync(tmuxDir), false);
    assert.ok(argv.some((a) => a[0] === 'tmux' && a.includes('kill-server')), 'kill-server was attempted first');
  });

  it('(6b) tmux entirely absent (ENOENT on list-panes): teardown completes without throwing and removes every directory', async () => {
    const { sleeps, tmuxDir } = await seamRun({ killServer: 'ok', listPanes: 'enoent' });
    assert.deepEqual(sleeps, []);
    assert.equal(fs.existsSync(tmuxDir), false);
  });

  it('(7) a pid whose start time changed between collection and escalation is never signalled (A6 7)', async () => {
    let lstartReads = 0;
    const signals = [];
    const realPs = (args) => { try { return execFileSync('ps', args, { encoding: 'utf8' }).trim(); } catch { return ''; } };
    const { sleeps, tmuxDir } = await seamRun({
      killServer: 'refused',
      // The first lstart read per pid says one thing, every later read another: the pid was reused.
      ps: (args) => (args.includes('lstart=') ? `T${(lstartReads++ < 2) ? 1 : 2}` : realPs(args)),
      kill: (pid, signal) => { if (signal === 0 || signal === undefined) return process.kill(pid, 0); signals.push([pid, signal]); return true; }
    });
    try {
      assert.deepEqual(signals, [], 'no SIGTERM or SIGKILL was sent to a pid whose identity changed');
      for (const pid of sleeps) assert.equal(isAlive(pid), true, `pid ${pid} was skipped, not signalled`);
      assert.equal(fs.existsSync(tmuxDir), false, 'the directories are still removed');
    } finally {
      for (const pid of sleeps) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  });

  it('(8) a job left in the background of a pane, in the shell\'s process group or in one of its own, is stopped too (#4095)', async () => {
    let jobs = [];
    try {
      await scratch.withScratchServer(async ({ tmuxTmpdir }) => {
        const list = path.join(tmuxTmpdir, 'jobs');
        const job = `nohup sleep 120 >/dev/null 2>&1 & echo $! >> '${list}'`;
        startProbe(productionSocket(tmuxTmpdir), tmuxEnvFor(tmuxTmpdir), `${job}; set -m; ${job}; exec sleep 120`);
        const read = () => (fs.existsSync(list) ? fs.readFileSync(list, 'utf8').trim().split('\n').map(Number) : []);
        for (const end = Date.now() + 5000; read().length < 2 && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
        jobs = read();
        assert.deepEqual(jobs.map(isAlive), [true, true], 'both jobs are running');
      });
      assert.deepEqual(jobs.map(isAlive), [false, false], 'neither outlives the harness');
    } finally {
      for (const pid of jobs) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ } }
    }
  });
});

describe('reapScratchTmux: what it says on stderr (#4095)', () => {
  /**
   * Run the teardown against one real socket file with a made-up tmux.
   * @param {object} t - The test context.
   * @param {object} io - Replaces the seam's calls.
   * @returns {Promise<{result: object, said: string, sock: string}>}
   */
  async function reapWith(t, io) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-reap-said-'));
    const sock = path.join(root, 'default');
    const listener = net.createServer();
    await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(sock, resolve); });
    let said = '';
    const write = t.mock.method(process.stderr, 'write', (text) => { said += text; return true; });
    try {
      const result = await scratch.reapScratchTmux({ tmuxTmpdir: root, childPid: 1, graceMs: 10,
        io: { kill: () => true, ps: () => '', readdirSync: fs.readdirSync, lstatSync: fs.lstatSync, ...io } });
      return { result, said, sock };
    } finally {
      write.mock.restore();
      await new Promise((resolve) => listener.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  /** What `execFile` reports for a call that ran into its timeout, and for a socket nobody listens on. */
  const timedOut = () => Object.assign(new Error('Command failed: tmux'), { killed: true, signal: 'SIGTERM', code: null });
  const noServer = () => Object.assign(new Error('no server running'), { killed: false, code: 1 });

  it('names a tmux server that answers neither call, because it may still run', async (t) => {
    const { said, sock } = await reapWith(t, { execFile: (file, args, opts, cb) => cb(timedOut(), '') });
    assert.match(said, /^scratch tmux teardown: .* did not answer within 3 s and may still run\n$/);
    assert.ok(said.includes(sock));
  });

  it('says nothing about a socket without a server, nor about one that is slow only once', async (t) => {
    const cases = { 'no server': [noServer, noServer], 'list-panes is slow': [timedOut, () => null], 'gone after a slow list-panes': [timedOut, noServer],
      'kill-server is slow, but the processes are known': [() => null, timedOut] };
    for (const [name, [list, kill]] of Object.entries(cases)) {
      const { said } = await reapWith(t, { execFile: (file, args, opts, cb) => cb((args.includes('kill-server') ? kill : list)(), '') });
      assert.equal(said, '', name);
    }
  });

  it('looks up neither the pid nor the terminal of a dead pane, which others may have by now', async (t) => {
    const looked = [];
    const { result } = await reapWith(t, {
      execFile: (file, args, opts, cb) => cb(null, args.includes('list-panes') ? '4242 5001 0 /dev/ttys901\n4242 5002 1 /dev/ttys902\n' : ''),
      ps: (args) => { if (args.includes('-t')) looked.push(args.at(-1)); return args.includes('-t') ? '5001\n5003' : ''; },
      kill: () => { throw new Error('ESRCH'); }
    });
    assert.deepEqual([result.pids, looked], [[4242, 5001, 5003], ['/dev/ttys901']]);
  });

  it('a process that ends while the teardown looks at it is not reported as a reused pid', async (t) => {
    const signals = [];
    let looks = 0;
    let ended = false;
    const { result, said } = await reapWith(t, {
      execFile: (file, args, opts, cb) => cb(null, args.includes('list-panes') ? '4242 4242\n' : ''),
      // Its start time is read once to know it by; at the second look it has just ended.
      ps: (args) => {
        if (!args.includes('lstart=')) return '';
        ended = ++looks > 1;
        return ended ? '' : 'Thu Dec 24 17:00:00 2026';
      },
      kill: (pid, signal) => { if (ended) throw new Error('ESRCH'); if (signal !== 0) signals.push(signal); return true; }
    });
    assert.deepEqual([result.skipped, result.survivors, signals, said], [[], [], [], '']);
  });

  it('a process that still runs but whose start time cannot be read is skipped and reported, never signalled', async (t) => {
    const signals = [];
    let looks = 0;
    const { result, said } = await reapWith(t, {
      execFile: (file, args, opts, cb) => cb(null, args.includes('list-panes') ? '4242 4242\n' : ''),
      ps: (args) => (args.includes('lstart=') && ++looks === 1 ? 'Thu Dec 24 17:00:00 2026' : ''),
      kill: (pid, signal) => { if (signal !== 0) signals.push(signal); return true; }
    });
    assert.deepEqual([result.skipped, signals], [[4242], []]);
    assert.match(said, /1 skipped .*\[4242\]/);
  });
});

describe('the harness as a command (#4095)', () => {
  /**
   * Start `node scripts/with-scratch-server.js` with its directories in a
   * folder of its own, act on it once its server is ready, and wait for its end.
   * The tmux folder may be elsewhere, because a socket path has a length limit,
   * so it is counted by the path the command prints.
   * @param {function(import('node:child_process').ChildProcess): void} act
   * @returns {Promise<{code: number|null, stderr: string, left: string[]}>} `left`: the directories still there.
   */
  async function runCommand(act) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-'));
    const harness = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'with-scratch-server.js')],
      { env: { ...process.env, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = setTimeout(() => harness.kill('SIGKILL'), 30000);
    let tmuxTmpdir;
    const left = () => [...new Set([...fs.readdirSync(dir).map((name) => path.join(dir, name)), tmuxTmpdir])].filter((entry) => entry && fs.existsSync(entry));
    try {
      let stderr = '';
      harness.stderr.on('data', (d) => { stderr += d; });
      harness.stdout.once('data', (said) => {
        [, tmuxTmpdir] = /^tmux: (.+)$/m.exec(said);
        assert.equal(left().length, 4, 'the harness made its four directories');
        act(harness);
      });
      const code = await new Promise((resolve) => harness.once('close', resolve));
      return { code, stderr, left: left() };
    } finally {
      clearTimeout(kill);
      for (const entry of [dir, tmuxTmpdir].filter(Boolean)) fs.rmSync(entry, { recursive: true, force: true });
    }
  }

  it('cleans up and fails when its server ends by itself', async () => {
    const { code, stderr, left } = await runCommand((harness) => process.kill(findChildPid(harness.pid, 'server.js'), 'SIGKILL'));
    assert.deepEqual([code, left], [1, []]);
    assert.match(stderr, /the scratch server ended by itself \(code null, signal SIGKILL\)/);
  });

  it('says nothing of the kind when it is asked to stop', async () => {
    const { code, stderr, left } = await runCommand((harness) => harness.kill('SIGINT'));
    assert.deepEqual([code, left], [0, []]);
    assert.doesNotMatch(stderr, /ended by itself/);
  });
});

describe('discoverScratchTmuxSockets / reapScratchTmux: the walk and the fast path (#3913, A1)', () => {
  it('collects only sockets, never follows a symlink even into a directory it could read, builds paths from the root, and stops at depth 4', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-walk-test-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-walk-outside-'));
    const listeners = [];
    const socketAt = async (file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const srv = net.createServer();
      await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(file, resolve); });
      listeners.push(srv);
    };
    try {
      await socketAt(path.join(root, 'tmux-501', 'default'));            // depth 2: found
      await socketAt(path.join(root, 'a', 'b', 'c', 'deep'));             // depth 4: found
      await socketAt(path.join(root, 'a', 'b', 'c', 'd', 'too-deep'));    // depth 5: beyond the cap
      await socketAt(path.join(outside, 'default'));                      // reachable only through links
      fs.writeFileSync(path.join(root, 'tmux-501', 'not-a-socket'), '');
      fs.symlinkSync(outside, path.join(root, 'linked-dir'));             // link to a directory holding a socket
      fs.symlinkSync(path.join(outside, 'default'), path.join(root, 'linked-socket')); // link straight to a socket
      const found = scratch.discoverScratchTmuxSockets(root, { readdirSync: fs.readdirSync, lstatSync: fs.lstatSync }).sort();
      assert.deepEqual(found, [path.join(root, 'a', 'b', 'c', 'deep'), path.join(root, 'tmux-501', 'default')].sort());
      assert.ok(found.every((f) => f.startsWith(root + path.sep)), 'every path is built from the root');
      // The fast path: no socket under an empty root means tmux is never invoked.
      const calls = [];
      const io = { execFile: (...a) => { calls.push(a); }, execFileSync: () => '', kill: () => true, ps: () => '', readdirSync: fs.readdirSync, lstatSync: fs.lstatSync };
      const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-walk-empty-'));
      const result = await scratch.reapScratchTmux({ tmuxTmpdir: empty, childPid: 1, io, graceMs: 10 });
      assert.deepEqual(result, { sockets: 0, pids: [], survivors: [], skipped: [] });
      assert.deepEqual(calls, []);
      fs.rmSync(empty, { recursive: true, force: true });
    } finally {
      for (const srv of listeners) await new Promise((resolve) => srv.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
