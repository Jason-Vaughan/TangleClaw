'use strict';

/**
 * Did the project's last session end leaving work behind (#1544)?
 *
 * A session that is killed or crashes skips the wrap, so whatever it changed
 * stays in the project's checkout: files edited and never committed, commits
 * made and never pushed. The next session starts on top of that without being
 * told. This module compares the checkout now with the launch baseline the
 * session recorded (`lib/launch-baseline.js`) and answers:
 *
 * - `left-work` — paths changed that were not already changed at launch, or
 *   commits made since launch that no remote-tracking ref has.
 * - `clean` — neither.
 * - `unknown` — the comparison could not be made (no baseline, a different
 *   repository at the path now, git failed), with the reason.
 * - `checking` — no answer yet; one is being read.
 *
 * The cached answer applies only when the project has no active session and
 * its latest one ended `killed` or `crashed`: a wrapped session committed its
 * own work. {@link probe} is also called directly, in strict mode, by governed
 * finalization (#2027) about a live session.
 *
 * The answer is about the project's own checkout, not other worktrees, and it
 * cannot tell whose work it is: another session sharing the checkout, or the
 * operator, may have made the change. Every surface says so.
 *
 * The default mode never reads the folder on the event loop, where a blocked
 * read stops the whole server: the folder is read by spawned `git` (killed by
 * its timeout), and whether it exists at all comes from the project list's
 * scanner. Strict mode reads file contents asynchronously within a byte
 * budget, with one exception: it asks the wrap's TangleClaw-ownership judge
 * (`wrap-steps/_tc-owned-paths#judge`), which reads the few files TangleClaw
 * writes synchronously and runs `git show` with a 10 s timeout. That is the
 * same judge, with the same cost, that the wrap pipeline runs in-process.
 *
 * The project list calls {@link read} on every poll, so reading never spawns.
 * It returns the cached answer and starts a refresh, off the event loop, when
 * the answer is missing or older than {@link REFRESH_AFTER_MS}. Nothing is
 * stored: the answer is always re-derived from the tree, so it clears itself
 * when the work is committed and pushed, and a new launch replaces the session
 * it is about.
 */

const fs = require('node:fs');
const store = require('./store');
const strandedCheck = require('./stranded-check');
const strandedWraps = require('./stranded-wraps');
const ownership = require('./wrap-steps/_file-ownership');
const tcOwned = require('./wrap-steps/_tc-owned-paths');
const launchBaseline = require('./launch-baseline');
const { describeFailure } = require('./exec');
const { createLogger } = require('./logger');

const log = createLogger('session-leftovers');

/** How old an answer may be before a read starts a fresh one. */
const REFRESH_AFTER_MS = 30 * 1000;
/** Paths carried in an answer; the total is carried separately. */
const MAX_PATHS = 5;
/** Commits a refusal names; how many there are is carried separately. */
const MAX_COMMITS = 20;
/** The ended statuses that skip the wrap. */
const ENDED_WITHOUT_WRAP = new Set([store.SESSION_STATUS.KILLED, store.SESSION_STATUS.CRASHED]);

const _internal = {
  /** The shared runner (`lib/exec.js`) with the stranded-wrap check's git timeout and output cap. */
  exec: (file, args, options) => strandedCheck.exec(file, args, options),
  now: () => Date.now(),
  /** The byte budget strict mode spends re-reading launch-dirty files; the launch's own cap. */
  fingerprintBudget: () => launchBaseline.MAX_FINGERPRINT_TOTAL_BYTES
};

/** @type {Map<number, {sessionId: number, at: number, answer: object}>} */
const _cache = new Map();
/** @type {Map<number, Promise<object|null>>} */
const _running = new Map();

/**
 * How many background refreshes may run at once (#2948). `read()` is called
 * for every project on every project-list poll, and a fleet restart can leave
 * dozens of projects' latest session `killed`/`crashed` at the same time — a
 * refresh per project with no cap spawns one `git` subprocess (several, in
 * strict mode) per project simultaneously. This bounds that to a FIFO queue;
 * `refresh()`'s own per-project dedup (`_running` above) is unaffected, so a
 * second call for a project already in flight still joins it rather than
 * queueing a duplicate.
 */
