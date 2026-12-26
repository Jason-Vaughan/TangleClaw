'use strict';

/*
 * An update beside a working server (#4207), done for real: a scratch checkout
 * with an origin of its own, the real update process, real git and a real
 * database. The module under test is the scratch checkout's copy, because the
 * updater moves the checkout its own code lies in.
 *
 * The release it updates to replaces every library file by one that throws. An
 * update that loads any of TangleClaw's code after the move fails on it.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { initRepo } = require('./_temp-repo');

const REPO = path.join(__dirname, '..');
const NEW_CODE = "throw new Error('code of the new release was loaded');\n";

let root; let checkout; let home; let startSha;
let runner; let gate; let store;
let original;

/**
 * Run git in the scratch checkout.
 * @param {...string} args - git arguments.
 * @returns {string}
 */
function git(...args) {
  return execFileSync('git', args, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * Wait for something to become true.
 * @param {() => boolean} test - The question.
 * @param {string} what - For the failure.
 * @returns {Promise<void>}
 */
async function until(test, what) {
  const deadline = Date.now() + 15000;
  while (!test()) {
    assert.ok(Date.now() < deadline, `waited in vain for: ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

/** @returns {string[]} What lies in the backup folder. */
function backups() {
  const dir = path.join(home, 'backups');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

/**
 * Make git stop in the middle of its checkout until told to go on.
 * @returns {{reached: () => boolean, goOn: () => void}}
 */
function holdCheckout() {
  const marker = path.join(root, 'in-checkout');
  const hold = path.join(root, 'hold');
  fs.writeFileSync(hold, '');
  const hook = path.join(checkout, '.git', 'hooks', 'post-checkout');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nwhile [ -e '${hold}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
  return { reached: () => fs.existsSync(marker), goOn: () => fs.rmSync(hold, { force: true }) };
}

/**
 * Remember the update process that is started.
 * @returns {{child: import('node:child_process').ChildProcess|null}}
 */
function watchChild() {
  const seen = { child: null };
  runner._internal.spawn = (...args) => {
    seen.child = original.spawn(...args);
    return seen.child;
  };
  return seen;
}

describe('an update beside a working server (#4207)', () => {
  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-update-runner-')));
    checkout = path.join(root, 'checkout');
    home = path.join(root, 'home');
    const origin = path.join(root, 'origin.git');
    for (const dir of [checkout, home, origin]) fs.mkdirSync(dir);
    for (const entry of ['lib', 'data', 'scripts', 'version.json', 'README.md']) {
      fs.cpSync(path.join(REPO, entry), path.join(checkout, entry), { recursive: true });
    }
    fs.mkdirSync(path.join(checkout, 'public'));
    for (const file of fs.readdirSync(path.join(REPO, 'public')).filter((f) => f.endsWith('.js'))) {
      fs.copyFileSync(path.join(REPO, 'public', file), path.join(checkout, 'public', file));
    }
    initRepo(origin, ['--bare']);
    initRepo(checkout, ['-b', 'main']);
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('add', '-A');
    git('commit', '-q', '-m', 'the release that runs');
    startSha = git('rev-parse', 'HEAD');

    for (const file of fs.readdirSync(path.join(checkout, 'lib'), { recursive: true }).filter((f) => f.endsWith('.js'))) {
      fs.writeFileSync(path.join(checkout, 'lib', file), NEW_CODE);
    }
    fs.writeFileSync(path.join(checkout, 'version.json'), '{ "version": "99.0.0" }\n');
    git('commit', '-q', '-a', '-m', 'the next release');
    git('tag', 'v99.0.0');
    git('remote', 'add', 'origin', origin);
    git('push', '-q', 'origin', 'main', 'v99.0.0');
    git('reset', '-q', '--hard', startSha);

    const load = createRequire(path.join(checkout, 'lib', 'index.js'));
    store = load('./store');
    store._setBasePath(home);
    store.init();
    store.getDb().exec('CREATE TABLE update_test (n INTEGER, filler BLOB)');
    store.getDb().exec(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 4000)
      INSERT INTO update_test SELECT -n, randomblob(4000) FROM c`);
    gate = load('./update-gate');
    runner = load('./update-runner');
    original = { ...runner._internal };
  });

  after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    git('checkout', '-q', '-f', 'main');
    git('reset', '-q', '--hard', startSha);
    git('clean', '-q', '-fd');
    try { git('tag', '-d', 'v99.0.0'); } catch { /* not fetched yet */ }
    for (const left of ['backups', 'update.lock']) fs.rmSync(path.join(home, left), { recursive: true, force: true });
    Object.assign(runner._internal, original, { allowed: () => true });
  });

  afterEach(async () => {
    fs.rmSync(path.join(root, 'hold'), { force: true });
    fs.rmSync(path.join(root, 'in-checkout'), { force: true });
    await until(() => !gate.isUpdating(), 'the update to end');
    fs.rmSync(path.join(checkout, '.git', 'hooks', 'post-checkout'), { force: true });
  });

  it('moves the checkout while the server goes on answering and writing', async () => {
    const modes = new Set();
    runner._internal.backup = (db, dest, opts) => original.backup(db, dest, {
      ...opts,
      progress: (state) => {
        for (const file of backups()) modes.add(`${file.replace(/.*\.db/, 'db')} ${(fs.statSync(path.join(home, 'backups', file)).mode & 0o777).toString(8)}`);
        opts.progress(state);
      }
    });
    const insert = store.getDb().prepare('INSERT INTO update_test (n) VALUES (?)');
    let result = null;
    const running = runner.applyUpdate().then((r) => { result = r; });
    let writes = 0;
    while (!result) {
      insert.run(writes++);
      await new Promise((resolve) => { setTimeout(resolve, 2); });
    }
    await running;

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.toRef, 'v99.0.0');
    assert.equal(git('rev-parse', 'HEAD'), result.toSha);
    assert.equal(git('describe', '--tags', '--exact-match'), 'v99.0.0');
    assert.ok(writes > 10, `the server wrote ${writes} times during the update`);
    assert.equal(store.getDb().prepare('SELECT count(*) AS n FROM update_test WHERE n >= 0').get().n, writes, 'every write is in the live database');

    assert.deepEqual([...modes].sort(), ['db.partial 600', 'db.partial-journal 600'], 'nobody else can read the copy, nor its journal, while it is made');
    assert.deepEqual(backups(), [path.basename(result.dbBackup.path)], 'the copy is all that is left');
    assert.equal(fs.statSync(result.dbBackup.path).mode & 0o777, 0o600);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(result.dbBackup.path)).digest('hex'), result.dbBackup.sha256);
    await until(() => !gate.isUpdating(), 'the update to end');
    assert.equal(fs.existsSync(path.join(home, 'update.lock')), false);
  });

  it('hands on a refusal and what it found, unchanged', async () => {
    fs.appendFileSync(path.join(checkout, 'README.md'), '\n');
    const refused = await runner.applyUpdate();
    assert.equal(refused.code, 'dirty-tree');
    assert.deepEqual(refused.dirty.realWork, ['README.md']);
    assert.equal(refused.fromSha, startSha);

    const applied = await until(() => !gate.isUpdating(), 'the first to end').then(() => runner.applyUpdate({ discardDirty: true }));
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.backedUpRealWork[0].path, 'README.md');
  });

  it('is one at a time, also for a server that was started meanwhile', async () => {
    const hold = holdCheckout();
    const first = runner.applyUpdate();
    await until(hold.reached, 'git to be in the middle of the checkout');

    assert.equal((await runner.applyUpdate()).code, 'update-running');
    // The repository's own copy of the gate knows nothing of this server's
    // update: it is in the place of a server that has just started.
    const other = require('../lib/update-gate');
    const saved = other._internal.home;
    other._internal.home = () => home;
    try {
      assert.equal(other.isUpdating(), true, 'the lock file says so');
      assert.equal(other.acquire(), null);
      hold.goOn();
      assert.equal((await first).ok, true);
      await until(() => !other.isUpdating(), 'the new server to see the end');
    } finally {
      other._internal.home = saved;
    }
  });

  it('says that nothing was changed when the process dies before it changed anything', async () => {
    const seen = watchChild();
    let copying = false;
    let goOn;
    const gone = new Promise((resolve) => { goOn = resolve; });
    runner._internal.backup = async (...args) => {
      copying = true;
      await gone;
      return original.backup(...args);
    };
    const running = runner.applyUpdate();
    await until(() => copying, 'the copy to begin');
    seen.child.kill('SIGKILL');
    const result = await running;
    assert.equal(result.code, 'git-error');
    assert.match(result.error, /ended by SIGKILL.*as it was/);
    assert.equal(git('rev-parse', 'HEAD'), startSha);
    goOn();
    await until(() => backups().length === 0, 'the copy nobody will check to be removed');
  });

  it('asks for recovery when the process dies in the middle, and holds the others back while its git goes on', async () => {
    const hold = holdCheckout();
    const seen = watchChild();
    const running = runner.applyUpdate();
    await until(hold.reached, 'git to be in the middle of the checkout');
    seen.child.kill('SIGKILL');
    const result = await running;
    assert.equal(result.code, 'recovery-failed');
    assert.equal(result.fromSha, startSha);
    assert.deepEqual([result.recovery.fromSha, result.recovery.fromRef], [startSha, 'main']);
    assert.equal(result.recovery.observed.headSha, null, 'nothing is claimed about a checkout nobody looked at');
    assert.equal(gate.isUpdating(), true, 'its git is still at work');
    hold.goOn();
    await until(() => !gate.isUpdating(), 'git to end');
  });

  it('leaves no part of a copy behind, and moves nothing, when the copy fails', async () => {
    runner._internal.copyLimitMs = 1;
    const tooLong = await runner.applyUpdate();
    assert.equal(tooLong.code, 'reconcile-required');
    assert.equal(tooLong.reconcile[0].reason, 'backup-failed');
    await until(() => backups().length === 0, 'the late copy to end and be removed');
    await until(() => !gate.isUpdating(), 'the first to end');

    // The server goes away in the middle of the copy: the pipe closes.
    runner._internal.copyLimitMs = original.copyLimitMs;
    const seen = watchChild();
    let goOn;
    const gone = new Promise((resolve) => { goOn = resolve; });
    runner._internal.backup = async () => {
      seen.child.stdin.end();
      await gone;
    };
    const alone = await runner.applyUpdate();
    assert.equal(alone.reconcile[0].reason, 'backup-failed');
    assert.deepEqual(backups(), []);
    goOn();
    assert.equal(git('rev-parse', 'HEAD'), startSha);
  });

  it('gives up on the copy in time when another process holds the database', async () => {
    const holder = spawn(process.execPath, ['--no-warnings', '-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      db.exec('PRAGMA busy_timeout = 5000; BEGIN EXCLUSIVE');
      process.stdout.write('held');
      process.stdin.on('data', () => { db.exec('ROLLBACK'); process.exit(0); });`, path.join(home, 'tangleclaw.db')], { stdio: ['pipe', 'pipe', 'inherit'] });
    await new Promise((resolve) => { holder.stdout.once('data', resolve); });
    try {
      runner._internal.copyLimitMs = 500;
      const asked = Date.now();
      const result = await runner.applyUpdate();
      assert.ok(Date.now() - asked < 4000, `answered after ${Date.now() - asked} ms`);
      assert.equal(result.reconcile[0].reason, 'backup-failed');
      assert.equal(git('rev-parse', 'HEAD'), startSha);
      await until(() => !gate.isUpdating(), 'the others to be let go on while the database is still held');
    } finally {
      const gone = new Promise((resolve) => { holder.on('exit', resolve); });
      holder.stdin.write('x');
      await gone;
    }
    await until(() => backups().length === 0, 'the late copy to end and be removed');
  });

  it('says what to do when the server\'s own Node is no longer there', async () => {
    runner._internal.spawn = (_cmd, args, opts) => original.spawn(path.join(root, 'old-node'), args, opts);
    const result = await runner.applyUpdate();
    assert.equal(result.code, 'git-error');
    assert.match(result.error, /nothing was changed\. Restart TangleClaw, then update again/);
    assert.equal(gate.isUpdating(), false);
  });

  it('claims nothing about the checkout after a line it could not read', async () => {
    const mumbles = path.join(root, 'mumbles.js');
    fs.writeFileSync(mumbles, `require('node:fs').writeSync(3, ${JSON.stringify('{"begun":{"fromSha\n')});`);
    runner._internal.childPath = mumbles;
    const result = await runner.applyUpdate();
    assert.equal(result.code, 'recovery-failed');
    assert.equal(result.fromSha, null);
    assert.doesNotMatch(result.error, /as it was/);
  });

  it('leaves nothing that looks like a backup when server and update process die in the middle of the copy', async () => {
    const dies = path.join(root, 'server-that-dies.js');
    fs.writeFileSync(dies, `const load = require('node:module').createRequire(${JSON.stringify(path.join(checkout, 'lib', 'index.js'))});
      const store = load('./store');
      store._setBasePath(${JSON.stringify(home)});
      store.init();
      const { _internal, applyUpdate } = load('./update-runner');
      const { spawn, backup } = _internal;
      let child;
      _internal.allowed = () => true;
      _internal.spawn = (...args) => (child = spawn(...args));
      _internal.backup = (db, dest) => backup(db, dest, {
        rate: 100,
        progress: ({ totalPages, remainingPages }) => {
          if (remainingPages * 2 > totalPages) return;
          for (const pid of [child.pid, process.pid]) process.kill(pid, 'SIGKILL');
        }
      });
      applyUpdate();`);
    const server = spawn(process.execPath, ['--no-warnings', dies], { stdio: 'ignore' });
    assert.equal(await new Promise((resolve) => { server.on('exit', (_code, signal) => resolve(signal)); }), 'SIGKILL');
    await until(() => !gate.isUpdating(), 'the update process to be gone');
    assert.ok(backups().length > 0);
    for (const name of backups()) assert.match(name, /\.partial(-journal)?$/);
    assert.equal(git('rev-parse', 'HEAD'), startSha);

    const earlier = 'tangleclaw-pre-update-1.0.0-2026-01-01T00-00-00-000Z.db';
    fs.writeFileSync(path.join(home, 'backups', earlier), 'the way back to an earlier release');
    const result = await runner.applyUpdate();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(backups().sort(), [earlier, path.basename(result.dbBackup.path)]);
    assert.match(result.dbBackup.path, /\.db$/);
  });

  it('has loaded everything it may need before the checkout moves', async () => {
    const list = path.join(root, 'loaded.json');
    const probe = path.join(root, 'probe.js');
    fs.writeFileSync(probe, `process.on('exit', () => require('node:fs').writeFileSync(${JSON.stringify(list)}, JSON.stringify(Object.keys(require.cache))));`);
    let ended;
    runner._internal.spawn = (cmd, args, opts) => {
      const child = original.spawn(cmd, ['--require', probe, ...args], opts);
      ended = new Promise((resolve) => { child.on('exit', resolve); });
      return child;
    };
    assert.equal((await runner.applyUpdate()).ok, true);
    await ended;
    // Whatever it loads after the move throws, and is not on this list.
    const loaded = JSON.parse(fs.readFileSync(list, 'utf8')).map((file) => path.basename(file));
    const wanted = ['update-applier.js', 'update-checker.js'].flatMap((file) => [...fs.readFileSync(path.join(REPO, 'lib', file), 'utf8')
      .matchAll(/require\('\.\/([^']+)'\)/g)].map((m) => `${path.basename(m[1], '.js')}.js`));
    assert.ok(wanted.length > 5);
    assert.deepEqual(wanted.filter((file) => !loaded.includes(file)), []);
  });

  it('copies into the backup folder only, and never over a file', async () => {
    const outside = path.join(home, 'elsewhere.db');
    const taken = path.join(home, 'backups', 'taken.db');
    fs.mkdirSync(path.dirname(taken));
    fs.writeFileSync(taken, 'kept');
    const asks = path.join(root, 'asks.js');
    fs.writeFileSync(asks, `const fs = require('node:fs');
      const lines = require('node:readline').createInterface({ input: process.stdin });
      const ask = ${JSON.stringify([outside, taken])};
      const answers = [];
      lines.on('line', (line) => {
        const heard = JSON.parse(line);
        if (!heard.protocol) answers.push(heard.copied);
        if (ask.length) return fs.writeSync(3, JSON.stringify({ copyTo: ask.shift() }) + '\\n');
        fs.writeSync(3, JSON.stringify({ result: { ok: false, answers } }) + '\\n');
        lines.close();
      });`);
    runner._internal.childPath = asks;
    assert.deepEqual((await runner.applyUpdate()).answers, [false, false]);
    assert.equal(fs.existsSync(outside), false);
    assert.equal(fs.readFileSync(taken, 'utf8'), 'kept');
  });

  it('changes nothing when the code on disk speaks another protocol', async () => {
    const source = fs.readFileSync(path.join(checkout, 'lib', 'update-apply-child.js'), 'utf8');
    const other = path.join(checkout, 'lib', 'update-apply-child-other.js');
    fs.writeFileSync(other, source.replace(/const PROTOCOL = \d+;/, 'const PROTOCOL = 0;'));
    runner._internal.childPath = other;
    const result = await runner.applyUpdate();
    assert.equal(result.code, 'git-error');
    assert.match(result.error, /nothing was changed\. Restart TangleClaw/);
    assert.equal(git('rev-parse', 'HEAD'), startSha);
    assert.deepEqual(backups(), []);
  });

  it('leaves the update by hand as the way out when its own code is broken', async () => {
    for (const file of ['update-runner.js', 'update-apply-child.js']) fs.writeFileSync(path.join(checkout, 'lib', file), NEW_CODE);
    git('commit', '-q', '-a', '-m', 'a release whose update button is broken');
    const failed = await runner.applyUpdate();
    assert.equal(failed.code, 'git-error');
    assert.match(failed.error, /ended before it changed anything/);
    assert.deepEqual([backups(), gate.isUpdating()], [[], false]);

    // On a release tag, as an install is after an update.
    git('tag', '-f', 'v98.0.0');
    git('checkout', '-q', 'v98.0.0');
    const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
    const out = execFileSync(process.execPath, [path.join(checkout, 'scripts', 'apply-update.js')], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, HOME: home, TANGLECLAW_HOME: home }
    });
    assert.match(out, /v99\.0\.0/);
    assert.equal(git('describe', '--tags', '--exact-match'), 'v99.0.0');
    assert.equal(backups().length, 1);
    assert.equal(gate.isUpdating(), false);
  });

  it('still updates on a Node that cannot copy in steps', async () => {
    runner._internal.backup = undefined;
    const result = await runner.applyUpdate();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(fs.statSync(result.dbBackup.path).mode & 0o777, 0o600);
  });

  it('starts nothing under the test runner unless a test asks for it', async () => {
    runner._internal.allowed = original.allowed;
    runner._internal.spawn = () => assert.fail('an update process was started');
    const result = await runner.applyUpdate();
    assert.equal(result.ok, false);
    assert.match(result.error, /test runner/);
    assert.equal(gate.isUpdating(), false);
  });
});
