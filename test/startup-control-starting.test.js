'use strict';

/*
 * The record a Codex launch keeps of an app-server that is still starting
 * (#4150). Until the channel row exists nothing else names that process, and it
 * outlives TangleClaw: the record is what lets the next boot find and end it.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const codex = require('../lib/startup-control-codex');
const { RUN_DIRNAME, STARTING_SUFFIX } = codex._internal;

const NAME = '0123456789abcdef.sock';
const BIN = '/opt/fake/bin/codex';
const DEAD = { pid: 501, birth: 'long ago' };

describe('the record of an app-server that is still starting (#4150)', () => {
  let tempDir;
  let prevBase;
  let runDir;
  let socketPath;
  let signals;

  before(() => {
    prevBase = store._getBasePath();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-starting-'));
    store.close();
    store._setBasePath(tempDir);
    store.init();
    runDir = path.join(tempDir, RUN_DIRNAME);
    socketPath = path.join(runDir, NAME);
  });

  after(() => {
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    signals = [];
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.mkdirSync(runDir, { recursive: true });
    store.getDb().prepare('DELETE FROM startup_control_channels').run();
  });

  /** @returns {string[]} The records in the run directory. */
  const records = () => fs.readdirSync(runDir).filter((name) => name.endsWith(STARTING_SUFFIX));

  /**
   * The machine as a table of processes, for the seams that ask it.
   * @param {Object<number, {birth: string, command?: string, pgid?: number}>} table
   * @returns {object} `deps` for the adapter.
   */
  const machine = (table) => ({
    psBirth: (pid) => (table[pid] ? table[pid].birth : ''),
    psCommand: (pid) => (table[pid] ? table[pid].command || '' : ''),
    psList: () => Object.entries(table).map(([pid, p]) => ({ pid: Number(pid), pgid: p.pgid || Number(pid), command: p.command || '' })),
    kill: (pid, signal) => {
      if (!table[Math.abs(pid)]) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      if (signal) signals.push([pid, signal]);
    }
  });

  describe('during a launch', () => {
    /**
     * Prepare a launch on a machine where the app-server is process 700.
     * @param {object} [over] - Seams that differ.
     * @returns {object} What `prepareLaunch` answers.
     */
    const prepare = (over = {}) => codex.prepareLaunch({
      project: { name: 'proj', path: tempDir }, engineProfile: { launch: { shellCommand: 'codex' } }, launchCmd: 'codex',
      enginePath: BIN, probe: { version: '0.180.0', enginePath: BIN }
    }, {
      psBirth: (pid) => `birth of ${pid}`,
      spawn: () => ({ pid: 700, unref() {} }),
      resolveSocket: (requested) => requested,
      sleep: () => {},
      ...over
    });

    it('is there before the server is, names this TangleClaw, and gains the server\'s pid', () => {
      let atSpawn;
      const prepared = prepare({
        spawn: (bin, args) => {
          const [name] = records();
          atSpawn = { args, mode: fs.statSync(path.join(runDir, name)).mode & 0o777, record: JSON.parse(fs.readFileSync(path.join(runDir, name), 'utf8')) };
          return { pid: 700, unref() {} };
        }
      });
      assert.equal(prepared.ok, true);
      const requested = prepared.handle.state.socketPath;
      assert.deepEqual(atSpawn, {
        args: ['app-server', '--listen', `unix://${requested}`],
        mode: 0o600,
        record: { socketPath: requested, enginePath: BIN, server: { pid: process.pid, birth: `birth of ${process.pid}` } }
      });
      const [name] = records();
      assert.equal(path.join(runDir, name), `${requested}${STARTING_SUFFIX}`);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, name), 'utf8')), { ...atSpawn.record, pid: 700, birth: 'birth of 700' });
    });

    it('goes when the channel row names the server', () => {
      const { handle } = prepare();
      assert.equal(records().length, 1);
      const row = codex.attachLaunch(handle, { sessionId: 1, sequenceId: 1, engineId: 'codex' });
      assert.equal(row.adapterState.socketPath, handle.state.socketPath);
      assert.deepEqual(records(), []);
    });

    it('goes when no server started', () => {
      assert.equal(prepare({ spawn: () => { throw new Error('no'); } }).ok, false);
      assert.equal(prepare({ spawn: () => ({ unref() {} }) }).ok, false);
      assert.deepEqual(records(), []);
    });

    it('goes with a server that never opened its socket', () => {
      let at = 0;
      const answer = prepare({ ...machine({}), psBirth: () => 'x', resolveSocket: () => null, now: () => (at += 3000) });
      assert.match(answer.reason, /did not open its socket/);
      assert.deepEqual(records(), []);
    });

    it('starts nothing when only the record cannot be written', (t) => {
      t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
      let started = false;
      const answer = prepare({ spawn: () => { started = true; return { pid: 700, unref() {} }; } });
      assert.match(answer.reason, /could not be written down, so nothing was started: disk full/);
      assert.equal(started, false);
    });

    it('starts nothing when it cannot be written', () => {
      fs.rmSync(runDir, { recursive: true });
      fs.writeFileSync(runDir, 'a file where the directory should be');
      let started = false;
      const answer = prepare({ spawn: () => { started = true; return { pid: 700, unref() {} }; } });
      fs.rmSync(runDir);
      assert.equal(answer.ok, false);
      assert.equal(started, false);
    });
  });

  describe('at boot', () => {
    /**
     * Leave a record behind.
     * @param {object} [over] - Fields that differ from a server that got no pid yet.
     * @returns {void}
     */
    const leave = (over = {}) => {
      fs.writeFileSync(`${socketPath}${STARTING_SUFFIX}`, JSON.stringify({ socketPath, enginePath: BIN, server: DEAD, ...over }));
    };
    const serverCommand = () => `${BIN} app-server --listen unix://${socketPath}`;

    it('does nothing without a record, or without a run directory', () => {
      assert.deepEqual(codex.sweepStarting(machine({})), { found: 0, ended: 0, left: 0 });
      fs.rmSync(runDir, { recursive: true });
      assert.deepEqual(codex.sweepStarting(machine({})), { found: 0, ended: 0, left: 0 });
    });

    it('ends the server whose pid is known, and its group', () => {
      leave({ pid: 700, birth: 'then' });
      assert.deepEqual(codex.sweepStarting(machine({ 700: { birth: 'then', command: serverCommand() } })), { found: 1, ended: 1, left: 0 });
      assert.deepEqual(signals, [[-700, 'SIGTERM']]);
      assert.deepEqual(records(), []);
    });

    it('never signals a pid that is somebody else\'s now', () => {
      leave({ pid: 700, birth: 'then' });
      assert.equal(codex.sweepStarting(machine({ 700: { birth: 'later', command: serverCommand() } })).ended, 0);
      leave({ pid: 700, birth: 'then' });
      assert.equal(codex.sweepStarting(machine({ 700: { birth: 'then', command: 'vim notes' } })).ended, 0);
      assert.deepEqual(signals, []);
      assert.deepEqual(records(), []);
    });

    it('finds a server without a pid by its socket path: the group\'s leader, not its child', () => {
      leave();
      const answer = codex.sweepStarting(machine({
        699: { birth: 'x', command: `${BIN} app-server --listen unix://${socketPath}0` },
        // Processes come in the order of their pids, so the child and a client are met before the server.
        697: { birth: 'x', command: `${BIN} --remote unix://${socketPath}` },
        698: { birth: 'x', command: serverCommand(), pgid: 700 },
        700: { birth: 'x', command: `node ${serverCommand()}` },
        702: { birth: 'x', command: `tail -f ${socketPath}` }
      }));
      assert.deepEqual(answer, { found: 1, ended: 1, left: 0 });
      assert.deepEqual(signals, [[-700, 'SIGTERM']]);
      assert.deepEqual(records(), []);
    });

    it('drops the record when no such server runs', () => {
      leave();
      assert.deepEqual(codex.sweepStarting(machine({ 9: { birth: 'x', command: 'launchd' } })), { found: 1, ended: 0, left: 0 });
      assert.deepEqual(records(), []);
    });

    it('leaves the server of a session alone and drops only the record', () => {
      leave({ pid: 700, birth: 'then' });
      store.startupControlChannels.open({ sessionId: 1, sequenceId: 1, engineId: 'codex', adapter: 'codex', adapterState: { pid: 700, birth: 'then', socketPath } });
      assert.deepEqual(codex.sweepStarting(machine({ 700: { birth: 'then', command: serverCommand() } })), { found: 1, ended: 0, left: 0 });
      assert.deepEqual(signals, []);
      assert.deepEqual(records(), []);
    });

    it('leaves everything of a TangleClaw that still runs, or that may', () => {
      const table = { 501: { birth: DEAD.birth }, 700: { birth: 'then', command: serverCommand() } };
      leave({ pid: 700, birth: 'then' });
      assert.deepEqual(codex.sweepStarting(machine(table)), { found: 1, ended: 0, left: 1 });
      table[501].birth = '';
      assert.deepEqual(codex.sweepStarting(machine(table)), { found: 1, ended: 0, left: 1 }, 'its birth cannot be read, but there is such a process');
      const forbidden = { ...machine(table), kill: () => { throw Object.assign(new Error('not allowed'), { code: 'EPERM' }); } };
      assert.deepEqual(codex.sweepStarting(forbidden), { found: 1, ended: 0, left: 1 }, 'nor may it be asked, so there is one');
      table[501].birth = 'a new process with the old pid';
      leave({ pid: 700, birth: 'then', server: { ...DEAD, birth: '' } });
      assert.deepEqual(codex.sweepStarting(machine(table)), { found: 1, ended: 0, left: 1 }, 'the record does not say which process it was');
      leave({ pid: 700, birth: 'then' });
      assert.deepEqual(codex.sweepStarting(machine(table)), { found: 1, ended: 1, left: 0 });
    });

    it('is part of the start of the adapter', async (t) => {
      const real = { ...codex._seams };
      t.after(() => { codex.stop(); Object.assign(codex._seams, real); });
      Object.assign(codex._seams, machine({ [process.pid]: { birth: 'now' }, 700: { birth: 'then', command: serverCommand() } }), {
        execFile: (bin, args, opts, answer) => answer(null, 'codex-cli 0.180.0\n')
      });
      leave({ pid: 700, birth: 'then' });
      await codex.start();
      assert.deepEqual(signals, [[-700, 'SIGTERM']]);
      assert.deepEqual(records(), []);
    });

    it('leaves a record it cannot read, and one without a pid while the processes cannot be listed', () => {
      for (const text of ['', '{', '{}', JSON.stringify({ socketPath: '/elsewhere.sock', server: DEAD })]) {
        fs.writeFileSync(`${socketPath}${STARTING_SUFFIX}`, text);
        assert.deepEqual(codex.sweepStarting(machine({})), { found: 1, ended: 0, left: 1 }, text);
      }
      leave();
      assert.deepEqual(codex.sweepStarting({ ...machine({}), psList: () => null }), { found: 1, ended: 0, left: 1 });
      assert.equal(records().length, 1);
    });

    it('leaves a server it cannot look at, until it can or the process is gone', () => {
      const table = { 700: { birth: 'then', command: '' } };
      leave({ pid: 700, birth: 'then' });
      assert.deepEqual(codex.sweepStarting(machine(table)), { found: 1, ended: 0, left: 1 }, 'its command cannot be read');
      const forbidden = { ...machine(table), kill: () => { throw Object.assign(new Error('not allowed'), { code: 'EPERM' }); } };
      assert.deepEqual(codex.sweepStarting(forbidden), { found: 1, ended: 0, left: 1 }, 'nor may it be asked');
      table[700] = { birth: '', command: serverCommand() };
      assert.deepEqual(codex.sweepStarting(machine(table)), { found: 1, ended: 0, left: 1 }, 'its birth cannot be read');
      assert.deepEqual([signals, records().length], [[], 1]);
      delete table[700];
      assert.deepEqual(codex.sweepStarting(machine(table)), { found: 1, ended: 0, left: 0 });
      assert.deepEqual(records(), []);
    });

    it('keeps the record of a server it could not signal', () => {
      leave({ pid: 700, birth: 'then' });
      const deps = machine({ 700: { birth: 'then', command: serverCommand() } });
      deps.kill = (pid, signal) => { throw Object.assign(new Error('not allowed'), { code: signal ? 'EPERM' : 'ESRCH' }); };
      assert.equal(codex.sweepStarting(deps).ended, 0);
      assert.equal(records().length, 1);
    });
  });
});
