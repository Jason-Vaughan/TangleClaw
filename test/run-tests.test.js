'use strict';

/*
 * scripts/run-tests.js (#4162): it runs the files it was given or nothing at
 * all, and nothing a run started is alive once it has returned.
 *
 * Every case goes through the real command, because what matters is what the
 * operating system does. The process the test files leave behind ignores
 * SIGTERM, so a run that only asks politely is caught.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S, parseArgs } = require('../scripts/run-tests');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'run-tests.js');
/** Long enough on a loaded machine; no passing test waits it out. */
const PATIENT_MS = 60000;
/** When what the test files start ends by itself, so that a failed test leaves nothing for good. */
const LAST_RESORT_MS = 180000;

let dir;
const leftPids = [];

/** Whether a process exists. */
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; } };

/**
 * Wait until a condition holds.
 * @param {function(): any} check
 * @param {string} what
 * @returns {Promise<any>} What `check` answered
 */
async function until(check, what) {
  const deadline = Date.now() + PATIENT_MS;
  for (;;) {
    const got = check();
    if (got) return got;
    if (Date.now() > deadline) assert.fail(`never happened: ${what}`);
    await new Promise((r) => { setTimeout(r, 20); });
  }
}

/**
 * Start the wrapper in the folder with the fixture files.
 * @param {string[]} args
 * @param {{node?: string[]}} [opts] - `node`: options for the wrapper's own node
 * @returns {{child: import('node:child_process').ChildProcess, done: Promise<{code: number|null, signal: string|null, out: string, err: string}>}}
 */
function start(args, { node = [] } = {}) {
  const child = spawn(process.execPath, [...node, SCRIPT, ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      const answer = () => resolve({ code, signal, out, err });
      // All output is in at `close`. A runner left behind holds the pipes open, and that is to fail, not to hang.
      const late = setTimeout(answer, 5000);
      child.on('close', () => { clearTimeout(late); answer(); });
    });
  });
  return { child, done };
}

/**
 * A test file that starts a process which ignores SIGTERM, and says its pid once it does.
 * @param {string} name - Of the file, and of the note with the pid
 * @param {boolean} hangs - Whether the test then never ends
 * @returns {{file: string, left: function(): number}} `left` answers the pid, or 0 so far
 */
function leaves(name, hangs) {
  const note = path.join(dir, `${name}.pid`);
  const stubborn = `process.on('SIGTERM', () => {}); setTimeout(() => {}, ${LAST_RESORT_MS}); require('fs').writeFileSync(${JSON.stringify(note)}, String(process.pid));`;
  fs.writeFileSync(path.join(dir, `${name}.test.js`), `
    const fs = require('node:fs');
    require('node:test')('leaves a process', async () => {
      const left = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(stubborn)}], { stdio: 'ignore' });
      left.unref();
      while (!fs.existsSync(${JSON.stringify(note)}) || fs.readFileSync(${JSON.stringify(note)}, 'utf8') === '') await new Promise((r) => { setTimeout(r, 20); });
      ${hangs ? `await new Promise((r) => { setTimeout(r, ${LAST_RESORT_MS}); });` : ''}
    });`);
  return {
    file: `${name}.test.js`,
    left: () => {
      const pid = fs.existsSync(note) ? Number(fs.readFileSync(note, 'utf8')) : 0;
      if (pid && !leftPids.includes(pid)) leftPids.push(pid);
      return pid;
    }
  };
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-run-tests-'));
  // `node --test` without a file finds this one by its folder, so a refusal that lets it through leaves a mark.
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'test', 'marks.test.js'), `
    const { it } = require('node:test');
    it('marks', () => require('node:fs').appendFileSync(${JSON.stringify(path.join(dir, 'ran'))}, 'x'));`);
  fs.writeFileSync(path.join(dir, 'two.test.js'), `
    const { it } = require('node:test');
    it('good', () => {});
    it('bad', () => { throw new Error('as intended'); });`);
});

