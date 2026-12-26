'use strict';

/**
 * Numbers across releases (#3398): one row for each release and number, with
 * its source and its definition.
 *
 * Two sources are read: the sprint report of a release, and git. A number that
 * neither of them holds is `null` with the reason, never 0 and never an
 * estimate. A number whose meaning changed from report to report is not taken
 * over; where the times behind it are recorded, it is worked out here again in
 * one way for all releases.
 *
 * Everything here is a function of its input. `scripts/release-trends.js`
 * reads the folder and git.
 *
 * @module lib/v6/release-trends
 */

const { extractJsonAnchor, toPlainText } = require('./sprint-report-validator-v3');

/** A released version, as a report folder and a tag are named. */
const VERSION = /^v\d{1,4}\.\d{1,4}\.\d{1,4}$/;

const HOUR_MS = 3600000;

/** Where a number comes from. */
const SOURCES = Object.freeze({
  report: 'metrics block of the sprint report',
  text: 'text of the sprint report',
  tags: 'git tags',
  branches: 'list of feature pull requests in the sprint report, times from git'
});

/**
 * The numbers, in the order of the table. `definition` says what is counted;
 * it is the same for every release. `decimal` numbers are shown with one.
 */
const NUMBERS = Object.freeze([
  { key: 'issuesPlanned', label: 'Issues planned', source: SOURCES.report, definition: 'Issues that the sprint set out to do.' },
  { key: 'issuesClosed', label: 'Issues closed', source: SOURCES.report, definition: 'Planned issues that were checked and closed at the end of the sprint.' },
  { key: 'pullRequestsMerged', label: 'Pull requests merged', source: SOURCES.report, definition: 'All pull requests of the sprint that were merged, with those for the release itself.' },
  { key: 'filesChanged', label: 'Files changed', source: SOURCES.report, definition: 'Files that differ between this release and the one before.' },
  { key: 'hoursToRelease', decimal: true, label: 'Hours, first commit to release', source: SOURCES.report, definition: 'From the first commit on a branch to the published release, worked out from the two recorded times. The hours that the reports state are not used: some of them end at the live update, some at the release.' },
  { key: 'hoursSincePrevious', decimal: true, label: 'Hours since the release before', source: SOURCES.tags, definition: 'From the tag that was made last before this one to this one.' },
  { key: 'branchesOpenMost', label: 'Branches open at once, most', source: SOURCES.branches, definition: 'The most feature branches that were open at the same time, each from its first commit to its merge. This is not parallel work: a finished branch that waits for its merge counts too.' },
  { key: 'branchesOpenAverage', decimal: true, label: 'Branches open at once, average', source: SOURCES.branches, definition: 'The same, as an average from the first commit to the last merge.' },
  { key: 'acceptedFirstTime', label: 'Accepted without being sent back', source: SOURCES.text, definition: 'Merged feature pull requests that no reviewer sent back, of all merged feature pull requests.' }
]);

/**
 * Oldest version first.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function byVersion(a, b) {
  const left = a.slice(1).split('.').map(Number);
  const right = b.slice(1).split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/**
 * @param {number} value
 * @returns {number} With one decimal.
 */
function oneDecimal(value) {
  return Math.round(value * 10) / 10;
}

/**
 * A recorded count: a whole number from 0 on, else null.
 * @param {unknown} value
 * @returns {number|null}
 */
function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Hours between two recorded times. Null when one is missing or they are in
 * the wrong order.
 * @param {unknown} from - ISO time.
 * @param {unknown} to - ISO time.
 * @returns {number|null}
 */
function hoursBetween(from, to) {
  if (typeof from !== 'string' || typeof to !== 'string') return null;
  const hours = (Date.parse(to) - Date.parse(from)) / HOUR_MS;
  return hours >= 0 ? oneDecimal(hours) : null;
}

/**
 * How many pull requests were accepted without being sent back. Only the two
 * sentences the reports use are read. Reports that contradict themselves give
 * null.
 * @param {string} html
 * @returns {{accepted: number, of: number}|null}
 */
