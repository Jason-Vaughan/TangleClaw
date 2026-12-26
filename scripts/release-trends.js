#!/usr/bin/env node
'use strict';

/**
 * Print the numbers of all releases, from the folder of sprint reports and
 * git (#3398). It reads only; it asks no server and no network.
 *
 *   node scripts/release-trends.js --reports <folder> [--json]
 *
 * The folder holds one folder for each release, `vX.Y.Z/index.html`. The
 * output is one page of Markdown, or with `--json` one row for each release
 * and number. The same folder and the same git history give the same output.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { VERSION, featurePullRequests, readReport, trendRows, trendPage } = require('../lib/v6/release-trends');

const USAGE = 'usage: node scripts/release-trends.js --reports <folder> [--json]';

/**
 * Run git in this checkout.
 * @param {...string} args
 * @returns {string}
 */
function runGit(...args) {
  return execFileSync('git', ['-C', path.join(__dirname, '..'), ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/**
 * The report page of each release in a folder.
 * @param {string} folder
 * @returns {Map<string, string>}
 */
function readReports(folder) {
  const reports = new Map();
  for (const name of fs.readdirSync(folder)) {
    const file = path.join(folder, name, 'index.html');
    if (VERSION.test(name) && fs.existsSync(file)) reports.set(name, fs.readFileSync(file, 'utf8'));
  }
  return reports;
}

/**
 * When each release was tagged.
 * @param {function(...string): string} git
 * @returns {Map<string, number>}
 */
function readTags(git) {
  const lines = git('for-each-ref', 'refs/tags', '--format=%(refname:short) %(creatordate:iso-strict)').split('\n');
  return new Map(lines.map((line) => line.split(' ')).filter(([name]) => VERSION.test(name)).map(([name, at]) => [name, Date.parse(at)]));
}

/**
 * First commit and merge of each listed pull request. One without a merge
 * commit of its own, or without commits, is left out.
 * @param {function(...string): string} git
 * @param {Set<number>} wanted
 * @returns {Map<number, {from: number, to: number}>}
 */
function readBranches(git, wanted) {
  const branches = new Map();
  for (const line of git('log', '--tags', '--merges', '--format=%H%x09%cI%x09%s').split('\n')) {
    const [, merge, at, number] = /^([0-9a-f]+)\t(\S+)\tMerge pull request #(\d+) /.exec(line) || [];
    if (!merge || !wanted.has(Number(number)) || branches.has(Number(number))) continue;
    const commits = git('log', '--no-merges', '--format=%cI', `${merge}^1..${merge}^2`).split('\n').filter(Boolean).map((time) => Date.parse(time));
    if (commits.length > 0) branches.set(Number(number), { from: Math.min(...commits), to: Date.parse(at) });
  }
  return branches;
}

/**
 * @param {string[]} args
 * @param {{git?: function, write?: function(string): void, fail?: function(string): void}} [io] - Tests pass their own.
 * @returns {number} The exit code.
 */
function main(args, io = {}) {
  const { git = runGit, write = (text) => process.stdout.write(text), fail = (text) => process.stderr.write(text) } = io;
  const at = args.indexOf('--reports');
  const folder = at < 0 ? undefined : args[at + 1];
  const rest = args.filter((arg, index) => arg !== '--json' && (at < 0 || (index !== at && index !== at + 1)));
  if (!folder || rest.length > 0) {
    fail(`${USAGE}\n`);
    return 2;
  }
  const reports = readReports(folder);
  if (reports.size === 0) {
    fail(`No sprint reports in ${folder}\n`);
    return 1;
  }
  const wanted = new Set([...reports.values()].flatMap((html) => featurePullRequests(readReport(html).metrics)));
  const rows = trendRows(reports, { tags: readTags(git), branches: readBranches(git, wanted) });
  write(args.includes('--json') ? `${JSON.stringify(rows, null, 2)}\n` : trendPage(rows));
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
