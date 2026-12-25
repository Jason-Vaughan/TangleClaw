'use strict';

/**
 * A fake `gh` for the pull request reads `lib/stranded-check.js` makes (#4039):
 * the repository's name, REST pull request lists, and the checks of one open
 * pull request. Tests describe pull requests in `gh pr list --json`'s shape and
 * this answers each read the way the real command prints it.
 */

const assert = require('node:assert/strict');

/**
 * An exec result for a command that printed `stdout` and succeeded.
 * @param {string} stdout
 * @returns {{exitCode: number, stdout: string, stderr: string, error: null}}
 */
const ok = (stdout) => ({ exitCode: 0, stdout, stderr: '', error: null });

/**
 * A pull request as the module's `--jq` projection of the REST API prints it.
 * @param {object} pr - In `gh pr list --json`'s shape
 * @returns {object}
 */
function toRest(pr) {
  return {
    number: pr.number,
    state: pr.state === 'OPEN' ? 'open' : 'closed',
    merged_at: pr.state === 'MERGED' ? '2026-09-25T10:00:00Z' : null,
    html_url: pr.url,
    ref: pr.headRefName,
    sha: pr.headRefOid
  };
}

/**
 * Which read a `gh` command is.
 * @param {string[]} args
 * @returns {{kind: ('repo'|'open'|'branch'|'checks'|'other'), head?: string, number?: number}}
 */
function readOf(args) {
  if (args[0] === 'pr' && args[1] === 'view') return { kind: 'checks', number: Number(args[2]) };
  if (args[0] !== 'api') return { kind: 'other' };
  const head = args.find((a) => a.startsWith('head='));
  if (head) return { kind: 'branch', head: head.slice('head='.length) };
  if (args.some((a) => /\/pulls\?state=open/.test(a))) return { kind: 'open' };
  if (args.some((a) => /^repos\/[^/]+\/[^/]+$/.test(a))) return { kind: 'repo' };
  return { kind: 'other' };
}

/**
 * Answer one read, or null when it is not one of these.
 * @param {string[]} args - The `gh` arguments
 * @param {object[]} prs - Every pull request GitHub has
 * @param {{asked: string, name?: string, pageSize?: number}} repo - `asked` is the `owner/name` in
 *   `origin`; `name` is what GitHub calls it now; `pageSize` splits the open list into pages
 * @returns {object|null} An exec result
 */
function answer(args, prs, repo) {
  const read = readOf(args);
  const name = repo.name || repo.asked;
  const at = (p) => args.some((a) => a === p || a.startsWith(`${p}?`));
  if (read.kind === 'other') return null;
  if (read.kind === 'checks') {
    assert.equal(args[args.indexOf('--repo') + 1], `github.com/${repo.asked}`, 'the checks read is pinned to origin');
    const pr = prs.find((p) => p.number === read.number);
    return ok(JSON.stringify({ statusCheckRollup: pr.statusCheckRollup }));
  }
  assert.equal(args[args.indexOf('--hostname') + 1], 'github.com', 'every REST read names the host');
  if (read.kind === 'repo') {
    assert.ok(at(`repos/${repo.asked}`), 'the name read is pinned to origin');
    return ok(`${name}\n`);
  }
  assert.ok(at(`repos/${name}/pulls`), 'every pull request read is pinned to origin, by its name now');
  if (read.kind === 'branch') {
    const state = args.find((a) => a.startsWith('state=')).slice('state='.length);
    const found = prs.filter((p) => read.head === `${name.split('/')[0]}:${p.headRefName}` && (state === 'all' || p.state === 'OPEN'));
    return ok(`${JSON.stringify(found.map(toRest))}\n`);
  }
  const open = prs.filter((p) => p.state === 'OPEN').map(toRest);
  const size = repo.pageSize || 100;
  const pages = [];
  for (let i = 0; i === 0 || i < open.length; i += size) pages.push(open.slice(i, i + size));
  // Without `--paginate`, gh prints the first page and says nothing about the rest.
  return ok(`${(args.includes('--paginate') ? pages : pages.slice(0, 1)).map((p) => JSON.stringify(p)).join('\n')}\n`);
}

module.exports = { answer, readOf };