const MAX_CONCURRENT_PROBES = 2;
let _activeProbes = 0;
/** @type {Array<() => void>} */
const _queue = [];

/** Start as many queued tasks as the concurrency cap allows. */
function _drainQueue() {
  while (_activeProbes < MAX_CONCURRENT_PROBES && _queue.length > 0) {
    const run = _queue.shift();
    run();
  }
}

/**
 * Run `task` under the concurrency cap, queuing it (FIFO) if every slot is
 * taken. The slot is freed, and the next queued task started, BEFORE this
 * function's own promise settles — so by the time a caller's `await` returns,
 * the queue's bookkeeping is already consistent for whatever runs next.
 * @param {() => Promise<object|null>} task
 * @returns {Promise<object|null>}
 */
function _enqueueProbe(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      _activeProbes += 1;
      task().then(
        (value) => { _activeProbes -= 1; _drainQueue(); resolve(value); },
        (err) => { _activeProbes -= 1; _drainQueue(); reject(err); }
      );
    };
    _queue.push(run);
    _drainQueue();
  });
}

/**
 * A failed read, carried to the top of the probe.
 */
class ReadFailed extends Error {}

/**
 * The session this module answers about, or null when it does not apply.
 * @param {object} project - Project with `id`
 * @returns {object|null} The latest session, when it ended killed or crashed
 *   and nothing is active
 */
function _endedSession(project) {
  if (store.sessions.getActive(project.id)) return null;
  const latest = store.sessions.getLatest(project.id);
  return latest && ENDED_WITHOUT_WRAP.has(latest.status) ? latest : null;
}

/**
 * Run one git read and return its stdout, or throw {@link ReadFailed}.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string>}
 */
async function _git(cwd, args) {
  const r = await _internal.exec('git', args, { cwd });
  if (r.exitCode === 0) return r.stdout;
  if (r.errorCode === 'ENOENT') throw new ReadFailed(await strandedCheck.spawnFailure(cwd, _internal.exec));
  throw new ReadFailed(describeFailure(r, `git ${args[0]}`));
}

/**
 * An `unknown` answer.
 * @param {string} reason
 * @returns {object}
 */
function _unknown(reason) {
  return { state: 'unknown', reason, newPaths: [], newPathCount: 0, unpushed: null, snapshotComplete: null };
}

/**
 * Compare the checkout with the session's launch baseline.
 * @param {object} project - Project with `path`
 * @param {object} session - The session whose launch baseline is compared (ended, or live for finalization)
 * @param {{exists?: boolean, unreadable?: string|null}|null} folder - What the
 *   scanner last said about the folder, when the caller has it
 * @param {object} [opts]
 * @param {boolean} [opts.strict] - Strict mode, for a decision that acts on the
 *   answer (governed finalization, #2027) rather than a display:
 *   - it refreshes every remote-tracking ref first (`git fetch --all --prune`),
 *     and a failed fetch answers `unknown`, because a stale ref can hold a
 *     commit the remote no longer has;
 *   - it requires a complete launch dirty set with identity fingerprints
 *     (`launch-baseline#fingerprint`), and a legacy baseline without them
 *     answers `unknown`;
 *   - a path dirty at launch whose fingerprint now differs (a byte, a symlink
 *     target, the executable bit, a removal or revert) is reported in
 *     `changedAtLaunchPaths` and makes the answer `left-work`. A rewrite that
 *     restores the exact fingerprint is not a change, whatever its file time;
 *   - a fingerprint that cannot be established, then or now, answers `unknown`;
 *   - paths TangleClaw provably owns (`wrap-steps/_tc-owned-paths#judge`:
 *     machine state, or a maintenance change to a file it writes) are not the
 *     session's work;
 *   - every linked worktree is compared with the launch record: one created
 *     since launch with uncommitted or untracked work, or one whose status
 *     changed since launch, is the session's work (`changedWorktrees`); a
 *     baseline without the record answers `unknown` when any worktree exists;
 *   - commits made since the session started on ANY local branch, local tag
 *     or worktree HEAD (a detached one included) that no remote has, and stash
 *     entries created since then, are the session's work
 *     (`unpushedOnBranches`, `stashes`), judged by commit time because the
 *     baseline records only HEAD.
 * @param {string[]} [opts.trunkRefs] - Strict mode: the trunk refs `wrap-scope`
 *   resolved. A commit found only past HEAD is not counted when the
 *   remote-tracking one among them already has the same change; it is named in
 *   `sameChangeInTrunk` instead (#4260). Without one, every commit counts.
 * @returns {Promise<object>} The answer, without `checkedAt`
 */
