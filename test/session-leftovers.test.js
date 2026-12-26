'use strict';

/*
 * Did the last session end leaving work behind (#1544)?
 *
 * Most cases fake `git` through `_internal.exec`, so each decides exactly what
 * the checkout shows. Two cases run real git in a temp repository, because the
 * status comparison and the unpushed count are only as right as the git
 * commands behind them. Every case runs on a temp store, never the live one.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile, execFileSync } = require('node:child_process');
const { setLevel } = require('../lib/logger');

setLevel('error');

const doubles = require('./_exec-results');

const store = require('../lib/store');
const leftovers = require('../lib/session-leftovers');
const launchBaseline = require('../lib/launch-baseline');
const branchRetireSafety = require('../lib/branch-retire-safety');
const { initRepo } = require('./_temp-repo');

const SHA = 'a'.repeat(40);

/**
 * `git status --porcelain -z` output for some paths.
 * @param {string[]} paths
 * @returns {string}
 */
function porcelain(paths) {
  return paths.map((p) => ` M ${p}\0`).join('');
}

/**
 * A fake `execFile` wrapper driven by a scenario.
 * - `toplevel`: what `rev-parse --show-toplevel` prints
 * - `status`: changed paths now
 * - `unpushed`: the `rev-list --count` answer (a number, or raw text)
 * - `fail`: `{toplevel|status|revList: execResult}` to fail that read
 * - `gitMissing`: `git --version` fails too (with `fail.toplevel`), so an
 *   ENOENT means git itself is missing rather than the folder
 * - `hold`: a promise every read waits on
 * @param {object} scenario
 * @returns {{exec: Function, calls: Array<string[]>}}
 */