function acceptedFirstTime(html) {
  const text = toPlainText(html).replace(/\s+/g, ' ');
  const found = new Map();
  for (const [, accepted, of] of text.matchAll(/\b(\d+) of the (\d+) were accepted without being sent back\./g)) {
    found.set(`${accepted}/${of}`, { accepted: Number(accepted), of: Number(of) });
  }
  for (const [, of] of text.matchAll(/\bNone of the (\d+) was sent back\./g)) {
    found.set(`${of}/${of}`, { accepted: Number(of), of: Number(of) });
  }
  const [only] = found.values();
  return found.size === 1 && only.accepted <= only.of ? only : null;
}

/**
 * What one report page records.
 * @param {string} html
 * @returns {{metrics: object|null, accepted: {accepted: number, of: number}|null}}
 */
function readReport(html) {
  const anchor = extractJsonAnchor(html, 'tc-canonical-metrics');
  const metrics = anchor.ok && anchor.value && typeof anchor.value === 'object' ? anchor.value : null;
  return { metrics, accepted: acceptedFirstTime(html) };
}

/**
 * The numbers of the feature pull requests a report lists.
 * @param {object|null} metrics
 * @returns {number[]}
 */
function featurePullRequests(metrics) {
  const list = metrics && metrics.diff && Array.isArray(metrics.diff.feature_prs) ? metrics.diff.feature_prs : [];
  return list.map((item) => Number(item && typeof item === 'object' ? item.number : item)).filter(Number.isSafeInteger);
}

/**
 * How many branches were open at the same time.
 * @param {Array<{from: number, to: number}>} branches - First commit and merge, in ms.
 * @returns {{most: number, average: number}|null}
 */
