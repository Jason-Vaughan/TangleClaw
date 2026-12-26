'use strict';

/**
 * Where the Reports tab's version and numbers come from when no car of the
 * current sprint is on record (#4310): neither a wave run nor a car table in
 * the lane queue. The fleet still has the sprint's own report, the roadmap and
 * the live GitHub feed, and each of them states some of the numbers.
 *
 * Pure: the caller reads the files and passes their contents in. A number that
 * no source states is null, which the tab draws as a dash, never as a zero.
 */

const { extractJsonAnchor } = require('./sprint-report-validator-v3');

const VERSION_RE = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

/**
 * A version without its leading `v`, or null for anything that is not `X.Y.Z`.
 * @param {*} version
 * @returns {string|null}
 */
function bareVersion(version) {
  return typeof version === 'string' && VERSION_RE.test(version.trim()) ? version.trim().replace(/^v/, '') : null;
}

/**
 * The newest of a list of versions, as `vX.Y.Z`. Entries that are not a single
 * version (a retrospective's range, a two-part number) are passed over.
 * @param {Array<*>} versions
 * @returns {string|null}
 */
function newestVersion(versions) {
  const parts = (v) => v.split('.').map(Number);
  let best = null;
  for (const version of Array.isArray(versions) ? versions : []) {
    const bare = bareVersion(version);
    if (!bare) continue;
    if (best === null) { best = bare; continue; }
    const a = parts(bare);
    const b = parts(best);
    const at = a.findIndex((n, i) => n !== b[i]);
    if (at !== -1 && a[at] > b[at]) best = bare;
  }
  return best === null ? null : `v${best}`;
}

/**
 * The entry of a `releases` list that is for `version`, written with or
 * without a leading `v`.
 * @param {*} releases - A roadmap's or the live feed's `releases`.
 * @param {string|null} version
 * @returns {object|null}
 */
function releaseFor(releases, version) {
  const bare = bareVersion(version);
  if (!bare || !Array.isArray(releases)) return null;
  return releases.find((r) => r && bareVersion(String(r.version)) === bare) || null;
}

/**
 * The `#tc-canonical-metrics` block of a report, when it is about `version`.
 * @param {string|null} reportHtml
 * @param {string} version
 * @returns {object|null}
 */
function _metricsOf(reportHtml, version) {
  if (typeof reportHtml !== 'string') return null;
  const anchor = extractJsonAnchor(reportHtml, 'tc-canonical-metrics');
  const value = anchor.ok ? anchor.value : null;
  return value && typeof value === 'object' && bareVersion(value.version) === bareVersion(version) ? value : null;
}

/**
 * The eight hero numbers of a sprint with no car on record (#4310), each from
 * the first source that states it: the sprint's own report, then the live
 * GitHub feed for the issues closed, and the roadmap's trains for the waves.
 * @param {object} sources
 * @param {string} sources.version - The sprint the numbers are for.
 * @param {string|null} [sources.reportHtml] - Its `sprint-reports/vX.Y.Z/index.html`.
 * @param {object|null} [sources.roadmapData] - The fleet's `roadmap2-data.json`.
 * @param {object|null} [sources.feedDoc] - The live feed, only when it is of the fleet's own repository.
 * @param {string|null} [sources.releaseCommit]
 * @returns {{issuesClosed: (number|null), builderPRs: (number|null), waves: (number|null), fileCollisions: null,
 *   reviewRounds: null, cycleTimeHours: null, netLOC: (number|null), releaseCommit: (string|null)}}
 */
function recordedHeroKpis(sources) {
  const { version, reportHtml, roadmapData, feedDoc, releaseCommit } = sources;
  const metrics = _metricsOf(reportHtml, version) || {};
  const completion = metrics.completion || {};
  const diff = metrics.diff || {};
  const live = releaseFor(feedDoc && feedDoc.releases, version);
  const planned = releaseFor(roadmapData && roadmapData.releases, version);

  let issuesClosed = null;
  if (Number.isInteger(completion.state_c_verified_closed_issues)) issuesClosed = completion.state_c_verified_closed_issues;
  else if (live && Array.isArray(live.issues)) issuesClosed = live.issues.filter((i) => i && i.state === 'closed').length;

  const added = diff.net_repo_insertions;
  const removed = diff.net_repo_deletions;
  return {
    issuesClosed,
    builderPRs: Array.isArray(diff.feature_prs) ? diff.feature_prs.length : null,
    waves: planned && Array.isArray(planned.trains) && planned.trains.length ? planned.trains.length : null,
    fileCollisions: null,
    reviewRounds: null,
    cycleTimeHours: null,
    netLOC: Number.isInteger(added) && Number.isInteger(removed) ? added - removed : null,
    releaseCommit: typeof releaseCommit === 'string' && releaseCommit ? releaseCommit : null
  };
}

module.exports = { newestVersion, releaseFor, recordedHeroKpis };
