'use strict';

/*
 * The launch baseline (#1309, #1406): what a project's tree looked like when a
 * session launched. Capture is driven against REAL temp repos rather than a
 * stubbed git, because the whole point is the shape git actually prints —
 * porcelain rename records, untracked-file expansion, a repo with no commits.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const launchBaseline = require('../lib/launch-baseline');
const { initRepo } = require('./_temp-repo');

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();

/**
 * The environment every git call in this file runs under, the
 * repository-making ones included, built fresh at each call.
 *
 * @returns {object} Environment for the git child
 */
function gitEnv() {
  return { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
}

/**
 * Run git in a directory with a fixed identity.
 * @param {string} cwd - Repo directory.
 * @param {...string} args - Argv after `git`.
 * @returns {string} Trimmed stdout.
 */
function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: gitEnv()
  }).trim();
}

/**
 * Make a repo with one commit containing `a.txt` and `dir/b.txt`.
 * @returns {string} Repo path.
 */
function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-launch-baseline-')));
  initRepo(dir, ['-b', 'main'], { env: gitEnv() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  fs.mkdirSync(path.join(dir, 'dir'));
  fs.writeFileSync(path.join(dir, 'dir', 'b.txt'), 'b\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

describe('launch-baseline.capture', () => {
  const dirs = [];
  after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('records HEAD, the toplevel, and an empty dirty set on a clean repo', () => {
    const dir = makeRepo(); dirs.push(dir);
    const b = launchBaseline.capture(dir);
    assert.equal(b.sha, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(b.toplevel, dir);
    assert.deepEqual(b.dirty, {
      paths: [], truncated: false, fingerprintVersion: launchBaseline.FINGERPRINT_VERSION, fingerprints: {},
      worktrees: { version: launchBaseline.FINGERPRINT_VERSION, entries: {} }
    });
  });

  it('lists modified, deleted, and untracked files — each untracked file, not its directory', () => {
    const dir = makeRepo(); dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    fs.rmSync(path.join(dir, 'dir', 'b.txt'));
    fs.mkdirSync(path.join(dir, 'new'));
    fs.writeFileSync(path.join(dir, 'new', 'c.txt'), 'c\n');
    const b = launchBaseline.capture(dir);
    assert.deepEqual([...b.dirty.paths].sort(), ['a.txt', 'dir/b.txt', 'new/c.txt']);
  });

  it('records paths relative to the repo root even when the project is a subdirectory', () => {
    const dir = makeRepo(); dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'dir', 'b.txt'), 'changed\n');
    const b = launchBaseline.capture(path.join(dir, 'dir'));
    assert.equal(b.toplevel, dir);
    assert.deepEqual(b.dirty.paths, ['dir/b.txt']);
  });

  it('records both names of a staged rename', () => {
    const dir = makeRepo(); dirs.push(dir);
    git(dir, 'mv', 'a.txt', 'renamed.txt');
    const b = launchBaseline.capture(dir);
    assert.deepEqual([...b.dirty.paths].sort(), ['a.txt', 'renamed.txt']);
  });

  it('is null for a directory that is not a repo, and for a repo with no commits', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-launch-plain-')); dirs.push(plain);
    assert.equal(launchBaseline.capture(plain), null);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-launch-empty-')); dirs.push(empty);
    initRepo(empty, [], { env: gitEnv() });
    assert.equal(launchBaseline.capture(empty), null, 'no HEAD means no start point to measure from');
    assert.equal(launchBaseline.capture(null), null);
  });

  it('keeps the start point but records dirty as NOT captured when only the status listing fails', () => {
    const dir = makeRepo(); dirs.push(dir);
    const exec = (file, args, opts) => {
      if (args[0] === 'status') {
        const err = new Error('spawnSync git ETIMEDOUT');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      return execFileSync(file, args, opts);
    };
    const b = launchBaseline.capture(dir, { exec });
    assert.equal(b.sha, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(b.dirty, null, 'a stopped listing is not a clean tree');
  });

  it('marks the dirty set truncated past the cap rather than storing a partial list as complete', () => {
    const dir = makeRepo(); dirs.push(dir);
    const many = Array.from({ length: launchBaseline.MAX_DIRTY_PATHS + 3 }, (_, i) => `?? f${i}`).join('\0') + '\0';
    const exec = (file, args, opts) => (args[0] === 'status' ? many : execFileSync(file, args, opts));
    const b = launchBaseline.capture(dir, { exec });
    assert.equal(b.dirty.truncated, true);
    assert.equal(b.dirty.paths.length, launchBaseline.MAX_DIRTY_PATHS);
    assert.equal(b.dirty.fingerprints, undefined, 'a partial set is never fingerprinted as if complete');
  });
});

describe('launch-baseline identity fingerprints (#2027)', () => {
  const dirs = [];
  after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('fingerprints every dirty path at launch: file bytes and mode, deletion, symlink target', () => {
    const dir = makeRepo(); dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    fs.rmSync(path.join(dir, 'dir', 'b.txt'));
    fs.symlinkSync('a.txt', path.join(dir, 'link'));
    const b = launchBaseline.capture(dir);
    assert.match(b.dirty.fingerprints['a.txt'], /^file:644:[0-9a-f]{64}$/);
    assert.equal(b.dirty.fingerprints['dir/b.txt'], 'absent');
    assert.match(b.dirty.fingerprints.link, /^symlink:[0-9a-f]{64}$/);
  });

  it('the same bytes and mode give the same fingerprint whatever the file time; any identity change gives another', () => {
    const dir = makeRepo(); dirs.push(dir);
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'one\n');
    const first = launchBaseline.fingerprint(dir, 'a.txt');
    fs.writeFileSync(file, 'one\n');
    const future = new Date(Date.now() + 3600 * 1000);
    fs.utimesSync(file, future, future);
    assert.equal(launchBaseline.fingerprint(dir, 'a.txt'), first, 'an identical rewrite is the same identity');
    fs.writeFileSync(file, 'two\n');
    assert.notEqual(launchBaseline.fingerprint(dir, 'a.txt'), first, 'a content change is another');
    fs.writeFileSync(file, 'one\n');
    fs.chmodSync(file, 0o755);
    assert.notEqual(launchBaseline.fingerprint(dir, 'a.txt'), first, 'an executable-bit change is another');
    fs.symlinkSync('x', path.join(dir, 'l1'));
    const link = launchBaseline.fingerprint(dir, 'l1');
    fs.rmSync(path.join(dir, 'l1'));
    fs.symlinkSync('y', path.join(dir, 'l1'));
    assert.notEqual(launchBaseline.fingerprint(dir, 'l1'), link, 'a symlink target change is another');
  });

  it('records each linked worktree with a digest of its status, so a later change shows', () => {
    const dir = makeRepo(); dirs.push(dir);
    const wt = fs.realpathSync(os.tmpdir()) + `/tc-lb-wt-${process.pid}-${Date.now()}`;
    dirs.push(wt);
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'side', wt], { cwd: dir, stdio: 'ignore' });
    const clean = launchBaseline.capture(dir).dirty.worktrees.entries[wt];
    assert.match(clean, /^[0-9a-f]{64}$/);
    fs.writeFileSync(path.join(wt, 'new.txt'), 'x\n');
    const dirtyNow = launchBaseline.capture(dir).dirty.worktrees.entries[wt];
    assert.notEqual(dirtyNow, clean, 'an untracked file in the worktree changes its digest');
    fs.writeFileSync(path.join(wt, 'new.txt'), 'y\n');
    const edited = launchBaseline.capture(dir).dirty.worktrees.entries[wt];
    assert.notEqual(edited, dirtyNow, 'a content change to an already-untracked file changes it too');
    fs.writeFileSync(path.join(wt, 'new.txt'), 'y\n');
    assert.equal(launchBaseline.capture(dir).dirty.worktrees.entries[wt], edited, 'an identical rewrite does not');
    assert.deepEqual(launchBaseline.parseLinkedWorktrees(`worktree ${dir}\nHEAD x\n\nworktree ${wt}\nHEAD y\n`, dir), [wt]);
  });

  it('one fingerprint format serves launch and finalize: both readers agree on every kind', async () => {
    const dir = makeRepo(); dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'f.txt'), 'bytes\n');
    fs.chmodSync(path.join(dir, 'f.txt'), 0o755);
    fs.symlinkSync('f.txt', path.join(dir, 'l'));
    for (const rel of ['f.txt', 'l', 'missing.txt', 'dir']) {
      const { fingerprint: later } = await launchBaseline.fingerprintAsync(dir, rel);
      assert.equal(later, launchBaseline.fingerprint(dir, rel), rel);
    }
  });

  it('what cannot be established is null, never a value that could compare equal', () => {
    const dir = makeRepo(); dirs.push(dir);
    fs.mkdirSync(path.join(dir, 'd'));
    assert.equal(launchBaseline.fingerprint(dir, 'd'), null, 'a directory has no file identity');
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(32));
    assert.equal(launchBaseline.fingerprint(dir, 'big.bin', 16), null, 'a file over the cap is not read');
  });

  it('the stored row keeps the fingerprints, and a row written before them reads without any', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fp-store-')); dirs.push(tmp);
    store._setBasePath(tmp);
    store.init();
    try {
      const project = store.projects.create({ name: 'fp-store', path: tmp, engine: 'claude' });
      const withFp = store.sessions.start({ projectId: project.id, engineId: 'claude',
        launchBaseline: { sha: 'a'.repeat(40), toplevel: tmp, dirty: { paths: ['x'], truncated: false, fingerprintVersion: 1, fingerprints: { x: 'absent' } } } });
      assert.deepEqual(store.sessions.getLaunchBaseline(withFp.id).dirty.fingerprints, { x: 'absent' });
      store.sessions.kill(withFp.id, 'test');
      const legacy = store.sessions.start({ projectId: project.id, engineId: 'claude',
        launchBaseline: { sha: 'b'.repeat(40), toplevel: tmp, dirty: { paths: ['x'], truncated: false } } });
      assert.equal(store.sessions.getLaunchBaseline(legacy.id).dirty.fingerprints, undefined);
    } finally {
      store.close();
    }
  });
});

