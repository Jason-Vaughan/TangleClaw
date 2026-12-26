'use strict';

/**
 * The HTTP adapter for `lib/native-sprint-tracker.js` (#2644): a clean route
 * factory, `createSprintWaveRouter(deps)`, exposing the sprint wave board,
 * the disjointness check, a release's report summary, and the roadmap sync
 * trigger.
 *
 * Deliberately NOT registered through `lib/routes/_kernel.js`'s shared
 * `route()` table — that table is one singleton every route module and test
 * file populates by requiring it, so mounting here would collide with the
 * live server and with every other test that imports a `lib/routes/*.js`
 * module in the same process. `createSprintWaveRouter` instead returns its
 * own local route list and a self-contained `handle(req, res)`, built on
 * the kernel's stateless response/body helpers (not its route table), so
 * this module is lift-and-run testable in isolation. The live server mounts
 * it (#3087, Ruling A774) by registering each of `endpoints` through its own
 * route table, so the routes get the same launch-binding floor, body parsing
 * and size limits as every other route.
 *
 * @module lib/routes/sprint-wave-routes
 */

const {
  jsonResponse, errorResponse, parseBody, reqUrl
} = require('./_kernel');
const {
  validateWaveDisjointness, syncWaveDispatchState, buildNativeSprintReportSummary, syncRoadmapWithBackoff,
  buildSprintWaveSnapshot, SPRINT_VERSION_RE, parseSprintReportSettlement, _reportFreshness, _BARE_VERSION_RE
} = require('../native-sprint-tracker');
const roadmapFeed = require('../roadmap-feed');
const tangleclawHome = require('../tangleclaw-home');

/**
 * Compile one `:param`-bearing pattern to a matcher, independent of the
 * kernel's own route table (see the module doc for why).
 * @param {string} pattern - e.g. `/api/sprint-reports/:version`.
 * @returns {{regex: RegExp, paramNames: string[]}}
 */
