'use strict';

/**
 * #3398 — numbers across releases. The expected values of the three real
 * releases are written by hand from their published reports.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { NUMBERS, acceptedFirstTime, openAtOnce, trendRows, trendPage } = require('../lib/v6/release-trends');
const { main } = require('../scripts/release-trends');

/**
 * A report page with a metrics block.
 * @param {object} metrics
 * @param {string} [text]
 * @returns {string}
 */
const page = (metrics, text = '') => `<html><body><p>${text}</p><script type="application/json" id="tc-canonical-metrics">${JSON.stringify(metrics)}</script></body></html>`;

/**
 * The part of a metrics block that is read.
 * @param {[number, number]} issues - Planned and closed.
 * @param {number[]} features - Feature pull requests.
 * @param {number[]} others - The other merged ones.
 * @param {number} files
 * @param {string} first - Time of the first commit.
 * @param {string} released
 * @param {number} stated - The hours the report states.
 * @returns {object}
 */
const block = (issues, features, others, files, first, released, stated) => ({
  completion: { chartered_active_issues: issues[0], state_c_verified_closed_issues: issues[1] },
  diff: { prs_merged: [...features, ...others], feature_prs: features, net_repo_files: files },
  timestamps: { t2_first_branch_commit: first, t6_release_tag_published: released },
  durations: { full_engineering_window_hrs: stated }
});

/** Three published reports, as far as they are read. */
const REAL = {
  'v5.72.0': page(block([15, 15], [2938, 2939, 2940, 2941, 2944, 2954, 2952, 2943, 2942, 2947, 2955, 2957, 2958, 2951], [2959], 96, '2026-11-08T19:36:52Z', '2026-11-09T04:11:09Z', 8.62)),
  'v6.8.3': page(block([10, 10], [3471, 3472, 3474, 3477, 3478, 3498, 3503], [3505], 58, '2026-12-02T10:21:00Z', '2026-12-03T02:15:03Z', 15.95)),
  'v6.8.26': page(block([20, 18], [4275, 4276, 4277, 4278, 4279, 4280, 4282, 4285, 4286, 4287, 4290, 4291, 4292, 4293, 4294, 4297, 4301, 4303, 4304, 4309], [4313, 4314], 144, '2026-12-26T00:49:50Z', '2026-12-26T04:51:05Z', 4.02), 'None of the 20 was sent back.')
};
const NO_GIT = { tags: new Map(), branches: new Map() };
const HOUR = 3600000;

/**
 * The values of one release by number.
 * @param {ReturnType<typeof trendRows>} rows
 * @param {string} release
 * @returns {Object<string, number|string|null>}
 */
const valuesOf = (rows, release) => Object.fromEntries(rows.filter((row) => row.release === release).map((row) => [row.number, row.value]));