describe('what is read ahead of a launch, so the launch does not hold the server for it (#4150)', () => {
  const dirs = [];
  after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  /**
   * A repo with linked worktrees, one of them holding an uncommitted file.
   * @param {number} count
   * @returns {{dir: string, worktrees: string[]}}
   */
  function repoWithWorktrees(count) {
    const dir = makeRepo();
    const beside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lb-early-')));
    dirs.push(dir, beside);
    const worktrees = Array.from({ length: count }, (_, i) => path.join(beside, `wt-${i}`));
    worktrees.forEach((wt, i) => git(dir, 'worktree', 'add', '-q', '-b', `side-${i}`, wt));
    fs.writeFileSync(path.join(worktrees[0], 'new.txt'), 'x\n');
    return { dir, worktrees };
  }

  /**
   * Capture a baseline and list the git commands it waited for.
   * @param {string} dir
   * @param {object} [options]
   * @returns {{worktrees: object, asked: string[]}}
   */
  function captureAsking(dir, options = {}) {
    const asked = [];
    const exec = (file, args, opts) => { asked.push(args[0]); return execFileSync(file, args, opts); };
    return { worktrees: launchBaseline.capture(dir, { ...options, exec }).dirty.worktrees, asked };
  }

  it('a launch uses the worktree record taken ahead of it, the one it would have taken itself', async () => {
    const { dir, worktrees } = repoWithWorktrees(6);
    const own = captureAsking(dir);
    assert.equal(own.asked.length, 4 + worktrees.length, 'by itself it asks git about each worktree');
    await launchBaseline.recordWorktreesEarly(dir);
    const early = captureAsking(dir);
    assert.deepEqual(early.worktrees, own.worktrees);
    assert.deepEqual(early.asked, ['rev-parse', 'rev-parse', 'status'], 'however many worktrees there are');
  });

  it('that record is used once, and not when it is old', async () => {
    const { dir } = repoWithWorktrees(1);
    await launchBaseline.recordWorktreesEarly(dir, { now: () => 1000 });
    const late = () => 1000 + launchBaseline.EARLY_WORKTREES_MAX_AGE_MS + 1;
    assert.ok(captureAsking(dir, { now: late }).asked.includes('worktree'), 'too old: the launch asks');
    await launchBaseline.recordWorktreesEarly(dir);
    assert.ok(!captureAsking(dir).asked.includes('worktree'));
    assert.ok(captureAsking(dir).asked.includes('worktree'), 'the next launch asks again');
  });

  it('a worktree changed after the record was taken still differs from it, so finalization reports the change', async () => {
    const { dir, worktrees } = repoWithWorktrees(2);
    await launchBaseline.recordWorktreesEarly(dir);
    fs.writeFileSync(path.join(worktrees[1], 'between.txt'), 'x\n');
    const { entries } = captureAsking(dir).worktrees;
    const now = captureAsking(dir).worktrees.entries;
    assert.equal(entries[worktrees[0]], now[worktrees[0]]);
    assert.notEqual(entries[worktrees[1]], now[worktrees[1]]);
  });

  it('a folder that is no repository leaves no record and does not throw', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lb-plain-')); dirs.push(plain);
    await launchBaseline.recordWorktreesEarly(plain);
    await launchBaseline.recordWorktreesEarly(null);
    assert.equal(launchBaseline.capture(plain), null);
  });

  describe('the warm-up', () => {
    const warmup = require('../lib/launch-warmup');
    const ciStatus = require('../lib/ci-status');
    const checkoutFreshness = require('../lib/checkout-freshness');
    const profileReconciler = require('../lib/profile-reconciler');
    const real = { refresh: ciStatus.refresh, refreshForLaunch: checkoutFreshness.refreshForLaunch, early: launchBaseline.recordWorktreesEarly };
    const env = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    let home;

    before(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lb-home-')); dirs.push(home);
      process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
      process.env.CODEX_HOME = path.join(home, 'codex');
      ciStatus.refresh = async () => {};
      checkoutFreshness.refreshForLaunch = async () => {};
    });

    after(() => {
      ciStatus.refresh = real.refresh;
      checkoutFreshness.refreshForLaunch = real.refreshForLaunch;
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    });

    it('reads the start of every session file, so the launch opens none of them', async () => {
      const { dir } = repoWithWorktrees(1);
      const at = '2026-01-01T00:00:00.000Z';
      const claude = path.join(home, 'claude', 'projects', 'any');
      const codex = path.join(home, 'codex', 'sessions');
      for (const folder of [claude, codex]) fs.mkdirSync(folder, { recursive: true });
      for (let i = 0; i < 45; i += 1) {
        fs.writeFileSync(path.join(claude, `c${i}.jsonl`), `${JSON.stringify({ cwd: i ? '/elsewhere' : dir, timestamp: at })}\n`);
      }
      fs.writeFileSync(path.join(codex, 'rollout-1.jsonl'), `${JSON.stringify({ timestamp: at, type: 'session_meta', payload: { id: 'x1', cwd: dir, timestamp: at } })}\n`);

      await warmup.warmForLaunch({ name: 'ahead', path: dir });

      const open = fs.openSync;
      const opened = [];
      fs.openSync = (file, ...rest) => { opened.push(String(file)); return open(file, ...rest); };
      try {
        assert.deepEqual([...profileReconciler.snapshotExistingSessionIds(dir, 'claude')], ['c0']);
        assert.deepEqual([...profileReconciler.snapshotExistingSessionIds(dir, 'codex')], ['x1']);
      } finally {
        fs.openSync = open;
      }
      assert.deepEqual(opened.filter((file) => file.startsWith(home)), []);
      assert.ok(!captureAsking(dir).asked.includes('worktree'), 'and the worktrees are recorded');
    });

    it('the server reads them when it starts, for the launches nothing warms up', async () => {
      const file = path.join(home, 'claude', 'projects', 'any', 'late.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ cwd: '/late', timestamp: '2026-01-01T00:00:00.000Z' })}\n`);
      await warmup.readSessionFiles();
      const open = fs.openSync;
      const opened = [];
      fs.openSync = (name, ...rest) => { opened.push(String(name)); return open(name, ...rest); };
      try {
        assert.deepEqual([...profileReconciler.snapshotExistingSessionIds('/late', 'claude')], ['late']);
      } finally {
        fs.openSync = open;
      }
      assert.ok(!opened.includes(file));
      const boot = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').split('require.main === module) {')[1];
      assert.match(boot, /serverPauses\.start\(\);[^;]*launchWarmup\.readSessionFiles\(\);/);
    });

    it('a read that fails leaves the launch to read for itself, and never fails the warm-up', async () => {
      launchBaseline.recordWorktreesEarly = async () => { throw new Error('no'); };
      try {
        await warmup.warmForLaunch({ name: 'ahead', path: '/nowhere' });
      } finally {
        launchBaseline.recordWorktreesEarly = real.early;
      }
    });
  });
});

