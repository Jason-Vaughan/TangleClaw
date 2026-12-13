'use strict';

/*
 * What a wrap may commit (#1406), and where (#1469).
 *
 * Driven against real repositories: the defect was a real `git add -A` sweeping
 * real uncommitted work, and the fix leans on git's own pathspec and
 * `commit <pathspec>` semantics, which only a real git can confirm.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { initRepo } = require('./_temp-repo');
const { setLevel } = require('../lib/logger');

setLevel('error');

const ownership = require('../lib/wrap-steps/_file-ownership');
const sessionFiles = require('../lib/wrap-steps/session-files');
const commitStep = require('../lib/wrap-steps/commit');
const coverage = require('../lib/wrap-steps/changelog-coverage');
const launchBaseline = require('../lib/launch-baseline');
const wrapScope = require('../lib/wrap-scope');
const { execFileArgs } = require('../lib/exec');

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/**
 * Run git with a fixed identity.
 * @param {string} cwd - Repo directory.
 * @param {...string} args - Argv after `git`.
 * @returns {string} Trimmed stdout.
 */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV }).trim();
}

/**
 * `git status --porcelain`, untrimmed (a leading space is part of the status
 * code), without the `.tangleclaw/` directory the commit step writes its
 * last-wrap record into.
 * @param {string} cwd - Repo directory.
 * @returns {string}
 */
function porcelain(cwd) {
  return execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' })
    .split('\n').filter((l) => l && !l.includes('.tangleclaw/')).join('\n');
}

/**
 * A repo on a feature branch with one commit and a local identity (the commit
 * step runs git without the test's env).
 * @returns {string} Repo path, symlinks resolved.
 */
function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-own-')));
  dirs.push(dir);
  initRepo(dir, ['-b', 'main'], { env: ENV });
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  fs.writeFileSync(path.join(dir, 'shared.js'), 'v1\n');
  // The files these tests' sessions write are already part of the project, so
  // "the session's work" is an edit the wrap may commit unasked. A file new to
  // the repository is an admission question instead (#1724), and has its own
  // tests below.
  for (const f of ['mine.js', 'feature.js', 'work.js']) fs.writeFileSync(path.join(dir, f), 'v0\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'checkout', '-q', '-b', 'feat/session');
  return dir;
}

/** The argv runner the scope takes in production. */
const asyncExec = (file, args, opts) => execFileArgs(file, args, { cwd: opts.cwd, timeoutMs: 10000, maxBufferBytes: 1024 * 1024 });

/**
 * Resolve the real scope for a session launched at `baseline`, whose pane is at `paneCwd`.
 * @param {string} repo - Registered checkout.
 * @param {object|null} baseline - Launch baseline.
 * @param {string} [paneCwd] - Pane directory.
 * @returns {Promise<object>}
 */
function scopeFor(repo, baseline, paneCwd = repo) {
  return wrapScope.resolve({ name: 'own', path: repo }, { id: 1, tmuxSession: 'own', startedAt: '2000-01-01 00:00:00' }, {
    exec: asyncExec,
    paneCurrentPath: () => paneCwd,
    getLaunchBaseline: () => baseline
  });
}

/**
 * Run a step against the scoped project, as the pipeline would.
 * @param {object} step - Step module.
 * @param {string} repo - Registered checkout.
 * @param {object} scope - Scope.
 * @param {object} [options] - Run options.
 * @returns {Promise<object>}
 */
function runStep(step, repo, scope, options = {}) {
  return step.run({
    project: wrapScope.stepProject({ id: 1, name: 'own', path: repo }, scope),
    session: null,
    step: { id: step === commitStep ? 'commit' : 'session-files' },
    previousResults: [],
    staged: {},
    options,
    scope
  });
}

describe('the #1406 repro: work already uncommitted at launch is not swept into the wrap', () => {
  /**
   * The operator has uncommitted work in `shared.js` when the session launches;
   * the session then writes `mine.js`.
   * @returns {Promise<{repo:string, scope:object}>}
   */
  async function operatorWipThenSession() {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator half-finished edit\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    return { repo, scope: await scopeFor(repo, baseline) };
  }

  it('session-files blocks and names the operator\'s file, and only that file', async () => {
    const { repo, scope } = await operatorWipThenSession();
    const r = await runStep(sessionFiles, repo, scope);
    assert.equal(r.status, 'blocked');
    assert.deepEqual(r.output.foreignPaths.map((f) => f.path), ['shared.js']);
    assert.match(r.output.foreignPaths[0].why, /already uncommitted when this session launched/);
    assert.match(r.output.remediation, /Leave never discards anything/);
  });

  it('the commit refuses to run without a decision, even if the earlier step was skipped', async () => {
    const { repo, scope } = await operatorWipThenSession();
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = await runStep(commitStep, repo, scope);
    assert.equal(r.status, 'blocked');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'nothing was committed');
  });

  it('Leave: the wrap commits the session\'s file and the operator\'s edit stays uncommitted', async () => {
    const { repo, scope } = await operatorWipThenSession();
    const options = { pathDecisions: { 'shared.js': 'leave' } };
    assert.equal((await runStep(sessionFiles, repo, scope, options)).status, 'done');
    const r = await runStep(commitStep, repo, scope, options);
    assert.equal(r.status, 'done');
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['mine.js']);
    assert.equal(fs.readFileSync(path.join(repo, 'shared.js'), 'utf8'), 'operator half-finished edit\n');
    assert.match(porcelain(repo), /^ M shared\.js$/m, 'still uncommitted, untouched');
  });

  it('Include: the operator\'s file goes into the wrap commit too', async () => {
    const { repo, scope } = await operatorWipThenSession();
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'shared.js': 'include' } });
    assert.equal(r.status, 'done');
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['mine.js', 'shared.js']);
    assert.equal(porcelain(repo), '', 'nothing of the session\'s or the operator\'s is left uncommitted');
  });

  it('Leave on a dirty-at-launch CHANGELOG.md holds even when a wrap step flushes a rewrite of it', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '# Changelog\n\noperator draft entry\n');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const r = await commitStep.run({
      project: wrapScope.stepProject({ id: 1, name: 'own', path: repo }, scope),
      session: null,
      step: { id: 'commit' },
      previousResults: [],
      // A whole-file rewrite staged the way version-bump stages its promotion.
      staged: { 'version-bump:changelog': { primingPath: path.join(repo, 'CHANGELOG.md'), newContent: '# Changelog\n\n## [1.0.0]\noperator draft entry\n', changed: true } },
      options: { pathDecisions: { 'CHANGELOG.md': 'leave' } },
      scope
    });
    assert.equal(r.status, 'done');
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['mine.js'],
      'the operator\'s draft is not committed under the wrap\'s rewrite');
    assert.match(porcelain(repo), /^\?\? CHANGELOG\.md$/m, 'still uncommitted, with the wrap\'s rewrite on disk');
  });

  it('in a worktree (no snapshot), Leave on a pre-session CHANGELOG.md holds through a version-bump rewrite', async () => {
    const repo = makeRepo();
    const wt = `${repo}-wt`;
    dirs.push(wt);
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/leave-wt', wt);
    fs.writeFileSync(path.join(wt, 'CHANGELOG.md'), '# Changelog\n\noperator draft\n');
    const old = new Date('2000-01-01T00:00:00Z');
    fs.utimesSync(path.join(wt, 'CHANGELOG.md'), old, old);
    const scope = await wrapScope.resolve({ name: 'own', path: repo }, { id: 1, tmuxSession: 'own', startedAt: '2020-01-01 00:00:00' }, {
      exec: asyncExec, paneCurrentPath: () => wt, getLaunchBaseline: () => launchBaseline.capture(repo)
    });
    assert.equal(scope.snapshotApplies, false, 'fixture precondition: the launch snapshot describes the checkout, not the worktree');
    fs.writeFileSync(path.join(wt, 'feature.js'), 'session work\n');
    const project = wrapScope.stepProject({ id: 1, name: 'own', path: repo }, scope);
    const options = { pathDecisions: { 'CHANGELOG.md': 'leave' } };
    const r = await commitStep.run({
      project, session: null, step: { id: 'commit' }, previousResults: [], options, scope,
      staged: { 'version-bump:changelog': { primingPath: path.join(wt, 'CHANGELOG.md'), newContent: '# Changelog\n\n## [1.0.0]\noperator draft\n', changed: true } }
    });
    assert.equal(r.status, 'done');
    assert.deepEqual(git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['feature.js']);
  });

  it('a wrap during an unfinished merge stops with a merge-specific reason and commits nothing', async () => {
    const repo = makeRepo();
    git(repo, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'shared.js'), 'main side\n');
    git(repo, 'commit', '-q', '-am', 'main change');
    git(repo, 'checkout', '-q', 'feat/session');
    fs.writeFileSync(path.join(repo, 'shared.js'), 'branch side\n');
    git(repo, 'commit', '-q', '-am', 'branch change');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    try { git(repo, 'merge', 'main'); } catch { /* conflict expected */ }
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'shared.js': 'include' } });
    assert.equal(r.status, 'blocked');
    assert.match(r.blockers[0], /merge is in progress/);
    assert.match(r.output.remediation, /git merge --abort/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  });

  it('a file the operator had already staged stays staged and out of the commit', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'staged-by-operator.js'), 'x\n');
    git(repo, 'add', 'staged-by-operator.js');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'staged-by-operator.js': 'leave' } });
    assert.equal(r.status, 'done');
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['mine.js']);
    assert.match(git(repo, 'status', '--porcelain'), /^A  staged-by-operator\.js$/m);
  });

  it('only every file left out means nothing to commit: a skip, not an empty commit', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'shared.js': 'leave' } });
    assert.equal(r.status, 'skipped');
    assert.deepEqual(r.output.left, ['shared.js']);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  });

  it('a path spelled like a glob is committed as that one file', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'a*.js'), 'v0\n');
    git(repo, 'add', '--', ':(literal)a*.js');
    git(repo, 'commit', '-q', '-m', 'track the glob-named file');
    fs.writeFileSync(path.join(repo, 'a1.js'), 'operator\n');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    fs.writeFileSync(path.join(repo, 'a*.js'), 'session\n');
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'a1.js': 'leave' } });
    assert.equal(r.status, 'done');
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['a*.js']);
  });

  it('a session deletion is committed', async () => {
    const repo = makeRepo();
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    fs.rmSync(path.join(repo, 'shared.js'));
    const r = await runStep(commitStep, repo, scope);
    assert.equal(r.status, 'done');
    assert.match(git(repo, 'show', '--name-status', '--format=', 'HEAD'), /^D\tshared\.js$/m);
  });
});