describe('numbers across releases (#3398)', () => {
  it('agrees with three published reports', () => {
    const rows = trendRows(new Map(Object.entries(REAL)), NO_GIT);
    const fromReport = (release) => { const all = valuesOf(rows, release); return [all.issuesPlanned, all.issuesClosed, all.pullRequestsMerged, all.filesChanged, all.hoursToRelease, all.acceptedFirstTime]; };
    assert.deepEqual(fromReport('v5.72.0'), [15, 15, 15, 96, 8.6, null]);
    assert.deepEqual(fromReport('v6.8.3'), [10, 10, 8, 58, 15.9, null], 'the report states 15.95 hours, up to the live update');
    assert.deepEqual(fromReport('v6.8.26'), [20, 18, 22, 144, 4, '20 of 20']);
  });

  it('gives one row for each release and number, oldest release first, each with source and definition', () => {
    const rows = trendRows(new Map([...Object.entries(REAL).reverse(), ['notes', 'x'], ['v5.72.0-v5.74.0', 'x']]), NO_GIT);
    assert.equal(rows.length, 3 * NUMBERS.length);
    assert.deepEqual([...new Set(rows.map((row) => row.release))], ['v5.72.0', 'v6.8.3', 'v6.8.26']);
    for (const row of rows) assert.ok(row.source && row.definition, row.number);
    for (const { key } of NUMBERS) assert.equal(new Set(rows.filter((row) => row.number === key).map((row) => row.definition)).size, 1, `${key} means the same everywhere`);
  });

  it('never turns a missing number into 0 or a guess', () => {
    const broken = block([null, '18'], [1], [], -3, 'not a time', '2026-12-26T04:51:05Z', 4);
    const rows = trendRows(new Map([['v1.0.0', '<html><body>No block.</body></html>'], ['v1.0.1', page(broken)], ['v1.0.2', page({})], ['v1.0.3', page(null)]]), NO_GIT);
    for (const row of rows) {
      if (row.release === 'v1.0.1' && row.number === 'pullRequestsMerged') assert.equal(row.value, 1);
      else assert.deepEqual([row.value, row.note.length > 0], [null, true], `${row.release} ${row.number}`);
    }
    assert.equal(rows.find((row) => row.release === 'v1.0.0').note, 'the report has no metrics block');
    assert.equal(rows.find((row) => row.release === 'v1.0.2').note, 'not in the metrics block');
    const real = trendRows(new Map([['v1.0.0', page(block([0, 0], [], [], 0, '2026-12-26T04:00:00Z', '2026-12-26T04:00:00Z', 0))]]), NO_GIT);
    assert.deepEqual(Object.values(valuesOf(real, 'v1.0.0')).slice(0, 5), [0, 0, 0, 0, 0], 'a recorded 0 is a value');
    const turned = trendRows(new Map([['v1.0.0', page(block([1, 1], [], [], 1, '2026-12-26T05:00:00Z', '2026-12-26T04:00:00Z', 1))]]), NO_GIT);
    assert.equal(valuesOf(turned, 'v1.0.0').hoursToRelease, null, 'a release before its first commit is no time');
  });

  it('reads the review count only from the two sentences the reports use', () => {
    const read = (text) => acceptedFirstTime(`<p>${text}</p>`);
    assert.deepEqual(read('38 of the 42 were accepted without being sent back. One was sent back twice.'), { accepted: 38, of: 42 });
    assert.deepEqual(read('<b>38</b> of the <b>42</b> were accepted\n without being sent back.'), { accepted: 38, of: 42 });
    assert.deepEqual(read('None of the 20 was sent back.'), { accepted: 20, of: 20 });
    for (const text of ['4 of the 42 were sent back at least once.', 'Tests on main 44 of 44 green', 'All were accepted without being sent back.', '43 of the 42 were accepted without being sent back.',
      '38 of the 42 were accepted without being sent back. 37 of the 42 were accepted without being sent back.']) assert.equal(read(text), null, text);
  });

  it('counts branches that are open at the same time', () => {
    const at = (from, to) => ({ from: from * HOUR, to: to * HOUR });
    assert.deepEqual(openAtOnce([at(0, 4), at(1, 3), at(2, 10)]), { most: 3, average: 1.4 });
    assert.deepEqual(openAtOnce([at(0, 5), at(5, 10)]), { most: 1, average: 1 }, 'one ends as the other starts');
    assert.equal(openAtOnce([]), null);
    assert.equal(openAtOnce([at(1, 1)]), null);
  });

  it('takes the time between releases from the tag made last before, not from the version before', () => {
    const tags = new Map([['v5.9.1', 24 * HOUR], ['v5.9.0', 0], ['v6.0.0', 30 * HOUR]]);
    const rows = trendRows(new Map([...tags.keys()].map((release) => [release, ''])), { tags, branches: new Map() });
    assert.deepEqual(['v5.9.0', 'v5.9.1', 'v6.0.0'].map((release) => valuesOf(rows, release).hoursSincePrevious), [null, 24, 6]);
    const notes = trendRows(new Map([['v5.9.0', ''], ['v7.0.0', '']]), { tags, branches: new Map() }).filter((row) => row.number === 'hoursSincePrevious').map((row) => row.note);
    assert.deepEqual(notes, ['no earlier tag in git', 'no tag in git']);
  });

  it('shows the page newest first, a missing number as "missing", and says when a branch was not found', () => {
    const branches = new Map([[3471, { from: 0, to: 2 * HOUR }], [3472, { from: HOUR, to: 4 * HOUR }]]);
    const text = trendPage(trendRows(new Map([...Object.entries(REAL), ['v5.0.0', 'No block.']]), { tags: new Map([['v6.8.3', 0], ['v6.8.26', 5 * HOUR]]), branches }));
    const lines = text.split('\n').filter((line) => /^\| v/.test(line));
    assert.deepEqual(lines, [
      '| v6.8.26 | 20 | 18 | 22 | 144 | 4.0 | 5.0 | missing | missing | 20 of 20 |',
      '| v6.8.3 | 10 | 10 | 8 | 58 | 15.9 | missing | 2 (1) | 1.3 (1) | missing |',
      '| v5.72.0 | 15 | 15 | 15 | 96 | 8.6 | missing | missing | missing | missing |'
    ]);
    assert.match(text, /^\(1\) v6\.8\.3: 2 of 7 branches found in git\.$/m);
    assert.match(text, /^3 releases with recorded numbers.+ the report has no metrics block: 1 more\.$/m);
    for (const { label } of NUMBERS) assert.ok(text.includes(`- **${label}:** `), label);
    assert.match(text, /This is not parallel work/);
  });
});