function _compile(pattern) {
  const paramNames = [];
  const regexStr = pattern.replace(/:([^/]+)/g, (_, name) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  return { regex: new RegExp(`^${regexStr}$`), paramNames };
}

/**
 * Create the sprint wave router: four read/write endpoints over
 * `lib/native-sprint-tracker.js`, each fed by an injected `deps` function
 * so this adapter never reaches for a live database, git checkout or
 * network call on its own.
 * @param {object} deps
 * @param {() => (object|Promise<object>)} deps.getSprintData - `{cars, lanes,
 *   pullRequests, waves, learnings, releaseCommit}` for the CURRENT sprint,
 *   used by `GET /api/sprint-waves`.
 * @param {(version: string) => (object|Promise<object>)} deps.getSprintDataForVersion -
 *   The same shape for a named released/in-progress version, used by
 *   `GET /api/sprint-reports/:version`.
 * @param {((car: object) => (string[]|null))} [deps.lsFiles] - Passed through to
 *   {@link module:lib/native-sprint-tracker.validateWaveDisjointness} for
 *   `POST /api/sprint-waves/validate-disjointness`.
 * @param {('repo'|'car')} [deps.lsFilesScope] - Same call's `lsFilesScope`
 *   (default `'repo'` — the scope {@link module:lib/native-sprint-tracker.gitLsFilesAt}
 *   itself answers).
 * @param {() => Promise<{status: number, body: *}>} deps.fetchRoadmap - Passed
 *   through to {@link module:lib/native-sprint-tracker.syncRoadmapWithBackoff}
 *   for `POST /api/sprint-waves/sync`.
 * @param {{read: Function, write: Function}} [deps.snapshotStore] - Same call, for
 *   the last-good roadmap snapshot.
 * @param {object} [deps.backoffOptions] - Same call's `maxRetries`/`baseDelayMs`/
 *   `maxDelayMs`/`retryableStatuses`/`sleepFn`, held fixed for every sync.
 * @param {(req: object, res: object) => boolean} [deps.authorizeSync] - Gate for
 *   `POST /api/sprint-waves/sync`, which writes the roadmap snapshot: return
 *   true to proceed, or false having already sent the refusal.
 * @param {() => ({data: object, repo: (string|null), source: string}|Promise<*>)} [deps.getRoadmapData] -
 *   The loaded roadmap data for `GET /api/sprint-waves` to pass into
 *   {@link module:lib/native-sprint-tracker.buildSprintWaveSnapshot} (#3134)
 *   — `data` is the `roadmap2-data.json`-shaped object (or this server's own
 *   fallback), `repo` its `owner/name` slug when known, and `source` which
 *   one was used (`'roadmap2-data.json'` or `'fallback'`), echoed back in the
 *   response so a caller can tell which it got. Omit to leave the panel's
 *   releases ungrouped, as before #3134.
 * @param {(repo: (string|null)) => (string|null|Promise<string|null>)} [deps.getRoadmapUrl] -
 *   (#3345, #3325 fast-follow) A link for `getRoadmapData`'s own resolved `repo`
 *   (same slug `syncWaveDispatchState`'s `prUrl` already derives from), returned
 *   as `GET /api/sprint-waves`'s `roadmapUrl` field alongside `projectName`/
 *   `groupName` (read straight off `resolveScope`'s own result, never through a
 *   dep). Omit, or answer `null`, to leave `roadmapUrl` null, as before #3345 —
 *   `public/sprint-wave-ui.js` renders no roadmap link at all in that case
 *   rather than defaulting to any one install's own hardcoded page.
 * @param {() => (string[]|Promise<string[]>)} [deps.getShippedVersions] - Bare
 *   (or `v`-prefixed; {@link module:lib/native-sprint-tracker.buildSprintWaveSnapshot}
 *   normalizes either) versions already released, passed as `shippedVersions`
 *   into the snapshot so a historical release classifies under
 *   `releases.shipped` instead of `releases.planned` (#3162). Omit to classify
 *   nothing as shipped, as before #3162 (every non-current release reads
 *   `planned`). #3835: the live feed's own release tags are added to these
 *   when the feed is of the same repo as the roadmap.
 * @param {() => (Array<object>|Promise<Array<object>>)} [deps.getReports] - The
 *   Sprint Reports Hub's catalog (`{id, version, title, url, kind}`), shared by
 *   `GET /api/sprint-waves` and `GET /api/sprint-reports/:version` (#3164).
 *   Omit for an empty catalog, as before #3164.
 * @param {(version: string) => (string|null|Promise<string|null>)} [deps.getReleaseCommit] -
 *   The merge/release commit SHA for a shipped version, for `GET
 *   /api/sprint-reports/:version`'s `heroKpis.releaseCommit` (#3164). Only
 *   overwrites what `getSprintDataForVersion` itself may have already
 *   resolved (the wave run's own `releaseCommit`) when it resolves to a
 *   real, non-empty string — a null answer never stomps out a value already
 *   correct (Architect Ruling A859, R2). Omit to leave whatever
 *   `getSprintDataForVersion` supplied untouched.
 * @param {() => (string|null|Promise<string|null>)} [deps.getPlatformVersion] -
 *   The live platform's own shipped version (#3654, Arc Gate 0
 *   A-V6812-G0-LA-R4), from an authoritative runtime/shipped source (e.g.
 *   `version.json`) -- NEVER inferred from a report's filename, which this
 *   router has no business reading anyway. `GET /api/sprint-reports/:version`
 *   compares it against the resolved report's own version
 *   ({@link module:lib/native-sprint-tracker._reportFreshness}) to add
 *   `platformVersion`/`reportVersion`/`stale`/`staleReason` to the response --
 *   never to change which report is resolved or relabel it. Omit (or answer
 *   null) to leave `platformVersion` null and `stale` false, same as before
 *   #3654: an install that cannot name its own authoritative version is
 *   "unknown," never silently read as fresh OR stale.
 * @param {() => (*|Promise<*>)} [deps.getSyncStatus] - Parsed
 *   `roadmap-sync-status.json`, or null when it could not be read, passed to
 *   {@link module:lib/native-sprint-tracker.validateRoadmapSyncStatus} (#3166).
 *   Omit to leave the snapshot's `roadmapSyncStatus` field absent entirely, as
 *   before #3166 — a caller that cannot read the status file is different from
 *   one that read it and found it degraded.
 * @param {() => (string|Promise<string>)} [deps.getReportsHubHtml] - The Sprint
 *   Reports Hub's own `index.html`, for the same `roadmapSyncStatus` check's
 *   hub-link half (#3166). Omit to skip that half; the verdict then rests on
 *   `getSyncStatus` alone.
 * @param {(version: string) => (string|null|Promise<string|null>)} [deps.getSprintReportHtml] -
 *   One version's own `sprint-reports/vX.Y.Z/index.html` (#3175): used both
 *   for `GET /api/sprint-waves`'s `roadmapSyncStatus` report-settlement half
 *   (called with the current sprint's version; resolve `null` when the file
 *   does not exist, so a missing report reads degraded rather than skipping
 *   the check) and for `GET /api/sprint-reports/:version`'s `settled`/
 *   `postMortem` fields (called with the resolved version; omit the fields
 *   entirely by resolving anything other than a string). Omit this dep to
 *   skip both -- unchanged from before #3175.
 * @param {(scope: object, version: string) => ({items: object[], gate0Feed: object[],
 *   links: ({reportsHub: (string|null), versionReport: (string|null), roadmap: (string|null)}|null)}|null|Promise<object|null>)} [deps.getKaizenItems] -
 *   The resolved fleet's own Kaizen items and Gate 0 feed, and its report links, for
 *   `GET /api/sprint-reports/:version` (#3465). Merged onto a copy of the report as
 *   `items`/`gate0Feed`/`links`. Omit, or answer null, to leave the report as before.
 * @param {() => Promise<object>} [deps.getGithubActivity] - Live PRs, open
 *   issues, milestones and the latest release for `GET
 *   /api/sprint-waves/github-activity` (#3134). Omit to answer 503
 *   `NOT_CONFIGURED`.
 * @param {() => Promise<{ok: boolean, stale?: boolean, doc?: object, error?: string}>} [deps.getRoadmapFeed] -
 *   (#3665) Full override for `GET /api/roadmap-feed`'s own fetch-or-serve-
 *   cached call — tests inject this to avoid a real `gh`/filesystem call.
 *   Omit to run the real `lib/roadmap-feed.js#getRoadmapFeed` against this
 *   install's own base directory, which is what a live server does; this
 *   route (unlike every other one above) is never project/fleet-scoped.
 *   #3749: the SAME dep is also consulted, opt-in only, by `GET
 *   /api/sprint-waves` — whenever `dispatch` comes back with zero real
 *   wave-run cars, this router's own per-instance feed cache is warmed
 *   with it (eagerly at construction, and again on any later empty-dispatch
 *   request once `_SERVER_ROADMAP_FEED_REFRESH_MS` has elapsed) and its
 *   soonest still-open release's issues populate a fallback
 *   `dispatch`/`snapshot.cars` (see `_fallbackCarsFromFeed`), so the
 *   Sprint & Cars tab shows real, live GitHub state instead of an empty
 *   board. Omitting this dep leaves an empty `dispatch`/`snapshot.cars`
 *   exactly as before #3749 — `server.js` wires it only behind
 *   `require.main === module`, so no test ever supplies it to the REAL
 *   server-constructed router; this file's own tests supply it directly
 *   to exercise the fallback deterministically. #3835: when
 *   `getRoadmapData` names a `repo`, the board takes the feed's issues and
 *   release tags only if the feed's own `repo` is the same one.
 *   #4330: a request that names a project or fleet whose roadmap names NO
 *   repo takes no feed at all (the bare dashboard still does); the answer's
 *   `feed: {repo, reason}` says which case it was (`FEED_REASONS`).
 * @param {number} [deps.coldFeedTimeoutMs] - (#3749, PRR-B Round 3) How long
 *   `GET /api/sprint-waves` will wait on an ALREADY-in-flight
 *   `getRoadmapFeed()` call before answering with an empty fallback instead
 *   — only reached when the cache is still cold (the eager construction-time
 *   warm-up hasn't resolved yet) and `dispatch` is otherwise empty. Never
 *   starts a second fetch; the in-flight one keeps running regardless, for
 *   whatever request comes next. Defaults to 8000ms (#3749 Round 5 --
 *   TC-Lane-QA measured real `getRoadmapFeed` latency at ~5465ms).
 * @param {(req: object) => ({projectId: (number|null), fleetId: (string|null),
 *   groupId: (string|null), projectPath: (string|null), sharedDir: (string|null),
 *   memberProjectIds: (number[]|null), projectName: (string|null), groupName: (string|null)}
 *   |Promise<*>)} [deps.resolveScope] - Which project's/fleet's/group's data
 *   `GET /api/sprint-waves`, `GET /api/sprint-reports/:version` and `GET
 *   /api/sprint-waves/github-activity` answer (#3325 Fleet/Workspace Document
 *   & Wave Isolation): resolved once per request and threaded into every
 *   other scoped dep call above (`getSprintData`, `getSprintDataForVersion`,
 *   `getRoadmapData`, `getShippedVersions`, `getReports`, `getReleaseCommit`,
 *   `getSyncStatus`, `getReportsHubHtml`, `getSprintReportHtml`,
 *   `getGithubActivity`) as their own second argument (third, for the two
 *   that already take `version` first). Omit to pass `{}` to each of them,
 *   unchanged from before #3325 — the router itself never resolves a
 *   project, group or launch binding; that is this dep's job precisely so
 *   this module stays free of a live database or session lookup.
 * @returns {{routes: Array<{method: string, pattern: string}>,
 *   endpoints: Array<{method: string, pattern: string, handler: Function}>,
 *   handle: (req: object, res: object) => Promise<boolean>}} `endpoints` lets
 *   a server mount each route through its own route table (#3087), where the
 *   body is already parsed; `handle` stays for standalone use.
 */
/** The query parameters through which a request names whose sprint it wants. */
const SCOPE_QUERY_KEYS = ['projectId', 'groupId', 'fleetId'];

/**
 * The scope a request NAMES in its query (#3465): each of SCOPE_QUERY_KEYS
 * with a non-empty value, or none.
 * @param {{url?: string}} req
 * @returns {Object<string, string>} Only the keys actually named.
 */
function _namedScope(req) {
  let url;
  try {
    url = new URL(String((req && req.url) || ''), 'http://local');
  } catch (err) {
    if (err instanceof TypeError) return {}; // an unparsable URL names nothing
    throw err;
  }
  const named = {};
  for (const key of SCOPE_QUERY_KEYS) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== '') named[key] = value;
  }
  return named;
}