async function _probe(project, session, folder, opts = {}) {
  const baseline = store.sessions.getLaunchBaseline(session.id);
  if (!baseline) {
    return _unknown('no launch record to compare with: the session launched before TangleClaw kept one, or the project is not a git repository');
  }
  const cwd = project.path;
  if (!cwd) return _unknown('the project has no folder path');
  // A folder the scanner could not find or read is not spawned into: git would
  // only wait out its timeout there.
  if (folder && folder.unreadable) return _unknown(`the project folder could not be read: ${folder.unreadable}`);
  if (folder && folder.exists === false) return _unknown(`the project folder is missing (${cwd})`);
  try {
    const top = (await _git(cwd, ['rev-parse', '--show-toplevel'])).trim();
    if (baseline.toplevel && top !== baseline.toplevel) {
      return _unknown(`the project folder is now in a different repository (${top}) than at launch (${baseline.toplevel})`);
    }
    const strict = opts.strict === true;
    if (strict) {
      const dirty = baseline.dirty;
      if (!dirty || dirty.truncated) {
        return _unknown('the launch recorded no complete list of files already changed, so work since launch cannot be told apart from work before it');
      }
      if (dirty.paths.length > 0 && (!dirty.fingerprints || dirty.fingerprintVersion !== launchBaseline.FINGERPRINT_VERSION)) {
        return _unknown('the launch baseline predates identity fingerprints, so files already changed at launch cannot be shown untouched');
      }
      await _git(cwd, ['fetch', '--all', '--prune', '--quiet']);
    }
    const entries = ownership.parseStatus(await _git(cwd, ownership.statusArgs()));
    const paths = entries.map((e) => e.path);
    // An incomplete launch list can't say which paths are new, so every changed
    // path counts, and the answer says some may predate the session.
    const snapshotComplete = !!(baseline.dirty && !baseline.dirty.truncated);
    const atLaunch = new Set(snapshotComplete ? baseline.dirty.paths : []);
    // Strict mode judges TangleClaw's own writes the way the wrap does: machine
    // state and a provably-TangleClaw maintenance change (the engine config's
    // managed block, regenerated at launch after the baseline) are not the
    // session's work. Without this, every managed session whose generated block
    // changed would read as having left work.
    const tcOwnedPaths = strict ? new Set(tcOwned.judge(top, entries).keys()) : new Set();
    const newPaths = paths.filter((p) => !atLaunch.has(p) && !tcOwnedPaths.has(p)).sort();
    let changedAtLaunchPaths = [];
    if (strict) {
      const verdict = await _launchIdentity(top, baseline.dirty, tcOwnedPaths);
      if (verdict.unverifiable.length > 0) {
        return _unknown(`files already changed at launch cannot be shown untouched: ${verdict.unverifiable.slice(0, MAX_PATHS).join(', ')}`);
      }
      changedAtLaunchPaths = verdict.changed;
    }

    let unpushed = null;
    let reason = null;
    try {
      const out = await _git(cwd, ['rev-list', '--count', `${baseline.sha}..HEAD`, '--not', '--remotes']);
      const n = Number.parseInt(out.trim(), 10);
      if (Number.isNaN(n)) throw new ReadFailed(`git rev-list printed no count: ${JSON.stringify(out.slice(0, 40))}`);
      unpushed = n;
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      // The changed paths are still a real answer; only the commit count is unknown.
      reason = `commits since launch could not be counted: ${err.message}`;
    }

    // Strict mode also looks past HEAD: a commit made since launch on another
    // local branch, or work stashed since launch, is the session's own work
    // even though HEAD does not show it. Judged by commit time against the
    // session's start, because the baseline records only HEAD.
    let elsewhere = null;
    let changedWorktrees = [];
    let staleWorktrees = [];
    let siblingWorktrees = [];
    if (strict) {
      const since = _startedAtSec(session);
      if (since === null) return _unknown('the session has no readable start time to compare other branches and stashes against');
      // A session can work in a linked worktree while its engine's own
      // directory, and so its pane, stays in the registered checkout. So every
      // linked worktree is read, not only the one the pane shows.
      const listing = await _git(top, ['worktree', 'list', '--porcelain']);
      elsewhere = await _workElsewhere(cwd, since, _worktreeHeads(listing), opts.trunkRefs);
      const wt = await _worktreeChanges(top, listing, baseline.dirty.worktrees, { excludeProjectId: project.id });
      if (wt.unverifiable) return _unknown(wt.unverifiable);
      changedWorktrees = wt.changed;
      staleWorktrees = wt.stale;
      siblingWorktrees = wt.siblingWorktrees;
    }

    let state;
    if (newPaths.length > 0 || unpushed > 0 || changedAtLaunchPaths.length > 0
        || changedWorktrees.length > 0
        || (elsewhere && (elsewhere.unpushedOnBranches > 0 || elsewhere.stashes > 0))) state = 'left-work';
    else if (unpushed === null) state = 'unknown';
    else state = 'clean';
    return {
      state,
      reason,
      newPaths: newPaths.slice(0, MAX_PATHS),
      newPathCount: newPaths.length,
      unpushed,
      snapshotComplete,
      ...(strict ? {
        changedAtLaunchPaths: changedAtLaunchPaths.slice(0, MAX_PATHS),
        changedAtLaunchCount: changedAtLaunchPaths.length,
        changedWorktrees,
        staleWorktrees,
        siblingWorktrees,
        unpushedOnBranches: elsewhere.unpushedOnBranches,
        commitsOnBranches: elsewhere.commitsOnBranches,
        sameChangeInTrunk: elsewhere.sameChangeInTrunk,
        trunkCompareProblem: elsewhere.trunkCompareProblem,
        stashes: elsewhere.stashes
      } : {})
    };
  } catch (err) {
    if (err instanceof ReadFailed) return _unknown(err.message);
    throw err;
  }
}