after(() => {
  // Only what a failed test left: a passing one has checked that its process is gone.
  for (const pid of leftPids) if (alive(pid)) process.kill(pid, 'SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('run-tests refuses, and then runs nothing (#4162)', () => {
  const good = path.join('test', 'marks.test.js');
  const cases = [
    ['no file at all', [], /no test file given/],
    ['an option and no file', ['--test-concurrency=2'], /no test file given/],
    ['an empty name', [''], /an empty file name/],
    ['a blank name beside a good one', [good, ' '], /an empty file name/],
    ['a missing file', ['missing.test.js'], /no such file: missing\.test\.js/],
    ['a missing file beside a good one', [good, 'missing.test.js'], /no such file: missing\.test\.js/],
    ['a pattern the shell did not expand', ['test/*.nothing.js'], /no such file: test\/\*\.nothing\.js/],
    ['a folder', ['test'], /not a file: test/],
    ['an option it does not know', ['--watch', good], /unknown option: --watch/],
    ['a time limit that is no number', ['--timeout', 'soon', good], /--timeout needs whole seconds/],
    ['a time limit of nothing', ['--timeout=0', good], /--timeout needs whole seconds/],
    ['a time limit past the longest', [`--timeout=${MAX_TIMEOUT_S + 1}`, good], /--timeout needs whole seconds/]
  ];
  it('answers 2 with the reason for each', async () => {
    const runs = await Promise.all(cases.map(([, args]) => start(args).done));
    runs.forEach((r, i) => {
      const [what, , reason] = cases[i];
      assert.equal(r.code, 2, `${what}: ${r.err}`);
      assert.match(r.err, /refused, nothing was run/, what);
      assert.match(r.err, reason, what);
      assert.equal(r.out, '', what);
    });
    assert.equal(fs.existsSync(path.join(dir, 'ran')), false, 'a refused run started a test');
  });

  it('names every problem at once', () => {
    assert.deepEqual(parseArgs(['', '--watch', '/no/such.test.js']).problems.length, 3);
  });
});

describe('run-tests runs the files it was given', () => {
  it('passes on the exit code and the options of the test runner', async () => {
    const [all, one] = await Promise.all([
      start(['--test-reporter=tap', 'two.test.js']).done,
      start(['--timeout', '50', '--test-reporter=tap', '--test-name-pattern=good', 'two.test.js']).done
    ]);
    assert.equal(all.code, 1, all.err);
    assert.match(all.out, /^# tests 2$/m);
    assert.equal(one.code, 0, one.err);
    assert.match(one.out, /^# pass 1$/m);
    assert.equal(one.err, '', 'a run that left nothing has nothing to say');
  });

  it('has a time limit when none is given', () => {
    assert.equal(parseArgs([__filename]).timeoutMs, DEFAULT_TIMEOUT_S * 1000);
    assert.equal(parseArgs(['--timeout=7', __filename]).timeoutMs, 7000);
  });
});

describe('nothing a run started outlives it', { concurrency: true }, () => {
  it('when the tests end by themselves', async () => {
    const { file, left } = leaves('ends', false);
    const r = await start([file]).done;
    assert.equal(r.code, 0, r.err);
    assert.ok(left(), 'the test did start a process');
    assert.equal(alive(left()), false);
    assert.match(r.err, /ended processes the tests had left running/);
  });

  it('when the time is up', async () => {
    const { file, left } = leaves('hangs', true);
    // A loaded machine may not get as far as the process in the first limit; then the next one counts.
    for (const limit of [3, 12, 48]) {
      const r = await start(['--timeout', String(limit), file]).done;
      assert.equal(r.code, 124, r.err);
      assert.match(r.err, new RegExp(`out of time after ${limit} s`));
      if (left()) break;
    }
    assert.ok(left(), 'the test did start a process');
    assert.equal(alive(left()), false);
  });

  for (const [name, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    it(`when ${name} stops it, also when it comes twice`, async () => {
      const { file, left } = leaves(name, true);
      const { child, done } = start([file]);
      const pid = await until(left, 'the test started its process');
      child.kill(name);
      // The process ignores SIGTERM, so the first signal is still being worked on.
      await new Promise((r) => { setTimeout(r, 100); });
      child.kill(name);
      const r = await done;
      assert.equal(r.code, code, `${r.signal} ${r.err}`);
      assert.match(r.err, new RegExp(`stopped by ${name}`));
      assert.equal(alive(pid), false);
    });
  }

  it('and it says so, and fails, when it cannot tell that the rest is gone', async () => {
    // Nothing real survives SIGKILL, so the question "is the group still there?" always answers yes here.
    const always = path.join(dir, 'always-there.js');
    fs.writeFileSync(always, 'const kill = process.kill; process.kill = (pid, sig) => (pid < 0 && sig === 0 ? true : kill.call(process, pid, sig));');
    const r = await start(['--test-name-pattern=good', 'two.test.js'], { node: ['--require', always] }).done;
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /could not end every process of this run; look for process group \d+/);
  });
});