/** @param {*} v @returns {boolean} Whether `v` is a non-empty string. */
const _nonEmpty = (v) => typeof v === 'string' && v !== '';

/**
 * The fail-closed check (#3465, PRR-A/PRR-B on PR #3530). A request that
 * NAMES a project, group or fleet is answered only if `resolveScope` resolved
 * EVERY named part to a real, matching entity:
 *   - `projectId`: the SAME project the request named, AND its name (filled only
 *     for a project that exists). An id with no project behind it fails. So
 *     does a project-bound caller naming ANOTHER project: the resolver
 *     substitutes the caller's own project, and answering with that is a
 *     different project than the one asked for (PRR on PR #3530 retires
 *     #3325's fallback-to-own; the request fails closed instead). The
 *     operator, whom the resolver lets name any project, is unaffected.
 *   - `groupId`: the SAME group the request named, AND its name (filled only for
 *     a group that exists and this caller may see). An unknown group used to
 *     resolve to an empty member list, and the server then read the GLOBAL
 *     LANE_QUEUE.md. And for a project-bound caller the resolver replaces an
 *     unknown or inaccessible named group with the caller's OWN project group
 *     (PRR-B on PR #3530), so a group that resolved is not enough: it must be
 *     the one asked for.
 *   - `fleetId`: always fails closed. The resolver passes it through
 *     unvalidated and has no fleet registry to check it against, and an
 *     unknown fleet also fell through to the global queue. Validating fleets
 *     positively belongs in the server's resolver (server.js, deferred).
 * A request that names nothing is left alone: that is the deliberate
 * unscoped home-view read (#3345). A request that names something when no
 * `resolveScope` is configured fails closed too: there is nothing to resolve
 * it with, and the {} the data sources would get means "everything".
 * @param {object} req
 * @param {object} scope
 * @param {boolean} hasResolver - Whether a `resolveScope` dep is configured.
 * @returns {boolean} True when the request must be answered with no data.
 */
function _namedScopeUnresolved(req, scope, hasResolver) {
  const named = _namedScope(req);
  if (!Object.keys(named).length) return false;
  // Nothing configured to resolve a named scope means it cannot be resolved
  // (PRR-B on PR #3530): every data source would read the default {} scope,
  // which is "everything".
  if (!hasResolver) return true;
  const s = scope || {};
  if (named.projectId !== undefined
      && (s.projectId == null || String(s.projectId) !== named.projectId || !_nonEmpty(s.projectName))) {
    return true;
  }
  if (named.groupId !== undefined
      && (s.groupId == null || String(s.groupId) !== named.groupId || !_nonEmpty(s.groupName))) {
    return true;
  }
  if (named.fleetId !== undefined) return true;
  return false;
}

/** The empty sprint answered for a named scope that resolved to nothing. */
function _emptySprint() {
  return { version: null, cars: [], lanes: [], pullRequests: [], waves: [], learnings: [], releaseCommit: null };
}

/** The live feed's 7 pill states mapped onto the dispatch board's 6 Kanban stages. */
const _FEED_STATE_TO_STAGE = Object.freeze({
  open: 'unassigned',
  'in-progress': 'in-progress',
  'in-review': 'in-review',
  deployed: 'in-review',
  blocked: 'blocked',
  closed: 'closed',
  dropped: 'closed'
});

/**
 * Sprint & Cars fallback (#3749): when `v6_wave_runs` has 0 rows (`dispatch`
 * is empty), auto-populate the board from the live GitHub roadmap feed's own
 * soonest still-open release, instead of showing an empty dead state. One
 * synthetic car per issue (`gh-<issueNumber>`), its stage derived from the
 * SAME live-signal pill the Roadmap tab already shows for it
 * ({@link _FEED_STATE_TO_STAGE}) -- never a second, independent guess at the
 * issue's state.
 * @param {object} feedDoc - `lib/roadmap-feed.js`'s `tc.roadmap-feed/v1` document.
 * @returns {{dispatch: object, cars: Array<object>}} Both empty when the feed
 *   has no still-open release with any issues to show.
 */
function _fallbackCarsFromFeed(feedDoc) {
  const releases = Array.isArray(feedDoc && feedDoc.releases) ? feedDoc.releases : [];
  // `releases` arrives sorted ascending by version (assembleRoadmapFeed's own
  // contract) -- the first NOT-YET-SHIPPED one is the soonest/active release
  // (#3748: `shipped` is the tag-grounded field, not the milestone's own
  // open/closed state, which an operator can leave open after tagging); with
  // none open, there is nothing live to show.
  const active = releases.find((r) => r && !r.shipped) || null;
  const issues = active && Array.isArray(active.issues) ? active.issues : [];
  const dispatch = {};
  const cars = [];
  for (const issue of issues) {
    if (!issue || issue.number == null) continue;
    const carId = `gh-${issue.number}`;
    const stage = _FEED_STATE_TO_STAGE[issue.state] || 'unassigned';
    const pill = { code: issue.state, label: issue.label };
    // #3749 (PRR-A & PRR-B Blocking 3 on PR #3751): project the issue's own
    // real OPEN linked PR, never leave it hardcoded null -- `lib/roadmap-
    // feed.js` already carries `openPrNumber`/`prUrl` per issue.
    const openPrNumber = typeof issue.openPrNumber === 'number' ? issue.openPrNumber : null;
    const prUrl = typeof issue.prUrl === 'string' ? issue.prUrl : null;
    const issueRow = { id: issue.number, number: issue.number, title: issue.title || null, url: issue.url || null, pill };
    // #3803: the lane the feed's live lane signal names, when one does.
    const laneName = typeof issue.lane === 'string' && issue.lane ? issue.lane : null;
    dispatch[carId] = {
      stage, laneName, openPrNumber, prUrl, headSha: null, pill, issues: [issueRow]
    };
    cars.push({ id: carId, version: active.version, lane: laneName, pill, issues: [{ ...issueRow, summary: null, dependsOn: [] }] });
  }
  return { dispatch, cars };
}

/**
 * Every issue's live pill in a feed document (#3803), across ALL releases —
 * a car row can name an issue milestoned to any version.
 * @param {object} feedDoc - A `tc.roadmap-feed/v1` document.
 * @returns {Map<number, {code: string, label: string}>}
 */
function _feedPillsByIssue(feedDoc) {
  const pills = new Map();
  for (const release of Array.isArray(feedDoc && feedDoc.releases) ? feedDoc.releases : []) {
    for (const issue of Array.isArray(release && release.issues) ? release.issues : []) {
      if (issue && Number.isInteger(issue.number) && typeof issue.state === 'string') {
        pills.set(issue.number, { code: issue.state, label: issue.label || issue.state });
      }
    }
  }
  return pills;
}

/**
 * The issue number a snapshot car's issue row names (#3803) — `number` on a
 * feed fallback row, `id` (a number or a numeric string) on a tracker row.
 * @param {{number?: *, id?: *}} issue
 * @returns {number|null}
 */