/**
 * A session row's start as epoch seconds. SQLite's `datetime('now')` is UTC
 * with no zone marker.
 * @param {object} session - Session with `startedAt`
 * @returns {number|null}
 */
function _startedAtSec(session) {
  const raw = session && session.startedAt;
  if (typeof raw !== 'string' || !raw) return null;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/**
 * The HEAD commit of every work tree in a `git worktree list --porcelain`
 * listing. A detached HEAD is on no branch, so `--branches` alone misses the
 * commits made on it; `git worktree add --detach <dir> origin/main` is the
 * ordinary way to start clean from a fetched main.
 * @param {string} porcelain - `git worktree list --porcelain` output
 * @returns {string[]} Commit ids, deduplicated
 */
function _worktreeHeads(porcelain) {
  const heads = new Set();
  for (const line of String(porcelain || '').split('\n')) {
    const m = /^HEAD ([0-9a-f]{40,64})$/.exec(line.trim());
    if (m) heads.add(m[1]);
  }
  return [...heads];
}

/**
 * Name a root `git log --source` printed: a branch, a tag, or, for a bare
 * commit id, a worktree's detached HEAD.
 * @param {string} source - A full ref name or a commit id
 * @returns {string}
 */
function _describeSource(source) {
  if (source.startsWith('refs/heads/')) return `branch ${source.slice('refs/heads/'.length)}`;
  if (source.startsWith('refs/tags/')) return `tag ${source.slice('refs/tags/'.length)}`;
  return 'a worktree HEAD';
}

/**
 * Which of these commits the trunk already has as the same change (#4260): the
 * copy a rebase leaves behind on a kept branch, once the rebased commit landed.
 * `git cherry` compares the patches. It is asked about the remote-tracking
 * trunk only, named in full, so a local branch can never stand in for it.
 *
 * Fails closed: with no remote trunk ref, or from the first git failure or
 * timeout on, nothing more is passed over and the reason is returned. A merge
 * commit has no patch `git cherry` compares, so it is never in the answer, and
 * neither is a commit HEAD itself reaches.
 * @param {string} cwd - The checkout
 * @param {Array<{commit: string, source: string}>} commits
 * @param {string[]} trunkRefs - From `wrap-scope`, in its order of preference
 * @returns {Promise<{same: Set<string>, problem: string|null}>}
 */
async function _sameChangeInTrunk(cwd, commits, trunkRefs) {
  const same = new Set();
  if (commits.length === 0) return { same, problem: null };
  const trunk = trunkRefs.find((ref) => ref.startsWith('origin/'));
  if (!trunk) return { same, problem: 'there is no remote trunk ref to compare with' };
  const onHead = new Set((await _git(cwd, ['rev-list', 'HEAD', '--not', '--remotes'])).split('\n'));
  for (const source of new Set(commits.map((c) => c.source))) {
    const r = await _internal.exec('git', ['cherry', `refs/remotes/${trunk}`, source], { cwd });
    if (r.exitCode !== 0) return { same, problem: describeFailure(r, 'git cherry') };
    for (const line of r.stdout.split('\n')) {
      const m = /^- ([0-9a-f]{40,64})$/.exec(line);
      if (m && !onHead.has(m[1])) same.add(m[1]);
    }
  }
  return { same, problem: null };
}

/**
 * Work a session may have left outside HEAD: commits made at or after
 * `sinceSec` reachable from any local branch, local tag or worktree HEAD that
 * no remote-tracking ref has, and stash entries created at or after it. A tag
 * keeps a commit alive after its branch is deleted, so it is a root like a
 * branch; `git log` lists a commit once however many roots reach it. Only
 * these roots are read, not `--all`: a commit reachable from nothing but the
 * reflog is not counted. A commit whose change the trunk already has is named
 * in `sameChangeInTrunk` instead of counted. Throws {@link ReadFailed} when git
 * cannot list the commits.
 * @param {string} cwd - The checkout
 * @param {number} sinceSec - Session start, epoch seconds
 * @param {string[]} [heads] - Every worktree's HEAD commit, detached ones included
 * @param {string[]} [trunkRefs] - The trunk refs `wrap-scope` resolved
 * @returns {Promise<{unpushedOnBranches: number, commitsOnBranches: Array<{where: string, commit: string}>,
 *   sameChangeInTrunk: Array<{where: string, commit: string, reason: string}>, trunkCompareProblem: string|null, stashes: number}>}
 */
async function _workElsewhere(cwd, sinceSec, heads = [], trunkRefs = []) {
  // `--glob` rather than `--branches --tags`: `%S` then prints the full ref
  // name, which a branch and a tag of the same name cannot share.
  const out = await _git(cwd, ['log', '--no-show-signature', '--format=%H%x09%S', '--glob=refs/heads', '--glob=refs/tags', ...heads,
    '--not', '--remotes', `--since-as-filter=@${sinceSec}`]);
  const commits = out.split('\n').filter(Boolean).map((line) => {
    const m = /^([0-9a-f]{40,64})\t(.+)$/.exec(line);
    if (!m) throw new ReadFailed(`git log printed a line that names no commit: ${JSON.stringify(line.slice(0, 40))}`);
    return { commit: m[1], source: m[2] };
  });
  const { same, problem } = await _sameChangeInTrunk(cwd, commits, trunkRefs);
  const named = (c) => ({ where: _describeSource(c.source), commit: c.commit });
  const counted = commits.filter((c) => !same.has(c.commit));
  const passedOver = commits.filter((c) => same.has(c.commit));
  // No stash ref is no stash: `rev-parse --verify --quiet` exits 1 and prints nothing.
  const probe = await _internal.exec('git', ['rev-parse', '--verify', '--quiet', 'refs/stash'], { cwd });
  let stashes = 0;
  if (probe.exitCode === 0) {
    const times = await _git(cwd, ['log', '-g', '--format=%ct', 'refs/stash']);
    stashes = times.split('\n').filter((t) => t.trim() && Number(t) >= sinceSec).length;
  } else if (probe.exitCode !== 1) {
    throw new ReadFailed(describeFailure(probe, 'git rev-parse refs/stash'));
  }
  return {
    unpushedOnBranches: counted.length,
    commitsOnBranches: counted.slice(0, MAX_COMMITS).map(named),
    sameChangeInTrunk: passedOver.map((c) => ({ ...named(c), reason: 'same change already in the trunk' })),
    trunkCompareProblem: problem,
    stashes
  };
}

/**
 * Every OTHER registered project's real checkout path (#3611): several
 * TangleClaw-managed projects can be linked worktrees of one shared clone
 * (a fleet pattern, e.g. one role per lane), and `git worktree list` cannot
 * tell those sibling checkouts apart from a worktree this session actually
 * created or changed. Never throws: a registry read failure or an
 * unreadable sibling path just means fewer exclusions, not a crash.
 * @param {number|null} excludeProjectId - This probe's own project id
 * @returns {Set<string>} Real (symlink-resolved) paths of other projects
 */
function _siblingProjectPaths(excludeProjectId) {
  const out = new Set();
  let projects;
  try {
    projects = store.projects.list();
  } catch {
    return out;
  }
  for (const p of projects || []) {
    if (!p || p.id === excludeProjectId || !p.path) continue;
    try {
      out.add(fs.realpathSync(p.path));
    } catch {
      // Gone or unreadable: cannot be a sibling worktree match either way.
    }
  }
  return out;
}

/**
 * The linked worktrees whose state differs from launch, attributable to THIS
 * session (#3611): one created since launch that holds uncommitted or
 * untracked work, or one that existed at launch whose status digest has
 * changed. A clean worktree created since launch is not work (its commits
 * are counted with the other branches and worktree HEADs). A worktree
 * removed since launch took its uncommitted files with it, and there is
 * nothing left to judge.
 *
 * Two kinds of linked worktree are never attributed to this session,
 * whatever their own state: one belonging to ANOTHER registered TangleClaw
 * project (a sibling lane sharing this clone — its own changes are not this
 * session's work, and its content is never even read), and one whose
 * directory no longer exists, which is a stale administrative record
 * (`git worktree prune` territory), not unknown target-owned work. Both are
 * reported separately so a refusal can name the ownership relationship
 * rather than only listing every changed path.
 * @param {string} toplevel - The main work tree
 * @param {string} listing - `git worktree list --porcelain` output, read from `toplevel`
 * @param {{entries: Object<string, string|null>}|undefined} atLaunch - The launch record
 * @param {{excludeProjectId?: (number|null)}} [opts]
 * @returns {Promise<{changed: string[], stale: string[], siblingWorktrees: string[], unverifiable: (string|null)}>}
 */
async function _worktreeChanges(toplevel, listing, atLaunch, opts = {}) {
  const linked = launchBaseline.parseLinkedWorktrees(listing, toplevel);
  if (linked.length === 0) return { changed: [], stale: [], siblingWorktrees: [], unverifiable: null };
  if (!atLaunch || !atLaunch.entries) {
    return {
      changed: [], stale: [], siblingWorktrees: [],
      unverifiable: 'the launch baseline predates the worktree record, so linked worktrees cannot be told apart from ones the operator already had'
    };
  }
  const siblingPaths = _siblingProjectPaths(opts.excludeProjectId ?? null);
  const changed = [];
  const stale = [];
  const siblingWorktrees = [];
  for (const wt of linked) {
    // `fs.existsSync` swallows every error (permission denied, a broken
    // symlink loop, an unmounted path) into a bare `false`, indistinguishable
    // from "this directory is genuinely gone" — which would misclassify an
    // attributable worktree this probe simply could not reach as a stale
    // administrative record, and silently answer `clean` instead of failing
    // closed (PRR-B, PR #3632). Only a confirmed ENOENT is stale; anything
    // else this probe cannot tell apart from the session's own work.
    //
    // `lstatSync`, not `statSync`: `stat` FOLLOWS a symlink, so a worktree
    // path that is a DANGLING symlink (its target gone, the symlink itself
    // still present) reads as ENOENT too — the exact same misclassification
    // this fix exists to prevent, just one level removed (PRR-B). `lstat`
    // reports the path's own entry without following it, and a symlink
    // (dangling or not) is never a directory, so it falls into the same
    // fail-closed branch as any other non-directory entry below.
    let st;
    try {
      st = fs.lstatSync(wt);
    } catch (err) {
      if (err && err.code === 'ENOENT') { stale.push(wt); continue; }
      return {
        changed: [], stale: [], siblingWorktrees: [],
        unverifiable: `the linked worktree ${wt} could not be read: ${(err && err.message) || err}`
      };
    }
    if (!st.isDirectory()) {
      return {
        changed: [], stale: [], siblingWorktrees: [],
        unverifiable: `the linked worktree ${wt} is not a directory (a symlink or other non-directory entry), so it cannot be safely classified`
      };
    }
    let real;
    try { real = fs.realpathSync(wt); } catch { real = wt; }
    if (siblingPaths.has(real)) { siblingWorktrees.push(wt); continue; }
    let status;
    try {
      status = await _git(wt, ownership.statusArgs());
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      return {
        changed: [], stale: [], siblingWorktrees: [],
        unverifiable: `the linked worktree ${wt} could not be read: ${err.message}`
      };
    }
    const known = Object.prototype.hasOwnProperty.call(atLaunch.entries, wt);
    if (!known) {
      // A newly created worktree is only "changed" if something NOT
      // TC-owned is dirty in it — raw `status.length > 0` counted a
      // worktree whose only dirty content was TangleClaw's own generated
      // state (continuity, etc.) as the session's work (PRR-A, PR #3632),
      // the exact thing the KNOWN-worktree branch below already filters via
      // `launchBaseline.worktreeDigest*`.
      const entries = ownership.parseStatus(status);
      const owned = tcOwned.judge(wt, entries);
      if (entries.some((e) => !owned.has(e.path))) changed.push(wt);
    } else if (atLaunch.entries[wt] === null) {
      return {
        changed: [], stale: [], siblingWorktrees: [],
        unverifiable: `the linked worktree ${wt} could not be read at launch`
      };
    } else {
      const now = await launchBaseline.worktreeDigestAsync(wt, status);
      if (now === null) {
        return {
          changed: [], stale: [], siblingWorktrees: [],
          unverifiable: `a file in the linked worktree ${wt} could not be read`
        };
      }
      if (now !== atLaunch.entries[wt]) changed.push(wt);
    }
  }
  return { changed: changed.sort(), stale: stale.sort(), siblingWorktrees: siblingWorktrees.sort(), unverifiable: null };
}

/**
 * Compare each path dirty at launch with its launch fingerprint. Reads without
 * blocking the event loop, and within the same total byte budget the launch
 * fingerprinted under: a path past it cannot be shown untouched.
 * @param {string} toplevel - Repository root the paths are relative to
 * @param {{paths: string[], fingerprints: Object<string, string|null>}} dirty - The launch dirty set
 * @param {Set<string>} tcOwnedPaths - Paths TangleClaw owns, which are not compared
 * @returns {Promise<{changed: string[], unverifiable: string[]}>} Both sorted
 */
async function _launchIdentity(toplevel, dirty, tcOwnedPaths) {
  const changed = [];
  const unverifiable = [];
  let budget = _internal.fingerprintBudget();
  for (const rel of dirty.paths) {
    if (tcOwnedPaths.has(rel)) continue;
    const then = dirty.fingerprints[rel];
    if (typeof then !== 'string' || budget <= 0) { unverifiable.push(rel); continue; }
    const { fingerprint: now, bytes } = await launchBaseline.fingerprintAsync(toplevel, rel, Math.min(budget, launchBaseline.MAX_FINGERPRINT_FILE_BYTES));
    budget -= bytes;
    if (now === null) unverifiable.push(rel);
    else if (now !== then) changed.push(rel);
  }
  return { changed: changed.sort(), unverifiable: unverifiable.sort() };
}

/**
 * Read the checkout now and cache the answer. Joins a read already running for
 * the project. Never rejects.
 * @param {object} project - Project with `id`, `name` and `path`
 * @param {{exists?: boolean, unreadable?: string|null}} [folder] - The scanner's
 *   latest facts about the folder, when the caller has them
 * @returns {Promise<object|null>} The full answer, or null when it does not apply
 */
function refresh(project, folder) {
  const running = _running.get(project.id);
  if (running) return running;
  const p = _enqueueProbe(() => _refresh(project, folder || null)).finally(() => _running.delete(project.id));
  _running.set(project.id, p);
  return p;
}

/**
 * One refresh, start to cache.
 * @param {object} project
 * @param {object|null} folder - Scanner facts, or null
 * @returns {Promise<object|null>}
 */
async function _refresh(project, folder) {
  let session;
  let answer;
  try {
    session = _endedSession(project);
    if (!session) {
      _cache.delete(project.id);
      return null;
    }
    answer = await _probe(project, session, folder);
  } catch (err) { // prawduct:allow prawduct/broad-except -- a background read must never reject; whatever failed is kept as the answer's reason
    const message = err && err.message ? err.message : String(err);
    log.warn('Could not read what the last session left behind', { project: project.name, error: message });
    if (!session) return null;
    answer = _unknown(`internal error: ${message}`);
  }
  const at = _internal.now();
  const full = { ...answer, checkedAt: new Date(at).toISOString() };
  _cache.set(project.id, { sessionId: session.id, at, answer: full });
  if (full.state === 'left-work') {
    log.info('Last session left work behind', {
      project: project.name, sessionId: session.id, status: session.status,
      newPaths: full.newPathCount, unpushed: full.unpushed
    });
  }
  return _withSession(session, full);
}

/**
 * An answer with the session it is about.
 * @param {object} session
 * @param {object} answer
 * @returns {object}
 */
function _withSession(session, answer) {
  return {
    scope: 'session', sessionId: session.id, status: session.status, endedAt: strandedWraps.isoFromSqlite(session.endedAt),
    // What the session was stuck behind when it ended (#2128): an engine startup
    // dialog nobody answered. Null when it ended for any other reason.
    launchBlocker: session.launchBlocker || null,
    ...answer
  };
}


/**
 * What the project list shows. Never spawns: returns the cached answer and
 * starts a refresh when there is none for this session or it is stale.
 * Throws when the store cannot be read.
 * @param {object} project - Project with `id`, `name` and `path`
 * @param {{exists?: boolean, unreadable?: string|null}} [folder] - The scanner's
 *   latest facts about the folder, passed to a refresh this read starts
 * @returns {{scope: 'session', sessionId: number, status: 'killed'|'crashed', endedAt: string|null,
 *   launchBlocker: ({code: string, label: string, meaning: string}|null),
 *   state: 'left-work'|'clean'|'unknown'|'checking', checkedAt: string|null, reason: string|null,
 *   newPaths: string[], newPathCount: number, unpushed: number|null, snapshotComplete: boolean|null}|null}
 *   Null when there is an active session, or the latest one did not end killed or crashed.
 */
function read(project, folder) {
  if (!project || project.id == null) return null;
  const session = _endedSession(project);
  if (!session) {
    _cache.delete(project.id);
    return null;
  }
  const cached = _cache.get(project.id);
  if (!cached || cached.sessionId !== session.id) {
    refresh(project, folder);
    return _withSession(session, {
      state: 'checking', checkedAt: null, reason: null,
      newPaths: [], newPathCount: 0, unpushed: null, snapshotComplete: null
    });
  }
  if (_internal.now() - cached.at >= REFRESH_AFTER_MS) refresh(project, folder);
  return _withSession(session, cached.answer);
}

/**
 * Forget every cached answer. For tests.
 */
function _reset() {
  _cache.clear();
  _running.clear();
  _queue.length = 0;
  _activeProbes = 0;
}

module.exports = {
  read,
  refresh,
  // The comparison itself, for a caller that must decide on a live session's
  // checkout now rather than read a cached answer about an ended one: governed
  // finalization (#2027) refuses a session with work of its own to wrap. It
  // bypasses the concurrency queue entirely — it never goes through
  // `refresh()` — because a decision that is about to act on the answer needs
  // it now, not whenever a FIFO slot frees up.
  probe: _probe,
  REFRESH_AFTER_MS,
  MAX_PATHS,
  MAX_CONCURRENT_PROBES,
  _internal,
  _reset
};