describe('classify', () => {
  const scope = (over = {}) => ({
    snapshotApplies: true,
    baseline: { dirty: { paths: ['old.js'], truncated: false } },
    startedAtMs: 1000,
    workToplevel: '/repo',
    ...over
  });

  // Until #2154 this case asserted the opposite: a Leave for the session's own
  // file was ignored and the file committed. Each wrap step re-reads ownership,
  // so that rule let a file answered Leave while foreign be staged once a later
  // step read it as the session's. Architect ruling of 2026-10-07 (ADR 0002).
  it('an Include is honored only for a path it calls foreign; a Leave keeps out the session\'s own file too', () => {
    const c = ownership.classify(scope(), [{ path: 'new.js', deleted: false }, { path: 'kept.js', deleted: false }, { path: 'old.js', deleted: false }], {
      decisions: { 'new.js': 'leave', 'kept.js': 'include', 'old.js': 'include', 'elsewhere.js': 'include' }
    });
    assert.deepEqual(c.stageable.sort(), ['kept.js', 'old.js']);
    assert.deepEqual(c.included, ['old.js'], 'an Include for the session\'s own file admits nothing: it was already the session\'s');
    assert.deepEqual(c.left, ['new.js']);
    assert.deepEqual(c.leftSessionFiles, ['new.js']);
  });

  it('a withheld prefix is never staged and never asked about, whatever the decision (#1738)', () => {
    const c = ownership.classify(scope(), [
      { path: 'new.js', deleted: false },
      { path: '.prawduct/change-log.md', deleted: false },
      { path: 'old.js', deleted: false }
    ], {
      withheldPrefixes: ['.prawduct/'],
      wrapWritten: ['.prawduct/change-log.md'],
      decisions: { '.prawduct/change-log.md': 'include', 'old.js': 'include' }
    });
    assert.deepEqual(c.methodologyWithheld, ['.prawduct/change-log.md']);
    assert.deepEqual(c.stageable.sort(), ['new.js', 'old.js']);
    assert.ok(!c.undecided.some((f) => f.path.startsWith('.prawduct/')), 'no decision can authorize it, so none is asked');
    // A narrowed rebuild keeps the bucket: the secret check rebuilds this way.
    const narrowed = ownership.reclassify(c, { owned: c.owned, included: c.included, tangleclawMaintenance: c.tangleclawMaintenance });
    assert.deepEqual(narrowed.methodologyWithheld, ['.prawduct/change-log.md']);
    assert.ok(!narrowed.stageable.includes('.prawduct/change-log.md'));
  });

  it('with no withheld prefixes, .prawduct/ paths classify as any other path', () => {
    const c = ownership.classify(scope(), [{ path: '.prawduct/change-log.md', deleted: false }], { wrapWritten: ['.prawduct/change-log.md'] });
    assert.deepEqual(c.methodologyWithheld, []);
    assert.deepEqual(c.stageable, ['.prawduct/change-log.md']);
  });

  it('a file dirty at launch stays the operator\'s call even after the wrap rewrites it, and Leave keeps it out', () => {
    const asked = ownership.classify(scope(), [{ path: 'old.js', deleted: false }], { wrapWritten: ['old.js'] });
    assert.deepEqual(asked.undecided.map((f) => f.path), ['old.js']);
    const left = ownership.classify(scope(), [{ path: 'old.js', deleted: false }], {
      wrapWritten: ['old.js'], decisions: { 'old.js': 'leave' }
    });
    assert.deepEqual(left.stageable, []);
    assert.deepEqual(left.left, ['old.js']);
  });

  it('with no snapshot, a Leave already given still wins after a wrap step rewrites the file', () => {
    const noSnap = scope({ snapshotApplies: false });
    // Before the wrap wrote it, the file predated the session, so the operator was asked.
    const asked = ownership.classify(noSnap, [{ path: 'CHANGELOG.md', deleted: false }], { mtimeMs: () => 1 });
    assert.equal(asked.undecided[0].reason, 'predates-launch');
    // After version-bump's rewrite, its file time is the wrap's; the answer must still hold.
    const after = ownership.classify(noSnap, [{ path: 'CHANGELOG.md', deleted: false }], {
      wrapWritten: ['CHANGELOG.md'], decisions: { 'CHANGELOG.md': 'leave' }, mtimeMs: () => 5000
    });
    assert.deepEqual(after.stageable, []);
    assert.deepEqual(after.left, ['CHANGELOG.md']);
  });

  it('with no snapshot, a file the wrap wrote is its own, and an unreadable time is named as such', () => {
    const noSnap = scope({ snapshotApplies: false });
    const mtimeMs = () => null;
    const c = ownership.classify(noSnap, [{ path: 'written.js', deleted: false }, { path: 'vanished.js', deleted: false }], {
      wrapWritten: ['written.js'], mtimeMs
    });
    assert.deepEqual(c.owned, ['written.js']);
    assert.deepEqual(c.undecided.map((f) => [f.path, f.reason]), [['vanished.js', 'unreadable-time']]);
  });

  it('with no usable snapshot, file time decides, and a deletion or unknown start is asked about', () => {
    const noSnap = scope({ snapshotApplies: false });
    const mtimeMs = (abs) => ({ '/repo/fresh.js': 1000, '/repo/stale.js': 999 }[abs] ?? null);
    const c = ownership.classify(noSnap, [
      { path: 'fresh.js', deleted: false },
      { path: 'stale.js', deleted: false },
      { path: 'gone.js', deleted: true }
    ], { mtimeMs });
    assert.deepEqual(c.owned, ['fresh.js']);
    assert.deepEqual(c.undecided.map((f) => [f.path, f.reason]), [['stale.js', 'predates-launch'], ['gone.js', 'unknown-deletion']]);
    const noStart = ownership.classify(scope({ snapshotApplies: false, startedAtMs: null }), [{ path: 'x.js', deleted: false }]);
    assert.equal(noStart.undecided[0].reason, 'unknown-start');
  });

  it('drops malformed decisions that arrived over HTTP', () => {
    assert.deepEqual(ownership.sanitizeDecisions({ 'a.js': 'include', 'b.js': 'commit-everything', '': 'leave', 'c.js': 7 }), { 'a.js': 'include' });
    assert.deepEqual(ownership.sanitizeDecisions(['a.js']), {});
    assert.deepEqual(ownership.sanitizeDecisions(null), {});
  });

  it('parses renames as the new path plus the old path deleted', () => {
    assert.deepEqual(ownership.parseStatus('R  new.js\0old.js\0?? u.js\0 D d.js\0'), [
      { path: 'new.js', deleted: false, indexRemoved: false, renamePair: 1, newToRepo: false },
      { path: 'old.js', deleted: true, indexRemoved: true, renamePair: 1, newToRepo: false },
      { path: 'u.js', deleted: false, indexRemoved: false, renamePair: null, newToRepo: true },
      { path: 'd.js', deleted: true, indexRemoved: false, renamePair: null, newToRepo: false }
    ]);
  });

  it('marks a path HEAD has never held — untracked, or added but not committed — and nothing else (#1724)', () => {
    const parsed = ownership.parseStatus('?? new.py\0A  staged.json\0AM staged-edited.js\0 M tracked.js\0M  tracked-staged.js\0C  copy.js\0src.js\0');
    const newToRepo = Object.fromEntries(parsed.map((e) => [e.path, e.newToRepo]));
    assert.deepEqual(newToRepo, {
      'new.py': true, 'staged.json': true, 'staged-edited.js': true,
      'tracked.js': false, 'tracked-staged.js': false, 'copy.js': false, 'src.js': false
    });
  });

  it('tells an already-staged removal from an unstaged one, which git add treats differently', () => {
    // The distinction #1629 turned on, and it is NOT "is the file on disk":
    // both are absent. `D ` and a rename source are already out of the INDEX, so
    // `git add` matches nothing and exits 128; ` D` is still in the index and
    // `git add` stages its removal. Measured against real git in
    // `test/wrap-rename-pathspec.test.js`.
    const parsed = ownership.parseStatus('D  staged-del.js\0 D unstaged-del.js\0R  to.js\0from.js\0C  copy.js\0src.js\0');
    const byPath = Object.fromEntries(parsed.map((f) => [f.path, f]));

    assert.equal(byPath['staged-del.js'].indexRemoved, true);
    assert.equal(byPath['unstaged-del.js'].indexRemoved, false, 'still in the index — git add can stage it');
    assert.equal(byPath['unstaged-del.js'].deleted, true, 'and it IS gone from disk; the two fields differ');
    assert.equal(byPath['from.js'].indexRemoved, true, 'a rename source is removed by the rename itself');
    assert.equal(byPath['to.js'].indexRemoved, false);
    assert.equal(byPath['src.js'].indexRemoved, false, 'a COPY leaves its source alone');
    assert.equal(byPath['src.js'].deleted, false);
  });

  it('links a rename\'s two halves so a split decision is visible', () => {
    const parsed = ownership.parseStatus('R  a-new.js\0a-old.js\0R  b-new.js\0b-old.js\0 M plain.js\0');
    const byPath = Object.fromEntries(parsed.map((f) => [f.path, f]));
    assert.equal(byPath['a-new.js'].renamePair, byPath['a-old.js'].renamePair);
    assert.equal(byPath['b-new.js'].renamePair, byPath['b-old.js'].renamePair);
    assert.notEqual(byPath['a-new.js'].renamePair, byPath['b-new.js'].renamePair,
      'two renames are two pairs, not one');
    assert.equal(byPath['plain.js'].renamePair, null);
  });

  it('keeps the commit selection whole while withholding what git add cannot resolve', () => {
    const dirty = ownership.parseStatus('R  new.js\0old.js\0D  sd.js\0 D ud.js\0 M plain.js\0');
    const buckets = { owned: ['new.js', 'old.js', 'sd.js', 'ud.js', 'plain.js'], included: [], tangleclawMaintenance: [] };
    const sel = ownership.selectionOf(buckets, dirty);
    assert.deepEqual(sel.stageable, ['new.js', 'old.js', 'sd.js', 'ud.js', 'plain.js'],
      'the commit selection keeps the removals — that is how the rename and the deletion land');
    assert.deepEqual(sel.addable, ['new.js', 'ud.js', 'plain.js'],
      'git add gets only what it can resolve');
    assert.deepEqual(sel.splitRenames, [], 'both halves authorized, so nothing is split');
  });

  it('reports a rename whose halves got different answers, rather than publishing half of it', () => {
    const dirty = ownership.parseStatus('R  new.js\0old.js\0');
    const split = ownership.selectionOf(
      { owned: ['new.js'], included: [], tangleclawMaintenance: [] }, dirty
    ).splitRenames;
    assert.equal(split.length, 1);
    assert.deepEqual(split[0].staged, ['new.js']);
    assert.deepEqual(split[0].left, ['old.js']);
  });

  it('rebuilds every selection when a caller narrows the buckets', () => {
    // `_secret-check` filters buckets and must not leave `addable` or
    // `splitRenames` describing the selection it just replaced — the #1513
    // failure shape, which is silent.
    const dirty = ownership.parseStatus('R  new.js\0old.js\0 M plain.js\0');
    const buckets = { owned: ['new.js', 'old.js', 'plain.js'], included: [], tangleclawMaintenance: [] };
    const full = { ...buckets, indexRemoved: ['old.js'], renamePairs: ownership.renamePairsOf(dirty), ...ownership.selectionOf(buckets, dirty) };
    assert.deepEqual(full.splitRenames, []);

    const narrowed = ownership.reclassify(full, { owned: ['new.js', 'plain.js'], included: [], tangleclawMaintenance: [] });
    assert.deepEqual(narrowed.stageable, ['new.js', 'plain.js']);
    assert.deepEqual(narrowed.addable, ['new.js', 'plain.js'], 'nothing unresolvable survives the narrowing');
    assert.equal(narrowed.splitRenames.length, 1,
      'withholding one half of a rename is a split, and the rebuild has to see it');
    assert.deepEqual(narrowed.splitRenames[0].left, ['old.js']);
  });
});

describe('the changelog check judges only what the wrap will commit', () => {
  it('an operator source file that is left uncommitted is not unlogged session work', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    const judgedWithout = coverage.evaluate(repo, ['CHANGELOG.md'], [], { ...scope, baseline: { ...scope.baseline, sha: null } });
    assert.deepEqual(judgedWithout.uncommittedWork, [], 'undecided foreign work is not committed, so it is not judged');
    const included = coverage.evaluate(repo, ['CHANGELOG.md'], [], scope, { pathDecisions: { 'shared.js': 'include' } });
    assert.deepEqual(included.uncommittedWork, ['shared.js'], 'once included it will ship, so it needs an entry');
  });

  it('TangleClaw machine state is named among the files the wrap will not commit', async () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'prime\n');
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    assert.deepEqual([...coverage._excludedFromCommit(repo, scope, {})].sort(), ['.tangleclaw/session-prime.md', 'shared.js']);
  });
});