function _carIssueNumber(issue) {
  const n = issue && (issue.number != null ? issue.number : issue.id);
  return Number.isInteger(n) ? n : (typeof n === 'string' && /^\d+$/.test(n) ? Number(n) : null);
}

/** A roadmap2-data fallback row synthesized by the tracker (`vX.Y.Z-train-N`), not a dispatched car. */
const _TRAIN_FALLBACK_CAR_RE = /-train-\d+$/;

/**
 * A synthesized train row's own pill, from its issues' live pills (#3803):
 * blocked > in-review > in-progress > deployed; all closed/dropped reads
 * closed (or dropped when every one was dropped); a mix of done and
 * not-started issues reads in-progress.
 * @param {Array<{code: string, label: string}>} pills
 * @returns {{code: string, label: string}|null} null for a row with no issues.
 */
function _aggregateTrainPill(pills) {
  if (!pills.length) return null;
  const codes = pills.map((p) => p.code);
  const pick = (code) => pills.find((p) => p.code === code);
  for (const code of ['blocked', 'in-review', 'in-progress', 'deployed']) {
    if (codes.includes(code)) return pick(code);
  }
  const done = (c) => c === 'closed' || c === 'dropped';
  if (codes.every(done)) return codes.every((c) => c === 'dropped') ? pick('dropped') : pick('closed');
  if (codes.some(done)) return { code: 'in-progress', label: 'In progress' };
  return pick(codes[0]);
}

/**
 * Sync each Sprint & Cars row's issue pills against the live feed (#3803),
 * so no row shows a closed issue — or one a live PR or lane already moved —
 * as "Not started". An issue GitHub reads closed/dropped takes that pill
 * whatever its car says; otherwise the feed only replaces a "Not started"
 * pill, never a dispatched car's own stronger stage. A synthesized
 * `vX.Y.Z-train-N` row (hardcoded "Not started" by the tracker, with no
 * dispatch state of its own) also takes its car pill from its issues.
 *
 * #3835: the tracker marks every issue of a SHIPPED release's train row
 * "Completed" from the release alone, though a release can ship with an issue
 * still open. With `sameRepo`, such a row takes whatever the feed says of the
 * issue. Without it the feed's issue N may be another repo's, so a completed
 * row is left as it is.
 * @param {Array<object>} cars - `snapshot.cars`.
 * @param {Map<number, {code: string, label: string}>} feedPills
 * @param {boolean} [sameRepo] - Whether the feed is known to be of the roadmap's own repo.
 * @returns {Array<object>}
 */
function _syncCarsWithFeed(cars, feedPills, sameRepo) {
  if (!feedPills.size) return cars;
  return cars.map((car) => {
    if (!car || !Array.isArray(car.issues)) return car;
    const inferred = Boolean(sameRepo) && _TRAIN_FALLBACK_CAR_RE.test(String(car.id));
    let changed = false;
    const issues = car.issues.map((issue) => {
      const live = feedPills.get(_carIssueNumber(issue));
      if (!live) return issue;
      const current = issue.pill && issue.pill.code;
      const take = inferred || live.code === 'closed' || live.code === 'dropped'
        ? current !== live.code
        : current === 'open' && live.code !== 'open';
      if (!take) return issue;
      changed = true;
      return { ...issue, pill: { ...live } };
    });
    if (!changed) return car;
    const next = { ...car, issues };
    if (_TRAIN_FALLBACK_CAR_RE.test(String(car.id))) {
      const pill = _aggregateTrainPill(issues.map((i) => i.pill).filter(Boolean));
      if (pill) {
        next.pill = { ...pill };
        next.status = _FEED_STATE_TO_STAGE[pill.code] || car.status;
      }
    }
    return next;
  });
}

/**
 * Whether the live feed may describe a board (#3835). The feed is one repo's
 * — this server's own — while a board belongs to whichever fleet the request
 * resolved to, and two fleets can number their releases and issues alike. So
 * a roadmap that names a repo takes the feed only from that same repo.
 * @param {*} roadmapRepo - The `repo` of `getRoadmapData`'s answer.
 * @returns {{named: boolean, slug: (string|null)}} `named` is false only for a
 *   roadmap that names no repo at all; `slug` is null for a name that is not a
 *   well-formed `owner/repo`, which no feed can match.
 */
function _roadmapRepoIdentity(roadmapRepo) {
  const named = roadmapRepo !== null && roadmapRepo !== undefined;
  return { named, slug: named ? roadmapFeed.normalizeRepoSlug(roadmapRepo) : null };
}

/**
 * Why `GET /api/sprint-waves` took, or did not take, the live feed for the
 * board it answers (#4330): a closed list, one reason for every case, so the
 * page can say why a board is empty instead of guessing. `repo` beside it is
 * always the repository the resolved ROADMAP names (normalized), never the
 * one this server's own feed was read for: the host's slug must not reach
 * another project's answer (Architect A-6828-W1-4330-1 a).
 */
const FEED_REASONS = Object.freeze({
  /** The roadmap names a repository and the feed this server holds is that repository's: taken. */
  SAME_REPO: 'same-repo',
  /** Nothing named in the request and no repository in the roadmap: the bare dashboard takes this install's own feed. */
  INSTALL_OWN: 'install-own',
  /** A project or fleet named, but its roadmap names no repository: no feed, so nothing of another repository shows. */
  NO_REPO_NAMED: 'no-repo-named',
  /** The roadmap names something that is not an `owner/repo` slug: no feed can be matched to it. */
  REPO_UNREADABLE: 'repo-unreadable',
  /** The roadmap names a repository, but the feed this server holds belongs to another one: not taken. */
  OTHER_REPO: 'other-repo',
  /** The feed would be taken, but this server has not read one yet (cold cache, or a fetch that failed). */
  NOT_READ: 'not-read',
  /** This server reads no live feed at all (no `getRoadmapFeed` dep). */
  NO_FEED: 'no-feed',
  /** The request named a project or fleet that was not found: no data source is asked (#3465). */
  SCOPE_UNRESOLVED: 'scope-unresolved'
});

/**
 * Whether the resolved scope names a project or a fleet at all. A request
 * that names nothing is the operator's bare dashboard, whose data is this
 * install's own; anything named is somebody else's board (#3345, #4330).
 * @param {object|null|undefined} scope - `resolveScope`'s answer.
 * @returns {boolean}
 */
function _scopeNamed(scope) {
  return Boolean(scope) && (scope.projectId != null || scope.groupId != null || scope.fleetId != null);
}

/**
 * Whether the board may take this server's live feed, and the reason to
 * report when it may not (#4330). Decided BEFORE the feed is looked at, so a
 * board that cannot use the feed never waits for it (A-6828-W1-4330-1 d).
 * The feed is taken only when the roadmap names a repository (the slug check
 * against the feed's own repository follows once the feed is in hand), or when
 * nothing is named and the roadmap names no repository: the bare dashboard,
 * unchanged from before #3835. A named scope whose roadmap names no repository
 * fails closed: before #4330 that case took the host install's feed and showed
 * its cars under an unrelated fleet.
 * @param {object} scope - `resolveScope`'s answer.
 * @param {{named: boolean, slug: (string|null)}} roadmapRepo - `_roadmapRepoIdentity`'s answer.
 * @param {boolean} hasFeed - Whether a `getRoadmapFeed` dep is configured.
 * @returns {{take: boolean, reason: (string|null)}} `reason` is set only when `take` is false.
 */