function fakeGit(scenario) {
  const calls = [];
  const ok = (stdout) => ({ exitCode: 0, stdout, stderr: '', error: null });
  const fail = scenario.fail || {};
  const exec = async (file, args) => {
    assert.equal(file, 'git');
    calls.push(args);
    if (scenario.hold) await scenario.hold;
    if (args[0] === '--version') return scenario.gitMissing ? fail.toplevel : ok('git version 2.x\n');
    if (args[0] === 'rev-parse') return fail.toplevel || ok(`${scenario.toplevel}\n`);
    if (args[0] === 'status') return fail.status || ok(porcelain(scenario.status || []));
    if (args[0] === 'rev-list') return fail.revList || ok(`${scenario.unpushed ?? 0}\n`);
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  return { exec, calls };
}

describe('session leftovers (#1544)', () => {
  let storeDir;
  let prevBase;
  let project;
  let seq = 0;
  const realExec = leftovers._internal.exec;
  const realNow = leftovers._internal.now;

  before(() => {
    prevBase = store._getBasePath();
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-leftovers-'));
    store.close();
    store._setBasePath(storeDir);
    store.init();
  });

  after(() => {
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(storeDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    seq += 1;
    const dir = fs.mkdtempSync(path.join(storeDir, 'proj-'));
    project = store.projects.create({ name: `leftovers-${seq}`, path: dir, engine: 'claude' });
    leftovers._reset();
  });

  afterEach(() => {
    leftovers._internal.exec = realExec;
    leftovers._internal.now = realNow;
    leftovers._reset();
  });

  /**
   * Start a session with a launch baseline and end it.
   * @param {'killed'|'crashed'|'wrapped'|'active'} how
   * @param {object|null} [baseline] - null for none
   * @returns {object} The session
   */
  function sessionThat(how, baseline = { sha: SHA, toplevel: project.path, dirty: { paths: ['already.txt'], truncated: false } }) {
    const s = store.sessions.start({ projectId: project.id, engineId: 'claude', launchBaseline: baseline });
    if (how === 'killed') store.sessions.kill(s.id, 'test');
    if (how === 'crashed') store.sessions.markCrashed(s.id, 'test');
    if (how === 'wrapped') store.sessions.wrap(s.id, 'done');
    return s;
  }

  /**
   * Install a scenario and read the answer after one refresh.
   * @param {object} scenario
   * @returns {Promise<object|null>}
   */
  async function answerWith(scenario) {
    leftovers._internal.exec = fakeGit({ toplevel: project.path, ...scenario }).exec;
    return leftovers.refresh(project);
  }

  describe('when it applies', () => {
    it('answers nothing while a session is active, and spawns nothing', async () => {
      sessionThat('active');
      const git = fakeGit({ toplevel: project.path });
      leftovers._internal.exec = git.exec;
      assert.equal(leftovers.read(project), null);
      assert.equal(await leftovers.refresh(project), null);
      assert.equal(git.calls.length, 0);
    });

    it('answers nothing while an older session is still recorded active', async () => {
      sessionThat('active');
      sessionThat('killed');
      const git = fakeGit({ toplevel: project.path, status: ['x.txt'] });
      leftovers._internal.exec = git.exec;
      assert.equal(leftovers.read(project), null);
      assert.equal(await leftovers.refresh(project), null);
      assert.equal(git.calls.length, 0);
    });

    it('answers nothing when the last session wrapped', async () => {
      sessionThat('wrapped');
      assert.equal(await answerWith({ status: ['new.txt'] }), null);
      assert.equal(leftovers.read(project), null);
    });

    it('answers nothing for a project that never ran a session', () => {
      assert.equal(leftovers.read(project), null);
    });

    it('answers about the latest session only, when an older one was killed', async () => {
      sessionThat('killed');
      sessionThat('wrapped');
      assert.equal(await answerWith({ status: ['new.txt'] }), null);
    });
  });

  describe('what a killed session left', () => {
    it('is clean when nothing changed and nothing is unpushed', async () => {
      const s = sessionThat('killed');
      const a = await answerWith({ status: [], unpushed: 0 });
      assert.equal(a.state, 'clean');
      assert.equal(a.sessionId, s.id);
      assert.equal(a.status, 'killed');
      assert.equal(a.scope, 'session');
      assert.match(a.endedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      assert.match(a.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
    });

    it('does not count a path that was already changed at launch', async () => {
      sessionThat('killed');
      const a = await answerWith({ status: ['already.txt'], unpushed: 0 });
      assert.equal(a.state, 'clean');
      assert.equal(a.newPathCount, 0);
    });

    it('reports paths changed since launch, sorted and capped, with the total', async () => {
      sessionThat('killed');
      const paths = ['z.txt', 'already.txt', 'b.txt', 'a.txt', 'd.txt', 'c.txt', 'e.txt', 'f.txt'];
      const a = await answerWith({ status: paths, unpushed: 0 });
      assert.equal(a.state, 'left-work');
      assert.equal(a.newPathCount, 7);
      assert.deepEqual(a.newPaths, ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']);
      assert.equal(a.newPaths.length, leftovers.MAX_PATHS);
      assert.equal(a.snapshotComplete, true);
    });

    it('reports commits since launch that no remote has', async () => {
      sessionThat('killed');
      const git = fakeGit({ toplevel: project.path, status: [], unpushed: 3 });
      leftovers._internal.exec = git.exec;
      const a = await leftovers.refresh(project);
      assert.equal(a.state, 'left-work');
      assert.equal(a.unpushed, 3);
      assert.deepEqual(git.calls.find((c) => c[0] === 'rev-list'), ['rev-list', '--count', `${SHA}..HEAD`, '--not', '--remotes']);
    });

    for (const [label, dirty] of [['was not captured', null], ['was truncated', { paths: ['already.txt'], truncated: true }]]) {
      it(`counts every changed path when the launch list ${label}, and says so`, async () => {
        sessionThat('killed', { sha: SHA, toplevel: project.path, dirty });
        const a = await answerWith({ status: ['already.txt'], unpushed: 0 });
        assert.equal(a.state, 'left-work');
        assert.deepEqual(a.newPaths, ['already.txt']);
        assert.equal(a.snapshotComplete, false);
      });
    }
  });

  describe('a crashed session', () => {
    it('is answered the same way, clean or not', async () => {
      sessionThat('crashed');
      assert.equal((await answerWith({ status: [], unpushed: 0 })).state, 'clean');
      leftovers._reset();
      const a = await answerWith({ status: ['x.txt'], unpushed: 0 });
      assert.equal(a.state, 'left-work');
      assert.equal(a.status, 'crashed');
    });
  });

  describe('when it cannot tell', () => {
    it('says there is no launch record for a session without one, and spawns nothing', async () => {
      sessionThat('killed', null);
      const git = fakeGit({ toplevel: project.path });
      leftovers._internal.exec = git.exec;
      const a = await leftovers.refresh(project);
      assert.equal(a.state, 'unknown');
      assert.match(a.reason, /no launch record/);
      assert.equal(git.calls.length, 0);
    });

    it('does not spawn into a folder the scanner found missing or unreadable, and says which', async () => {
      sessionThat('killed');
      const git = fakeGit({ toplevel: project.path, status: ['x.txt'] });
      leftovers._internal.exec = git.exec;
      const missing = await leftovers.refresh(project, { exists: false, unreadable: null });
      assert.equal(missing.state, 'unknown');
      assert.match(missing.reason, /project folder is missing/);
      const blocked = await leftovers.refresh(project, { exists: false, unreadable: 'Operation not permitted' });
      assert.match(blocked.reason, /could not be read: Operation not permitted/);
      assert.equal(git.calls.length, 0);
      assert.equal((await leftovers.refresh(project, { exists: true, unreadable: null })).state, 'left-work');
    });

    it('passes the scanner facts from a read to the refresh it starts', async () => {
      sessionThat('killed');
      const git = fakeGit({ toplevel: project.path });
      leftovers._internal.exec = git.exec;
      assert.equal(leftovers.read(project, { exists: false, unreadable: null }).state, 'checking');
      await leftovers.refresh(project);
      assert.match(leftovers.read(project).reason, /project folder is missing/);
      assert.equal(git.calls.length, 0);
    });

    it('names a folder removed since the scan, not git, when the spawn cannot start', async () => {
      sessionThat('killed');
      fs.rmSync(project.path, { recursive: true, force: true });
      const a = await leftovers.refresh(project);
      assert.equal(a.state, 'unknown');
      assert.match(a.reason, /project folder is missing/);
      assert.doesNotMatch(a.reason, /git is not installed/);
    });

    it('says the folder is now a different repository', async () => {
      sessionThat('killed');
      const a = await answerWith({ toplevel: '/somewhere/else', status: ['x.txt'] });
      assert.equal(a.state, 'unknown');
      assert.match(a.reason, /different repository \(\/somewhere\/else\)/);
    });

    const failures = [
      ['git is missing', { gitMissing: true, fail: { toplevel: doubles.notFound('git') } }, /git is not installed/],
      ['the folder vanished after the scan', { fail: { toplevel: doubles.notFound('git') } }, /project folder is missing/],
      ['the status read times out', { status: doubles.stopped() }, /git status timed out after 15000ms/],
      ['the status read is killed', { status: doubles.killedBy('git status', 'SIGKILL') }, /git status was stopped by SIGKILL/],
      ['the status read fails', { status: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository\n', error: new Error('exit 128') } }, /git status failed: fatal: not a git repository/]
    ];
    for (const [label, fail, reason] of failures) {
      it(`answers unknown with the reason when ${label}`, async () => {
        sessionThat('killed');
        const scenario = fail.fail ? fail : { fail };
        const a = await answerWith({ ...scenario, status: ['x.txt'] });
        assert.equal(a.state, 'unknown');
        assert.match(a.reason, reason);
        assert.equal(a.newPathCount, 0);
      });
    }

    it('keeps the changed paths when only the commit count fails', async () => {
      sessionThat('killed');
      const fail = { revList: { exitCode: 128, stdout: '', stderr: `fatal: bad revision '${SHA}..HEAD'\n`, error: new Error('exit 128') } };
      const a = await answerWith({ fail, status: ['x.txt'] });
      assert.equal(a.state, 'left-work');
      assert.equal(a.unpushed, null);
      assert.match(a.reason, /commits since launch could not be counted: git rev-list failed: fatal: bad revision/);
    });

    it('is unknown, not clean, when nothing changed and the commit count fails', async () => {
      sessionThat('killed');
      const a = await answerWith({ status: [], unpushed: 'not-a-number' });
      assert.equal(a.state, 'unknown');
      assert.match(a.reason, /printed no count/);
    });
  });

  describe('reading from the project list', () => {
    it('says checking, starts one read, and serves the answer after it', async () => {
      sessionThat('killed');
      const git = fakeGit({ toplevel: project.path, status: ['x.txt'], unpushed: 0 });
      leftovers._internal.exec = git.exec;
      const first = leftovers.read(project);
      assert.equal(first.state, 'checking');
      assert.equal(first.checkedAt, null);
      assert.equal(leftovers.read(project).state, 'checking', 'a second read joins the running one');
      await leftovers.refresh(project);
      assert.equal(git.calls.filter((c) => c[0] === 'rev-parse').length, 1, 'one read, not three');
      assert.equal(leftovers.read(project).state, 'left-work');
    });

    it('serves a fresh answer without spawning, and refreshes a stale one', async () => {
      sessionThat('killed');
      let now = 1_000_000;
      leftovers._internal.now = () => now;
      const git = fakeGit({ toplevel: project.path, status: [], unpushed: 0 });
      leftovers._internal.exec = git.exec;
      await leftovers.refresh(project);
      const before = git.calls.length;
      now += leftovers.REFRESH_AFTER_MS - 1;
      assert.equal(leftovers.read(project).state, 'clean');
      assert.equal(git.calls.length, before, 'a fresh answer spawns nothing');
      now += 1;
      assert.equal(leftovers.read(project).state, 'clean', 'the stale answer is still served while it refreshes');
      await leftovers.refresh(project);
      assert.ok(git.calls.length > before, 'a stale answer starts a read');
    });

    it('clears itself once the work is gone', async () => {
      sessionThat('killed');
      const scenario = { toplevel: project.path, status: ['x.txt'], unpushed: 1 };
      leftovers._internal.exec = fakeGit(scenario).exec;
      assert.equal((await leftovers.refresh(project)).state, 'left-work');
      scenario.status = [];
      scenario.unpushed = 0;
      await leftovers.refresh(project);
      assert.equal(leftovers.read(project).state, 'clean');
    });

    it('does not serve an answer about an earlier session', async () => {
      sessionThat('killed');
      await answerWith({ status: ['x.txt'], unpushed: 0 });
      const second = sessionThat('killed');
      const a = leftovers.read(project);
      assert.equal(a.sessionId, second.id);
      assert.equal(a.state, 'checking');
    });

    it('drops its answer once a new session is active', async () => {
      sessionThat('killed');
      await answerWith({ status: ['x.txt'], unpushed: 0 });
      sessionThat('active');
      assert.equal(leftovers.read(project), null);
    });

    it('never rejects, and keeps an internal failure as the reason', async () => {
      sessionThat('killed');
      leftovers._internal.exec = async () => { throw new TypeError('boom'); };
      const a = await leftovers.refresh(project);
      assert.equal(a.state, 'unknown');
      assert.match(a.reason, /internal error: boom/);
    });
  });

  describe('on the project list', () => {
    const noSessions = { get: async () => ({ answered: true, names: new Set(), cause: null }) };

    it('carries the answer as sessionHealth, null when nothing applies', async () => {
      const projects = require('../lib/projects');
      assert.equal((await projects.enrichProject(project, {}, { tmuxSessionNames: noSessions })).sessionHealth, null);
      sessionThat('killed');
      leftovers._internal.exec = fakeGit({ toplevel: project.path, status: ['x.txt'], unpushed: 2 }).exec;
      await leftovers.refresh(project);
      const enriched = await projects.enrichProject(project, {}, { tmuxSessionNames: noSessions });
      assert.equal(enriched.sessionHealth.state, 'left-work');
      assert.equal(enriched.sessionHealth.unpushed, 2);
      assert.deepEqual(enriched.sessionHealth, leftovers.read(project));
    });

    it('hands the scanner\'s folder facts to the read, so a missing folder is never spawned into', async () => {
      const projects = require('../lib/projects');
      sessionThat('killed');
      const git = fakeGit({ toplevel: project.path });
      leftovers._internal.exec = git.exec;
      const first = await projects.enrichProject(project, { exists: false, unreadable: null }, { tmuxSessionNames: noSessions });
      assert.equal(first.sessionHealth.state, 'checking');
      await leftovers.refresh(project);
      const second = await projects.enrichProject(project, { exists: false, unreadable: null }, { tmuxSessionNames: noSessions });
      assert.match(second.sessionHealth.reason, /project folder is missing/);
      assert.equal(git.calls.length, 0);
    });

    it('reports a store that cannot be read as unknown with the reason, and still lists the project', async () => {
      const projects = require('../lib/projects');
      const realGetLatest = store.sessions.getLatest;
      store.sessions.getLatest = () => { throw new Error('database is locked'); };
      try {
        const enriched = await projects.enrichProject(project, {}, { tmuxSessionNames: noSessions });
        assert.equal(enriched.name, project.name);
        assert.equal(enriched.sessionHealth.state, 'unknown');
        assert.equal(enriched.sessionHealth.status, null);
        assert.match(enriched.sessionHealth.reason, /could not be read: database is locked/);
      } finally {
        store.sessions.getLatest = realGetLatest;
      }
    });
  });

  describe('against a real repository', () => {
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

    /**
     * A repository with one commit pushed to a bare origin, and a file already
     * changed before launch.
     * @returns {{repo: string}}
     */
    function realRepo() {
      const repo = fs.realpathSync(project.path);
      const origin = fs.mkdtempSync(path.join(storeDir, 'origin-'));
      initRepo(origin, ['--bare']);
      initRepo(repo, ['-b', 'main']);
      git(repo, 'config', 'user.email', 't@example.com');
      git(repo, 'config', 'user.name', 'T');
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
      fs.writeFileSync(path.join(repo, 'before.txt'), 'one\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'first');
      git(repo, 'remote', 'add', 'origin', origin);
      git(repo, 'push', '-q', 'origin', 'main');
      fs.writeFileSync(path.join(repo, 'before.txt'), 'dirty before launch\n');
      return { repo };
    }

    it('finds a new file and an unpushed commit, and not the file dirty at launch', async () => {
      const { repo } = realRepo();
      const baseline = launchBaseline.capture(repo);
      assert.deepEqual(baseline.dirty.paths, ['before.txt']);
      sessionThat('killed', baseline);
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'two\n');
      git(repo, 'commit', '-q', '-m', 'unpushed', '--', 'tracked.txt');
      fs.writeFileSync(path.join(repo, 'new file.txt'), 'x\n');
      const a = await leftovers.refresh(project);
      assert.equal(a.state, 'left-work');
      assert.deepEqual(a.newPaths, ['new file.txt']);
      assert.equal(a.unpushed, 1);
    });

    it('is clean once the work is committed and pushed', async () => {
      const { repo } = realRepo();
      sessionThat('killed', launchBaseline.capture(repo));
      fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n');
      git(repo, 'add', 'new.txt');
      git(repo, 'commit', '-q', '-m', 'work');
      git(repo, 'push', '-q', 'origin', 'main');
      const a = await leftovers.refresh(project);
      assert.equal(a.state, 'clean');
      assert.equal(a.unpushed, 0);
    });
  });

  describe('worktree attribution, strict mode (#3611)', () => {
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

    /**
     * A repository with one commit, no remote (strict mode's `fetch --all`
     * and `--not --remotes` both tolerate having none).
     * @returns {string} The repo's real path
     */
    function realRepo() {
      const repo = fs.realpathSync(project.path);
      initRepo(repo, ['-b', 'main']);
      git(repo, 'config', 'user.email', 't@example.com');
      git(repo, 'config', 'user.name', 'T');
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
      git(repo, 'add', '.');
      // An explicit past commit date, not "now": `_workElsewhere`'s
      // `--since-as-filter` compares against the session's `startedAt` at
      // SECOND resolution, and a commit made in the same wall-clock second
      // as the session start can land on either side of that boundary —
      // which silently made this suite's whole worktree-attribution block
      // read `unpushedOnBranches: 1` and `state: 'left-work'` regardless of
      // the worktree logic under test.
      execFileSync('git', ['commit', '-q', '-m', 'first'], {
        cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }
      });
      return repo;
    }

    /**
     * An active (not ended) session with a real launch baseline captured
     * from `repo` right now.
     * @param {string} repo
     * @returns {object} The session
     */
    function liveSessionOn(repo) {
      return sessionThat('active', launchBaseline.capture(repo));
    }

    it('a sibling project sharing this clone is reported separately and never attributed, even dirty', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const siblingDir = path.join(base, 'sibling-b');
      git(repo, 'worktree', 'add', '-q', '-b', 'sib-b', siblingDir);
      const siblingPath = fs.realpathSync(siblingDir);
      store.projects.create({ name: `leftovers-sib-${seq}`, path: siblingPath, engine: 'claude' });
      const session = liveSessionOn(repo);
      // Dirty AFTER the baseline capture — this is the sibling's own work,
      // made in another lane's checkout, not this session's.
      fs.writeFileSync(path.join(siblingPath, 'sibling-work.txt'), 'not mine\n');

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, []);
      assert.deepEqual(a.siblingWorktrees, [siblingPath]);
    });

    it('two sibling worktrees, only one dirty: both are excluded from attribution, both reported', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const mk = (name, branch) => { const d = path.join(base, name); git(repo, 'worktree', 'add', '-q', '-b', branch, d); return fs.realpathSync(d); };
      const sibA = mk('sibling-a', 'sib-a');
      const sibB = mk('sibling-b2', 'sib-b2');
      store.projects.create({ name: `leftovers-siba-${seq}`, path: sibA, engine: 'claude' });
      store.projects.create({ name: `leftovers-sibb-${seq}`, path: sibB, engine: 'claude' });
      const session = liveSessionOn(repo);
      fs.writeFileSync(path.join(sibA, 'dirty.txt'), 'x\n');
      // sibB stays clean.

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, []);
      assert.deepEqual(a.siblingWorktrees.sort(), [sibA, sibB].sort());
    });

    it('a linked worktree deleted without `git worktree remove` is a stale administrative record, not unknown target-owned work', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const tempDir = path.join(base, 'temp-scratch');
      git(repo, 'worktree', 'add', '-q', '-b', 'tmp-scratch', tempDir);
      const session = liveSessionOn(repo);
      // Removed the filesystem directory directly, the way a scratch worktree
      // under /private/tmp can vanish without `git worktree remove` (#3611).
      fs.rmSync(tempDir, { recursive: true, force: true });

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, []);
      assert.deepEqual(a.staleWorktrees, [tempDir]);
    });

    it('a linked worktree that is a self-referential symlink (ELOOP territory) fails closed, never reads clean (PRR-B, PR #3632)', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const loopDir = path.join(base, 'loop-worktree');
      git(repo, 'worktree', 'add', '-q', '-b', 'loop-branch', loopDir);
      const session = liveSessionOn(repo);
      // A self-referential symlink: `lstat` succeeds on the symlink itself
      // (not ENOENT, and not the ELOOP a FOLLOWING `stat` would throw), but
      // it is not a directory either — caught by the non-directory check,
      // not by an exception.
      fs.rmSync(loopDir, { recursive: true, force: true });
      fs.symlinkSync(loopDir, loopDir);
      try {
        const a = await leftovers.probe(project, session, null, { strict: true });
        assert.notEqual(a.state, 'clean', JSON.stringify(a));
        assert.equal(a.state, 'unknown', JSON.stringify(a));
      } finally {
        fs.unlinkSync(loopDir);
      }
    });

    it('a linked worktree that is a DANGLING symlink (target gone, the link itself still present) fails closed, never reads clean (PRR-B, PR #3632)', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const danglingDir = path.join(base, 'dangling-worktree');
      git(repo, 'worktree', 'add', '-q', '-b', 'dangling-branch', danglingDir);
      const session = liveSessionOn(repo);
      // Points at a path that does not exist — dangling, not a loop. A
      // FOLLOWING `stat` would throw ENOENT here (indistinguishable from
      // the worktree directory being genuinely deleted), which is exactly
      // why this probe reads the entry with `lstat` instead.
      fs.rmSync(danglingDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(base, 'nowhere'), danglingDir);
      try {
        const a = await leftovers.probe(project, session, null, { strict: true });
        assert.notEqual(a.state, 'clean', JSON.stringify(a));
        assert.equal(a.state, 'unknown', JSON.stringify(a));
      } finally {
        fs.unlinkSync(danglingDir);
      }
    });

    it('TangleClaw-owned generated state inside an attributable worktree does not count as changed work', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const ownWt = path.join(base, 'own-worktree');
      git(repo, 'worktree', 'add', '-q', '-b', 'own-branch', ownWt);
      const session = liveSessionOn(repo);
      // Not a sibling project, not stale — attributable to this session — but
      // the only thing that changed inside it is TangleClaw's own state.
      fs.mkdirSync(path.join(ownWt, '.tangleclaw', 'continuity'), { recursive: true });
      fs.writeFileSync(path.join(ownWt, '.tangleclaw', 'continuity', 'x.json'), '{}\n');

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, []);
      assert.deepEqual(a.staleWorktrees, []);
      assert.deepEqual(a.siblingWorktrees, []);
    });

    it('a real (non-TC-owned) change inside an attributable worktree still counts as this session\'s work', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const ownWt = path.join(base, 'own-worktree-2');
      git(repo, 'worktree', 'add', '-q', '-b', 'own-branch-2', ownWt);
      const session = liveSessionOn(repo);
      fs.writeFileSync(path.join(ownWt, 'real-work.txt'), 'this is mine\n');

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'left-work', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, [fs.realpathSync(ownWt)]);
    });

    it('staging an already-dirty file with no content change still counts as this session\'s work (PRR-B, PR #3632)', async () => {
      const repo = realRepo();
      const base = path.dirname(repo);
      const ownWt = path.join(base, 'own-worktree-3');
      git(repo, 'worktree', 'add', '-q', '-b', 'own-branch-3', ownWt);
      // Dirty, unstaged (` M`), BEFORE the baseline is captured.
      fs.writeFileSync(path.join(ownWt, 'tracked.txt'), 'two\n');
      const session = liveSessionOn(repo);
      // Same bytes as the baseline captured — only the index state changes
      // (` M` -> `M `). `fingerprint()` reads working-tree content only, so
      // this is invisible unless the digest also carries the status code.
      git(ownWt, 'add', 'tracked.txt');

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'left-work', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, [fs.realpathSync(ownWt)]);
    });

    it('a NEWLY created worktree whose only dirty content is TangleClaw-owned state is not counted as changed work (PRR-A, PR #3632)', async () => {
      const repo = realRepo();
      const session = liveSessionOn(repo);
      const base = path.dirname(repo);
      const newWt = path.join(base, 'new-worktree-tc-owned');
      // Created AFTER the baseline capture — genuinely new, not in
      // atLaunch.entries, which is the branch `raw status.length > 0`
      // bypassed the TC-owned filter in (PRR-A).
      git(repo, 'worktree', 'add', '-q', '-b', 'new-branch-tc-owned', newWt);
      fs.mkdirSync(path.join(newWt, '.tangleclaw', 'continuity'), { recursive: true });
      fs.writeFileSync(path.join(newWt, '.tangleclaw', 'continuity', 'x.json'), '{}\n');

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, []);
    });

    it('a NEWLY created worktree with a real (non-TC-owned) file is still counted as changed work', async () => {
      const repo = realRepo();
      const session = liveSessionOn(repo);
      const base = path.dirname(repo);
      const newWt = path.join(base, 'new-worktree-real');
      git(repo, 'worktree', 'add', '-q', '-b', 'new-branch-real', newWt);
      fs.writeFileSync(path.join(newWt, 'real-work.txt'), 'x\n');

      const a = await leftovers.probe(project, session, null, { strict: true });
      assert.equal(a.state, 'left-work', JSON.stringify(a));
      assert.deepEqual(a.changedWorktrees, [fs.realpathSync(newWt)]);
    });
  });

  describe('commits the trunk already has as the same change, strict mode (#4260)', () => {
    const TRUNKS = ['main', 'origin/main'];
    const REASON = 'same change already in the trunk';
    let repo;
    let session;
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const put = (file, text) => fs.writeFileSync(path.join(repo, file), text);
    const probe = (trunkRefs = TRUNKS) => leftovers.probe(project, session, null, { strict: true, trunkRefs });

    /**
     * Commit one file's new content on the current branch.
     * @param {string} file
     * @param {string} text
     * @returns {string} The commit id
     */
    function commit(file, text) {
      put(file, text);
      git('add', file);
      git('commit', '-q', '-m', `change ${file}`);
      return git('rev-parse', 'HEAD');
    }

    /**
     * Start a session on a repository whose main is pushed to a bare origin.
     * Its history is dated well before the session.
     * @returns {void}
     */
    function start() {
      repo = fs.realpathSync(project.path);
      const origin = fs.mkdtempSync(path.join(storeDir, 'origin-'));
      initRepo(origin, ['--bare', '-b', 'main']);
      initRepo(repo, ['-b', 'main']);
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 'T');
      put('code.txt', 'if (a) {\n  b();\n}\n');
      git('add', '.');
      const old = '2020-01-01T00:00:00Z';
      execFileSync('git', ['commit', '-q', '-m', 'first'], { cwd: repo, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old } });
      git('remote', 'add', 'origin', origin);
      git('push', '-q', 'origin', 'main');
      session = sessionThat('active', launchBaseline.capture(repo));
    }

    /**
     * What a rebase leaves behind: `make` commits on `branch`, then the trunk
     * moves on, takes the same commits as new ones, and is pushed.
     * @param {string} branch
     * @param {() => void} make
     * @param {string} [trunk]
     * @returns {string} The kept branch's tip
     */
    function keptAfterRebase(branch, make, trunk = 'main') {
      const base = git('rev-parse', 'HEAD');
      git('switch', '-q', '-c', branch);
      make();
      const tip = git('rev-parse', 'HEAD');
      git('switch', '-q', trunk);
      commit(`other-${branch.replace(/\W/g, '-')}.txt`, 'the trunk moved on\n');
      git('cherry-pick', `${base}..${tip}`);
      git('push', '-q', 'origin', trunk);
      return tip;
    }

    beforeEach(() => start());

    it('passes over a kept branch whose commits all landed again on the trunk, and names each one', async () => {
      let first;
      const tip = keptAfterRebase('keep/before-rebase', () => { first = commit('a.txt', 'a\n'); commit('b.txt', 'b\n'); });
      const a = await probe();
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.equal(a.unpushedOnBranches, 0);
      assert.deepEqual(a.commitsOnBranches, []);
      assert.deepEqual(new Set(a.sameChangeInTrunk.map((c) => c.commit)), new Set([first, tip]));
      for (const c of a.sameChangeInTrunk) assert.deepEqual([c.where, c.reason], ['branch keep/before-rebase', REASON]);
      assert.equal(a.trunkCompareProblem, null);
      assert.equal(git('rev-parse', 'keep/before-rebase'), tip, 'the branch is left as it was');

      // What finalize passes over is no permission to delete: the branch check does not know about it.
      const check = await branchRetireSafety.assess({ repo, branch: 'keep/before-rebase', execFile });
      assert.equal(check.verdict, 'preserve', JSON.stringify(check.reasons));
    });

    it('counts and names a commit that never landed, beside one that did', async () => {
      const landed = keptAfterRebase('keep/half', () => commit('a.txt', 'a\n'));
      git('switch', '-q', 'keep/half');
      const only = commit('only-here.txt', 'x\n');
      git('switch', '-q', 'main');
      const a = await probe();
      assert.equal(a.state, 'left-work');
      assert.equal(a.unpushedOnBranches, 1);
      assert.deepEqual(a.commitsOnBranches, [{ where: 'branch keep/half', commit: only }]);
      assert.deepEqual(a.sameChangeInTrunk.map((c) => c.commit), [landed]);
    });

    it('never judges by name: a keep/* branch holding the only copy is work', async () => {
      git('switch', '-q', '-c', 'keep/only-copy');
      const only = commit('a.txt', 'a\n');
      git('switch', '-q', 'main');
      const a = await probe();
      assert.equal(a.state, 'left-work');
      assert.deepEqual(a.commitsOnBranches, [{ where: 'branch keep/only-copy', commit: only }]);
    });

    it('counts a commit whose change was altered on its way into the trunk', async () => {
      git('switch', '-q', '-c', 'keep/altered');
      const kept = commit('a.txt', 'one\n');
      git('switch', '-q', 'main');
      commit('a.txt', 'one, resolved differently\n');
      git('push', '-q', 'origin', 'main');
      const a = await probe();
      assert.deepEqual(a.commitsOnBranches, [{ where: 'branch keep/altered', commit: kept }]);
      assert.deepEqual(a.sameChangeInTrunk, []);
    });

    it('counts a merge commit, even when both its sides landed', async () => {
      const landed = keptAfterRebase('keep/merged', () => commit('a.txt', 'a\n'));
      git('switch', '-q', 'keep/merged');
      git('merge', '-q', '--no-ff', '-m', 'bring the trunk in', 'main');
      const merge = git('rev-parse', 'HEAD');
      git('switch', '-q', 'main');
      const a = await probe();
      assert.equal(a.state, 'left-work');
      const counted = a.commitsOnBranches.map((c) => c.commit);
      assert.ok(counted.includes(merge), JSON.stringify(a));
      // The trunk now sits inside the branch, so git has nothing to compare the
      // landed commit with, and it counts too: the safe side.
      assert.ok(counted.includes(landed), JSON.stringify(a));
    });

    it('uses only the remote trunk: a local main that has the change does not stand in for it', async () => {
      git('switch', '-q', '-c', 'keep/local-only');
      const kept = commit('a.txt', 'a\n');
      git('switch', '-q', 'main');
      commit('other.txt', 'x\n');
      git('cherry-pick', kept);
      const local = await probe();
      assert.equal(local.state, 'left-work');
      assert.equal(local.unpushed, 2, 'HEAD\'s own count is as before');
      assert.deepEqual(local.sameChangeInTrunk, []);
      // A local branch NAMED origin/main is a local branch still.
      git('branch', 'origin/main', 'main');
      assert.deepEqual((await probe()).sameChangeInTrunk, []);
    });

    it('does not pass over a commit HEAD itself holds', async () => {
      const landed = keptAfterRebase('keep/head', () => commit('a.txt', 'a\n'));
      git('switch', '-q', 'keep/head');
      const a = await probe();
      assert.equal(a.unpushed, 1);
      assert.deepEqual(a.sameChangeInTrunk, []);
      assert.deepEqual(a.commitsOnBranches.map((c) => c.commit), [landed]);
    });

    it('compares with the trunk by whatever name it has', async () => {
      git('branch', '-m', 'main', 'master');
      git('push', '-q', 'origin', 'master');
      const landed = keptAfterRebase('keep/on-master', () => commit('a.txt', 'a\n'), 'master');
      const a = await probe(['master', 'origin/master']);
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.deepEqual(a.sameChangeInTrunk.map((c) => c.commit), [landed]);
    });

    it('names a tag and a detached worktree as what they are', async () => {
      const tagged = keptAfterRebase('gone', () => commit('a.txt', 'a\n'));
      git('tag', 'kept', tagged);
      git('branch', '-q', '-D', 'gone');
      const wt = path.join(path.dirname(repo), `detached-${seq}`);
      git('worktree', 'add', '-q', '--detach', wt, 'origin/main');
      const inTree = (...args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      inTree('commit', '-q', '--allow-empty', '-m', 'on a detached HEAD');
      const a = await probe();
      assert.deepEqual(a.sameChangeInTrunk, [{ where: 'tag kept', commit: tagged, reason: REASON }]);
      assert.deepEqual(a.commitsOnBranches, [{ where: 'a worktree HEAD', commit: inTree('rev-parse', 'HEAD') }]);
    });

    it('counts everything, and says why, without a remote trunk ref or when git cannot compare', async () => {
      const landed = keptAfterRebase('keep/before-rebase', () => commit('a.txt', 'a\n'));
      for (const refs of [undefined, [], ['main', 'master']]) {
        const none = await leftovers.probe(project, session, null, { strict: true, trunkRefs: refs });
        assert.equal(none.unpushedOnBranches, 1);
        assert.match(none.trunkCompareProblem, /no remote trunk ref/);
      }
      for (const failure of [doubles.exited('fatal: bad object', 128), doubles.stopped()]) {
        leftovers._internal.exec = (file, args, options) => (args[0] === 'cherry' ? Promise.resolve(failure) : realExec(file, args, options));
        const broken = await probe();
        assert.equal(broken.state, 'left-work');
        assert.deepEqual(broken.commitsOnBranches.map((c) => c.commit), [landed]);
        assert.deepEqual(broken.sameChangeInTrunk, []);
        assert.match(broken.trunkCompareProblem, /git cherry/);
      }
    });

    it('DOCUMENTED LIMIT: git compares neither spaces nor line numbers, and one empty commit equals another', async () => {
      commit('list.txt', 'same\n'.repeat(40));
      git('push', '-q', 'origin', 'main');
      const at = (n) => Array.from({ length: 40 }, (_, i) => (i === n ? 'NEW\n' : 'same\n')).join('');
      git('switch', '-q', '-c', 'keep/limits');
      commit('code.txt', 'if (a) {\n  c();\n}\n');
      commit('list.txt', at(10));
      git('commit', '-q', '--allow-empty', '-m', 'empty here');
      git('switch', '-q', 'main');
      commit('code.txt', 'if (a) {\n        c();\n}\n');
      commit('list.txt', at(30));
      git('commit', '-q', '--allow-empty', '-m', 'empty there');
      git('push', '-q', 'origin', 'main');
      const a = await probe();
      assert.equal(a.state, 'clean', JSON.stringify(a));
      assert.equal(a.sameChangeInTrunk.length, 3, 'accepted because the branch stays and every one is named');
    });

    it('tells a changed binary file and a changed file mode apart', async () => {
      git('switch', '-q', '-c', 'keep/exact');
      fs.writeFileSync(path.join(repo, 'x.bin'), Buffer.from([0, 1, 2, 3]));
      git('add', 'x.bin');
      git('commit', '-q', '-m', 'binary');
      put('run.sh', 'x\n');
      fs.chmodSync(path.join(repo, 'run.sh'), 0o755);
      git('add', 'run.sh');
      git('commit', '-q', '-m', 'mode');
      git('switch', '-q', 'main');
      fs.writeFileSync(path.join(repo, 'x.bin'), Buffer.from([0, 1, 2, 4]));
      git('add', 'x.bin');
      git('commit', '-q', '-m', 'binary');
      commit('run.sh', 'x\n');
      git('push', '-q', 'origin', 'main');
      const a = await probe();
      assert.equal(a.unpushedOnBranches, 2, JSON.stringify(a));
      assert.deepEqual(a.sameChangeInTrunk, []);
    });
  });

  describe('MAX_CONCURRENT_PROBES caps background refreshes across many projects (#2948)', () => {
    it('never runs more probes at once than the cap, across many killed-session projects', async () => {
      const projectCount = leftovers.MAX_CONCURRENT_PROBES + 3;
      const many = [];
      for (let i = 0; i < projectCount; i += 1) {
        const dir = fs.mkdtempSync(path.join(storeDir, 'proj-mcp-'));
        const p = store.projects.create({ name: `mcp-${seq}-${i}`, path: dir, engine: 'claude' });
        store.sessions.kill(
          store.sessions.start({
            projectId: p.id,
            engineId: 'claude',
            launchBaseline: { sha: SHA, toplevel: p.path, dirty: { paths: [], truncated: false } }
          }).id,
          'test'
        );
        many.push(p);
      }

      let active = 0;
      let maxActive = 0;
      let started = 0;
      const releasers = [];
      leftovers._internal.exec = async (file, args, options) => {
        assert.equal(file, 'git');
        if (args[0] === '--version') return { exitCode: 0, stdout: 'git version 2.x\n', stderr: '', error: null };
        if (args[0] === 'rev-parse') {
          started += 1;
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => { releasers.push(resolve); });
          active -= 1;
          // Each project's own baseline.toplevel is its own path (set above) —
          // answering with the CALLER's cwd, not a fixed project, is what keeps
          // every one of them 'clean' rather than 'unknown' (a mismatched toplevel).
          return { exitCode: 0, stdout: `${options.cwd}\n`, stderr: '', error: null };
        }
        if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '', error: null };
        if (args[0] === 'rev-list') return { exitCode: 0, stdout: '0\n', stderr: '', error: null };
        throw new Error(`unexpected git ${args.join(' ')}`);
      };

      const promises = many.map((p) => leftovers.refresh(p));

      for (let tick = 0; tick < 100 && releasers.length < Math.min(projectCount, leftovers.MAX_CONCURRENT_PROBES); tick += 1) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(releasers.length, leftovers.MAX_CONCURRENT_PROBES,
        `expected exactly ${leftovers.MAX_CONCURRENT_PROBES} probes held at once, saw ${releasers.length}`);
      assert.equal(maxActive, leftovers.MAX_CONCURRENT_PROBES);

      let guard = 0;
      while ((started < projectCount || releasers.length > 0) && guard < 500) {
        guard += 1;
        if (releasers.length > 0) releasers.shift()();
        await new Promise((r) => setImmediate(r));
      }
      assert.ok(guard < 500, 'the queue must drain in a bounded number of ticks');

      const answers = await Promise.all(promises);
      assert.equal(answers.length, projectCount);
      assert.ok(answers.every((a) => a && a.state === 'clean'));
      assert.equal(started, projectCount, 'every project was eventually probed');
      assert.ok(maxActive <= leftovers.MAX_CONCURRENT_PROBES,
        `saw ${maxActive} concurrent probes, cap is ${leftovers.MAX_CONCURRENT_PROBES}`);
    });

    it('a direct probe() call bypasses the queue and runs immediately even while it is saturated', async () => {
      const holders = [];
      leftovers._internal.exec = async (file, args, options) => {
        if (args[0] === '--version') return { exitCode: 0, stdout: 'git version 2.x\n', stderr: '', error: null };
        if (args[0] === 'rev-parse') {
          // Only a saturating OTHER project's probe holds forever; the direct
          // probe() call under test (on `project`) must answer immediately —
          // that is the whole point of bypassing the queue.
          if (options.cwd !== project.path) {
            await new Promise((resolve) => { holders.push(resolve); });
          }
          return { exitCode: 0, stdout: `${options.cwd}\n`, stderr: '', error: null };
        }
        if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '', error: null };
        if (args[0] === 'rev-list') return { exitCode: 0, stdout: '0\n', stderr: '', error: null };
        throw new Error(`unexpected git ${args.join(' ')}`);
      };

      // Saturate the queue with background refreshes for OTHER projects that never release.
      for (let i = 0; i < leftovers.MAX_CONCURRENT_PROBES; i += 1) {
        const dir = fs.mkdtempSync(path.join(storeDir, 'proj-mcp-sat-'));
        const other = store.projects.create({ name: `mcp-sat-${seq}-${i}`, path: dir, engine: 'claude' });
        store.sessions.kill(
          store.sessions.start({
            projectId: other.id,
            engineId: 'claude',
            launchBaseline: { sha: SHA, toplevel: other.path, dirty: { paths: [], truncated: false } }
          }).id,
          'test'
        );
        leftovers.refresh(other); // fire-and-forget, deliberately never awaited or released
      }
      for (let tick = 0; tick < 100 && holders.length < leftovers.MAX_CONCURRENT_PROBES; tick += 1) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(holders.length, leftovers.MAX_CONCURRENT_PROBES, 'the queue must actually be saturated first');

      const session = sessionThat('killed');
      const directAnswer = await leftovers.probe(project, session, null);
      assert.equal(directAnswer.state, 'clean', 'a direct probe() call must complete without waiting on a queue slot');

      holders.forEach((h) => h());
    });
  });
});