describe('the #1469 repro: a session in a worktree wraps the worktree', () => {
  it('commits on the worktree\'s branch and leaves the registered checkout alone', async () => {
    const repo = makeRepo();
    git(repo, 'checkout', '-q', 'main');
    // The generated guide TangleClaw rewrites at launch, uncommitted in the
    // registered checkout — the file #1469's wrap looped on.
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'regenerated guide\n');
    const baseline = launchBaseline.capture(repo);
    const wt = `${repo}-wt`;
    dirs.push(wt);
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/in-worktree', wt);
    fs.writeFileSync(path.join(wt, 'feature.js'), 'worktree work\n');

    const scope = await scopeFor(repo, baseline, wt);
    assert.equal(scope.worktreeTarget, true);
    const files = await runStep(sessionFiles, repo, scope);
    assert.equal(files.status, 'done', 'the checkout\'s CLAUDE.md is not this tree\'s concern');
    assert.match(files.output.detail, /Wrapping worktree/);

    const r = await runStep(commitStep, repo, scope);
    assert.equal(r.status, 'done');
    assert.equal(r.output.branch, 'feat/in-worktree');
    assert.deepEqual(git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['feature.js']);
    assert.match(git(repo, 'status', '--porcelain'), /CLAUDE\.md/, 'the registered checkout is untouched');
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  });
});

describe('#1508/#1509: TangleClaw\'s own files dirty at launch are not asked about on every wrap', () => {
  const engines = require('../lib/engines');
  const MD = engines._managedBlockMarkers('markdown');
  const guide = (body, operator = 'Operator notes.\n') => `# Project\n\n${operator}\n${MD.begin}\n${body}\n${MD.end}\n`;
  // The committed copy still carries the retired `lastWrapSha`; TangleClaw's
  // migration removes it before the session launches (#1510).
  const config = (sha) => `${JSON.stringify(sha ? { engine: 'claude', lastWrapSha: sha } : { engine: 'claude' }, null, 2)}\n`;

  /**
   * A project that tracks its engine config, project.json and a state file, where
   * TangleClaw rewrote all three before the session launched — the state every
   * later wrap used to ask about — and the session then wrote `mine.js`.
   * @param {object} [opts]
   * @param {string} [opts.operatorLine] - Also add this line outside the managed block.
   * @param {boolean} [opts.sessionWork=true] - Whether the session writes `mine.js`.
   * @returns {Promise<{repo:string, scope:object}>}
   */
  async function tangleclawWritesThenSession({ operatorLine = null, sessionWork = true } = {}) {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), guide('guide v1'));
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'project.json'), config('aaa'));
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'prime v1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'tracked tangleclaw files');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), guide('guide v2', operatorLine ? `Operator notes.\n${operatorLine}\n` : 'Operator notes.\n'));
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'project.json'), config(null));
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'prime v2\n');
    const baseline = launchBaseline.capture(repo);
    if (sessionWork) fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    return { repo, scope: await scopeFor(repo, baseline) };
  }

  it('session-files and commit agree: maintenance is committed by name, state is left, nothing is asked', async () => {
    const { repo, scope } = await tangleclawWritesThenSession();
    assert.equal(scope.snapshotApplies, true, 'fixture precondition: the files are dirty at launch per the snapshot');

    // session-prime.md is tracked, so the one-time un-track offer (#1512) asks first;
    // keeping it tracked is the answer that leaves this test's subject unchanged.
    const asked = await runStep(sessionFiles, repo, scope);
    assert.equal(asked.status, 'needs-operator');
    assert.deepEqual(asked.output.untrackOffer.paths, ['.tangleclaw/session-prime.md']);
    const keep = { untrackState: 'decline' };

    const files = await runStep(sessionFiles, repo, scope, keep);
    assert.equal(files.status, 'done', files.blockers.join('; '));
    assert.deepEqual(files.output.tangleclawMaintenance.sort(), ['.tangleclaw/project.json', 'CLAUDE.md']);
    assert.deepEqual(files.output.tangleclawState, ['.tangleclaw/session-prime.md']);
    assert.match(files.output.detail, /2 TangleClaw updates to commit · 1 TangleClaw state file not committed/);

    const r = await runStep(commitStep, repo, scope, keep);
    assert.equal(r.status, 'done');
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['.tangleclaw/project.json', 'CLAUDE.md', 'mine.js']);
    assert.match(r.output.message, /^- TangleClaw maintenance \(changed only where TangleClaw writes\): .*CLAUDE\.md/m);
    assert.deepEqual(r.output.tangleclawMaintenance.sort(), ['.tangleclaw/project.json', 'CLAUDE.md']);
    assert.equal(fs.readFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'utf8'), 'prime v2\n');
    assert.equal(git(repo, 'status', '--porcelain', '--', '.tangleclaw/session-prime.md'), 'M .tangleclaw/session-prime.md', 'state stays uncommitted');
  });

  it('a project upgraded with an old boundary stamp dirty at launch is not asked about it (#1510)', async () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'project.json'), config('aaa'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'tracked project.json');
    // The last wrap before the upgrade stamped a new boundary into the tracked file.
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'project.json'), config('bbb'));
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const scope = await scopeFor(repo, baseline);
    assert.equal(scope.snapshotApplies, true, 'fixture precondition: project.json is dirty at launch per the snapshot');

    const files = await runStep(sessionFiles, repo, scope);
    assert.equal(files.status, 'done', files.blockers.join('; '));
    assert.deepEqual(files.output.tangleclawState, ['.tangleclaw/project.json']);
  });

  it('one operator line outside the managed block still asks, exactly as before', async () => {
    const { repo, scope } = await tangleclawWritesThenSession({ operatorLine: 'My own line.' });
    const files = await runStep(sessionFiles, repo, scope);
    assert.equal(files.status, 'blocked');
    assert.deepEqual(files.output.foreignPaths.map((f) => f.path), ['CLAUDE.md']);
    const head = git(repo, 'rev-parse', 'HEAD');
    assert.equal((await runStep(commitStep, repo, scope)).status, 'blocked');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'nothing was committed');
  });

  it('the changelog check does not demand an entry for TangleClaw maintenance', async () => {
    const { repo, scope } = await tangleclawWritesThenSession({ sessionWork: false });
    // The session made no commits, so the range from its launch SHA is empty and
    // only the uncommitted tree is judged.
    const judged = coverage.evaluate(repo, ['CHANGELOG.md'], [], scope);
    assert.deepEqual(judged.uncommittedWork, [], 'a managed-block refresh is not the session\'s unlogged work');
    assert.equal(judged.verdict, coverage.VERDICTS.COVERED);
  });

  it('a tree dirty only with TangleClaw state skips the commit and says why', async () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.tangleclaw', 'continuity'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'continuity', 'index.md'), 'v1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'tracked continuity');
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'continuity', 'index.md'), 'v2\n');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    const head = git(repo, 'rev-parse', 'HEAD');
    const keep = { untrackState: 'decline' };
    assert.equal((await runStep(sessionFiles, repo, scope, keep)).status, 'done');
    const r = await runStep(commitStep, repo, scope, keep);
    assert.equal(r.status, 'skipped');
    assert.match(r.output.reason, /only uncommitted files are TangleClaw state/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  });
});