function _feedDecision(scope, roadmapRepo, hasFeed) {
  if (roadmapRepo.named && !roadmapRepo.slug) return { take: false, reason: FEED_REASONS.REPO_UNREADABLE };
  if (!roadmapRepo.named && _scopeNamed(scope)) return { take: false, reason: FEED_REASONS.NO_REPO_NAMED };
  if (!hasFeed) return { take: false, reason: FEED_REASONS.NO_FEED };
  return { take: true, reason: null };
}

/**
 * A checkout's own shipped versions plus those the feed's release tags name
 * (#3835). A checkout says only what it last pulled: a seat whose
 * `CHANGELOG.md` stops at an old release would otherwise show every release
 * since as still planned.
 * @param {string[]|undefined} checkoutVersions
 * @param {object} feedDoc - A `tc.roadmap-feed/v1` document of the same repo.
 * @returns {string[]|undefined} `checkoutVersions` itself when the feed adds nothing.
 */
function _withFeedShippedVersions(checkoutVersions, feedDoc) {
  const tagged = (Array.isArray(feedDoc.shippedVersions) ? feedDoc.shippedVersions : []).filter(_nonEmpty);
  if (!tagged.length) return checkoutVersions;
  const bare = (v) => String(v).replace(/^v/, '');
  return [...new Set([...(Array.isArray(checkoutVersions) ? checkoutVersions : []), ...tagged].map(bare))];
}

/** How often {@link _makeServerRoadmapFeedCache}'s refresh re-fetches, once warm. */
const _SERVER_ROADMAP_FEED_REFRESH_MS = 60000;

/**
 * Default bound for {@link _makeServerRoadmapFeedCache}'s `awaitWarm` (#3749
 * Round 5). TC-Lane-QA measured real `getRoadmapFeed` latency at ~5465ms --
 * more than double the original 2500ms default -- which would have made the
 * bounded wait time out on a real cold visit before the live fetch actually
 * finished, the opposite of what it exists for.
 */
const _DEFAULT_COLD_FEED_TIMEOUT_MS = 8000;

/**
 * A cache of the live roadmap feed, scoped to ONE router instance (never
 * module-level -- a module-level cache would leak between two routers the
 * SAME test process creates, e.g. two different `createSprintWaveRouter`
 * calls in the same test file, and is also simply the correct ownership: a
 * router's own cache belongs to that router, not to every router this
 * process will ever create). Used ONLY by the Sprint & Cars fallback below.
 * `d.getRoadmapFeed()` shells out to the real `gh` CLI over the network, so
 * NOTHING here ever calls it unawaited-forever: `refresh` fires it in the
 * background (same idiom `public/sprint-wave-ui.js
 * #_refreshRoadmapFeedInBackground`/`_roadmapFeedCache` already uses
 * client-side) and `get()` alone is enough for most requests, since the
 * cache is also warmed eagerly at router construction -- by the time a
 * real operator's browser issues its first request, real wall-clock time
 * has usually already let that warm-up finish. `awaitWarm` exists only for
 * the narrower case PRR-B named: the VERY FIRST request landing before
 * that warm-up has resolved -- it bounds how long THIS ONE request will
 * wait on the ALREADY-in-flight promise (never starts a second fetch), so
 * a slow or stalled feed still answers empty promptly rather than hanging
 * the route, while the in-flight fetch keeps running for whatever request
 * comes next.
 * @returns {{get: () => (object|null), refresh: (getRoadmapFeed: Function) => void,
 *   awaitWarm: (timeoutMs?: number) => Promise<object|null>}}
 */
function _makeServerRoadmapFeedCache() {
  let cache = null; // {doc, fetchedAt}
  let inflight = null; // the in-flight refresh promise, or null when none is running
  return {
    get: () => (cache && cache.doc ? cache.doc : null),
    refresh(getRoadmapFeed) {
      const now = Date.now();
      if (inflight || (cache && now - cache.fetchedAt < _SERVER_ROADMAP_FEED_REFRESH_MS)) return;
      inflight = Promise.resolve()
        .then(() => getRoadmapFeed())
        .then((result) => {
          if (result && result.ok && result.doc) cache = { doc: result.doc, fetchedAt: Date.now() };
        })
        .catch(() => { /* prawduct:allow prawduct/broad-except -- a failed background refresh leaves whatever is already cached (or nothing) untouched, same as the client-side version of this exact pattern */ })
        .then(() => { inflight = null; });
    },
    async awaitWarm(timeoutMs) {
      if (cache && cache.doc) return cache.doc;
      if (!inflight) return null;
      const bound = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : _DEFAULT_COLD_FEED_TIMEOUT_MS;
      // #3749 (PRR-B Round 3): deliberately a PLAIN, ref'd `setTimeout` --
      // an `.unref()`'d one is wrong here, not just unnecessary: it can let
      // the event loop consider itself "empty" and let the PROCESS exit
      // before the timer ever fires, if nothing else happens to be keeping
      // it alive at that moment (reproduced directly: a bare unref'd timer
      // in a standalone await left this promise permanently pending in a
      // short-lived process with nothing else ref'd). A real server always
      // has its own ref'd listening socket keeping the process alive
      // regardless, so this timer holding the loop open for at most
      // `bound` ms costs nothing there. `clearTimeout` on whichever branch
      // LOSES the race is the other half of using a ref'd timer correctly
      // -- resolving a promise never cancels an already-scheduled timer on
      // its own, so without this a timer whose OTHER race arm (the feed
      // resolving first) already won would keep firing, and keep holding
      // the process open for the rest of `bound`, for absolutely nothing
      // (reproduced directly: every call to this function left one such
      // dangling timer behind, and a short-lived process/test run had to
      // wait out the slowest one of them before it could exit).
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, bound);
        inflight.then(resolve, resolve).then(() => clearTimeout(timer));
      });
      return cache && cache.doc ? cache.doc : null;
    }
  };
}

