'use strict';

/*
 * What the stage runner does when the Testament pool drops out (#3959): it asks
 * the pool once more, and the local runs that then stand in for it take turns,
 * so an outage never starts several full suites on one machine at once.
 *
 * The retry and the order of things are held with stand-ins. The turns are held
 * with real processes, as the pre-push hooks of several checkouts are: what
 * matters there is what the operating system does, above all when one is killed.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stage = require('../scripts/test-stage');
const localTurn = require('../scripts/local-turn');
const { initRepo } = require('./_temp-repo');

const REPO = path.join(__dirname, '..');
/** Long enough for a process to start on a loaded machine; no test waits it out. */
const PATIENT = 60000;
/** What bypasses the pool, and so must not be set here. */
const BYPASS = ['CI', 'GITHUB_ACTIONS', 'TANGLECLAW_NO_TESTAMENT', 'TANGLECLAW_NO_LOCAL_TURN'];

const savedEnv = {};
beforeEach(() => { for (const k of BYPASS) { savedEnv[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of BYPASS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

/** A stream that keeps what is written to it. */
const sink = () => { let s = ''; return { write: (t) => { s += t; return true; }, text: () => s }; };

const OK = { status: 0, stdout: JSON.stringify({ status: 'ok' }) };
const PASS = { status: 0, stdout: JSON.stringify({ exit_code: 0, report: { counts: { passed: 1 } } }) };
const FAIL = { status: 1, stdout: JSON.stringify({ exit_code: 1, report: { items: [{ id: 'test/a.test.js::one' }] } }) };
/** An answer without a verdict. */
const error = (code, status = 75) => ({ status, stdout: JSON.stringify({ exit_code: status, status: code, error: { code } }) });
const LOST = error('connection_lost');

/**
 * A pool that gives the scripted answers in order, and what it was asked.
 * @param {object[]} answers - `spawnSync` results
 * @returns {{seam: object, asked: string[], left: function(): number}}
 */
function pool(answers) {
  const asked = [];
  const queue = answers.slice();
  return {
    asked,
    left: () => queue.length,
    seam: {
      bin: '/bin/true',
      sleep: (ms) => { asked.push(`wait ${ms}`); },
      spawnSync: (bin, argv) => {
        asked.push(argv.includes('--probe') ? 'probe' : 'run');
        assert.ok(queue.length > 0, `asked more often than expected: ${asked.join(', ')}`);
        return queue.shift();
      }
    }
  };
}

describe('a dropped pool connection is tried once more (#3959)', () => {
  /** Offload the small tier to a scripted pool. */
  const offload = (answers) => {
    const p = pool(answers);
    const out = sink();
    const err = sink();
    const verdict = stage.offloadTier('small', { root: REPO, out, err, testament: p.seam });
    assert.equal(p.left(), 0, `not everything was asked: ${p.asked.join(', ')}`);
    return { verdict, asked: p.asked, out: out.text(), err: err.text() };
  };
  const WAIT = `wait ${stage.POOL_RETRY_WAIT_MS}`;

  it('waits half a minute, probes, and takes the second run\'s verdict', () => {
    const passed = offload([OK, LOST, OK, PASS]);
    assert.deepEqual([passed.verdict, passed.asked], [0, ['probe', 'run', WAIT, 'probe', 'run']]);
    assert.match(passed.err, /^testament: pool run for small exited 75 \(connection_lost\); asking the pool again in 30 s$/m);
    assert.doesNotMatch(passed.err, /running locally/);
    const failed = offload([OK, LOST, OK, FAIL]);
    assert.equal(failed.verdict, 1, 'a failed second run is a verdict too');
    assert.match(failed.out, /test\/a\.test\.js::one/);
  });

  it('gives up after the second drop, and says so', () => {
    const { verdict, asked, err } = offload([OK, LOST, OK, LOST]);
    assert.deepEqual([verdict, asked], [null, ['probe', 'run', WAIT, 'probe', 'run']]);
    assert.equal(err.match(/asking the pool again/g).length, 1);
    assert.match(err, /^testament: pool run for small exited 75 \(connection_lost\); running locally$/m);
  });

  it('does not start a second run when the pool says it has no runner by then', () => {
    const { verdict, asked, err } = offload([OK, LOST, error('no_runner')]);
    assert.deepEqual([verdict, asked], [null, ['probe', 'run', WAIT, 'probe']]);
    assert.match(err, /^testament: pool unavailable for small \(no_runner\); running locally$/m);
  });

  it('does the same when it is the probe whose connection drops', () => {
    assert.deepEqual(offload([LOST, OK, PASS]).asked, ['probe', WAIT, 'probe', 'run']);
    assert.equal(offload([LOST, LOST]).verdict, null);
  });

  it('repeats nothing for any other answer: a verdict, a refusal, or a pool without runners', () => {
    for (const answers of [[OK, PASS], [OK, FAIL], [OK, error('batches_lost')], [OK, error('unknown_project', 2)], [error('no_runner')], [error('machine_not_set_up', 2)]]) {
      assert.ok(!offload(answers).asked.some((a) => a.startsWith('wait')), JSON.stringify(answers));
    }
  });

  it('really waits when no test stands in for the clock', () => {
    const real = Atomics.wait;
    const waits = [];
    Atomics.wait = (cells, index, value, ms) => { waits.push(ms); return 'timed-out'; };
    try {
      const { seam } = pool([OK, LOST, OK, PASS]);
      delete seam.sleep;
      assert.equal(stage.offloadTier('small', { root: REPO, out: sink(), err: sink(), testament: seam }), 0);
    } finally {
      Atomics.wait = real;
    }
    assert.deepEqual(waits, [stage.POOL_RETRY_WAIT_MS]);
  });
});

describe('a run that stands in for the pool takes its turn (#3959)', () => {
  const realTake = localTurn.take;
  afterEach(() => { localTurn.take = realTake; });

  /**
   * Place the small tier with a scripted pool and scripted turns, and list what happened in order.
   * @param {object[]} answers - The pool's answers
   * @param {boolean[]} waits - For each turn, whether it had to be waited for
   * @param {object} [more]
   * @param {boolean} [more.held] - Whether the turns were got, not given up
   * @param {Array<string|null>} [more.changes] - What the watch on the checkout answers, in order; null from then on
   * @returns {{verdict: number|null, events: string[], release: function(): any, files: string[]}}
   */
  function place(answers, waits, { held: got = true, changes = [] } = {}) {
    const p = pool(answers);
    const files = [];
    const err = sink();
    localTurn.take = (file, opts) => {
      files.push(file);
      assert.ok(waits.length > 0, 'more turns taken than expected');
      p.asked.push('turn');
      assert.equal(opts.what, `the small suite in ${path.basename(REPO)}`);
      assert.equal(opts.limitMs, stage.TESTAMENT_RUN_TIMEOUT_MS);
      let held = true;
      return { waited: waits.shift(), held: got, orphan: false, release: () => { if (!held) return false; held = false; p.asked.push('release'); return true; } };
    };
    const r = stage.placeTier('small', { root: REPO, out: sink(), err, changed: () => { p.asked.push('look'); return changes.shift() ?? null; }, testament: { ...p.seam, lockFile: '/some/lock' } });
    assert.deepEqual([p.left(), waits.length], [0, 0], p.asked.join(', '));
    return { ...r, events: p.asked, files, err: err.text() };
  }

  it('takes no turn when the pool has the verdict', () => {
    const { verdict, events } = place([OK, PASS], []);
    assert.deepEqual([verdict, events], [0, ['probe', 'run']]);
  });

  it('runs here at once when the place is free, and holds it until the run is over', () => {
    const { verdict, events, release, files } = place([error('no_runner')], [false]);
    assert.deepEqual([verdict, events, files], [null, ['probe', 'turn'], ['/some/lock']]);
    release();
    assert.deepEqual(events, ['probe', 'turn', 'release']);
  });

  it('asks the pool again after waiting, and leaves the place before it runs there', () => {
    const { verdict, events } = place([error('no_runner'), OK, PASS], [true]);
    assert.deepEqual([verdict, events], [0, ['probe', 'turn', 'look', 'probe', 'release', 'run']]);
  });

  it('keeps the place it waited for when the pool is still away', () => {
    const { verdict, events } = place([error('no_runner'), error('no_runner')], [true]);
    assert.deepEqual([verdict, events], [null, ['probe', 'turn', 'look', 'probe', 'look']]);
  });

  it('takes a new turn when the pool fails after all, and then runs here without asking again', () => {
    const { verdict, events } = place([error('no_runner'), OK, LOST], [true, true]);
    assert.deepEqual([verdict, events], [null, ['probe', 'turn', 'look', 'probe', 'release', 'run', 'turn', 'look']]);
  });

  it('keeps going without a turn once it has given up waiting, whatever the pool answers (#4200)', () => {
    const { verdict, events } = place([error('no_runner'), OK, LOST], [true], { held: false });
    assert.deepEqual([verdict, events], [null, ['probe', 'turn', 'look', 'probe', 'run', 'look']]);
  });

  it('is red when the checkout changed during a wait, also during the second one, and leaves the place (#4200)', () => {
    const why = 'the checkout changed while this run waited; push again';
    const first = place([error('no_runner')], [true], { changes: [why] });
    assert.deepEqual([first.verdict, first.events], [1, ['probe', 'turn', 'look', 'release']]);
    assert.match(first.err, /^local run: REFUSED: the checkout changed while this run waited; push again$/m);
    const second = place([error('no_runner'), OK, LOST], [true, true], { changes: [null, why] });
    assert.deepEqual([second.verdict, second.events.slice(-3)], [1, ['turn', 'look', 'release']]);
    const free = place([error('no_runner'), OK, LOST], [true, false], { changes: [null, why] });
    assert.deepEqual([free.verdict, free.events.slice(-3)], [1, ['turn', 'look', 'release']], 'the lost pool run took time too');
  });

  it('waits for nobody in CI, or when turns are switched off', () => {
    for (const [name, value, asks] of [['CI', 'true', []], ['GITHUB_ACTIONS', 'true', []], ['TANGLECLAW_NO_LOCAL_TURN', '1', ['probe']]]) {
      process.env[name] = value;
      const { verdict, events, err } = place(asks.map(() => error('no_runner')), []);
      assert.deepEqual([verdict, events], [null, asks], name);
      assert.equal(err.includes('taking no turn'), asks.length > 0, `${name}: the switch is said, CI is not`);
      if (asks.length) assert.doesNotMatch(place([OK, PASS], []).err, /taking no turn/, 'nothing to say when the pool took it');
      delete process.env[name];
    }
    Object.assign(process.env, { CI: 'true', TANGLECLAW_NO_LOCAL_TURN: '1' });
    assert.doesNotMatch(place([], []).err, /taking no turn/, 'nothing to say where no turn would be taken anyway');
  });

  it('takes its turn when it is told to run here, and never asks the pool, also after waiting (#4200)', () => {
    process.env.TANGLECLAW_NO_TESTAMENT = '1';
    for (const waited of [false, true]) {
      const { verdict, events, release } = place([], [waited]);
      release();
      assert.deepEqual([verdict, events], [null, waited ? ['turn', 'look', 'release'] : ['turn', 'release']]);
    }
  });

  it('uses the file all checkouts share, whatever a lane\'s own folders are; a test\'s own pool has none', () => {
    const files = [];
    localTurn.take = (file) => { files.push(file); return { waited: false, held: true, release: () => false }; };
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, TANGLECLAW_HOME: process.env.TANGLECLAW_HOME };
    const io = { root: REPO, out: sink(), err: sink() };
    // The first `testament` on the PATH, so that the real one is not asked; the rest of it stays.
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pool-bin-'));
    fs.writeFileSync(path.join(bin, 'testament'), '#!/bin/sh\necho \'{"error":{"code":"no_runner"}}\'\nexit 75\n', { mode: 0o755 });
    try {
      process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
      for (const own of ['/nonexistent/a', '/nonexistent/b']) {
        for (const name of ['HOME', 'TMPDIR', 'TANGLECLAW_HOME']) process.env[name] = own;
        assert.equal(stage.placeTier('small', io).verdict, null);
      }
      stage.placeTier('small', { ...io, testament: pool([error('no_runner')]).seam });
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(bin, { recursive: true, force: true });
    }
    assert.match(io.err.text(), /pool unavailable for small \(no_runner\)/, 'the stand-in was asked');
    const shared = `/tmp/tangleclaw-${process.getuid()}/local-test-run.lock`;
    assert.deepEqual(files, [shared, shared]);
  });
});

describe('one local run at a time on a machine, with real processes (#3959)', () => {
  let root;
  let started;

  const file = (name) => path.join(root, name);
  const lines = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8').split('\n').filter(Boolean) : []);
  const count = (name, line) => lines(name).filter((l) => l === line).length;

  /**
   * Wait until `test` is true.
   * @param {() => boolean} test - Condition
   * @param {string} what - For the failure's message
   * @returns {Promise<void>}
   */
  async function until(test, what) {
    const end = Date.now() + PATIENT;
    while (!test()) {
      assert.ok(Date.now() < end, `waited ${PATIENT} ms for ${what}\n${started.map((p) => p.err()).join('\n--\n')}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /**
   * The program that runs a stage on the fixture.
   * @param {object} turn - Overrides for `local-turn`'s options
   * @param {string} name - The stage
   * @param {string|number} report - Names its report
   * @returns {string}
   */
  function stage(turn, name, report) {
    return `process.exitCode = require(${JSON.stringify(path.join(REPO, 'scripts', 'test-stage'))}).main([${JSON.stringify(name)}, '--junit', ${JSON.stringify(file(`report-${report}.xml`))}],
      { root: ${JSON.stringify(root)}, touchedIo: { changed: () => ({ mergeBase: 'x', files: ['test/a.test.js'] }), tests: () => ['test/a.test.js'], graphIo: { ...require(${JSON.stringify(path.join(REPO, 'scripts', '_require-graph'))}).FS_IO, root: ${JSON.stringify(root)} }, ring: [] }, testament: ${JSON.stringify({ bin: file('testament'), lockFile: file('own/lock'), turn })} });`;
  }

  /**
   * Run a stage on the fixture in a process of its own, as a checkout's hook does.
   * @param {object} [turn] - Overrides for `local-turn`'s options
   * @param {string} [name] - The stage
   * @param {object} [env] - More environment
   * @returns {{pid: number, err: function(): string, exit: Promise<number|null>, waiting: function(): boolean}}
   */
  function checkout(turn = {}, name = '3', env = {}) {
    const n = started.length;
    const script = stage(turn, name, n);
    const child = spawn(process.execPath, ['-e', script], { detached: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stdout.resume();
    child.stderr.on('data', (d) => { err += d; });
    const p = { pid: child.pid, err: () => err, exit: new Promise((resolve) => child.on('close', resolve)), waiting: () => err.includes('only one at a time') };
    started.push(p);
    return p;
  }

  it('a waiting run ends with the command that started it, also a push that was stopped, and tests nothing for nobody (#4200)', async () => {
    const holder = checkout({}, 'all');
    await until(() => lines('suites').length === 1, 'the holder');
    // The run writes to a file, because the pipes of its starter end with that.
    fs.writeFileSync(file('waiter.js'), stage({}, '2', 'waiter'));
    fs.mkdirSync(file('hooks'));
    fs.writeFileSync(file('hooks/pre-push'), `#!/bin/sh\n"${process.execPath}" "${file('waiter.js')}" 2> "${file('pushed')}"\necho "$?" > "${file('pushed-exit')}"\nexit 1\n`, { mode: 0o755 });
    fs.mkdirSync(file('remote.git'));
    initRepo(file('remote.git'), ['--bare']);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const direct = `require('node:child_process').spawn(process.execPath, [${JSON.stringify(file('waiter.js'))}], { stdio: ['ignore', 'ignore', require('node:fs').openSync(${JSON.stringify(file('direct'))}, 'w')] });`;
    const starters = {
      direct: spawn(process.execPath, ['-e', direct], { env, stdio: 'ignore' }),
      pushed: spawn('git', ['-c', `core.hooksPath=${file('hooks')}`, 'push', file('remote.git'), 'main'], { cwd: root, env, stdio: 'ignore' })
    };
    const text = (name) => { try { return fs.readFileSync(file(name), 'utf8'); } catch { return ''; } };
    await until(() => Object.keys(starters).every((name) => text(name).includes('only one at a time')), 'both to wait');
    const ssh = /^local run: over SSH, GitHub closes a quiet push after about 6 minutes; once per clone, run: git config core\.sshCommand "ssh -o ServerAliveInterval=30"$/m;
    await until(() => ssh.test(text('pushed')), 'the word about SSH');
    assert.doesNotMatch(text('direct'), ssh, 'only a push is told');
    for (const child of Object.values(starters)) child.kill('SIGKILL');
    const said = /^local run: REFUSED: the command that started this run ended while it waited; start it again$/m;
    await until(() => Object.keys(starters).every((name) => said.test(text(name))), 'both to end');
    await until(() => text('pushed-exit') !== '', 'the hook');
    assert.equal(text('pushed-exit'), '1\n');
    fs.writeFileSync(file('gate'), '');
    assert.equal(await holder.exit, 0);
    assert.deepEqual(lines('suites'), ['start'], 'neither tested anything');
  });

  /** Let the next suite start the whole suite once more from inside its test. */
  function nest() {
    fs.writeFileSync(file('nested.js'), `process.exitCode = require(${JSON.stringify(path.join(REPO, 'scripts', 'test-stage'))}).main(['all', '--junit', ${JSON.stringify(file('nested.xml'))}],
      { root: ${JSON.stringify(root)}, testament: ${JSON.stringify({ lockFile: file('own/lock') })} });`);
  }

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pool-outage-'));
    fs.mkdirSync(file('test/helpers'), { recursive: true });
    fs.writeFileSync(file('test/helpers/preload-small.js'), `require(${JSON.stringify(path.join(REPO, 'test', 'helpers', 'preload-small.js'))});\n`);
    fs.writeFileSync(file('test/tiers.json'), JSON.stringify({ small: ['test/a.test.js'], medium: [], large: ['test/soak.test.js'] }));
    fs.writeFileSync(file('test/helpers/preload-large.js'), '');
    fs.writeFileSync(file('test/soak.test.js'), `require('node:test').test('soak', () => require('node:fs').appendFileSync(${JSON.stringify(file('soaks'))}, 'start\\n'));\n`);
    // The suite: it notes its start, looks whether another one is running, and ends once `gate` is there.
    fs.writeFileSync(file('test/a.test.js'), `'use strict';
const fs = require('node:fs');
const { test } = require('node:test');
const root = ${JSON.stringify(root)};
test('one', async () => {
  fs.writeFileSync(root + '/running-' + process.pid, '');
  fs.appendFileSync(root + '/suites', 'start\\n');
  if (fs.existsSync(root + '/nested.js') && !process.env.NESTED) {
    const r = require('node:child_process').spawnSync(process.execPath, ['--no-warnings', root + '/nested.js'], { env: { ...process.env, NESTED: '1' }, encoding: 'utf8', timeout: 20000 });
    fs.writeFileSync(root + '/nested', JSON.stringify([r.status, r.stderr]));
  }
  if (fs.readdirSync(root).filter((f) => f.startsWith('running-')).length > 1) fs.appendFileSync(root + '/suites', 'overlap\\n');
  // It ends with this test file too, if that is killed: nothing may be left running.
  while (!fs.existsSync(root + '/gate')) { process.kill(${process.pid}, 0); await new Promise((resolve) => setTimeout(resolve, 20)); }
  fs.rmSync(root + '/running-' + process.pid);
  if (fs.existsSync(root + '/red')) throw new Error('red');
});
`);
    // The pool: \`up\` says whether it is there, and a run on it ends once \`pool-gate\` is there.
    fs.writeFileSync(file('testament'), `#!/bin/sh
case "$*" in
  *--probe*) echo probe >> "${root}/pool"; [ -e "${root}/up" ] && { echo '{"status":"ok"}'; exit 0; }
    echo '{"error":{"code":"no_runner"}}'; exit 75 ;;
esac
echo run >> "${root}/pool"
while [ ! -e "${root}/pool-gate" ]; do kill -0 ${process.pid} 2>/dev/null || exit 75; sleep 0.02; done
echo '{"exit_code":0,"report":{"counts":{"passed":1}}}'
`, { mode: 0o755 });
    // A repository, because a run that waited looks whether it is still the same. What the runs leave here is ignored.
    fs.writeFileSync(file('.gitignore'), '/*\n!/test/\n!/.gitignore\n');
    initRepo(root, ['-b', 'main']);
    commit('start');
  });

  /**
   * Commit what the fixture holds.
   * @param {string} message
   */
  function commit(message) {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: root });
    git('add', '-A');
    git('commit', '--quiet', '--allow-empty', '-m', message);
  }

  beforeEach(() => { started = []; });

  afterEach(async () => {
    for (const p of started) { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* it ended by itself */ } }
    await Promise.all(started.map((p) => p.exit));
    for (const f of fs.readdirSync(root)) if (!['test', 'testament', '.git', '.gitignore'].includes(f)) fs.rmSync(file(f), { recursive: true, force: true });
  });

  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('three at once run one after the other, and those waiting say what for', async () => {
    const all = [checkout(), checkout(), checkout()];
    await until(() => lines('suites').length > 0 && all.filter((p) => p.waiting()).length === 2, 'one to run and two to wait');
    const runs = all.find((p) => !p.waiting());
    const named = new RegExp(`waiting for the small suite in ${path.basename(root)}, process ${runs.pid}, since \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\(\\d+ s so far\\)`);
    await until(() => all.every((p) => p === runs || named.test(p.err())), 'both to name the run they wait for');
    assert.deepEqual(lines('suites'), ['start']);
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual(await Promise.all(all.map((p) => p.exit)), [0, 0, 0]);
    assert.deepEqual(lines('suites'), ['start', 'start', 'start'], 'every suite ran, and none beside another');
    assert.equal(count('pool', 'probe'), 5, 'the two that waited asked the pool again');
  });

  it('every kind of wide run waits for every other: touched tests, a tier, the whole suite, the soak tests (#4200)', async () => {
    const here = { TANGLECLAW_NO_TESTAMENT: '1' };
    const first = checkout({}, 'all');
    await until(() => lines('suites').length === 1, 'the whole suite');
    const others = [checkout({}, '2'), checkout({}, '3', here), checkout({}, 'soak')];
    await until(() => others.every((p) => p.err().includes(`waiting for the whole suite in ${path.basename(root)}, process ${first.pid}, `)), 'the others to wait for it');
    assert.deepEqual([lines('suites'), lines('soaks')], [['start'], ['start']], 'only the first one runs');
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual(await Promise.all([first, ...others].map((p) => p.exit)), [0, 0, 0, 0]);
    assert.deepEqual([lines('suites'), lines('soaks')], [['start', 'start', 'start'], ['start', 'start']], 'each ran, and none beside another');
    for (const p of others) assert.match(p.err(), /^local run: it is this run's turn, after \d+ s$/m);
    assert.doesNotMatch(first.err(), /local run/, 'who does not wait says nothing');

    const second = checkout({}, '2');
    assert.equal(await second.exit, 0);
    fs.rmSync(file('gate'));
    const touched = checkout({}, '2');
    await until(() => count('suites', 'start') === 5, 'the touched tests');
    const suite = checkout({}, 'all');
    await until(() => suite.err().includes(`waiting for the touched tests in ${path.basename(root)}, process ${touched.pid}, `), 'the suite to wait for a push');
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual([await touched.exit, await suite.exit], [0, 0]);
  });

  it('no state of the lock skips the tests or turns a red push green (#4200)', async () => {
    fs.writeFileSync(file('red'), '');
    const holder = checkout({}, 'all');
    await until(() => lines('suites').length === 1, 'the holder');
    let ran = 1;
    /** Wait for a push's touched tests to have run once, and to be red. */
    const red = async (p, how) => {
      assert.equal(await p.exit, 1, `${how}: ${p.err()}`);
      assert.equal(count('suites', 'start'), ran += 1, `${how}: its tests ran`);
    };
    const waiting = checkout({}, '2');
    await until(() => waiting.waiting(), 'a push to wait');
    fs.writeFileSync(file('gate'), '');
    assert.equal(await holder.exit, 1);
    await red(waiting, 'after waiting');
    await red(checkout({}, '2'), 'a free place');
    for (const name of ['2', 'all', '3']) {
      const off = checkout({}, name, { TANGLECLAW_NO_LOCAL_TURN: '1' });
      await red(off, 'switched off');
      assert.equal(off.err().split('local run: taking no turn, because TANGLECLAW_NO_LOCAL_TURN=1\n').length, 2, `${name} says so once`);
    }
    await red(checkout({}, '2', { [localTurn.HELD_ENV]: `1-abc ${file('own/lock')}` }), 'a leftover marker');
    fs.rmSync(file('gate'));
    const next = checkout({}, 'all');
    await until(() => count('suites', 'start') === ran + 1, 'the next holder');
    ran += 1;
    const late = checkout({ limitMs: 300 }, '2');
    await until(() => count('suites', 'start') === ran + 1, 'the push that waited long enough');
    fs.writeFileSync(file('gate'), '');
    await red(late, 'after the longest wait');
    assert.equal(await next.exit, 1);
    fs.rmSync(file('own'), { recursive: true });
    fs.writeFileSync(file('own'), 'a file where the folder should be');
    await red(checkout({}, '2'), 'no usable lock');
    fs.rmSync(file('red'));
    assert.equal(await checkout({}, '2').exit, 0, 'and a green one stays green');
  });

  it('a dead holder blocks no push, neither one that waits already nor a later one (#4200)', async () => {
    const holder = checkout({}, 'all');
    await until(() => lines('suites').length === 1, 'the holder');
    const push = checkout({}, '2');
    await until(() => push.err().includes(`process ${holder.pid}, `), 'the push to wait for it');
    process.kill(holder.pid, 'SIGKILL'); // the runner alone: the tests it started run on
    await until(() => count('suites', 'start') === 2, 'the push to go on');
    process.kill(-push.pid, 'SIGKILL');
    await push.exit;
    assert.match(fs.readFileSync(file('own/lock.holder'), 'utf8'), new RegExp(`process ${push.pid}, `), 'the dead one\'s note is still there');
    fs.writeFileSync(file('gate'), '');
    const later = checkout({}, '2');
    assert.equal(await later.exit, 0);
    assert.doesNotMatch(later.err(), /local run/, 'it did not wait at all');
  });

  it('a leftover marker skips no turn: the run says so, and waits like any other (#4200)', async () => {
    const holder = checkout({}, 'all');
    await until(() => lines('suites').length === 1, 'the holder');
    const lock = file('own/lock');
    const gone = spawn(process.execPath, ['-e', '0']);
    await new Promise((resolve) => gone.on('close', resolve));
    const pushes = [`${holder.pid}-other ${lock}`, `beside-${gone.pid}-abc ${lock}`].map((mark) => checkout({}, '2', { [localTurn.HELD_ENV]: mark }));
    await until(() => pushes.every((p) => p.waiting()), 'both to wait');
    for (const p of pushes) assert.match(p.err(), /^local run: TANGLECLAW_LOCAL_TURN_HELD is left over from another run; taking a normal turn$/m);
    assert.deepEqual(lines('suites'), ['start']);
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual(await Promise.all([holder, ...pushes].map((p) => p.exit)), [0, 0, 0]);
    assert.deepEqual(lines('suites'), ['start', 'start', 'start'], 'none beside another');

    const free = checkout({}, '2', { [localTurn.HELD_ENV]: `${holder.pid}-other ${lock}` });
    assert.equal(await free.exit, 0);
    assert.match(free.err(), /is left over/, 'with a free place too');
    const elsewhere = checkout({}, '2', { [localTurn.HELD_ENV]: `${holder.pid}-other /another/lock` });
    assert.equal(await elsewhere.exit, 0);
    assert.doesNotMatch(elsewhere.err(), /local run/, 'the marker of another place is not about this one');
  });

  it('a marked run that cannot read who has the place goes on, and says so: it may be part of that run (#4200)', async () => {
    const holder = checkout({}, 'all');
    await until(() => lines('suites').length === 1, 'the holder');
    fs.rmSync(file('own/lock.holder'));
    const push = checkout({}, '2', { [localTurn.HELD_ENV]: `1-abc ${file('own/lock')}` });
    await until(() => count('suites', 'start') === 2, 'the marked run');
    assert.match(push.err(), /^local run: cannot read which run has the place; going on/m);
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual([await holder.exit, await push.exit], [0, 0]);
  });

  it('what a run starts that gave up waiting does not wait as long again (#4200)', async () => {
    const holder = checkout({}, 'all');
    await until(() => lines('suites').length === 1, 'the holder');
    nest();
    const late = checkout({ limitMs: 300 }, 'all');
    await until(() => count('suites', 'start') === 3, 'the late run and the one it started');
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual([await holder.exit, await late.exit], [0, 0]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file('nested'), 'utf8')), [0, `local run: taking no turn, because process ${late.pid}, which started this run, gave up waiting\n`]);
  });

  it('a push is red when the checkout changed while it waited, by an edit, a new file or a commit (#4200)', async () => {
    const test = fs.readFileSync(file('test/a.test.js'), 'utf8');
    const ways = {
      'an edit': () => fs.appendFileSync(file('test/a.test.js'), '// more\n'),
      'a new file': () => fs.writeFileSync(file('test/new.txt'), ''),
      'a commit of the same content': () => commit('during the wait')
    };
    for (const [how, change] of Object.entries(ways)) {
      const before = count('suites', 'start');
      const holder = checkout({}, 'all');
      await until(() => count('suites', 'start') === before + 1, 'the holder');
      // The push for each way; the other runs, and a push that gives up waiting, for one of them.
      const pushes = [checkout({}, '2')];
      if (how === 'an edit') pushes.push(checkout({}, '3', { TANGLECLAW_NO_TESTAMENT: '1' }), checkout({}, 'all'), checkout({}, 'soak'));
      await until(() => pushes.every((p) => p.waiting()), 'all to wait');
      if (how === 'a new file') {
        pushes.push(checkout({ limitMs: 3000 }, '2'));
        await until(() => pushes[1].waiting(), 'the impatient one to wait');
      }
      change();
      if (how === 'a new file') await until(() => pushes[1].err().includes('REFUSED'), 'the one that gave up to look too');
      fs.writeFileSync(file('gate'), '');
      assert.deepEqual([await holder.exit, ...new Set(await Promise.all(pushes.map((p) => p.exit)))], [0, 1], how);
      for (const p of pushes) assert.match(p.err(), /^local run: REFUSED: the checkout changed while this run waited; push again$/m);
      assert.equal(count('suites', 'start'), before + 1, `${how}: none of them ran`);
      fs.rmSync(file('gate'));
      fs.writeFileSync(file('test/a.test.js'), test);
      fs.rmSync(file('test/new.txt'), { force: true });
    }
    fs.writeFileSync(file('gate'), '');
    assert.equal(await checkout({}, '2').exit, 0, 'the next one is judged on what is there then');
  });

  it('a run started by a test of the run that has the place does not wait for it (#4200)', async () => {
    fs.writeFileSync(file('gate'), '');
    nest();
    const p = checkout({}, 'all');
    assert.equal(await p.exit, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file('nested'), 'utf8')), [0, '']);
  });

  it('those that waited go to the pool when it is back, both at once', async () => {
    const first = checkout();
    await until(() => lines('suites').length === 1, 'the first suite');
    const others = [checkout(), checkout()];
    await until(() => others.every((p) => p.waiting()), 'the others to wait');
    fs.writeFileSync(file('up'), '');
    fs.writeFileSync(file('gate'), '');
    assert.equal(await first.exit, 0);
    await until(() => count('pool', 'run') === 2, 'both to run on the pool, where neither has ended yet');
    fs.writeFileSync(file('pool-gate'), '');
    assert.deepEqual(await Promise.all(others.map((p) => p.exit)), [0, 0]);
    assert.deepEqual(lines('suites'), ['start'], 'no second suite ran here');
  });

  it('a run that is killed leaves its place at once', async () => {
    const first = checkout();
    await until(() => lines('suites').length === 1, 'the first suite');
    const second = checkout();
    await until(() => second.waiting(), 'the second to wait');
    process.kill(-first.pid, 'SIGKILL');
    await first.exit;
    await until(() => count('suites', 'start') === 2, 'the second suite');
    fs.writeFileSync(file('gate'), '');
    assert.equal(await second.exit, 0);
  });

  it('nobody waits for ever: after the limit a run goes on beside the other, and says so', async () => {
    const first = checkout();
    await until(() => lines('suites').length === 1, 'the first suite');
    const second = checkout({ limitMs: 700, remindMs: 200 });
    await until(() => count('suites', 'start') === 2, 'the second suite');
    assert.ok(second.err().match(/only one at a time/g).length >= 2, 'it reminded whoever is watching');
    assert.match(second.err(), new RegExp(`local run: not taking turns on this machine: waited \\d+ s for the small suite in ${path.basename(root)}, process ${first.pid}`));
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual([await first.exit, await second.exit], [0, 0]);
  });

  it('a push does not depend on the lock: without a usable folder the run goes on, and says why', async () => {
    fs.writeFileSync(file('gate'), '');
    fs.writeFileSync(file('own'), 'a file where the folder should be');
    const p = checkout();
    assert.equal(await p.exit, 0);
    assert.match(p.err(), /^local run: not taking turns on this machine: .+$/m);
    assert.deepEqual(lines('suites'), ['start']);
  });
});

