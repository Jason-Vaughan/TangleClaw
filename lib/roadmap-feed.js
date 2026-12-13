'use strict';

/**
 * The unified, GitHub-direct roadmap projection (#3665): one `roadmap.json`-
 * shaped document, built straight from live GitHub Milestones/Issues/PRs
 * (`gh`'s own GraphQL-backed `--json` fields — `closingIssuesReferences` on a
 * PR, `closedByPullRequestsReferences`/`stateReason` on an issue — never a
 * manual `roadmap2-data.json` milestone-title mapping), meant to power BOTH
 * the in-app Roadmap/Sprint & Cars tabs (`public/sprint-wave-ui.js`, which
 * renders this feed inline rather than through a separate dynamically-
 * loaded script — see its own module doc for why) and, eventually, a
 * dynamic public board —
 * replacing the 15-minute local LaunchAgent scrape/rebuild pipeline
 * (`TangleClaw-Shared/roadmap-board/{reconcile-milestones.py,
 * build-roadmap2.py,publish-public-roadmap.sh}`, a separate project this
 * module neither reads nor writes).
 *
 * Per-issue state (#3631's "7 live status pills") is a SIMPLIFIED
 * approximation of that same pipeline's `build-roadmap2.py#state_of()`: it
 * mirrors that function's seven-state vocabulary (`STATE_TEXT`) and its
 * live-PR-signal precedence (blocked > in-review > deployed > in-progress >
 * open) exactly for the portion derivable from live GitHub facts alone, but
 * it has no access to that pipeline's own manually-curated `progress_audits`
 * overlay (a human-reviewed finding per issue, used there to resolve cases
 * live PR state alone can't settle) — an issue this module cannot classify
 * with the same precision that overlay gives never silently guesses a
 * stronger state than the live facts support; it reads `in-progress` or
 * `open`, never `deployed`/`blocked`/`in-review` without a live signal
 * backing it.
 *
 * `fetchRoadmapFeed` always does real work (an unauthenticated-rate-limit
 * fallback is `getRoadmapFeed`'s job, via a disk cache, not this function's);
 * every GitHub read goes through an injected `deps` function so this module
 * never has an opinion about the real `gh` binary's location or a live
 * network's own latency, and a test never shells out.
 *
 * @module lib/roadmap-feed
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const stagedWrite = require('./staged-write');

/** Schema tag of the roadmap feed document. */
const SCHEMA = 'tc.roadmap-feed/v1';

/** File name of the cache, under `<base>/roadmap-feed/`. */
const CACHE_DIR = 'roadmap-feed';
const CACHE_FILE = 'v1.json';
const STAGING_PREFIX = '.v1.json.';

/** A few hundred issues across a dozen releases is still well under this. */
const MAX_BYTES = 4 * 1024 * 1024;

/** How many open+closed issues/PRs one fetch considers — a rollup, not a full archive. */
const FETCH_LIMIT = 300;

/** A milestone titled e.g. "v6.8.14: ..." or "6.8.14 ..." — the bare semver prefix is the release's own version key. */
const VERSION_RE = /^v?(\d+\.\d+\.\d+)/;

/**
 * The 7 pill states, in the same order and wording as `build-roadmap2.py`'s
 * own `STATE_TEXT` (closed/dropped/blocked/in-review/deployed/in-progress/
 * open), for a legend `public/v6-roadmap-view.js` renders once per board.
 */
const LEGEND = Object.freeze([
  { key: 'closed', label: 'Completed' },
  { key: 'dropped', label: 'Not planned' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'in-review', label: 'In review' },
  { key: 'deployed', label: 'Deployed, awaiting a check' },
  { key: 'in-progress', label: 'In progress' },
  { key: 'open', label: 'Not started' }
]);

/** `{closed: 'Completed', ...}` — the same mapping as {@link LEGEND}, keyed for a single lookup. */
const STATE_LABELS = Object.freeze(Object.fromEntries(LEGEND.map((e) => [e.key, e.label])));

/** What reading the cache found. Only `ok` and `stale` carry a document. */
const STATUS = Object.freeze({
  OK: 'ok',
  STALE: 'stale',
  MISSING: 'missing',
  UNREADABLE: 'unreadable',
  INVALID: 'invalid'
});

class RoadmapFeedError extends Error {}

