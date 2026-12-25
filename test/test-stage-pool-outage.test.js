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
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stage = require('../scripts/test-stage');
const localTurn = require('../scripts/local-turn');

const REPO = path.join(__dirname, '..');
/** Long enough for a process to start on a loaded machine; no test waits it out. */
const PATIENT = 60000;
/** What bypasses the pool, and so must not be set here. */
const BYPASS = ['CI', 'GITHUB_ACTIONS', 'TANGLECLAW_NO_TESTAMENT'];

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
   * @returns {{verdict: number|null, events: string[], release: function(): any, files: string[]}}
   */
  function place(answers, waits) {
    const p = pool(answers);
    const files = [];
    localTurn.take = (file, opts) => {
      files.push(file);
      assert.ok(waits.length > 0, 'more turns taken than expected');
      p.asked.push('turn');
      assert.equal(opts.what, `the small suite in ${REPO}`);
      assert.equal(opts.limitMs, stage.TESTAMENT_RUN_TIMEOUT_MS);
      let held = true;
      return { waited: waits.shift(), release: () => { if (!held) return false; held = false; p.asked.push('release'); return true; } };
    };
    const r = stage.placeTier('small', { root: REPO, out: sink(), err: sink(), testament: { ...p.seam, lockFile: '/some/lock' } });
    assert.deepEqual([p.left(), waits.length], [0, 0], p.asked.join(', '));
    return { ...r, events: p.asked, files };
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
    assert.deepEqual([verdict, events], [0, ['probe', 'turn', 'probe', 'release', 'run']]);
  });

  it('keeps the place it waited for when the pool is still away', () => {
    const { verdict, events } = place([error('no_runner'), error('no_runner')], [true]);
    assert.deepEqual([verdict, events], [null, ['probe', 'turn', 'probe']]);
  });

  it('takes a new turn when the pool fails after all, and then runs here without asking again', () => {
    const { verdict, events } = place([error('no_runner'), OK, LOST], [true, true]);
    assert.deepEqual([verdict, events], [null, ['probe', 'turn', 'probe', 'release', 'run', 'turn']]);
  });

  it('waits for nobody when offload is bypassed', () => {
    for (const [name, value] of [['CI', 'true'], ['TANGLECLAW_NO_TESTAMENT', '1']]) {
      process.env[name] = value;
      const { verdict, events } = place([], []);
      assert.deepEqual([verdict, events], [null, []], name);
      delete process.env[name];
    }
  });

  it('uses the file all checkouts share, whatever a lane\'s own folders are; a test\'s own pool has none', () => {
    const files = [];
    localTurn.take = (file) => { files.push(file); return { waited: false, release: () => false }; };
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
   * Run stage 3 on the fixture in a process of its own, as a checkout's hook does.
   * @param {object} [turn] - Overrides for `local-turn`'s options
   * @returns {{pid: number, err: function(): string, exit: Promise<number|null>, waiting: function(): boolean}}
   */
  function checkout(turn = {}) {
    const n = started.length;
    const script = `process.exitCode = require(${JSON.stringify(path.join(REPO, 'scripts', 'test-stage'))}).main(['3', '--junit', ${JSON.stringify(file(`report-${n}.xml`))}],
      { root: ${JSON.stringify(root)}, testament: ${JSON.stringify({ bin: file('testament'), lockFile: file('own/lock'), turn })} });`;
    const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stdout.resume();
    child.stderr.on('data', (d) => { err += d; });
    const p = { pid: child.pid, err: () => err, exit: new Promise((resolve) => child.on('close', resolve)), waiting: () => err.includes('only one at a time') };
    started.push(p);
    return p;
  }

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pool-outage-'));
    fs.mkdirSync(file('test/helpers'), { recursive: true });
    fs.writeFileSync(file('test/helpers/preload-small.js'), `require(${JSON.stringify(path.join(REPO, 'test', 'helpers', 'preload-small.js'))});\n`);
    fs.writeFileSync(file('test/tiers.json'), JSON.stringify({ small: ['test/a.test.js'], medium: [], large: [] }));
    // The suite: it notes its start, looks whether another one is running, and ends once `gate` is there.
    fs.writeFileSync(file('test/a.test.js'), `'use strict';
const fs = require('node:fs');
const { test } = require('node:test');
const root = ${JSON.stringify(root)};
test('one', async () => {
  fs.writeFileSync(root + '/running-' + process.pid, '');
  fs.appendFileSync(root + '/suites', 'start\\n');
  if (fs.readdirSync(root).filter((f) => f.startsWith('running-')).length > 1) fs.appendFileSync(root + '/suites', 'overlap\\n');
  while (!fs.existsSync(root + '/gate')) await new Promise((resolve) => setTimeout(resolve, 20));
  fs.rmSync(root + '/running-' + process.pid);
});
`);
    // The pool: \`up\` says whether it is there, and a run on it ends once \`pool-gate\` is there.
    fs.writeFileSync(file('testament'), `#!/bin/sh
case "$*" in
  *--probe*) echo probe >> "${root}/pool"; [ -e "${root}/up" ] && { echo '{"status":"ok"}'; exit 0; }
    echo '{"error":{"code":"no_runner"}}'; exit 75 ;;
esac
echo run >> "${root}/pool"
while [ ! -e "${root}/pool-gate" ]; do sleep 0.02; done
echo '{"exit_code":0,"report":{"counts":{"passed":1}}}'
`, { mode: 0o755 });
  });

  beforeEach(() => { started = []; });

  afterEach(async () => {
    for (const p of started) { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* it ended by itself */ } }
    await Promise.all(started.map((p) => p.exit));
    for (const f of fs.readdirSync(root)) if (!['test', 'testament'].includes(f)) fs.rmSync(file(f), { recursive: true, force: true });
  });

  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('three at once run one after the other, and those waiting say what for', async () => {
    const all = [checkout(), checkout(), checkout()];
    await until(() => lines('suites').length > 0 && all.filter((p) => p.waiting()).length === 2, 'one to run and two to wait');
    const runs = all.find((p) => !p.waiting());
    const named = new RegExp(`waiting for the small suite in ${root}, process ${runs.pid}, since \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\(\\d+ s so far\\)`);
    await until(() => all.every((p) => p === runs || named.test(p.err())), 'both to name the run they wait for');
    assert.deepEqual(lines('suites'), ['start']);
    fs.writeFileSync(file('gate'), '');
    assert.deepEqual(await Promise.all(all.map((p) => p.exit)), [0, 0, 0]);
    assert.deepEqual(lines('suites'), ['start', 'start', 'start'], 'every suite ran, and none beside another');
    assert.equal(count('pool', 'probe'), 5, 'the two that waited asked the pool again');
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
    assert.match(second.err(), new RegExp(`local run: not taking turns on this machine: waited \\d+ s for the small suite in ${root}, process ${first.pid}`));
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