describe('who takes a turn (#4200)', () => {
  const REAL = { inTurn: localTurn.inTurn, held: process.env[localTurn.HELD_ENV] };
  afterEach(() => {
    localTurn.inTurn = REAL.inTurn;
    if (REAL.held === undefined) delete process.env[localTurn.HELD_ENV]; else process.env[localTurn.HELD_ENV] = REAL.held;
  });

  it('a checkout of this repository uses the shared file; a fixture and a test without a lock file use none', () => {
    const shared = `/tmp/tangleclaw-${process.getuid()}/local-test-run.lock`;
    assert.equal(localTurn.fileFor(REPO), shared);
    assert.equal(localTurn.fileFor(`${REPO}/test/..`), shared);
    assert.equal(localTurn.fileFor(os.tmpdir()), null);
    assert.equal(localTurn.fileFor(REPO, {}), null);
    assert.equal(localTurn.fileFor(os.tmpdir(), { lockFile: '/some/lock' }), '/some/lock');
    for (const name of ['CI', 'GITHUB_ACTIONS']) {
      process.env[name] = 'true';
      assert.deepEqual([localTurn.fileFor(REPO), localTurn.fileFor(REPO, { lockFile: '/some/lock' })], [null, null], name);
      delete process.env[name];
    }
    process.env.TANGLECLAW_NO_LOCAL_TURN = '1';
    assert.equal(localTurn.fileFor(REPO), null);
  });

  it('marks what it starts, also when the run throws, and takes a place inside another one apart from it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-local-turn-'));
    const err = sink();
    const seam = (name) => ({ err, seam: { lockFile: path.join(dir, name, 'lock'), turn: { limitMs: 0 } } });
    const mark = () => process.env[localTurn.HELD_ENV];
    const no = () => 'refused';
    const place = (m) => path.basename(path.dirname(m));
    try {
      delete process.env[localTurn.HELD_ENV];
      const seen = localTurn.inTurn('one', () => {
        const outer = mark();
        const same = localTurn.inTurn('the same place', mark, no, seam('a'));
        const other = localTurn.inTurn('another place', mark, no, seam('b'));
        assert.equal(outer, `${fs.readFileSync(path.join(dir, 'a', 'lock.holder'), 'utf8').split('\n')[1]} ${path.join(dir, 'a', 'lock')}`, 'the note names the same run');
        assert.match(outer, new RegExp(`^${process.pid}-[0-9a-f]{8} `));
        return [same === outer, place(other), mark() === outer];
      }, no, seam('a'));
      assert.deepEqual([seen, mark(), err.text()], [[true, 'b', true], undefined, '']);
      assert.throws(() => localTurn.inTurn('one', () => { throw new Error('red'); }, no, seam('a')), /^Error: red$/);
      assert.equal(mark(), undefined);
      assert.equal(localTurn.inTurn('one', () => 'free again', no, seam('a')), 'free again');
      assert.equal(err.text(), '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('suite evidence takes a turn for what it runs here, and only for that', async () => {
    const turns = [];
    localTurn.inTurn = (what) => { turns.push(what); return { status: 0 }; };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-local-turn-'));
    try {
      const junitPath = path.join(dir, 'complement.xml');
      const run = require('../scripts/ci-complement').runComplement({ junitPath });
      assert.deepEqual([run.stopped, run.problems.length], [null, 1], 'the stand-in wrote no report');
      const suite = require('../scripts/suite-evidence');
      assert.equal(await suite.main(['--junit', path.join(dir, 'suite.xml')], { env: {}, stdout: sink() }), 0);
      assert.equal(await suite.main(['--explain'], { env: {}, stdout: sink() }), 0);
      assert.deepEqual(turns, ['the tests CI may skip', 'the whole suite']);
      localTurn.inTurn = (what, _run, refused) => refused('the checkout changed');
      assert.match(require('../scripts/ci-complement').runComplement({ junitPath }).stopped, /could not start: the checkout changed/);
      assert.equal(await suite.main(['--junit', path.join(dir, 'suite.xml')], { env: {}, stdout: sink() }), 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what a checkout holds (#4200)', () => {
  it('follows content and commit, not times or staging, and leaves the repository alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tree-state-test-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    const saved = process.env.GIT_DIR;
    try {
      assert.equal(localTurn.treeState(dir), null, 'no repository');
      assert.match(localTurn.watchTree(dir)(), /^git cannot say whether the checkout changed while this run waited; push again$/);
      initRepo(dir, ['-b', 'main']);
      const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
      put('.gitignore', 'out\n');
      put('a', 'one');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'start');
      const start = localTurn.treeState(dir);
      const changed = localTurn.watchTree(dir);
      const files = () => fs.readdirSync(path.join(dir, '.git'), { recursive: true }).sort();
      const [repo, status] = [files(), git('status', '--porcelain')];
      put('out', 'ignored');
      put('a', 'one');
      fs.utimesSync(path.join(dir, 'a'), 5, 5);
      assert.deepEqual([changed(), files(), git('status', '--porcelain')], [null, repo, status]);

      // The same size and the same time: only the content tells.
      const { atime, mtime } = fs.statSync(path.join(dir, 'a'));
      put('a', 'two');
      fs.utimesSync(path.join(dir, 'a'), atime, mtime);
      assert.match(changed(), /^the checkout changed while this run waited; push again$/);
      const edited = localTurn.treeState(dir);
      assert.deepEqual(files(), repo, 'nor does looking at an edit write to the repository');
      fs.utimesSync(path.join(dir, 'a'), 9, 9); // or git itself would not see it
      git('add', 'a');
      assert.equal(localTurn.treeState(dir), edited, 'staging changes nothing');
      const tmp = process.env.TMPDIR;
      process.env.TMPDIR = '/nonexistent';
      const unknown = localTurn.treeState(dir);
      if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp;
      assert.equal(unknown, null, 'without a temporary folder it says so instead of failing');
      process.env.GIT_DIR = '/nowhere';
      assert.equal(localTurn.treeState(dir), edited, 'a hook\'s GIT_DIR is not followed');
      if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
      git('commit', '--quiet', '-m', 'two');
      const committed = localTurn.treeState(dir);
      assert.equal(committed.split(' ')[1], edited.split(' ')[1]);
      assert.notEqual(committed, edited, 'the commit counts too');
      put('b', '');
      assert.equal(new Set([start, edited, committed, localTurn.treeState(dir)]).size, 4, 'and a new file');
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the lock file\'s folder (#3959)', () => {
  it('is private, and one that somebody else owns or only links to is not used', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-local-turn-'));
    const realUid = process.getuid;
    try {
      const take = (name) => { const err = sink(); const turn = localTurn.take(path.join(dir, name, 'lock'), { what: 'x', err, limitMs: 1000 }); return { held: turn.release(), again: turn.release(), err: err.text() }; };
      assert.deepEqual(take('mine'), { held: true, again: false, err: '' });
      assert.equal(fs.statSync(path.join(dir, 'mine')).mode & 0o777, 0o700);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'mine')), ['lock'], 'the lock file stays, the note who had it does not');
      fs.symlinkSync(path.join(dir, 'mine'), path.join(dir, 'link'));
      assert.match(take('link').err, /is not this user's folder/);
      process.getuid = () => realUid() + 1;
      const theirs = take('mine');
      assert.deepEqual([theirs.held, /is not this user's folder/.test(theirs.err)], [false, true]);
    } finally {
      process.getuid = realUid;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