function createSprintWaveRouter(deps) {
  const d = deps || {};
  const roadmapFeedCache = _makeServerRoadmapFeedCache();
  // #3749 (PRR-B Round 2/3 on PR #3751): warm the cache once, HERE, at
  // router construction -- not only lazily on the first request with an
  // empty dispatch. `createSprintWaveRouter` runs once, at server boot; a
  // real operator's first visit to the Sprint & Cars tab happens well
  // after boot, real wall-clock time for this fire-and-forget fetch to
  // finish, so the first real request is very often already warm.
  //
  // This is SAFE to call unconditionally because `d.getRoadmapFeed` itself
  // is the real gate: `server.js` wires it only behind `require.main ===
  // module` (true for a real `node server.js` process -- production or
  // `scripts/with-scratch-server.js`'s own spawned child -- false for
  // EVERY test file, which all `require('../server')` in-process). An
  // earlier revision of this same car got this backwards -- assumed no
  // such "test vs. production" signal existed for this dependency at all,
  // and shipped this exact eager call with no gate anywhere, which made
  // `require('../server')` alone (not just booting a real listener) spawn
  // a real `gh` subprocess during `test/server-listen-protocol.test.js`
  // and `test/native-sprint-tracker.test.js`'s own module load, breaking
  // the former outright in the pool's sandboxed container (no `gh`
  // network/auth there). PRR-B traced the real cause directly rather than
  // accepting that premise; fixed at the actual gate (`server.js`'s own
  // mount site), not here -- this function has no way to tell a test
  // caller from a real one on its own, and must not try to.
  if (typeof d.getRoadmapFeed === 'function') roadmapFeedCache.refresh(d.getRoadmapFeed);

  async function handleGetSprintWaves(req, res) {
    // #3325: resolved once per request and threaded into every scoped dep
    // call below -- see `resolveScope`'s own JSDoc on `createSprintWaveRouter`.
    const scope = typeof d.resolveScope === 'function' ? await d.resolveScope(req) : {};
    if (_namedScopeUnresolved(req, scope, typeof d.resolveScope === 'function')) {
      // #3465: fail closed. No data source is asked: every one of them would
      // read an all-null scope as "everything".
      const empty = _emptySprint();
      jsonResponse(res, 200, {
        ok: true, waves: [], scopeResolved: false,
        feed: { repo: null, reason: FEED_REASONS.SCOPE_UNRESOLVED },
        dispatch: syncWaveDispatchState({ cars: [], lanes: [], pullRequests: [], repo: null }),
        snapshot: buildSprintWaveSnapshot({ cars: [], lanes: [], pullRequests: [], repo: null, currentVersion: empty.version }),
        roadmapSource: 'unconfigured', projectName: null, groupName: null, roadmapUrl: null
      });
      return;
    }
    const data = await d.getSprintData(scope);
    // #3134: closes the gap #3112's own comment flagged -- a loaded
    // roadmap (real `roadmap2-data.json`, or this server's own fallback)
    // now reaches both the dispatch rows (for `prUrl`) and the snapshot
    // (for release grouping), instead of neither ever seeing one.
    const roadmap = typeof d.getRoadmapData === 'function' ? await d.getRoadmapData(scope) : null;
    const roadmapData = roadmap && roadmap.data && typeof roadmap.data === 'object' ? roadmap.data : null;
    const repo = roadmap && typeof roadmap.repo === 'string' ? roadmap.repo : null;
    // #3162/#3164/#3166: each optional, each omit-safe -- a deps object that
    // never mentions one of these behaves exactly as it did before this
    // issue's fix for it (see the dep's own JSDoc for which omitted behavior
    // that is), so an existing caller that supplies none of them is unaffected.
    const shippedVersions = typeof d.getShippedVersions === 'function' ? await d.getShippedVersions(scope) : undefined;
    const reports = typeof d.getReports === 'function' ? await d.getReports(scope) : undefined;
    const syncStatusInput = {};
    if (typeof d.getSyncStatus === 'function') syncStatusInput.syncStatus = await d.getSyncStatus(scope);
    if (typeof d.getReportsHubHtml === 'function') syncStatusInput.hubHtml = await d.getReportsHubHtml(scope);
    // #3175: only when the current sprint actually resolved a version --
    // asking for "current"'s own report with no version to name one is
    // not a question this dep can answer. #4310: and only beside a sync status,
    // which is the one thing this board checks the report against.
    if (typeof d.getSprintReportHtml === 'function' && typeof d.getSyncStatus === 'function' && data.version) {
      syncStatusInput.reportHtml = await d.getSprintReportHtml(data.version, scope);
    }
    let dispatch = syncWaveDispatchState({
      cars: data.cars, lanes: data.lanes, pullRequests: data.pullRequests, repo
    });
    // #3835: the feed is read BEFORE the snapshot is built, because its
    // release tags decide which releases the snapshot groups as shipped. It
    // reaches this board only when it is the same repo's feed (see
    // `_roadmapRepoIdentity`); a roadmap that names no repo keeps the live
    // issues only for a request naming nothing (the bare dashboard, #4330),
    // as before #3835, and takes no release tags even then, since nothing
    // says whose releases those are.
    //
    // #4330: the feed this server holds is the one `gh` built for ITS OWN
    // repository. It reaches a board that names a project or fleet only when
    // that board's roadmap names the same repository; a named scope whose
    // roadmap names no repository gets no feed at all (before #4330 it took
    // the host's feed and showed the host's cars under the unrelated fleet).
    // `feedReason` says which case this was, so the page can say why a board
    // is empty (`FEED_REASONS`); the answer's `feed.repo` is the roadmap's
    // own repository, never the one the feed was read for.
    const roadmapRepo = _roadmapRepoIdentity(roadmap ? roadmap.repo : null);
    const dispatchEmpty = !Object.keys(dispatch).length;
    const hasFeed = typeof d.getRoadmapFeed === 'function';
    const decision = _feedDecision(scope, roadmapRepo, hasFeed);
    let feedReason = decision.reason;
    let feedDoc = null;
    if (hasFeed) roadmapFeedCache.refresh(d.getRoadmapFeed);
    if (decision.take) {
      feedDoc = roadmapFeedCache.get();
      if (!feedDoc && dispatchEmpty) feedDoc = await roadmapFeedCache.awaitWarm(d.coldFeedTimeoutMs);
      if (!feedDoc) {
        feedReason = FEED_REASONS.NOT_READ;
      } else if (roadmapRepo.named && roadmapFeed.normalizeRepoSlug(feedDoc.repo) !== roadmapRepo.slug) {
        feedDoc = null;
        feedReason = FEED_REASONS.OTHER_REPO;
      } else {
        feedReason = roadmapRepo.named ? FEED_REASONS.SAME_REPO : FEED_REASONS.INSTALL_OWN;
      }
    }
    let snapshot = buildSprintWaveSnapshot({
      cars: data.cars, lanes: data.lanes, pullRequests: data.pullRequests, repo,
      roadmapData: roadmapData || undefined, currentVersion: data.version,
      shippedVersions: feedDoc && roadmapRepo.named ? _withFeedShippedVersions(shippedVersions, feedDoc) : shippedVersions,
      reports, ...syncStatusInput
    });
    // #3749: 0 real wave-run cars is the common live state on a fresh/public
    // install (no `v6_wave_runs` rows yet, and usually no editorial
    // roadmap2-data.json either) -- opt-in only (`d.getRoadmapFeed`, the
    // SAME dep `handleGetRoadmapFeed` below already takes): an existing
    // caller that never mentions it gets the exact empty dispatch/snapshot
    // as before #3749, so no test or install is surprised by a new `gh`
    // call it never asked for. No new field on the response either (an
    // out-of-scope whole-body `deepEqual` in test/native-sprint-tracker.js
    // asserts this exact shape for the empty-board case) -- a caller can
    // already tell a fallback fired from `dispatch`'s own car ids
    // (`gh-<issueNumber>`, never a wave-run car id). #3749 (PRR-B Round 3):
    // a cache miss here bounds how long THIS request waits on the
    // ALREADY-in-flight refresh (`awaitWarm`, default 2.5s, `d.coldFeedTimeoutMs`
    // to override) -- the router's eager warm-up at construction time
    // means this is usually already warm by a real operator's first visit;
    // this bound only matters for the rarer case where it isn't yet, and a
    // stalled/slow fetch still answers empty promptly rather than hanging
    // the route.
    //
    // #3803: the feed also keeps every row honest when it is already warm
    // (never waited on for a board that has real cars): each row's issue
    // pills are synced with the live feed, and a `gh-<N>` fallback car is
    // never added beside an existing row (a roadmap2-data `train-*` row)
    // that already holds issue N -- the duplicate pair the board showed.
    // The fallback's `dispatch` entries stay: the stage board reads only
    // `dispatch`, and a train row has no dispatch entry of its own.
    if (feedDoc) {
      let cars = _syncCarsWithFeed(snapshot.cars, _feedPillsByIssue(feedDoc), roadmapRepo.named);
      if (dispatchEmpty) {
        const fallback = _fallbackCarsFromFeed(feedDoc);
        if (Object.keys(fallback.dispatch).length) {
          dispatch = fallback.dispatch;
          const held = new Set(cars.flatMap((c) => (c && Array.isArray(c.issues) ? c.issues.map(_carIssueNumber) : [])));
          cars = cars.concat(fallback.cars.filter((c) => !held.has(c.issues[0].number)));
        }
      }
      if (cars !== snapshot.cars) snapshot = { ...snapshot, cars };
    }
    // #3345 (#3325 fast-follow, outside this file's originally-declared
    // scope -- flagged to PM): projectName/groupName are already resolved
    // onto `scope` by `resolveScope`; `roadmapUrl` is computed from the same
    // `repo` the dispatch rows above already read, so the renderer can show
    // which project/fleet it is actually looking at instead of a label
    // hardcoded for one specific install.
    const roadmapUrl = typeof d.getRoadmapUrl === 'function' ? await d.getRoadmapUrl(repo) : null;
    jsonResponse(res, 200, {
      ok: true, waves: data.waves || [], dispatch, snapshot,
      feed: { repo: roadmapRepo.slug, reason: feedReason },
      roadmapSource: roadmap ? roadmap.source : 'unconfigured',
      projectName: scope && typeof scope.projectName === 'string' ? scope.projectName : null,
      groupName: scope && typeof scope.groupName === 'string' ? scope.groupName : null,
      roadmapUrl
    });
  }

  async function handleGetGithubActivity(req, res) {
    if (typeof d.getGithubActivity !== 'function') {
      return errorResponse(res, 503, 'GitHub activity is not configured on this server', 'NOT_CONFIGURED');
    }
    const scope = typeof d.resolveScope === 'function' ? await d.resolveScope(req) : {};
    if (_namedScopeUnresolved(req, scope, typeof d.resolveScope === 'function')) {
      // #3465 (PRR on PR #3530): fail closed BEFORE the activity source runs.
      // An all-null scope falls back to the server's own configured repo, so
      // a named-but-unresolved read would otherwise return that repo's
      // activity through the server's credentials to a caller that named
      // something else.
      return errorResponse(res, 404, 'No GitHub activity for the requested project/group/fleet', 'NOT_FOUND');
    }
    const activity = await d.getGithubActivity(scope);
    jsonResponse(res, activity && activity.ok ? 200 : 502, activity);
  }

  async function handleValidateDisjointness(_req, res, _params, body) {
    const cars = body && Array.isArray(body.cars) ? body.cars : null;
    if (!cars) {
      return errorResponse(res, 400, 'Request body must be a JSON object with a "cars" array', 'BAD_REQUEST');
    }
    try {
      const result = validateWaveDisjointness(cars, { lsFiles: d.lsFiles, lsFilesScope: d.lsFilesScope });
      jsonResponse(res, 200, { ok: true, result });
    } catch (err) {
      errorResponse(res, 400, err.message, 'BAD_REQUEST');
    }
  }

  async function handleGetSprintReport(req, res, params) {
    // #3087 (Ruling A774): only `current` or a version reaches the lookup.
    if (typeof params.version !== 'string' || !SPRINT_VERSION_RE.test(params.version)) {
      return errorResponse(res, 400, 'version must be "current" or X.Y.Z', 'BAD_REQUEST');
    }
    // #3325: resolved once per request and threaded into every scoped dep
    // call below -- see `resolveScope`'s own JSDoc on `createSprintWaveRouter`.
    const scope = typeof d.resolveScope === 'function' ? await d.resolveScope(req) : {};
    if (_namedScopeUnresolved(req, scope, typeof d.resolveScope === 'function')) {
      // #3465: fail closed, as for GET /api/sprint-waves above.
      return errorResponse(res, 404, 'No sprint data for the requested project/group/fleet', 'NOT_FOUND');
    }
    const sprintData = await d.getSprintDataForVersion(params.version, scope);
    if (!sprintData) {
      return errorResponse(res, 404, `No sprint data for version "${params.version}"`, 'NOT_FOUND');
    }
    // #3164: `buildNativeSprintReportSummary` already reads `sprintData.reports`
    // and `sprintData.releaseCommit` straight through (it has for #3112's own
    // Kaizen catalog field) -- the gap was never that function, it was that
    // nothing supplying real values ever reached it. Merged onto a COPY, never
    // the object `d.getSprintDataForVersion` returned, since that may be a
    // cached/shared reference a second call reuses.
    const enrichedData = { ...sprintData };
    if (typeof d.getReports === 'function') enrichedData.reports = await d.getReports(scope);
    // #3164 (Architect Ruling A859, R2): `getSprintDataForVersion` can
    // already have resolved a real `releaseCommit` itself (the wave run's
    // own `releaseCommit`/`metadata.releaseCommit` field) -- only overwrite
    // it when `getReleaseCommit` actually found one of its own (a resolved
    // git tag), never with a null that would stomp out a value already
    // correct. `sprintData.releaseCommit` is the fallback either way, so
    // this never regresses to the hardcoded-null-always behavior before
    // #3164's own fix in `sprintDataFromWaveRuns`.
    //
    // Resolved against `enrichedData.version` (what `sprintDataFromWaveRuns`
    // actually resolved, e.g. `v6.5.3`), not the raw `params.version` this
    // route received (PRR-B R-Gate REVISE, BLOCKING 1d): a request for
    // `current` passed `'current'` to `getReleaseCommit` literally, which
    // can never name a real git tag and always answered null -- falling
    // back to `params.version` only for the pathological case where the
    // sprint data carries no `version` of its own at all.
    if (typeof d.getReleaseCommit === 'function') {
      const resolved = await d.getReleaseCommit(enrichedData.version || params.version, scope);
      if (typeof resolved === 'string' && resolved) enrichedData.releaseCommit = resolved;
    }
    const summary = buildNativeSprintReportSummary(enrichedData);
    // #3175: settled/postMortem merged onto a COPY of the summary, same
    // reasoning as `enrichedData` above -- resolved against
    // `enrichedData.version` (what the lookup actually resolved), not the
    // raw `params.version`, for the same "current" case `getReleaseCommit`
    // above already guards against.
    let report = summary;
    let html = null;
    if (typeof d.getSprintReportHtml === 'function') {
      html = await d.getSprintReportHtml(enrichedData.version || params.version, scope);
      if (typeof html === 'string') {
        const settlement = parseSprintReportSettlement(html);
        report = { ...summary, settled: settlement.settled, postMortem: settlement.postMortem };
      }
    }
    // #4310: with no car on record there is nothing to count, so every number
    // the summary counted reads 0. The numbers that the sprint's own report,
    // the live feed or the roadmap states are given instead, null for the rest.
    // The feed is one repo's, so it counts only for a roadmap that names it.
    if (enrichedData.version && !(Array.isArray(enrichedData.cars) && enrichedData.cars.length)) {
      const { recordedHeroKpis } = require('../v6/sprint-report-sources');
      const roadmap = typeof d.getRoadmapData === 'function' ? await d.getRoadmapData(scope) : null;
      const slug = _roadmapRepoIdentity(roadmap ? roadmap.repo : null).slug;
      if (slug && typeof d.getRoadmapFeed === 'function') roadmapFeedCache.refresh(d.getRoadmapFeed);
      const feedDoc = slug ? roadmapFeedCache.get() : null;
      report = {
        ...report,
        heroKpis: recordedHeroKpis({
          version: enrichedData.version,
          reportHtml: html,
          roadmapData: roadmap ? roadmap.data : null,
          feedDoc: feedDoc && roadmapFeed.normalizeRepoSlug(feedDoc.repo) === slug ? feedDoc : null,
          releaseCommit: enrichedData.releaseCommit
        })
      };
    }
    // #3465: the fleet's own Kaizen items, Gate 0 feed and report links,
    // merged onto a copy of the report (never the summary object itself).
    // Omit-safe: a router built without the dep answers as before.
    if (typeof d.getKaizenItems === 'function') {
      const k = await d.getKaizenItems(scope, enrichedData.version || params.version);
      if (k && typeof k === 'object') {
        report = {
          ...report,
          items: Array.isArray(k.items) ? k.items.map((it) => ({ ...it })) : [],
          gate0Feed: Array.isArray(k.gate0Feed) ? k.gate0Feed.map((it) => ({ ...it })) : [],
          links: k.links && typeof k.links === 'object' ? { ...k.links } : null
        };
      }
    }
    // #3654 (Arc Gate 0 A-V6812-G0-LA-R4): `reportVersion` is exactly
    // `report.version` -- the resolved report's own real version, never
    // relabeled -- and `platformVersion` comes only from the injected dep
    // (an authoritative runtime/shipped source, never a filename). Computed
    // AFTER every 404/scope check above has already run (#3325 invariant 6
    // is untouched: a named-unresolved scope, or no sprint data for the
    // version, still 404s before this line is ever reached) and after the
    // #3164 release-commit/HTML/Kaizen lookups above, which must keep using
    // the resolved real version, never `platformVersion` -- nothing above
    // this point was changed to read it.
    const rawPlatformVersion = typeof d.getPlatformVersion === 'function'
      ? await d.getPlatformVersion() : null;
    // #3654 Round 3 (Arc Gate 0 A-V6812-G0-LA-R4.1, M1): a malformed/non-
    // semver `platformVersion` (anything `_BARE_VERSION_RE` rejects, not
    // just the known `'unknown'` sentinel `server.js`'s own adapter already
    // normalizes) is dropped to `null` HERE too, before it is ever
    // serialized -- `_reportFreshness` already fails `stale` closed against
    // the same malformed value, but without this the response body would
    // still have echoed the garbage string verbatim as `platformVersion`,
    // an inconsistency between the two fields a caller could act on.
    const platformVersion = typeof rawPlatformVersion === 'string' && _BARE_VERSION_RE.test(rawPlatformVersion)
      ? rawPlatformVersion : null;
    const freshness = _reportFreshness(report.version, platformVersion);
    report = {
      ...report,
      platformVersion,
      reportVersion: report.version,
      stale: freshness.stale,
      staleReason: freshness.staleReason
    };
    jsonResponse(res, 200, { ok: true, report });
  }

  /**
   * `GET /api/roadmap-feed` (#3665): the unified, GitHub-direct roadmap
   * projection — one repo-wide document (never project/fleet-scoped, unlike
   * every other read above: a release's issues belong to the repo, not to
   * one project's own workspace), served fresh when a live fetch succeeds
   * within budget and from the last-good disk cache (marked `stale`)
   * otherwise. `deps.getRoadmapFeed` is an optional full override (tests
   * inject it to avoid a real `gh`/filesystem call); its absence runs the
   * real `lib/roadmap-feed.js#getRoadmapFeed` against a cache file under
   * this install's own base directory (`lib/tangleclaw-home.js#baseDir`),
   * so this route needs no new server-side wiring to work out of the box.
   */
  async function handleGetRoadmapFeed(req, res) {
    const getFeed = typeof d.getRoadmapFeed === 'function'
      ? d.getRoadmapFeed
      : () => roadmapFeed.getRoadmapFeed({ cacheFile: roadmapFeed.cachePath(tangleclawHome.baseDir()) });
    const result = await getFeed();
    if (!result || !result.ok) {
      return errorResponse(res, 502, (result && result.error) || 'The roadmap feed could not be fetched', 'ROADMAP_FEED_UNAVAILABLE');
    }
    jsonResponse(res, 200, { ok: true, stale: Boolean(result.stale), feed: result.doc });
  }

  async function handleSyncWaves(req, res) {
    if (typeof d.authorizeSync === 'function' && !d.authorizeSync(req, res)) return;
    if (typeof d.fetchRoadmap !== 'function') {
      return errorResponse(res, 503, 'Roadmap sync is not configured on this server', 'NOT_CONFIGURED');
    }
    const outcome = await syncRoadmapWithBackoff(d.fetchRoadmap, {
      ...(d.backoffOptions || {}), snapshotStore: d.snapshotStore
    });
    jsonResponse(res, outcome.ok ? 200 : 502, outcome);
  }

  const table = [
    { method: 'GET', pattern: '/api/sprint-waves', handler: handleGetSprintWaves },
    { method: 'POST', pattern: '/api/sprint-waves/validate-disjointness', handler: handleValidateDisjointness },
    { method: 'GET', pattern: '/api/sprint-reports/:version', handler: handleGetSprintReport },
    { method: 'POST', pattern: '/api/sprint-waves/sync', handler: handleSyncWaves },
    { method: 'GET', pattern: '/api/sprint-waves/github-activity', handler: handleGetGithubActivity },
    { method: 'GET', pattern: '/api/roadmap-feed', handler: handleGetRoadmapFeed }
  ].map((entry) => ({ ...entry, ..._compile(entry.pattern) }));

  /**
   * Match and dispatch one request against this router's own table.
   * @param {object} req - A Node `http.IncomingMessage`.
   * @param {object} res - Its `http.ServerResponse`.
   * @returns {Promise<boolean>} Whether this router handled the request.
   */
  async function handle(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = reqUrl(req).pathname;
    for (const entry of table) {
      if (entry.method !== method) continue;
      const match = pathname.match(entry.regex);
      if (!match) continue;
      const params = {};
      entry.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1]); });
      let body = null;
      if (method !== 'GET' && method !== 'HEAD') {
        try {
          body = await parseBody(req);
        } catch (err) {
          errorResponse(res, err.status || 500, err.message, err.code || 'INTERNAL_ERROR', err.extra);
          return true;
        }
      }
      await entry.handler(req, res, params, body);
      return true;
    }
    return false;
  }

  return {
    routes: table.map((entry) => ({ method: entry.method, pattern: entry.pattern })),
    endpoints: table.map((entry) => ({ method: entry.method, pattern: entry.pattern, handler: entry.handler })),
    handle
  };
}

module.exports = { createSprintWaveRouter, FEED_REASONS };