/**
 * The bare `X.Y.Z` a milestone title leads with, or `null` for a milestone
 * (e.g. an ops/hardware one) that names no release version at all.
 * @param {string} title
 * @returns {string|null}
 */
function extractVersion(title) {
  const m = VERSION_RE.exec(String(title || '').trim());
  return m ? m[1] : null;
}

/**
 * Live GitHub state → one of the 7 pill keys, for one already-closed issue.
 * @param {{stateReason?: string}} issue
 * @returns {'closed'|'dropped'}
 */
function _closedIssueState(issue) {
  return issue && issue.stateReason === 'NOT_PLANNED' ? 'dropped' : 'closed';
}

/**
 * Live GitHub state → one of the 7 pill keys, for one still-open issue, from
 * the PRs that name it in their own `closingIssuesReferences` (never the
 * reverse: an issue's own `closedByPullRequestsReferences` is only ever
 * populated once GitHub has ALREADY closed it, so it tells this branch
 * nothing an open issue needs).
 * @param {Array<{state: string, isDraft?: boolean, reviewDecision?: string}>} linkedPrs
 * @param {boolean} milestoneClosed - Whether the issue's own milestone (the
 *   release it targets) is itself closed — i.e. already shipped.
 * @returns {'blocked'|'in-review'|'deployed'|'in-progress'|'open'}
 */
function _openIssueState(linkedPrs, milestoneClosed) {
  const prs = Array.isArray(linkedPrs) ? linkedPrs : [];
  const open = prs.filter((p) => p && p.state === 'OPEN');
  const merged = prs.filter((p) => p && p.state === 'MERGED');
  if (open.some((p) => p.reviewDecision === 'CHANGES_REQUESTED')) return 'blocked';
  if (open.some((p) => !p.isDraft)) return 'in-review';
  if (merged.length) return milestoneClosed ? 'deployed' : 'in-progress';
  if (open.length) return 'in-progress';
  return 'open';
}

/**
 * One issue's pill state (#3631), from its own live fields plus the PRs that
 * name it as closing.
 * @param {{state: string, stateReason?: string}} issue
 * @param {Array<object>} linkedPrs
 * @param {boolean} milestoneClosed
 * @returns {string} One of {@link LEGEND}'s `key`s.
 */
function classifyIssueState(issue, linkedPrs, milestoneClosed) {
  if (issue && issue.state === 'CLOSED') return _closedIssueState(issue);
  return _openIssueState(linkedPrs, milestoneClosed);
}

/**
 * Run a `gh` subcommand and parse its JSON stdout -- asynchronously (#3732
 * PRR-B Round 1 BLOCKING 2). The earlier `execFileSync`-based version
 * blocked the whole Node event loop for the call's entire duration, which
 * meant {@link getRoadmapFeed}'s own timeout race could never actually fire
 * while a `gh` call was still running: a reproduction with `timeoutMs: 20`
 * and a 120ms blocking dependency returned success at 120ms, never falling
 * back to the cache at 20ms as the contract promised. `execFile` does not
 * block the event loop, and an aborted `signal` both rejects this promise
 * AND kills the still-running child process, so a deadline that fires while
 * `gh` is mid-call stops real work instead of merely giving up waiting on it.
 * @param {string[]} args
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<*>}
 */