describe('store.sessions launch baseline (schema v39)', () => {
  let tmpDir;
  let projectId;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-store-launch-baseline-'));
    store._setBasePath(tmpDir);
    store.init();
    projectId = store.projects.create({ name: 'lb-test', path: '/tmp/lb-test' }).id;
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips a baseline, and keeps it off the session object every API serves', () => {
    const baseline = { sha: 'a'.repeat(40), toplevel: '/tmp/lb-test', dirty: { paths: ['x.js', 'y/z.md'], truncated: false } };
    const s = store.sessions.start({ projectId, engineId: 'claude', launchBaseline: baseline });
    assert.deepEqual(store.sessions.getLaunchBaseline(s.id), baseline);
    assert.equal('launchBaseline' in store.sessions.get(s.id), false);
    store.sessions.kill(s.id, 'test');
  });

  it('reads null for a session started with no baseline, and for an unknown id', () => {
    const s = store.sessions.start({ projectId, engineId: 'claude' });
    assert.equal(store.sessions.getLaunchBaseline(s.id), null);
    assert.equal(store.sessions.getLaunchBaseline(999999), null);
    store.sessions.kill(s.id, 'test');
  });

  it('reads a corrupt dirty column as not captured, keeping the start point', () => {
    const s = store.sessions.start({ projectId, engineId: 'claude', launchBaseline: { sha: 'b'.repeat(40), toplevel: '/t', dirty: null } });
    store.getDb().prepare('UPDATE sessions SET launch_dirty = ? WHERE id = ?').run('{not json', s.id);
    assert.deepEqual(store.sessions.getLaunchBaseline(s.id), { sha: 'b'.repeat(40), toplevel: '/t', dirty: null });
    store.sessions.kill(s.id, 'test');
  });
});