describe('#1512: the one-time offer to stop tracking TangleClaw state', () => {
  const wrapState = require('../lib/wrap-state');

  /**
   * A project that committed two state files, an authored plan, and the operator's
   * own staged work; TangleClaw then rewrote a state file and the session wrote `mine.js`.
   * @returns {Promise<{repo:string, scope:object}>}
   */
  async function trackedStateProject() {
    const repo = makeRepo();
    for (const [rel, text] of [['.tangleclaw/medusa/registry.json', '{}\n'], ['.tangleclaw/session-prime.md', 'p1\n'], ['.tangleclaw/plans/a.md', 'plan\n']]) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'tracked state');
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator staged\n');
    git(repo, 'add', 'shared.js');
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'p2\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    return { repo, scope: await scopeFor(repo, baseline) };
  }

  it('asks once, naming exactly the tracked state paths, and never an authored file', async () => {
    const { repo, scope } = await trackedStateProject();
    const r = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' } });
    assert.equal(r.status, 'needs-operator');
    assert.deepEqual(r.output.untrackOffer.paths, ['.tangleclaw/medusa/registry.json', '.tangleclaw/session-prime.md']);
    assert.match(r.blockers[0], /2 TangleClaw state files are tracked by git/);
    assert.match(r.output.remediation, /git rm --cached/);
  });

  it('an Include / Leave question comes first; the offer waits until those are settled', async () => {
    const { repo, scope } = await trackedStateProject();
    const r = await runStep(sessionFiles, repo, scope);
    assert.equal(r.status, 'blocked');
    assert.ok(Array.isArray(r.output.foreignPaths));
    assert.equal(r.output.untrackOffer, undefined);
  });

  it('approve: the wrap commit removes exactly those paths from tracking, the files stay, the operator\'s staged work stays out', async () => {
    const { repo, scope } = await trackedStateProject();
    const options = { pathDecisions: { 'shared.js': 'leave' }, untrackState: 'approve' };
    const files = await runStep(sessionFiles, repo, scope, options);
    assert.equal(files.status, 'done', files.blockers.join('; '));
    assert.match(files.output.detail, /2 TangleClaw state files to stop tracking/);

    const r = await runStep(commitStep, repo, scope, options);
    assert.equal(r.status, 'done', (r.blockers || []).join('; '));
    assert.deepEqual(r.output.untrackState, ['.tangleclaw/medusa/registry.json', '.tangleclaw/session-prime.md']);
    const changed = git(repo, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort();
    assert.deepEqual(changed, ['D\t.tangleclaw/medusa/registry.json', 'D\t.tangleclaw/session-prime.md', 'M\tmine.js']);
    assert.match(r.output.message, /^- Stopped tracking TangleClaw state \(the files stay on disk\): \.tangleclaw\/medusa\/registry\.json, \.tangleclaw\/session-prime\.md$/m);
    assert.equal(fs.readFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'utf8'), 'p2\n', 'the file stays on disk');
    assert.deepEqual(git(repo, 'ls-files', '--', '.tangleclaw').split('\n'), ['.tangleclaw/plans/a.md'], 'authored content stays tracked');
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'shared.js', 'the operator\'s staged work is still staged, and not committed');
  });

  it('approve with nothing else to commit still makes the un-track commit, and stages nothing else', async () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.tangleclaw', 'medusa'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'medusa', 'registry.json'), '{}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'tracked registry');
    fs.writeFileSync(path.join(repo, 'untracked-operator.txt'), 'not mine to commit\n');
    const baseline = launchBaseline.capture(repo);
    const scope = await scopeFor(repo, baseline);
    const options = { pathDecisions: { 'untracked-operator.txt': 'leave' }, untrackState: 'approve' };
    assert.equal((await runStep(sessionFiles, repo, scope, options)).status, 'done');
    const r = await runStep(commitStep, repo, scope, options);
    assert.equal(r.status, 'done', (r.blockers || []).join('; '));
    assert.deepEqual(git(repo, 'show', '--name-status', '--format=', 'HEAD').split('\n'), ['D\t.tangleclaw/medusa/registry.json']);
    assert.match(git(repo, 'status', '--porcelain'), /\?\? untracked-operator\.txt/);
  });

  it('approve on an otherwise clean tree (the state file unchanged) still removes it from tracking', async () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.tangleclaw', 'medusa'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'medusa', 'registry.json'), '{}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'tracked registry');
    assert.equal(git(repo, 'status', '--porcelain'), '', 'fixture precondition: nothing is dirty');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    const options = { untrackState: 'approve' };
    const files = await runStep(sessionFiles, repo, scope, options);
    assert.equal(files.status, 'done');
    const r = await runStep(commitStep, repo, scope, options);
    assert.equal(r.status, 'done', r.output && r.output.reason);
    assert.deepEqual(git(repo, 'show', '--name-status', '--format=', 'HEAD').split('\n'), ['D\t.tangleclaw/medusa/registry.json']);
    assert.equal(git(repo, 'ls-files', '--', '.tangleclaw'), '');
  });

  it('commit removes only the paths session-files showed, not one tracked after it asked', async () => {
    const { repo, scope } = await trackedStateProject();
    const options = { pathDecisions: { 'shared.js': 'leave' }, untrackState: 'approve' };
    const files = await runStep(sessionFiles, repo, scope, options);
    assert.deepEqual(files.output.untrackState, ['.tangleclaw/medusa/registry.json', '.tangleclaw/session-prime.md']);
    // A state file becomes tracked between the question and the commit.
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'critic-runs.json'), '[]\n');
    git(repo, 'add', '.tangleclaw/critic-runs.json');
    git(repo, 'commit', '-q', '-m', 'tracked late', '--', '.tangleclaw/critic-runs.json');
    const r = await commitStep.run({
      project: wrapScope.stepProject({ id: 1, name: 'own', path: repo }, scope),
      session: null,
      step: { id: 'commit' },
      previousResults: [{ stepId: 'session-files', status: 'done', output: files.output }],
      staged: {},
      options,
      scope
    });
    assert.equal(r.status, 'done', (r.blockers || []).join('; '));
    assert.deepEqual(r.output.untrackState, ['.tangleclaw/medusa/registry.json', '.tangleclaw/session-prime.md']);
    assert.equal(git(repo, 'ls-files', '--', '.tangleclaw/critic-runs.json'), '.tangleclaw/critic-runs.json', 'never shown, so never removed');
  });

  it('decline over an unreadable state file is not remembered, and the unreadable boundary stays unreadable', async () => {
    const { repo, scope } = await trackedStateProject();
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'state.json'), '{ corrupt');
    const r = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' }, untrackState: 'decline' });
    assert.equal(r.status, 'done');
    assert.equal(fs.readFileSync(path.join(repo, '.tangleclaw', 'state.json'), 'utf8'), '{ corrupt');
    assert.equal(wrapState.readLastWrapSha(repo).read, 'unreadable');
  });

  it('decline is remembered, so the next wrap does not ask; a newly tracked state path is offered again', async () => {
    const { repo, scope } = await trackedStateProject();
    const declined = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' }, untrackState: 'decline' });
    assert.equal(declined.status, 'done');
    assert.match(declined.output.detail, /kept 2 TangleClaw state files tracked, as you chose/);
    assert.deepEqual(wrapState.readUntrackDeclined(repo), ['.tangleclaw/medusa/registry.json', '.tangleclaw/session-prime.md']);

    const next = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' } });
    assert.equal(next.status, 'done', 'a remembered decline is not asked again');

    fs.writeFileSync(path.join(repo, '.tangleclaw', 'critic-runs.json'), '[]\n');
    git(repo, 'add', '.tangleclaw/critic-runs.json');
    git(repo, 'commit', '-q', '-m', 'tracked another', '--', '.tangleclaw/critic-runs.json');
    const again = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' } });
    assert.equal(again.status, 'needs-operator');
    assert.deepEqual(again.output.untrackOffer.paths, ['.tangleclaw/critic-runs.json']);
  });

  it('auto Keep-tracking (#3692) writes NO declined-path state, unlike a real explicit decline — a later interactive wrap still asks', async () => {
    const { repo, scope } = await trackedStateProject();
    const auto = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' }, auto: true });
    assert.equal(auto.status, 'done', `expected done under auto, got ${auto.status}: ${JSON.stringify(auto.output && auto.output.remediation)}`);
    // The direct persistence proof: nothing was written to the real,
    // on-disk declined-path state that a genuine explicit decline writes.
    assert.deepEqual(wrapState.readUntrackDeclined(repo), [],
      'auto Keep-tracking must never be recorded as though the operator explicitly declined');
    assert.deepEqual(auto.output.untrackDeclined, [],
      'the summary must not report an operator decline that never happened');

    // A fresh, fully interactive wrap (no auto, no explicit untrackState)
    // against the SAME still-tracked paths must still ask -- proving the
    // auto run did not silently suppress the one-time offer for real humans.
    const interactive = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' } });
    assert.equal(interactive.status, 'needs-operator', 'the offer must still be live after an auto Keep run');
    assert.deepEqual(interactive.output.untrackOffer.paths.sort(),
      ['.tangleclaw/medusa/registry.json', '.tangleclaw/session-prime.md']);
  });

  it('commit removes nothing without an approval, even when state is tracked', async () => {
    const { repo, scope } = await trackedStateProject();
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'shared.js': 'leave' } });
    assert.equal(r.status, 'done');
    assert.deepEqual(r.output.untrackState, []);
    assert.equal(git(repo, 'ls-files', '--', '.tangleclaw/medusa/registry.json'), '.tangleclaw/medusa/registry.json');
  });

  it('an unrecognised answer is no answer', async () => {
    const { repo, scope } = await trackedStateProject();
    const r = await runStep(sessionFiles, repo, scope, { pathDecisions: { 'shared.js': 'leave' }, untrackState: 'yes' });
    assert.equal(r.status, 'needs-operator');
  });

  it('a failed un-track preparation commits nothing and names the git step', async () => {
    const orig = commitStep._internal.exec;
    const { repo, scope } = await trackedStateProject();
    commitStep._internal.exec = (file, args, opts) => (args[0] === 'read-tree'
      ? Promise.resolve({ exitCode: 128, stdout: '', stderr: 'fatal: bad tree' })
      : orig(file, args, opts));
    try {
      const head = git(repo, 'rev-parse', 'HEAD');
      const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'shared.js': 'leave' }, untrackState: 'approve' });
      assert.equal(r.status, 'blocked');
      assert.match(r.blockers[0], /preparing the commit \(git read-tree\) failed, so nothing was committed/);
      assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    } finally {
      commitStep._internal.exec = orig;
    }
  });
});

describe('#1619 — an identity-carrying carrier is asked about, not staged', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const tcOwned = require('../lib/wrap-steps/_tc-owned-paths');

  const MARK = { begin: '<!-- BEGIN:tangleclaw -->', end: '<!-- END:tangleclaw -->' };
  const carrier = (body) => `# Project\n\nOperator notes.\n\n${MARK.begin}\n${body}\n${MARK.end}\n`;

  /**
   * A repo whose CLAUDE.md is committed with `head` and then rewritten to
   * `work` — the shape the running server produces mid-session.
   * @param {string} head
   * @param {string} work
   * @returns {string} repo root
   */
  function repoWithCarrier(head, work) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-own-id-'));
    initRepo(dir);
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), carrier(head));
    execFileSync('git', ['-C', dir, 'add', 'CLAUDE.md']);
    execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'seed']);
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), carrier(work));
    return dir;
  }

  // The dominant case, and the one the fix is named for: the carrier was clean
  // at launch and the running server regenerated it DURING the session, so its
  // mtime is this session's. Before the refusal reached this decision, `judge`
  // returning `{kind: null}` only moved the file from `tangleclawMaintenance`
  // to `owned` — and `stageableOf` stages both. The guard changed which bucket
  // it was staged from, and nothing else.
  const scopeFor = (root) => ({
    snapshotApplies: true,
    baseline: { dirty: { paths: [], truncated: false } },
    startedAtMs: 1000,
    workToplevel: root
  });

  it('is NOT stageable, and is surfaced with a reason the operator can act on', () => {
    const root = repoWithCarrier(
      'Routes: `<api>/api/sessions/<project-name>/medusa/send` — resolve at run time.',
      '**TangleClaw API base URL**: `http://localhost:3102`'
    );
    const dirty = [{ path: 'CLAUDE.md', deleted: false }];
    const c = ownership.classify(scopeFor(root), dirty, {});

    assert.ok(!c.stageable.includes('CLAUDE.md'),
      'a block carrying an origin must not be staged, from any bucket');
    assert.ok(!c.tangleclawMaintenance.includes('CLAUDE.md'));
    assert.ok(!c.owned.includes('CLAUDE.md'),
      'and must not fall through to owned, which is where it used to land');
    const asked = c.foreign.find((f) => f.path === 'CLAUDE.md');
    assert.ok(asked, 'it must reach the operator');
    assert.equal(asked.reason, 'carries-identity');
    assert.match(asked.why, /must not be committed/);
  });

  it('an ordinary regenerated block is still staged silently', () => {
    // The other half. If this fires, every wrap becomes a question.
    const root = repoWithCarrier(
      'Routes: `<api>/api/sessions/<project-name>/medusa/send` — old wording.',
      'Routes: `<api>/api/sessions/<project-name>/medusa/send` — resolve at run time.'
    );
    const c = ownership.classify(scopeFor(root), [{ path: 'CLAUDE.md', deleted: false }], {});
    assert.ok(c.stageable.includes('CLAUDE.md'), 'an ordinary block refresh must still stage without asking');
    assert.ok(c.tangleclawMaintenance.includes('CLAUDE.md'));
    assert.ok(!c.foreign.some((f) => f.path === 'CLAUDE.md'));
  });

  it('judge reports the refusal so the ownership rules can act on it', () => {
    const root = repoWithCarrier('neutral', 'inbox `GET http://h/api/sessions/TangleClaw-Builder1/medusa/messages`');
    const verdicts = tcOwned.judge(root, [{ path: 'CLAUDE.md', deleted: false }]);
    assert.equal(verdicts.has('CLAUDE.md'), false, 'still not maintenance');
    assert.ok(verdicts.identityRefusals.has('CLAUDE.md'), 'and the reason survives the call');
    assert.match(verdicts.identityRefusals.get('CLAUDE.md'), /session route|origin|token/);
  });
});