describe('scripts/release-trends.js (#3398)', () => {
  let folder;
  let said;
  const io = () => ({
    write: (text) => { said.out += text; },
    fail: (text) => { said.err += text; },
    git: (...args) => {
      said.git.push(args[0]);
      if (args[0] === 'for-each-ref') return 'v6.8.25 2026-12-25T22:56:06+00:00\nv6.8.26 2026-12-26T04:51:03+00:00\nkeep-this 2026-12-26T01:00:00+00:00\n';
      if (args[1] === '--tags') {
        return ['aaa\t2026-12-26T03:00:00Z\tMerge pull request #4275 from owner/fix/one', 'bbb\t2026-12-26T04:00:00Z\tMerge pull request #4276 from owner/fix/two',
          'ccc\t2026-12-26T04:30:00Z\tMerge pull request #4313 from owner/docs/records', 'ddd\t2026-12-26T04:30:00Z\tMerge branch main into fix/two', ''].join('\n');
      }
      return { 'aaa^1..aaa^2': '2026-12-26T02:00:00Z\n2026-12-26T01:00:00Z\n', 'bbb^1..bbb^2': '2026-12-26T02:30:00Z\n' }[args[3]];
    }
  });

  beforeEach(() => {
    said = { out: '', err: '', git: [] };
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'release-trends-'));
    fs.mkdirSync(path.join(folder, 'v6.8.26'));
    fs.writeFileSync(path.join(folder, 'v6.8.26', 'index.html'), REAL['v6.8.26']);
    fs.mkdirSync(path.join(folder, 'v6.8.28'));
    fs.mkdirSync(path.join(folder, 'assets'));
    fs.writeFileSync(path.join(folder, 'index.html'), 'the hub');
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('reads the folder and git, and prints the same page each time', () => {
    assert.equal(main(['--reports', folder], io()), 0);
    assert.match(said.out, /^\| v6\.8\.26 \| 20 \| 18 \| 22 \| 144 \| 4\.0 \| 5\.9 \| 2 \(1\) \| 1\.2 \(1\) \| 20 of 20 \|$/m);
    assert.equal(said.git.length, 4, 'a pull request that is no feature is not looked up');
    const first = said.out;
    said.out = '';
    main(['--reports', folder], io());
    assert.equal(said.out, first);
  });

  it('prints the rows as JSON', () => {
    assert.equal(main(['--json', '--reports', folder], io()), 0);
    const rows = JSON.parse(said.out);
    assert.equal(rows.length, NUMBERS.length, 'a folder without a report gives no rows');
    assert.deepEqual(rows[0], { release: 'v6.8.26', number: 'issuesPlanned', value: 20, note: '', source: NUMBERS[0].source, definition: NUMBERS[0].definition });
  });

  it('says how it is used, and refuses a folder without reports', () => {
    for (const args of [[], ['--reports'], ['--json'], ['--reports', folder, '--csv']]) {
      said.err = '';
      assert.equal(main(args, io()), 2, args.join(' '));
      assert.match(said.err, /^usage: /);
    }
    fs.rmSync(path.join(folder, 'v6.8.26'), { recursive: true });
    said.err = '';
    assert.equal(main(['--reports', folder], io()), 1);
    assert.match(said.err, /^No sprint reports in /);
    assert.equal(said.out, '');
  });
});
