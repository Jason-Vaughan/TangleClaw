'use strict';

/*
 * The roadmap feed's issue and release reads over REST (#4039): the same rows
 * `gh issue list` and `gh release list` give, without the GraphQL points every
 * session on the same account shares. `child_process.execFile` is replaced, so
 * the real default deps run against a fake `gh` and nothing is spawned.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

/**
 * Load lib/roadmap-feed.js against a fake `gh`.
 * @param {object} t - The node:test context, which restores the fake afterwards
 * @param {(args: string[]) => *} respond - The JSON a command prints; a thrown error is a failed command
 * @returns {{deps: object, calls: string[][]}}
 */
function withGh(t, respond) {
  const calls = [];
  t.mock.method(require('node:child_process'), 'execFile', (file, args, opts, cb) => {
    calls.push(args);
    let printed;
    try { printed = respond(args); } catch (err) { return setImmediate(cb, err); }
    return setImmediate(cb, null, JSON.stringify(printed));
  });
  const id = require.resolve('../lib/roadmap-feed');
  delete require.cache[id];
  t.after(() => { delete require.cache[id]; });
  return { deps: require('../lib/roadmap-feed').defaultDeps(), calls };
}

/**
 * One row of GitHub's REST issue list, as the module's projection prints it.
 * @param {number} number
 * @param {object} [over]
 * @returns {object}
 */
const row = (number, over) => ({
  number, title: `issue ${number}`, state: 'open', state_reason: null, milestone: null,
  html_url: `https://github.com/example/sandbox/issues/${number}`, updated_at: '2026-12-24T00:00:00Z', pull: false, ...over
});

/**
 * Answer REST list pages from one list of rows, newest first.
 * @param {object[]} rows
 * @returns {(args: string[]) => object[]}
 */
const pagesOf = (rows) => (args) => {
  const url = new URL(args[1], 'https://api.github.com');
  const [size, page] = [Number(url.searchParams.get('per_page')), Number(url.searchParams.get('page'))];
  return rows.slice((page - 1) * size, page * size);
};

describe('roadmap feed over REST (#4039)', () => {
  it('gives an issue in the shape `gh issue list --json` prints', async (t) => {
    const { deps } = withGh(t, pagesOf([
      row(3), row(2, { state: 'closed', state_reason: 'not_planned', milestone: { number: 172, title: 'v6.8.24' } }), row(1, { state: 'closed', state_reason: 'completed' })
    ]));
    const url = (n) => `https://github.com/example/sandbox/issues/${n}`;
    const updatedAt = '2026-12-24T00:00:00Z';
    assert.deepEqual(await deps.listIssues(), [
      { number: 3, title: 'issue 3', state: 'OPEN', stateReason: '', milestone: null, url: url(3), updatedAt },
      { number: 2, title: 'issue 2', state: 'CLOSED', stateReason: 'NOT_PLANNED', milestone: { number: 172, title: 'v6.8.24' }, url: url(2), updatedAt },
      { number: 1, title: 'issue 1', state: 'CLOSED', stateReason: 'COMPLETED', milestone: null, url: url(1), updatedAt }
    ]);
  });

  it('reads past the pull requests REST mixes in, to the newest 300 issues in order, and stops there', async (t) => {
    const rows = Array.from({ length: 1000 }, (_, i) => row(1000 - i, { pull: i % 3 === 0 }));
    const { deps, calls } = withGh(t, pagesOf(rows));
    const issues = await deps.listIssues();
    assert.deepEqual(issues.map((i) => i.number), rows.filter((r) => !r.pull).slice(0, 300).map((r) => r.number));
    assert.equal(calls.length, 6);
    assert.ok(calls.every((args) => args[0] === 'api' && args[1] !== 'graphql'), 'no GraphQL');
    assert.ok(calls.every((args) => /[?&]state=all(&|$)/.test(args[1])), 'closed issues too');
  });

  it('stops at the end of a small repository', async (t) => {
    const { deps, calls } = withGh(t, pagesOf([row(2), row(1)]));
    assert.equal((await deps.listIssues()).length, 2);
    assert.equal(calls.length, 3);
  });

  it('lists an issue once when a new one pushed it onto the next page', async (t) => {
    const rows = Array.from({ length: 150 }, (_, i) => row(150 - i));
    const { deps } = withGh(t, (args) => (/page=2$/.test(args[1]) ? rows.slice(99) : pagesOf(rows)(args)));
    const numbers = (await deps.listIssues()).map((i) => i.number);
    assert.deepEqual(numbers, rows.map((r) => r.number));
  });

  it('asks `gh issue list` when the pages hold too few issues, rather than return a short list', async (t) => {
    const rows = Array.from({ length: 2000 }, (_, i) => row(2000 - i, { pull: i % 10 !== 0 }));
    const listed = [{ number: 1, state: 'OPEN' }];
    const { deps, calls } = withGh(t, (args) => (args[0] === 'issue' ? listed : pagesOf(rows)(args)));
    assert.deepEqual(await deps.listIssues(), listed);
    assert.equal(calls.filter((args) => args[0] === 'api').length, 12);
    assert.deepEqual(calls.at(-1), ['issue', 'list', '--state', 'all', '--limit', '300', '--json', 'number,title,state,stateReason,milestone,url,updatedAt']);
  });

  it('fails when one page fails, so the feed serves its last good copy and not a list with a hole', async (t) => {
    const rows = Array.from({ length: 300 }, (_, i) => row(300 - i));
    const { deps } = withGh(t, (args) => {
      if (/page=2$/.test(args[1])) throw new Error('HTTP 502');
      return pagesOf(rows)(args);
    });
    await assert.rejects(deps.listIssues(), /HTTP 502/);
  });

  it('reads the newest 200 releases and no more', async (t) => {
    const tags = Array.from({ length: 250 }, (_, i) => ({ tagName: `v1.0.${250 - i}` }));
    const { deps, calls } = withGh(t, pagesOf(tags));
    assert.deepEqual(await deps.listReleases(), tags.slice(0, 200));
    assert.equal(calls.length, 2);
    assert.ok(calls.every((args) => args[0] === 'api' && args[1].startsWith('/repos/{owner}/{repo}/releases?')));
  });

  it('reads one page of releases when one holds them all', async (t) => {
    const { deps, calls } = withGh(t, pagesOf([{ tagName: 'v1.0.0' }]));
    assert.deepEqual(await deps.listReleases(), [{ tagName: 'v1.0.0' }]);
    assert.equal(calls.length, 1);
  });

  it('keeps pull requests on `gh pr list`: REST has no review decision and no closing references', async (t) => {
    const { deps, calls } = withGh(t, () => []);
    await deps.listPulls();
    assert.deepEqual(calls[0].slice(0, 2), ['pr', 'list']);
    assert.match(calls[0].at(-1), /reviewDecision,closingIssuesReferences/);
  });
});