describe('#1619 — the refusal survives every route into a null verdict', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');

  const MARK = { begin: '<!-- BEGIN:tangleclaw -->', end: '<!-- END:tangleclaw -->' };
  const carrier = (body, prose = 'Operator notes.') =>
    `# Project\n\n${prose}\n\n${MARK.begin}\n${body}\n${MARK.end}\n`;
  const IDENTITY = '**TangleClaw API base URL**: `http://localhost:3102`';
  const NEUTRAL = 'Routes: `<api>/api/sessions/<project-name>/medusa/send` — resolve at run time.';

  const scopeFor = (root) => ({
    snapshotApplies: true,
    baseline: { dirty: { paths: [], truncated: false } },
    startedAtMs: 1000,
    workToplevel: root
  });

  /**
   * @param {string|null} head - committed carrier body, or null to leave the file untracked
   * @param {string} workFile - the work-tree carrier content
   * @returns {string} repo root
   */
  function repo(head, workFile) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-route-'));
    initRepo(dir);
    fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
    if (head !== null) fs.writeFileSync(path.join(dir, 'CLAUDE.md'), carrier(head));
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'seed']);
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), workFile);
    return dir;
  }

  it('a COMPOUND change — block acquires identity while the operator edits their own prose', () => {
    // The route the previous fix missed. `differsOnlyInsideManagedBlock` returns
    // false, the carrier branch returned a bare null, and a bare null falls
    // through to the mtime rule and is staged from `owned`. Nothing exotic: an
    // operator editing the top of their own CLAUDE.md in the session the server
    // regenerated the block underneath them.
    const root = repo(NEUTRAL, carrier(IDENTITY, 'Operator notes, with a line the operator added.'));
    const c = ownership.classify(scopeFor(root), [{ path: 'CLAUDE.md', deleted: false }], {});
    assert.ok(!c.stageable.includes('CLAUDE.md'), 'a compound change must not stage an identity-carrying block');
    assert.ok(!c.owned.includes('CLAUDE.md'));
    assert.equal(c.foreign.find((f) => f.path === 'CLAUDE.md').reason, 'carries-identity');
  });

  it('a carrier with NO HEAD copy — newly tracked this session', () => {
    // Generation had classified it private (it was ignored) and wrote an origin
    // into it; tracking it now means `git show HEAD:CLAUDE.md` has nothing to
    // show, so the comparison throws before anything reads the file.
    const root = repo(null, carrier(IDENTITY));
    const c = ownership.classify(scopeFor(root), [{ path: 'CLAUDE.md', deleted: false }], {});
    assert.ok(!c.stageable.includes('CLAUDE.md'), 'no HEAD copy is not a reason to stage identity');
    assert.equal(c.foreign.find((f) => f.path === 'CLAUDE.md').reason, 'carries-identity');
  });

  it('a compound change with a NEUTRAL block still stages, as the session\'s own file', () => {
    // The counter-case, kept adjacent on purpose: widening the refusal must not
    // turn an ordinary edit into a question. The operator changed their own
    // prose this session, so the file is theirs and is staged — which is the
    // behaviour that existed before this guard and must survive it.
    const root = repo(NEUTRAL, carrier(NEUTRAL, 'Operator notes, edited.'));
    const c = ownership.classify(scopeFor(root), [{ path: 'CLAUDE.md', deleted: false }], {});
    assert.ok(c.stageable.includes('CLAUDE.md'), 'an ordinary compound edit must still stage');
    assert.ok(c.owned.includes('CLAUDE.md'), 'as the session\'s own file');
    assert.ok(!c.foreign.some((f) => f.path === 'CLAUDE.md'),
      'and the operator is not asked about their own edit');
  });
});

describe('session-files on an engine that cannot run Prawduct (#1738)', () => {
  const { cleanLaunchScope } = require('./_wrap-scope-fixture');
  const dormant = { onboarded: true, available: false, disposition: 'capability-unavailable', engineId: 'codex', capability: 'prawduct-methodology', reason: 'r' };

  it('never asks about a .prawduct/ path, and names it as held back', async () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.prawduct'));
    fs.writeFileSync(path.join(repo, '.prawduct', 'state.md'), 'dirty before launch\n');
    fs.writeFileSync(path.join(repo, 'work.js'), 'session work\n');
    // The .prawduct file was already dirty at launch, so without the hold-back
    // the row would stop and ask whether to commit it.
    const scope = cleanLaunchScope(repo, { baseline: { sha: null, toplevel: repo, dirty: { paths: ['.prawduct/state.md'], truncated: false } } });
    const asked = await sessionFiles.run({ project: { name: 'p', path: repo }, scope, options: {} });
    assert.notEqual(asked.status, 'done', 'control: with the capability available the row asks about it');

    const r = await sessionFiles.run({ project: { name: 'p', path: repo }, scope, options: {}, methodology: dormant });
    assert.equal(r.status, 'done', 'a path no answer could authorize is never asked about');
    assert.deepEqual(r.output.methodologyWithheld, ['.prawduct/state.md']);
    assert.match(r.output.detail, /1 Prawduct file not committed/);
  });
});


describe('#1724: a file new to the repository is admitted by a decision, never by default', () => {
  const scope = (over = {}) => ({
    snapshotApplies: true,
    baseline: { dirty: { paths: ['already-new.txt'], truncated: false } },
    startedAtMs: 1000,
    workToplevel: '/repo',
    ...over
  });
  const entry = (p, newToRepo) => ({ path: p, deleted: false, indexRemoved: false, renamePair: null, newToRepo });

  it('with a launch snapshot, a new file created this session is asked about as untracked-new', () => {
    const c = ownership.classify(scope(), [entry('find_rows.py', true), entry('shared.js', false)]);
    assert.deepEqual(c.owned, ['shared.js'], 'an edit to a tracked file is still the session\'s');
    assert.deepEqual(c.undecided.map((f) => [f.path, f.reason]), [['find_rows.py', 'untracked-new']]);
    assert.match(c.undecided[0].why, /never committed/);
    assert.deepEqual(c.stageable, ['shared.js'], 'nothing new is stageable without an answer');
  });

  it('without a snapshot, a new file with this session\'s time is asked about too', () => {
    const c = ownership.classify(scope({ snapshotApplies: false }), [entry('new_prs.json', true)], { mtimeMs: () => 2000 });
    assert.deepEqual(c.undecided.map((f) => [f.path, f.reason]), [['new_prs.json', 'untracked-new']]);
  });

  it('a new file that also predates the launch keeps the more specific reason', () => {
    const c = ownership.classify(scope({ snapshotApplies: false }), [entry('old-scratch.py', true)], { mtimeMs: () => 500 });
    assert.equal(c.undecided[0].reason, 'predates-launch');
    const atLaunch = ownership.classify(scope(), [entry('already-new.txt', true)]);
    assert.equal(atLaunch.undecided[0].reason, 'dirty-at-launch');
  });

  it('a new file the wrap itself wrote is the wrap\'s artifact, not an admission question', () => {
    for (const s of [scope(), scope({ snapshotApplies: false })]) {
      const c = ownership.classify(s, [entry('.tangleclaw/handoff.md', true)], { wrapWritten: ['.tangleclaw/handoff.md'], mtimeMs: () => 2000 });
      assert.deepEqual(c.owned, ['.tangleclaw/handoff.md']);
      assert.deepEqual(c.undecided, []);
    }
  });

  it('Include admits it and Leave keeps it out', () => {
    const dirty = [entry('keep.js', true), entry('scratch.py', true)];
    const c = ownership.classify(scope(), dirty, { decisions: { 'keep.js': 'include', 'scratch.py': 'leave' } });
    assert.deepEqual(c.stageable, ['keep.js']);
    assert.deepEqual(c.left, ['scratch.py']);
    assert.deepEqual(c.undecided, []);
  });

  it('a new file TangleClaw writes into every project is not asked about as the session\'s', async () => {
    const repo = makeRepo();
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    // What registering a project and syncing its engine config leave behind.
    fs.mkdirSync(path.join(repo, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'project.json'), '{\n  "engine": "claude"\n}\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents\n');
    fs.writeFileSync(path.join(repo, 'scratch.py'), 'print(1)\n');
    const r = await runStep(sessionFiles, repo, scope);
    assert.deepEqual(r.output.foreignPaths.map((f) => [f.path, f.reason]), [['scratch.py', 'untracked-new']],
      'only the session\'s scratch is an admission question');
  });

  describe('the #1721 repro, end to end on a real repository', () => {
    /**
     * A session that edits a tracked file, writes a real new module, and leaves
     * the kind of scratch the #1721 wrap merged: a helper script and a query dump.
     * @returns {Promise<{repo:string, scope:object}>}
     */
    async function sessionWithScratch() {
      const repo = makeRepo();
      const scope = await scopeFor(repo, launchBaseline.capture(repo));
      fs.writeFileSync(path.join(repo, 'shared.js'), 'session edit\n');
      fs.writeFileSync(path.join(repo, 'find_rows.py'), 'import sys\nprint(sys.argv)\n');
      fs.writeFileSync(path.join(repo, 'new_prs.json'), '[{"number":1}]\n');
      fs.writeFileSync(path.join(repo, 'module.js'), 'module.exports = 1;\n');
      git(repo, 'add', 'module.js');
      return { repo, scope };
    }

    it('session-files stops and names every new file, including one the session staged', async () => {
      const { repo, scope } = await sessionWithScratch();
      const r = await runStep(sessionFiles, repo, scope);
      assert.equal(r.status, 'blocked');
      assert.deepEqual(r.output.foreignPaths.map((f) => [f.path, f.reason]).sort(),
        [['find_rows.py', 'untracked-new'], ['module.js', 'untracked-new'], ['new_prs.json', 'untracked-new']]);
    });

    it('the commit refuses without answers and commits nothing', async () => {
      const { repo, scope } = await sessionWithScratch();
      const head = git(repo, 'rev-parse', 'HEAD');
      const r = await runStep(commitStep, repo, scope);
      assert.equal(r.status, 'blocked');
      assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    });

    it('with answers, only the included file joins the session\'s edit, and both bodies name them', async () => {
      const { repo, scope } = await sessionWithScratch();
      const options = { pathDecisions: { 'module.js': 'include', 'find_rows.py': 'leave', 'new_prs.json': 'leave' } };
      assert.equal((await runStep(sessionFiles, repo, scope, options)).status, 'done');
      const r = await runStep(commitStep, repo, scope, options);
      assert.equal(r.status, 'done', (r.blockers || []).join('; '));
      assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['module.js', 'shared.js']);
      assert.match(porcelain(repo), /^\?\? find_rows\.py$/m, 'left on disk, uncommitted');
      assert.match(porcelain(repo), /^\?\? new_prs\.json$/m, 'left on disk, uncommitted');
      const body = git(repo, 'log', '-1', '--format=%B');
      assert.match(body, /^- Session files \(changed since this session launched\): shared\.js$/m);
      assert.match(body, /^- Included by the operator \([^)]*\): module\.js$/m);
      assert.doesNotMatch(body, /find_rows|new_prs/);
    });
  });
});

describe('#1724: a new file the wrap wrote is recognised through a symlinked project path', () => {
  it('commits the wrap\'s own new file without asking, though git reports the real path', async () => {
    const repo = makeRepo();
    const link = `${repo}-link`;
    fs.symlinkSync(repo, link);
    dirs.push(link);
    const scope = await scopeFor(link, launchBaseline.capture(link), link);
    assert.equal(scope.workToplevel, repo, 'fixture precondition: git reports the resolved path');
    const r = await commitStep.run({
      project: wrapScope.stepProject({ id: 1, name: 'own', path: link }, scope),
      session: null,
      step: { id: 'commit' },
      previousResults: [],
      // A whole-file write the wrap stages and flushes, addressed through the link.
      staged: { 'next-session-prime': { primingPath: path.join(link, 'PRIMING.md'), newContent: 'pri\n', changed: true } },
      options: {},
      scope
    });
    assert.equal(r.status, 'done', JSON.stringify(r.output && r.output.foreignPaths));
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['PRIMING.md']);
  });
});

describe('#1724: the wrap PR body names the files it proposes', () => {
  it('renders the session and included files from the one staged entry the commit body reads', () => {
    const staged = { 'commit:session-files': { sessionFiles: ['lib/a.js', 'test/a.test.js'], includedFiles: ['notes.md'] } };
    const lines = commitStep._buildBodyLines(staged);
    const pr = commitStep._buildAutoPrBody('wrap/x', 'main', lines);
    for (const text of [lines.join('\n'), pr]) {
      assert.match(text, /^- Session files \(changed since this session launched\): lib\/a\.js, test\/a\.test\.js$/m);
      assert.match(text, /^- Included by the operator \([^)]*\): notes\.md$/m);
    }
  });

  it('omits a line whose list is empty', () => {
    const lines = commitStep._buildBodyLines({ 'commit:session-files': { sessionFiles: ['a.js'], includedFiles: [] } });
    assert.deepEqual(lines, ['- Session files (changed since this session launched): a.js']);
  });
});