// Sibling top-level describe: the suite above has already run init at the
// current schema, which would pre-create the columns this migration adds.
describe('sessions v38→v39 launch baseline migration on a REAL old DB', () => {
  it('adds the three columns to an existing sessions table; old rows read no baseline', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lb-mig-'));
    try {
      const { DatabaseSync } = require('node:sqlite');
      const seed = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
      seed.exec(`
        CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));
        INSERT INTO schema_version (version) VALUES (38);
        CREATE TABLE projects (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, path TEXT NOT NULL, engine_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          archived INTEGER NOT NULL DEFAULT 0, migration_status TEXT, orchestration_profile TEXT
        );
        INSERT INTO projects (id, name, path) VALUES (1, 'pre-v39', '/tmp/pre-v39');
        CREATE TABLE sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          engine_id TEXT NOT NULL, tmux_session TEXT, started_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT,
          status TEXT NOT NULL DEFAULT 'active', wrap_summary TEXT, prime_prompt TEXT, duration_seconds INTEGER,
          session_mode TEXT NOT NULL DEFAULT 'tmux', launch_mode TEXT, wrap_started_at TEXT, owner TEXT
        );
        INSERT INTO sessions (project_id, engine_id, tmux_session) VALUES (1, 'claude', 'pre-v39-sess');
      `);
      seed.close();

      store._setBasePath(tmpDir);
      store.init();
      const db = store.getDb();
      assert.equal(db.prepare('SELECT MAX(version) v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
      const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
      for (const c of ['launch_sha', 'launch_toplevel', 'launch_dirty']) assert.ok(cols.includes(c), `adds ${c}`);
      assert.equal(store.sessions.getLaunchBaseline(1), null, 'a pre-migration session has no baseline');
      const fresh = store.sessions.start({ projectId: 1, engineId: 'claude', launchBaseline: { sha: 'c'.repeat(40), toplevel: '/x', dirty: { paths: [], truncated: false } } });
      assert.equal(store.sessions.getLaunchBaseline(fresh.id).sha, 'c'.repeat(40));
    } finally {
      try { store.close(); } catch { /* already closed */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('launchSession stamps the baseline taken before the launch writes anything', () => {
  let tmpDir;
  let sessions;
  let tmux;
  let engines;
  const saved = {};
  const { installTmuxGuard, removeTmuxGuard, reapFixtureSessions } = require('./_tmux-guard');

  before(() => {
    installTmuxGuard();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lb-launch-'));
    store._setBasePath(tmpDir);
    store.init();
    sessions = require('../lib/sessions');
    tmux = require('../lib/tmux');
    engines = require('../lib/engines');
    saved.createSession = tmux.createSession;
    saved.probeSession = tmux.probeSession;
    saved.sendKeys = tmux.sendKeys;
    saved.detectEngine = engines.detectEngine;
    tmux.createSession = () => true;
    tmux.probeSession = () => ({ live: false, answered: true, cause: null });
    tmux.sendKeys = () => true;
    engines.detectEngine = () => ({ available: true, path: '/usr/bin/engine' });
  });

  after(() => {
    tmux.createSession = saved.createSession;
    tmux.probeSession = saved.probeSession;
    tmux.sendKeys = saved.sendKeys;
    engines.detectEngine = saved.detectEngine;
    store.close();
    removeTmuxGuard();
    const leaked = reapFixtureSessions(['lbl-']);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    assert.deepEqual(leaked, [], `leaked tmux sessions: ${leaked.join(', ')}`);
  });

  it('records HEAD and the pre-existing dirty file, and not the files the launch itself generated', () => {
    const dir = makeRepo();
    try {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'operator wip\n');
      // Track the engine config file the launch regenerates, clean, so a launch
      // that captured AFTER writing it would list it as dirty.
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# placeholder\n');
      git(dir, 'add', 'CLAUDE.md');
      git(dir, 'commit', '-q', '-m', 'track CLAUDE.md');
      store.projects.create({ name: 'lbl-repo', path: dir, engine: 'claude' });
      store.projectConfig.save(dir, { engine: 'claude' });
      const result = sessions.launchSession('lbl-repo');
      assert.ok(result.session, `launch must succeed: ${result.error}`);
      const b = store.sessions.getLaunchBaseline(result.session.id);
      assert.equal(b.sha, git(dir, 'rev-parse', 'HEAD'));
      assert.ok(b.dirty.paths.includes('a.txt'), 'the operator\'s uncommitted file is recorded');
      assert.equal(b.dirty.paths.includes('CLAUDE.md'), false,
        'a file the launch regenerates is this session\'s change, not dirty-before-launch');
      assert.notEqual(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '# placeholder\n',
        'fixture precondition: the launch really did rewrite CLAUDE.md');
      store.sessions.kill(result.session.id, 'test cleanup');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says which step it is at, for the log line of a server pause, and ends the last one (#4150)', () => {
    const serverPauses = require('../lib/server-pauses');
    const dir = makeRepo();
    const steps = [];
    const at = {};
    const real = { step: serverPauses.step, capture: launchBaseline.capture, createSession: tmux.createSession };
    serverPauses.step = (name) => { steps.push(name); };
    launchBaseline.capture = (...args) => { at.capture = steps.at(-1); return real.capture(...args); };
    tmux.createSession = () => { at.createSession = steps.at(-1); return true; };
    try {
      store.projects.create({ name: 'lbl-steps', path: dir, engine: 'claude' });
      const result = sessions.launchSession('lbl-steps');
      assert.ok(result.session, `launch must succeed: ${result.error}`);
      store.sessions.kill(result.session.id, 'test cleanup');
      assert.deepEqual(steps, ['checks', 'preflight', 'baseline and heal', 'settings and model', 'prime and rules',
        'engine config and hooks', 'snapshot', 'engine admission', 'channel version', 'isolation check', 'tmux check',
        'engine session files and folder trust', 'tmux create', 'session row', 'after create', null]);
      assert.deepEqual(at, { capture: 'baseline and heal', createSession: 'tmux create' });

      steps.length = 0;
      assert.ok(sessions.launchSession('lbl-no-such-project').error);
      launchBaseline.capture = () => { throw new Error('unreadable'); };
      assert.throws(() => sessions.launchSession('lbl-steps'), /unreadable/);
      assert.deepEqual(steps, ['checks', null, 'checks', 'preflight', 'baseline and heal', null], 'a launch that is refused or fails too');
    } finally {
      serverPauses.step = real.step;
      launchBaseline.capture = real.capture;
      tmux.createSession = real.createSession;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('heals after the baseline: the migrated project.json is the session\'s change, and the prime says so (#1511)', () => {
    const dir = makeRepo();
    try {
      fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), `${JSON.stringify({ engine: 'claude', silentPrime: false, lastWrapSha: 'abc1234' }, null, 2)}\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'track project.json with the retired key');
      store.projects.create({ name: 'lbl-heal', path: dir, engine: 'claude' });
      const result = sessions.launchSession('lbl-heal');
      assert.ok(result.session, `launch must succeed: ${result.error}`);

      const b = store.sessions.getLaunchBaseline(result.session.id);
      assert.equal(b.dirty.paths.includes('.tangleclaw/project.json'), false,
        'heal ran before the baseline, so its rewrite would read as dirty-before-launch and repeat every session');
      const onDisk = JSON.parse(fs.readFileSync(path.join(dir, '.tangleclaw', 'project.json'), 'utf8'));
      assert.equal(Object.prototype.hasOwnProperty.call(onDisk, 'lastWrapSha'), false, 'the launch migrated the key');
      assert.equal(require('../lib/wrap-state').readLastWrapSha(dir).sha, 'abc1234');
      assert.match(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), /BEGIN:tangleclaw-state/);
      assert.match(result.primePrompt, /TangleClaw housekeeping: moved lastWrapSha out of project\.json/);
      store.sessions.kill(result.session.id, 'test cleanup');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the web UI launch path heals too, after its baseline', async () => {
    const tunnel = require('../lib/tunnel');
    const heal = require('../lib/project-heal');
    const launchBaseline = require('../lib/launch-baseline');
    const order = [];
    const savedTunnel = { detectTunnel: tunnel.detectTunnel, ensureTunnel: tunnel.ensureTunnel };
    const savedHeal = heal.healOnLaunch;
    const savedCapture = launchBaseline.capture;
    tunnel.detectTunnel = async () => ({ active: false });
    tunnel.ensureTunnel = async () => ({ ok: false, error: 'no tunnel in tests' });
    heal.healOnLaunch = (p) => { order.push(['heal', p]); return { report: null }; };
    launchBaseline.capture = (p) => { order.push(['baseline', p]); return null; };
    try {
      const r = await sessions.launchWebuiSession('lbl-webui', { localPort: 1, host: 'h' }, 'openclaw:x', {}, { path: '/tmp/lbl-webui' });
      assert.match(r.error, /Tunnel failed/, 'fixture: the launch stops at the stubbed tunnel');
      assert.deepEqual(order, [['baseline', '/tmp/lbl-webui'], ['heal', '/tmp/lbl-webui']]);
    } finally {
      Object.assign(tunnel, savedTunnel);
      heal.healOnLaunch = savedHeal;
      launchBaseline.capture = savedCapture;
    }
  });
});