function _ghJsonAsync(args, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    execFile('gh', args, {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: o.timeoutMs || 20000,
      signal: o.signal
    }, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

/**
 * The real, `gh`-backed fetchers {@link fetchRoadmapFeed} calls through
 * `deps` — overridden wholesale by every test, so nothing here ever runs in
 * a test process. `gh` resolves the repo from the current working
 * directory's own git remote; this module never names one itself, the same
 * way every other `gh ...` call already used across this fleet does.
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts] - Threaded
 *   through to every one of the three `gh` calls, so {@link getRoadmapFeed}'s
 *   single deadline can actually abort whichever of them is still running.
 * @returns {{listMilestones: Function, listIssues: Function, listPulls: Function}}
 */
function defaultDeps(opts) {
  return {
    listMilestones: () => _ghJsonAsync(['api', '/repos/{owner}/{repo}/milestones', '-X', 'GET', '-F', 'state=all', '-F', 'per_page=100', '--paginate'], opts),
    listIssues: () => _ghJsonAsync(['issue', 'list', '--state', 'all', '--limit', String(FETCH_LIMIT), '--json',
      'number,title,state,stateReason,milestone,url,updatedAt'], opts),
    listPulls: () => _ghJsonAsync(['pr', 'list', '--state', 'all', '--limit', String(FETCH_LIMIT), '--json',
      'number,title,state,isDraft,mergedAt,reviewDecision,closingIssuesReferences,url'], opts)
  };
}

/**
 * Build the unified roadmap feed document from already-fetched GitHub data
 * (#3665's "one lightweight roadmap.json projection"). Pure over its inputs:
 * no network, no clock reads but the one `generatedAt` stamp.
 * @param {Array<{number: number, title: string, state: string, open_issues?: number, closed_issues?: number, due_on?: (string|null), html_url?: string}>} milestones
 * @param {Array<{number: number, title: string, state: string, stateReason?: string, milestone?: ({number:number}|null), url?: string}>} issues
 * @param {Array<{number: number, closingIssuesReferences?: Array<{number: number}>, state: string, isDraft?: boolean, reviewDecision?: string}>} pulls
 * @param {number} [generatedAt] - Epoch ms; defaults to `Date.now()`.
 * @returns {object} The `tc.roadmap-feed/v1` document.
 */
function assembleRoadmapFeed(milestones, issues, pulls, generatedAt) {
  const msList = Array.isArray(milestones) ? milestones : [];
  const issueList = Array.isArray(issues) ? issues : [];
  const pullList = Array.isArray(pulls) ? pulls : [];

  const milestoneByNumber = new Map(msList.map((m) => [m.number, m]));

  // Every PR that names at least one closing issue feeds that issue's own
  // linked-PR list — an issue can be named by more than one PR (a revert, a
  // follow-up), and a PR can close more than one issue.
  const prsByIssue = new Map();
  for (const pr of pullList) {
    const refs = Array.isArray(pr.closingIssuesReferences) ? pr.closingIssuesReferences : [];
    for (const ref of refs) {
      const n = ref && ref.number;
      if (n == null) continue;
      if (!prsByIssue.has(n)) prsByIssue.set(n, []);
      prsByIssue.get(n).push(pr);
    }
  }

  const releasesByVersion = new Map();
  for (const issue of issueList) {
    const msNumber = issue.milestone && issue.milestone.number;
    const ms = msNumber != null ? milestoneByNumber.get(msNumber) : null;
    const version = ms ? extractVersion(ms.title) : null;
    if (!version) continue; // Not milestoned to a version at all (an ops/backlog milestone, or none) -- not a release row.
    const milestoneClosed = ms.state === 'closed';
    const state = classifyIssueState(issue, prsByIssue.get(issue.number), milestoneClosed);
    if (!releasesByVersion.has(version)) {
      releasesByVersion.set(version, {
        version: `v${version}`,
        title: ms.title,
        milestoneNumber: ms.number,
        state: ms.state,
        dueOn: ms.due_on || null,
        url: ms.html_url || null,
        issues: []
      });
    }
    releasesByVersion.get(version).issues.push({
      number: issue.number,
      title: issue.title,
      url: issue.url,
      state,
      label: STATE_LABELS[state]
    });
  }

  const releases = Array.from(releasesByVersion.values()).sort((a, b) => _compareVersions(a.version, b.version));
  for (const r of releases) {
    const counts = Object.fromEntries(LEGEND.map((e) => [e.key, 0]));
    for (const i of r.issues) counts[i.state] = (counts[i.state] || 0) + 1;
    r.pillCounts = counts;
  }

  return {
    schema: SCHEMA,
    generatedAt: generatedAt == null ? Date.now() : generatedAt,
    legend: LEGEND.map((e) => ({ ...e })),
    // #3732 PRR-B Round 1 WARNING 2: when a fetch returned exactly
    // FETCH_LIMIT rows, there may be MORE this fetch never asked for (`gh
    // ... --limit` returns at most that many, oldest-updated ones cut off
    // first) -- an explicit, checkable signal rather than a roadmap that
    // silently drops older issues/PRs with no sign anything was cut off.
    truncated: { issues: issueList.length >= FETCH_LIMIT, pulls: pullList.length >= FETCH_LIMIT },
    releases
  };
}

/**
 * Compare two `vX.Y.Z` strings numerically (`v6.8.9` before `v6.8.10`).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function _compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Fetch live GitHub data and assemble the feed (#3665) — the no-cache path;
 * {@link getRoadmapFeed} is what a route actually calls.
 * @param {{listMilestones: Function, listIssues: Function, listPulls: Function}} [deps]
 * @returns {Promise<object>} The `tc.roadmap-feed/v1` document.
 */
async function fetchRoadmapFeed(deps) {
  const d = deps || defaultDeps();
  const [milestones, issues, pulls] = await Promise.all([
    Promise.resolve().then(() => d.listMilestones()),
    Promise.resolve().then(() => d.listIssues()),
    Promise.resolve().then(() => d.listPulls())
  ]);
  return assembleRoadmapFeed(milestones, issues, pulls);
}

/**
 * The cache file's path under a store's base directory — same convention as
 * `lib/scorecard-cache.js#cachePath`.
 * @param {string} baseDir
 * @returns {string}
 */
function cachePath(baseDir) {
  return path.join(baseDir, CACHE_DIR, CACHE_FILE);
}

/**
 * Read the cached feed, never throwing: a missing, unreadable or malformed
 * cache is a status this module's own caller decides what to do with, not an
 * exception — the same contract as `lib/scorecard-cache.js#readScorecardCache`.
 * @param {string} file
 * @returns {{status: string, doc?: object}}
 */
function readRoadmapFeedCache(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { status: err && err.code === 'ENOENT' ? STATUS.MISSING : STATUS.UNREADABLE };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { status: STATUS.INVALID };
  }
  if (!doc || typeof doc !== 'object' || doc.schema !== SCHEMA || !Array.isArray(doc.releases)) {
    return { status: STATUS.INVALID };
  }
  return { status: STATUS.OK, doc };
}

/**
 * Replace the cache with a new document, atomically.
 * @param {string} file
 * @param {object} doc
 * @returns {void}
 */
function writeRoadmapFeedCache(file, doc) {
  const body = JSON.stringify(doc, null, 2) + '\n';
  if (Buffer.byteLength(body) > MAX_BYTES) throw new RoadmapFeedError(`roadmap feed is larger than ${MAX_BYTES} bytes`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  stagedWrite.writeAtomic(file, body, STAGING_PREFIX);
}

/**
 * The feed a route actually serves (#3665's "cached roadmap.json fallback
 * for unauthenticated rate-limit safety"): a fresh live fetch when one
 * succeeds within budget, refreshing the cache for next time; the last-good
 * cached document, marked `stale`, when the live fetch fails or times out;
 * a clear `unavailable` answer only when neither exists.
 * @param {{cacheFile: string, deps?: object, timeoutMs?: number}} opts
 * @returns {Promise<{ok: boolean, stale: boolean, doc?: object, error?: string}>}
 */
async function getRoadmapFeed(opts) {
  const o = opts || {};
  const timeoutMs = o.timeoutMs || 15000;
  // #3732 PRR-B Round 1 BLOCKING 2: this controller is what actually makes
  // the deadline bounded, not just the timer below -- without it, a timer
  // firing while a `gh` call is still in flight would reject THIS promise
  // but leave the real subprocess running to completion on its own, unbounded
  // by `timeoutMs` at all (only by each call's own, longer, `timeout` option).
  const controller = new AbortController();
  let timer = null;
  const withTimeout = (p) => new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RoadmapFeedError('roadmap feed fetch timed out'));
    }, timeoutMs);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
  try {
    const deps = o.deps || defaultDeps({ signal: controller.signal, timeoutMs });
    const doc = await withTimeout(fetchRoadmapFeed(deps));
    if (o.cacheFile) {
      try { writeRoadmapFeedCache(o.cacheFile, doc); } catch { /* a cache write failure never blocks serving the fresh document just fetched */ }
    }
    return { ok: true, stale: false, doc };
  } catch (err) {
    if (!o.cacheFile) return { ok: false, stale: false, error: err && err.message ? err.message : String(err) };
    const cached = readRoadmapFeedCache(o.cacheFile);
    if (cached.status === STATUS.OK) return { ok: true, stale: true, doc: cached.doc, error: err && err.message ? err.message : String(err) };
    return { ok: false, stale: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = {
  SCHEMA,
  LEGEND,
  STATE_LABELS,
  STATUS,
  RoadmapFeedError,
  extractVersion,
  classifyIssueState,
  assembleRoadmapFeed,
  fetchRoadmapFeed,
  cachePath,
  readRoadmapFeedCache,
  writeRoadmapFeedCache,
  getRoadmapFeed
};