describe('#2154: a file answered Leave is never committed by that wrap', () => {
  const entry = (p, over = {}) => ({ path: p, deleted: false, indexRemoved: false, renamePair: null, newToRepo: false, ...over });
  const noSnapshot = { snapshotApplies: false, startedAtMs: 1000, workToplevel: '/repo' };
  const withSnapshot = { snapshotApplies: true, baseline: { dirty: { paths: [], truncated: false } }, startedAtMs: 1000, workToplevel: '/repo' };

  it('the answer holds when the file\'s change time moves past the launch between two classifications', () => {
    const decisions = { 'board.md': 'leave' };
    const asked = ownership.classify(noSnapshot, [entry('board.md')], { mtimeMs: () => 500 });
    assert.equal(asked.undecided[0].reason, 'predates-launch', 'fixture precondition: the operator is asked about it');
    const before = ownership.classify(noSnapshot, [entry('board.md')], { decisions, mtimeMs: () => 500 });
    assert.deepEqual(before.left, ['board.md']);
    // Something other than a wrap step rewrote it: no `wrapWritten`, a fresh time.
    const after = ownership.classify(noSnapshot, [entry('board.md')], { decisions, mtimeMs: () => 2000 });
    assert.deepEqual(after.stageable, []);
    assert.deepEqual(after.addable, []);
    assert.deepEqual(after.left, ['board.md']);
    assert.deepEqual(after.undecided, [], 'an answered file is not asked about again');
  });

  it('a Leave for a file changed since launch keeps it out and names it as the session\'s', () => {
    const c = ownership.classify(withSnapshot, [entry('new.js'), entry('other.js')], { decisions: { 'new.js': 'leave' } });
    assert.deepEqual(c.stageable, ['other.js']);
    assert.deepEqual(c.owned, ['other.js']);
    assert.deepEqual(c.left, ['new.js']);
    assert.deepEqual(c.leftSessionFiles, ['new.js']);
    assert.deepEqual(ownership.manifestOf(c, []).keepLocal, ['new.js']);
  });

  it('a rebuild after the secret check narrows the buckets keeps the left file out', () => {
    const c = ownership.classify(withSnapshot, [entry('new.js'), entry('other.js')], { decisions: { 'new.js': 'leave' } });
    const narrowed = ownership.reclassify(c, { owned: c.owned, included: c.included, tangleclawMaintenance: c.tangleclawMaintenance });
    assert.deepEqual(narrowed.stageable, ['other.js']);
    assert.deepEqual(narrowed.addable, ['other.js']);
    assert.deepEqual(narrowed.left, ['new.js']);
  });

  it('a Leave holds back a wrap step\'s own write to a file that was clean at launch', () => {
    const c = ownership.classify(withSnapshot, [entry('CHANGELOG.md'), entry('other.js')], {
      wrapWritten: ['CHANGELOG.md'], decisions: { 'CHANGELOG.md': 'leave' }
    });
    assert.deepEqual(c.stageable, ['other.js']);
    assert.deepEqual(c.left, ['CHANGELOG.md']);
  });

  it('an Include for a file changed since launch changes nothing: it is committed as the session\'s', () => {
    const c = ownership.classify(withSnapshot, [entry('new.js')], { decisions: { 'new.js': 'include' } });
    assert.deepEqual(c.owned, ['new.js']);
    assert.deepEqual(c.included, []);
    assert.deepEqual(c.left, []);
  });

  it('through real steps: asked, answered Leave, rewritten by something else, and the commit leaves it out', async () => {
    const repo = makeRepo();
    const wt = `${repo}-wt`;
    dirs.push(wt);
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/keep-local', wt);
    fs.writeFileSync(path.join(wt, 'shared.js'), 'generated before the session\n');
    const old = new Date('2000-01-01T00:00:00Z');
    fs.utimesSync(path.join(wt, 'shared.js'), old, old);
    const scope = await wrapScope.resolve({ name: 'own', path: repo }, { id: 1, tmuxSession: 'own', startedAt: '2020-01-01 00:00:00' }, {
      exec: asyncExec, paneCurrentPath: () => wt, getLaunchBaseline: () => launchBaseline.capture(repo)
    });
    assert.equal(scope.snapshotApplies, false, 'fixture precondition: ownership is judged by change time');
    fs.writeFileSync(path.join(wt, 'feature.js'), 'session work\n');

    const asked = await runStep(sessionFiles, repo, scope);
    assert.equal(asked.status, 'blocked');
    assert.deepEqual(asked.output.foreignPaths.map((f) => f.path), ['shared.js']);

    const options = { pathDecisions: { 'shared.js': 'leave' } };
    const settled = await runStep(sessionFiles, repo, scope, options);
    assert.equal(settled.status, 'done', settled.blockers.join('; '));
    assert.deepEqual(settled.output.manifest.keepLocal, ['shared.js']);

    // A generator in another session refreshes the file while the wrap's content
    // steps run. Its change time is now after the launch.
    fs.writeFileSync(path.join(wt, 'shared.js'), 'regenerated mid-wrap\n');

    const again = await runStep(sessionFiles, repo, scope, options);
    assert.deepEqual(again.output.manifest.keepLocal, ['shared.js'], 'a retry still shows it kept local');
    assert.ok(!again.output.manifest.commit.includes('shared.js'));

    const r = await runStep(commitStep, repo, scope, options);
    assert.equal(r.status, 'done', (r.blockers || []).join('; '));
    assert.deepEqual(git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['feature.js']);
    assert.deepEqual(r.output.manifest.keepLocal, ['shared.js']);
    assert.ok(!r.output.message.includes('shared.js'), 'the commit body does not claim the file');
    assert.equal(fs.readFileSync(path.join(wt, 'shared.js'), 'utf8'), 'regenerated mid-wrap\n', 'Leave discards nothing');
    assert.match(execFileSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' }), /^ M shared\.js$/m);
  });

  it('when the only uncommitted file is the session\'s and it is left, the commit is skipped', async () => {
    const repo = makeRepo();
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'mine.js': 'leave' } });
    assert.equal(r.status, 'skipped');
    assert.match(r.output.reason, /every uncommitted file was left out/);
    assert.deepEqual(r.output.left, ['mine.js']);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  });

  it('a Leave on one half of the session\'s own rename stops the commit and says a decision can fix it', async () => {
    const repo = makeRepo();
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    git(repo, 'mv', 'feature.js', 'moved.js');
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'moved.js': 'leave' } });
    assert.equal(r.status, 'blocked');
    assert.equal(r.output.splitRenames[0].reason, 'decision');
    assert.match(r.output.remediation, /Decide the same way for both halves/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  });

  it('the changelog check does not ask for an entry covering a session file that is left', async () => {
    const repo = makeRepo();
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const judged = coverage.evaluate(repo, ['CHANGELOG.md'], [], scope);
    assert.deepEqual(judged.uncommittedWork, ['mine.js'], 'fixture precondition: unanswered, it is work the wrap will commit');
    const left = coverage.evaluate(repo, ['CHANGELOG.md'], [], scope, { pathDecisions: { 'mine.js': 'leave' } });
    assert.deepEqual(left.uncommittedWork, []);
  });

  it('a Leave does not hold back TangleClaw\'s own maintenance, which is never the operator\'s question', async () => {
    const engines = require('../lib/engines');
    const MD = engines._managedBlockMarkers('markdown');
    const guide = (body) => `# Project\n\nOperator notes.\n\n${MD.begin}\n${body}\n${MD.end}\n`;
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), guide('guide v1'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'track the engine config');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), guide('guide v2'));
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    const r = await runStep(commitStep, repo, scope, { pathDecisions: { 'CLAUDE.md': 'leave' } });
    assert.equal(r.status, 'done', (r.blockers || []).join('; '));
    assert.deepEqual(r.output.tangleclawMaintenance, ['CLAUDE.md']);
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['CLAUDE.md']);
  });
});

describe('#2160: the classification derives the two path lists its consumers used to rebuild by hand', () => {
  const engines = require('../lib/engines');
  const MD = engines._managedBlockMarkers('markdown');
  const guide = (body) => `# Project\n\nOperator notes.\n\n${MD.begin}\n${body}\n${MD.end}\n`;
  const UPSTREAM = { state: 'established', ref: 'origin/main', paths: { 'up.md': { verdict: 'already-upstream', upstream: 'equal' } } };
  const DECISIONS = { 'shared.js': 'include', 'work.js': 'leave', 'README.md': 'leave' };

  /**
   * A tree with a path in every bucket `classify` sorts into: TangleClaw
   * maintenance and state, an included, a left and an undecided foreign file
   * (all uncommitted at launch), then the session's own edit, a session file
   * answered Leave, a dormant methodology's state, a protected database and a
   * file upstream already holds.
   * @returns {Promise<{repo:string, scope:object, dirty:Array<object>, c:object}>}
   */
  async function everyBucket() {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), guide('guide v1'));
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'prime v1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'track tangleclaw files');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), guide('guide v2'));
    fs.writeFileSync(path.join(repo, '.tangleclaw', 'session-prime.md'), 'prime v2\n');
    for (const f of ['shared.js', 'work.js', 'feature.js']) fs.writeFileSync(path.join(repo, f), 'operator edit\n');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    fs.writeFileSync(path.join(repo, 'README.md'), 'session edit, answered Leave\n');
    fs.mkdirSync(path.join(repo, '.prawduct'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.prawduct', 'state.md'), 'dormant methodology state\n');
    fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'fixtures', 'seed.db'), 'not text\n');
    fs.writeFileSync(path.join(repo, 'up.md'), 'merged upstream already\n');
    // Untrimmed: a leading space is part of the first entry's status code.
    const dirty = ownership.parseStatus(execFileSync('git', ownership.statusArgs(), { cwd: repo, encoding: 'utf8' }));
    const c = ownership.classify(scope, dirty, { decisions: DECISIONS, withheldPrefixes: ['.prawduct/'], provenance: UPSTREAM });
    return { repo, scope, dirty, c };
  }

  it('notCommitted is every dirty path not in stageable, whichever bucket holds it', async () => {
    const { dirty, c } = await everyBucket();
    // Fixture precondition: each bucket the classifier has is occupied.
    assert.deepEqual(c.owned, ['mine.js']);
    assert.deepEqual(c.included, ['shared.js']);
    assert.deepEqual(c.left.sort(), ['README.md', 'work.js']);
    assert.deepEqual(c.leftSessionFiles, ['README.md']);
    assert.deepEqual(c.undecided.map((f) => f.path), ['feature.js']);
    assert.deepEqual(c.tangleclawMaintenance, ['CLAUDE.md']);
    assert.deepEqual(c.tangleclawState, ['.tangleclaw/session-prime.md']);
    assert.deepEqual(c.methodologyWithheld, ['.prawduct/state.md']);
    assert.deepEqual(c.safetyWithheld, ['fixtures/seed.db']);
    assert.deepEqual(c.alreadyUpstream, ['up.md']);

    const stageable = new Set(c.stageable);
    assert.deepEqual(c.notCommitted, dirty.map((f) => f.path).filter((p) => !stageable.has(p)),
      'every dirty path the commit will not stage, in status order');
    for (const p of ['work.js', 'feature.js', 'README.md', '.tangleclaw/session-prime.md', '.prawduct/state.md', 'fixtures/seed.db', 'up.md']) {
      assert.ok(c.notCommitted.includes(p), `${p} will not ship, so it is in notCommitted`);
    }
    for (const p of ['mine.js', 'shared.js', 'CLAUDE.md']) {
      assert.ok(!c.notCommitted.includes(p), `${p} is staged, so it is not in notCommitted`);
    }
  });

  it('committableOrAsked is stageable, then the foreign paths, then the session files left, without repeats', async () => {
    const { c } = await everyBucket();
    // The secret scan's read budget skips candidates from the end, so the order is part of the contract.
    assert.deepEqual(c.foreign.map((f) => f.path), ['feature.js', 'shared.js', 'work.js'],
      'fixture precondition: status order, and the Include is foreign as well as staged, so it must not repeat');
    assert.deepEqual(c.committableOrAsked, ['mine.js', 'shared.js', 'CLAUDE.md', 'feature.js', 'work.js', 'README.md']);
    assert.deepEqual(c.committableOrAsked.slice(0, c.stageable.length), c.stageable);
  });

  it('reclassify keeps both lists consistent with the narrowed buckets', async () => {
    const { dirty, c } = await everyBucket();
    const narrowed = ownership.reclassify(c, { owned: [], included: c.included, tangleclawMaintenance: c.tangleclawMaintenance });
    assert.deepEqual(narrowed.stageable, ['shared.js', 'CLAUDE.md']);
    assert.ok(narrowed.notCommitted.includes('mine.js'), 'a path narrowed out of the commit joins notCommitted');
    assert.ok(!narrowed.committableOrAsked.includes('mine.js'), 'it is neither foreign nor left, so it is not asked about');
    const stageable = new Set(narrowed.stageable);
    assert.deepEqual(narrowed.notCommitted, dirty.map((f) => f.path).filter((p) => !stageable.has(p)));
    assert.deepEqual(narrowed.committableOrAsked, ['shared.js', 'CLAUDE.md', 'feature.js', 'work.js', 'README.md']);
  });

  it('the lists cover a bucket no consumer names, with no consumer change', () => {
    const scope = { snapshotApplies: true, baseline: { dirty: { paths: [] } }, startedAtMs: 0, workToplevel: null };
    const c = ownership.classify(scope, [
      { path: '.prawduct/change-log.md', deleted: false, indexRemoved: false, renamePair: null, newToRepo: false },
      { path: 'mine.js', deleted: false, indexRemoved: false, renamePair: null, newToRepo: false }
    ], { withheldPrefixes: ['.prawduct/'] });
    assert.deepEqual(c.methodologyWithheld, ['.prawduct/change-log.md']);
    assert.deepEqual(c.notCommitted, ['.prawduct/change-log.md']);
    assert.deepEqual(c.committableOrAsked, ['mine.js']);
  });
});