function openAtOnce(branches) {
  if (branches.length === 0) return null;
  // A branch that is merged at the very moment another one starts is not open with it.
  const steps = branches.flatMap(({ from, to }) => [[from, 1], [to, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let most = 0;
  for (const [, step] of steps) {
    open += step;
    most = Math.max(most, open);
  }
  const whole = steps[steps.length - 1][0] - steps[0][0];
  const together = branches.reduce((sum, { from, to }) => sum + to - from, 0);
  return whole > 0 ? { most, average: oneDecimal(together / whole) } : null;
}

/**
 * The values of one release. A value is null when its source does not hold it.
 * @param {string} release
 * @param {{metrics: object|null, accepted: object|null}} report - From {@link readReport}.
 * @param {{tags: Map<string, number>, branches: Map<number, {from: number, to: number}>}} git
 * @returns {Object<string, {value: number|string|null, note: string}>}
 */
function valuesOf(release, report, git) {
  const { metrics, accepted } = report;
  const noBlock = metrics ? 'not in the metrics block' : 'the report has no metrics block';
  const part = (name) => (metrics && metrics[name] && typeof metrics[name] === 'object' ? metrics[name] : {});
  const merged = part('diff').prs_merged;
  const listed = featurePullRequests(metrics);
  const known = listed.map((number) => git.branches.get(number)).filter(Boolean);
  const open = openAtOnce(known);
  const at = git.tags.get(release);
  const before = [...git.tags.values()].filter((time) => time < at);
  const partly = known.length < listed.length ? `${known.length} of ${listed.length} branches found in git` : '';
  const noBranches = listed.length === 0 ? 'the report lists no feature pull requests' : 'no merge commit in git';
  /**
   * @param {number|string|null} value
   * @param {string} missing - Why it is missing, if it is.
   * @param {string} [note] - Said beside a value that is there.
   * @returns {{value: number|string|null, note: string}}
   */
  const cell = (value, missing, note = '') => (value === null ? { value, note: missing } : { value, note });
  return {
    issuesPlanned: cell(count(part('completion').chartered_active_issues), noBlock),
    issuesClosed: cell(count(part('completion').state_c_verified_closed_issues), noBlock),
    pullRequestsMerged: cell(Array.isArray(merged) ? merged.length : null, noBlock),
    filesChanged: cell(count(part('diff').net_repo_files), noBlock),
    hoursToRelease: cell(hoursBetween(part('timestamps').t2_first_branch_commit, part('timestamps').t6_release_tag_published), noBlock),
    hoursSincePrevious: cell(before.length > 0 ? oneDecimal((at - Math.max(...before)) / HOUR_MS) : null, at === undefined ? 'no tag in git' : 'no earlier tag in git'),
    branchesOpenMost: cell(open && open.most, noBranches, partly),
    branchesOpenAverage: cell(open && open.average, noBranches, partly),
    acceptedFirstTime: cell(accepted && `${accepted.accepted} of ${accepted.of}`, 'the report does not count it')
  };
}

/**
 * All rows: one for each release and number, oldest release first.
 * @param {Map<string, string>} reports - Report page by release.
 * @param {{tags: Map<string, number>, branches: Map<number, {from: number, to: number}>}} git
 * @returns {Array<{release: string, number: string, value: number|string|null, note: string, source: string, definition: string}>}
 */
function trendRows(reports, git) {
  return [...reports.keys()].filter((release) => VERSION.test(release)).sort(byVersion).flatMap((release) => {
    const values = valuesOf(release, readReport(reports.get(release)), git);
    return NUMBERS.map(({ key, source, definition }) => ({ release, number: key, ...values[key], source, definition }));
  });
}

/**
 * The rows as one page of Markdown: a table with the releases that have a
 * metrics block, newest first, then what each number means.
 * @param {ReturnType<typeof trendRows>} rows
 * @returns {string}
 */
function trendPage(rows) {
  const releases = new Map();
  for (const row of rows) {
    if (!releases.has(row.release)) releases.set(row.release, {});
    releases.get(row.release)[row.number] = row;
  }
  const inBlock = NUMBERS.filter((number) => number.source === SOURCES.report).map((number) => number.key);
  const shown = [...releases].filter(([, cells]) => inBlock.some((key) => cells[key].value !== null)).reverse();
  const decimals = new Set(NUMBERS.filter((number) => number.decimal).map((number) => number.key));
  const notes = [];
  /**
   * One cell; a note beside a value becomes a numbered remark under the table.
   * @param {{number: string, value: number|string|null, note: string}} row
   * @param {string} release
   * @returns {string}
   */
  const text = (row, release) => {
    if (row.value === null) return 'missing';
    const value = decimals.has(row.number) ? row.value.toFixed(1) : String(row.value);
    if (!row.note) return value;
    const remark = `${release}: ${row.note}.`;
    if (!notes.includes(remark)) notes.push(remark);
    return `${value} (${notes.indexOf(remark) + 1})`;
  };
  const left = releases.size - shown.length;
  return [
    '# Numbers across releases',
    '',
    `${shown.length} releases with recorded numbers, newest first. "missing" means that nobody recorded the number; it is not 0.`
      + (left > 0 ? ` Not in this table, because the report has no metrics block: ${left} more.` : ''),
    '',
    `| Release | ${NUMBERS.map((number) => number.label).join(' | ')} |`,
    `|---|${'---:|'.repeat(NUMBERS.length)}`,
    ...shown.map(([release, cells]) => `| ${release} | ${NUMBERS.map(({ key }) => text(cells[key], release)).join(' | ')} |`),
    '',
    ...(notes.length > 0 ? [...notes.map((note, at) => `(${at + 1}) ${note}`), ''] : []),
    '## What the numbers mean',
    '',
    ...NUMBERS.map((number) => `- **${number.label}:** ${number.definition} Source: ${number.source}.`),
    ''
  ].join('\n');
}

module.exports = { NUMBERS, VERSION, acceptedFirstTime, featurePullRequests, openAtOnce, readReport, trendRows, trendPage };