// ---------------------------------------------------------------------------
// #2076 — auto-Leave dirty-at-launch foreign paths for unattended wraps
// ---------------------------------------------------------------------------

const { _autoLeaveEnabled, _applyAutoLeave } = sessionFiles;

describe('#2076 _autoLeaveEnabled — flag logic', () => {
  it('returns false when options is absent or null', () => {
    assert.equal(_autoLeaveEnabled(null), false);
    assert.equal(_autoLeaveEnabled(undefined), false);
    assert.equal(_autoLeaveEnabled({}), false);
  });

  it('returns true when foreignPathDefault is explicitly "leave"', () => {
    assert.equal(_autoLeaveEnabled({ foreignPathDefault: 'leave' }), true);
    assert.equal(_autoLeaveEnabled({ foreignPathDefault: 'leave', keepSessionRunning: false }), true);
  });

  it('returns true when keepSessionRunning:true with no foreignPathDefault or reviewSessionFiles', () => {
    assert.equal(_autoLeaveEnabled({ keepSessionRunning: true }), true);
  });

  it('returns false when keepSessionRunning:true but foreignPathDefault is set to a non-leave value', () => {
    assert.equal(_autoLeaveEnabled({ keepSessionRunning: true, foreignPathDefault: 'include' }), false);
    assert.equal(_autoLeaveEnabled({ keepSessionRunning: true, foreignPathDefault: 'hold' }), false);
  });

  it('returns false when keepSessionRunning:true but reviewSessionFiles:true (#2156 guard, A466-G1)', () => {
    assert.equal(_autoLeaveEnabled({ keepSessionRunning: true, reviewSessionFiles: true }), false);
  });

  it('returns false when foreignPathDefault:"leave" but reviewSessionFiles:true — unconditional veto (A466-G1)', () => {
    // reviewSessionFiles wins over foreignPathDefault: the operator asked to review,
    // so auto-leave must not fire regardless of how foreignPathDefault is set.
    assert.equal(_autoLeaveEnabled({ foreignPathDefault: 'leave', reviewSessionFiles: true }), false);
  });

  it('returns false when keepSessionRunning is false regardless of foreignPathDefault', () => {
    assert.equal(_autoLeaveEnabled({ keepSessionRunning: false, foreignPathDefault: undefined }), false);
  });
});

describe('#2076 _applyAutoLeave — candidate selection', () => {
  /** Build a minimal mock secrets object for unit-testing _applyAutoLeave. */
  function mockSecrets({ foreignUndecided = [], secretUndecided = [] } = {}) {
    return { foreignUndecided, secretUndecided };
  }

  it('returns empty array when auto-leave is not enabled', () => {
    const secrets = mockSecrets({
      foreignUndecided: [{ path: 'shared.js', reason: 'dirty-at-launch' }]
    });
    assert.deepEqual(_applyAutoLeave({ options: {} }, secrets, {}), []);
  });

  it('returns dirty-at-launch paths when auto-leave enabled via foreignPathDefault:leave', () => {
    const secrets = mockSecrets({
      foreignUndecided: [{ path: 'shared.js', reason: 'dirty-at-launch' }]
    });
    const result = _applyAutoLeave({ options: { foreignPathDefault: 'leave' } }, secrets, {});
    assert.deepEqual(result, ['shared.js']);
  });

  it('returns dirty-at-launch paths when auto-leave enabled via keepSessionRunning:true', () => {
    const secrets = mockSecrets({
      foreignUndecided: [{ path: 'shared.js', reason: 'dirty-at-launch' }]
    });
    const result = _applyAutoLeave({ options: { keepSessionRunning: true } }, secrets, {});
    assert.deepEqual(result, ['shared.js']);
  });

  it('does NOT include non-dirty-at-launch paths (predates-launch stays blocked)', () => {
    const secrets = mockSecrets({
      foreignUndecided: [
        { path: 'old.js', reason: 'predates-launch' },
        { path: 'shared.js', reason: 'dirty-at-launch' }
      ]
    });
    const result = _applyAutoLeave({ options: { keepSessionRunning: true } }, secrets, {});
    assert.deepEqual(result, ['shared.js']);
  });

  it('does NOT auto-leave a path already explicitly decided by the operator', () => {
    const secrets = mockSecrets({
      foreignUndecided: [{ path: 'shared.js', reason: 'dirty-at-launch' }]
    });
    // Explicit include decision takes precedence.
    const result = _applyAutoLeave({ options: { keepSessionRunning: true } }, secrets, { 'shared.js': 'include' });
    assert.deepEqual(result, []);
  });

  it('does NOT auto-leave a secret-flagged dirty-at-launch path', () => {
    const secrets = mockSecrets({
      foreignUndecided: [{ path: 'creds.env', reason: 'dirty-at-launch', secretRules: ['aws-key'] }],
      secretUndecided: [{ path: 'creds.env', reason: 'dirty-at-launch', secretRules: ['aws-key'] }]
    });
    const result = _applyAutoLeave({ options: { keepSessionRunning: true } }, secrets, {});
    assert.deepEqual(result, []);
  });

  it('returns multiple eligible paths and excludes ineligible ones', () => {
    const secrets = mockSecrets({
      foreignUndecided: [
        { path: 'a.js', reason: 'dirty-at-launch' },
        { path: 'b.js', reason: 'predates-launch' },
        { path: 'c.js', reason: 'dirty-at-launch' }
      ],
      secretUndecided: []
    });
    const result = _applyAutoLeave({ options: { keepSessionRunning: true } }, secrets, {});
    assert.deepEqual(result, ['a.js', 'c.js']);
  });
});

describe('#2076 session-files integration — auto-Leave for unattended wraps', () => {
  /**
   * A repo where `shared.js` was already uncommitted at launch and the session
   * has since written `mine.js`. Simulates the common unattended-wrap scenario.
   */
  async function unattendedScenario() {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    return { repo, scope: await scopeFor(repo, baseline) };
  }

  it('keepSessionRunning:true auto-leaves dirty-at-launch path and returns done', async () => {
    const { repo, scope } = await unattendedScenario();
    const r = await runStep(sessionFiles, repo, scope, { keepSessionRunning: true });
    assert.equal(r.status, 'done', `expected done, got ${r.status}: ${r.output.remediation || ''}`);
    assert.deepEqual(r.output.autoLeft, ['shared.js']);
  });

  it('foreignPathDefault:"leave" auto-leaves dirty-at-launch path and returns done', async () => {
    const { repo, scope } = await unattendedScenario();
    const r = await runStep(sessionFiles, repo, scope, { foreignPathDefault: 'leave' });
    assert.equal(r.status, 'done', `expected done, got ${r.status}`);
    assert.deepEqual(r.output.autoLeft, ['shared.js']);
  });

  it('autoLeft lists the exact paths that were auto-left', async () => {
    const repo = makeRepo();
    // Two files dirty at launch.
    fs.writeFileSync(path.join(repo, 'shared.js'), 'wip1\n');
    fs.writeFileSync(path.join(repo, 'feature.js'), 'wip2\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(sessionFiles, repo, scope, { keepSessionRunning: true });
    assert.equal(r.status, 'done');
    assert.ok(Array.isArray(r.output.autoLeft));
    assert.ok(r.output.autoLeft.includes('shared.js'), 'shared.js auto-left');
    assert.ok(r.output.autoLeft.includes('feature.js'), 'feature.js auto-left');
  });

  it('explicit pathDecisions include for a dirty-at-launch path takes precedence over auto-leave', async () => {
    const { repo, scope } = await unattendedScenario();
    const r = await runStep(sessionFiles, repo, scope, {
      keepSessionRunning: true,
      pathDecisions: { 'shared.js': 'include' }
    });
    assert.equal(r.status, 'done');
    // shared.js was explicitly included, not auto-left.
    assert.equal(r.output.autoLeft, undefined, 'no auto-left when explicit decision covers the path');
    assert.ok(r.output.included.includes('shared.js'), 'shared.js was included per explicit decision');
  });

  it('auto-leave does NOT fire without keepSessionRunning or foreignPathDefault (no regression)', async () => {
    const { repo, scope } = await unattendedScenario();
    const r = await runStep(sessionFiles, repo, scope);
    assert.equal(r.status, 'blocked', 'standard interactive wrap still blocks');
    assert.equal(r.output.autoLeft, undefined, 'no autoLeft on a standard blocked result');
    assert.deepEqual(r.output.foreignPaths.map((f) => f.path), ['shared.js']);
  });

  it('auto-leave does NOT fire when reviewSessionFiles:true is set (A466-G1)', async () => {
    const { repo, scope } = await unattendedScenario();
    const r = await runStep(sessionFiles, repo, scope, {
      keepSessionRunning: true,
      reviewSessionFiles: true
    });
    // reviewSessionFiles disables auto-leave: blocked at dirty-at-launch, not at the review gate.
    assert.equal(r.status, 'blocked');
    assert.equal(r.output.autoLeft, undefined);
  });

  it('auto-leave writes decisions back to context.options.pathDecisions (A466-G1 commit.js guard)', async () => {
    const { repo, scope } = await unattendedScenario();
    const options = { keepSessionRunning: true };
    await runStep(sessionFiles, repo, scope, options);
    // After session-files runs, options.pathDecisions must include the auto-left path
    // so that commit.js's classify pass agrees and does not re-block.
    assert.ok(options.pathDecisions && options.pathDecisions['shared.js'] === 'leave',
      'auto-leave written back to options.pathDecisions for commit.js');
  });

  it('done result has no autoLeft key when no paths needed auto-leaving', async () => {
    // Session wrote a fresh file; no dirty-at-launch paths.
    const repo = makeRepo();
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(sessionFiles, repo, scope, { keepSessionRunning: true });
    assert.equal(r.status, 'done');
    assert.equal(r.output.autoLeft, undefined, 'autoLeft absent when nothing was auto-left');
  });

  it('split-rename still blocks when auto-leave is enabled (A466-G3 invariant, Critic R-3)', async () => {
    // auto-leave enabled via foreignPathDefault:'leave' AND the session rename has
    // one half decided Leave — split-rename must surface as blocked, not slip through.
    const repo = makeRepo();
    const baseline = launchBaseline.capture(repo);
    git(repo, 'mv', 'feature.js', 'moved.js');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(sessionFiles, repo, scope, {
      foreignPathDefault: 'leave',
      pathDecisions: { 'moved.js': 'leave' }
    });
    assert.equal(r.status, 'blocked');
    assert.ok(r.output.splitRenames && r.output.splitRenames.length > 0,
      'split-rename blocks even when foreignPathDefault:leave is set');
  });
});

describe('#3688 commit.js integration — the SAME auto-leave rule applies at the commit step itself', () => {
  // `commit.js` re-checks file ownership at its own post-flush classification
  // (the comment right above `const decisions = ownership.sanitizeDecisions(...)`
  // in `commit.js#run` explains why: "a file can turn up in between"). Before
  // #3688, that re-check never applied the SAME auto-leave rule
  // `session-files` already runs — a dirty-at-launch foreign path auto-left
  // at `session-files` could still turn up foreign-undecided here and block
  // an unattended wrap anyway, the real-world repro #3688 is filed on.

  /**
   * A repo where `shared.js` is dirty at launch and the session has since
   * written `mine.js` — the minimal #3688 repro shape, same fixture file
   * names `makeRepo()` above already seeds.
   * @returns {Promise<{repo: string, scope: object}>}
   */
  async function dirtyAtLaunchScenario() {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    return { repo, scope: await scopeFor(repo, baseline) };
  }

  it('auto:true auto-leaves a dirty-at-launch path at commit and leaves it uncommitted (#3688 repro)', async () => {
    const { repo, scope } = await dirtyAtLaunchScenario();
    const r = await runStep(commitStep, repo, scope, { auto: true });
    assert.equal(r.status, 'done', `expected done, got ${r.status}: ${JSON.stringify(r.output && r.output.remediation)}`);
    assert.deepEqual(r.output.autoLeft, ['shared.js']);
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['mine.js'],
      'only the session\'s own file was committed');
    assert.equal(fs.readFileSync(path.join(repo, 'shared.js'), 'utf8'), 'operator wip\n', 'untouched on disk');
    assert.match(porcelain(repo), /^ M shared\.js$/m, 'still uncommitted, left out, not swept in');
  });

  it('keepSessionRunning:true and foreignPathDefault:"leave" reach the same auto-leave at commit', async () => {
    for (const options of [{ keepSessionRunning: true }, { foreignPathDefault: 'leave' }]) {
      const { repo, scope } = await dirtyAtLaunchScenario();
      const r = await runStep(commitStep, repo, scope, options);
      assert.equal(r.status, 'done', `${JSON.stringify(options)}: expected done`);
      assert.deepEqual(r.output.autoLeft, ['shared.js'], JSON.stringify(options));
    }
  });

  it('mixed dirty-at-launch + untracked-new now BOTH auto-leave under auto (#3692 — true unattended wrap)', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    // A file that did not exist at launch and is not this session's own
    // write — genuinely ambiguous, but #3692 auto-leaves it too under
    // `auto` rather than blocking the whole wrap waiting on a human: Leave
    // destroys nothing, it only keeps the file uncommitted on disk.
    fs.writeFileSync(path.join(repo, 'surprise.js'), 'came from somewhere else\n');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(commitStep, repo, scope, { auto: true });
    assert.equal(r.status, 'done', `expected done, got ${r.status}: ${JSON.stringify(r.output && r.output.remediation)}`);
    assert.deepEqual(r.output.autoLeft, ['shared.js']);
    assert.deepEqual(r.output.autoLeftRemaining, ['surprise.js']);
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['mine.js'],
      'only the session\'s own file was committed');
    assert.match(porcelain(repo), /shared\.js/, 'dirty-at-launch path still uncommitted, left out');
    assert.match(porcelain(repo), /surprise\.js/, 'untracked-new path still uncommitted, left out');
  });

  it('a dirty-at-launch SECRET match still blocks under auto, never auto-left', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, '.env'), 'AWS_SECRET_ACCESS_KEY=abcd1234EXAMPLEKEYSECRETVALUEHERE\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(commitStep, repo, scope, { auto: true });
    assert.equal(r.status, 'blocked', 'a secret match must still block under auto');
    assert.equal(r.output.autoLeft, undefined, 'a secret-flagged path is never auto-left');
    assert.ok(r.output.foreignPaths.some((f) => f.path === '.env'), 'the secret path is named in what is blocking');
  });

  it('auto:false does not auto-leave at commit (no regression)', async () => {
    const { repo, scope } = await dirtyAtLaunchScenario();
    const r = await runStep(commitStep, repo, scope, { auto: false });
    assert.equal(r.status, 'blocked');
    assert.equal(r.output.autoLeft, undefined);
    assert.deepEqual(r.output.foreignPaths.map((f) => f.path), ['shared.js']);
  });

  it('reviewSessionFiles:true vetoes auto-leave at commit too (A466-G1, no regression)', async () => {
    const { repo, scope } = await dirtyAtLaunchScenario();
    const r = await runStep(commitStep, repo, scope, { auto: true, reviewSessionFiles: true });
    assert.equal(r.status, 'blocked', 'reviewSessionFiles is an unconditional veto, even under auto');
    assert.equal(r.output.autoLeft, undefined);
  });

  it('an explicit pathDecisions Include for a dirty-at-launch path wins over auto (no regression)', async () => {
    const { repo, scope } = await dirtyAtLaunchScenario();
    const r = await runStep(commitStep, repo, scope, { auto: true, pathDecisions: { 'shared.js': 'include' } });
    assert.equal(r.status, 'done');
    assert.equal(r.output.autoLeft, undefined, 'explicitly decided, not auto-left');
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['mine.js', 'shared.js']);
  });

  it('a split rename still blocks under auto at commit (A466-G3 invariant, no regression)', async () => {
    const repo = makeRepo();
    const baseline = launchBaseline.capture(repo);
    git(repo, 'mv', 'shared.js', 'moved.js');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(commitStep, repo, scope, { auto: true, pathDecisions: { 'moved.js': 'leave' } });
    assert.equal(r.status, 'blocked');
    assert.ok(r.output.splitRenames && r.output.splitRenames.length > 0,
      'a split rename blocks even when auto:true would otherwise auto-leave');
  });

  it('a merge in progress still blocks under auto, before any classification (repo-operation invariant, no regression)', async () => {
    const repo = makeRepo();
    git(repo, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'shared.js'), 'main side\n');
    git(repo, 'commit', '-q', '-am', 'main change');
    git(repo, 'checkout', '-q', 'feat/session');
    fs.writeFileSync(path.join(repo, 'shared.js'), 'branch side\n');
    git(repo, 'commit', '-q', '-am', 'branch change');
    const scope = await scopeFor(repo, launchBaseline.capture(repo));
    try { git(repo, 'merge', 'main'); } catch { /* conflict expected */ }
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = await runStep(commitStep, repo, scope, { auto: true });
    assert.equal(r.status, 'blocked');
    assert.match(r.blockers[0], /merge is in progress/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'nothing committed');
  });

  it('a Retry after a genuine secret-match block proceeds cleanly, without sweeping the auto-left paths into the commit (#3692)', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const baseline = launchBaseline.capture(repo);
    fs.writeFileSync(path.join(repo, 'mine.js'), 'session work\n');
    fs.writeFileSync(path.join(repo, 'surprise.js'), 'came from somewhere else\n');
    // The one thing #3692 never auto-resolves: a genuine secret match.
    fs.writeFileSync(path.join(repo, '.env'), 'AWS_SECRET_ACCESS_KEY=abcd1234EXAMPLEKEYSECRETVALUEHERE\n');
    const scope = await scopeFor(repo, baseline);
    // The real pipeline carries ONE options object across the whole wrap and
    // a Retry: the first call's auto-leave write-back and the operator's own
    // decision from the first attempt must both still apply here.
    const options = { auto: true };
    const first = await runStep(commitStep, repo, scope, options);
    assert.equal(first.status, 'blocked', 'the secret match still blocks even under auto -- the one hard stop');
    assert.deepEqual(first.output.autoLeft, ['shared.js']);
    assert.deepEqual(first.output.autoLeftRemaining, ['surprise.js']);
    assert.ok(first.output.foreignPaths.some((f) => f.path === '.env'), 'the secret path is named in what is blocking');
    assert.equal(options.pathDecisions && options.pathDecisions['shared.js'], 'leave',
      'auto-leave must have written back to options.pathDecisions for the retry to see');
    assert.equal(options.pathDecisions && options.pathDecisions['surprise.js'], 'leave',
      'the wider #3692 auto-leave pass must also have written back to options.pathDecisions');

    // Retry: the operator answers the one genuine secret match.
    options.pathDecisions = { ...options.pathDecisions, '.env': 'leave' };
    const retry = await runStep(commitStep, repo, scope, options);
    assert.equal(retry.status, 'done', `expected done on retry, got ${retry.status}: ${JSON.stringify(retry.output && retry.output.remediation)}`);
    assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['mine.js'],
      'the retry commits only the session\'s own file -- none of the left-out paths were swept in');
    assert.equal(fs.readFileSync(path.join(repo, 'shared.js'), 'utf8'), 'operator wip\n');
    assert.equal(fs.readFileSync(path.join(repo, 'surprise.js'), 'utf8'), 'came from somewhere else\n');
    assert.match(porcelain(repo), /shared\.js/, 'auto-left path still uncommitted after the retry');
    assert.match(porcelain(repo), /surprise\.js/, 'auto-left path still uncommitted after the retry');
    assert.match(porcelain(repo), /\.env/, 'explicitly-left secret path still uncommitted after the retry');
  });

  it('a mixed dirty-at-launch + split-rename block still reports autoLeft (#3688, PRR-B Round 2 m1)', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const baseline = launchBaseline.capture(repo);
    // A split rename: feature.js -> moved.js, with one half explicitly
    // decided 'leave' -- the OTHER halt branch (splitRenames), which runs
    // AFTER the auto-leave classification and the now-cleared undecided
    // check, must still carry whatever auto-leave already applied.
    git(repo, 'mv', 'feature.js', 'moved.js');
    const scope = await scopeFor(repo, baseline);
    const r = await runStep(commitStep, repo, scope, { auto: true, pathDecisions: { 'moved.js': 'leave' } });
    assert.equal(r.status, 'blocked');
    assert.ok(r.output.splitRenames && r.output.splitRenames.length > 0, 'the split rename itself still blocks');
    assert.deepEqual(r.output.autoLeft, ['shared.js'],
      'the split-rename block must still report the dirty-at-launch path auto mode already resolved');
  });

  it('the auto-left-only skipped return (nothing else to commit) still reports autoLeft (#3688, PRR-B Round 2 m1)', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'shared.js'), 'operator wip\n');
    const baseline = launchBaseline.capture(repo);
    // No session write at all -- shared.js, auto-left, is the ONLY
    // uncommitted path, so once it's left there is nothing to stage: the
    // plain 'skipped' return (not `halt`-routed) that this exact finding
    // named.
    const scope = await scopeFor(repo, baseline);
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = await runStep(commitStep, repo, scope, { auto: true });
    assert.equal(r.status, 'skipped', `expected skipped, got ${r.status}`);
    assert.deepEqual(r.output.autoLeft, ['shared.js'],
      'the skip exists BECAUSE auto-leave resolved the only uncommitted file -- the audit trail must say so');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'nothing committed');
    assert.match(porcelain(repo), /^ M shared\.js$/m, 'still uncommitted, left out');
  });
});
