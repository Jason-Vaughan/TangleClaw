'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { main } = require('../scripts/trigger-website-release-sync');

const SHA = 'ab'.repeat(20);
const TOKEN = 'offline-only-canary';
const ARGS = ['--tag', 'v6.9.2', '--version', '6.9.2', '--sha', SHA];

function invoke({ args = ARGS, token = TOKEN, response = 204 } = {}) {
  const run = { calls: [], out: '', err: '', destroyed: false };
  const io = {
    stdout: { write: (s) => { run.out += s; } },
    stderr: { write: (s) => { run.err += s; } }
  };
  function request(url, options) {
    const req = new EventEmitter();
    const call = { url, options };
    run.calls.push(call);
    req.destroy = () => { run.destroyed = true; };
    req.end = (body) => {
      call.body = JSON.parse(body);
      if (response === 'timeout') return;
      if (response === 'error') {
        req.emit('error', new Error(`${TOKEN} ${body} transport-detail`));
        return;
      }
      req.emit('response', {
        statusCode: response, headers: { location: 'https://example.net' },
        body: 'response-detail', destroy: () => { run.destroyed = true; }
      });
    };
    return req;
  }
  const env = { WEBSITE_REPO: 'other/repo', GITHUB_TOKEN: 'wrong-token' };
  if (token !== null) env.WEBSITE_SYNC_TOKEN = token;
  run.done = main(args, env, io, request);
  return run;
}

describe('website release dispatch (offline)', () => {
  it('pins a single JSON POST and reports only acceptance', async () => {
    const run = invoke();
    assert.equal(await run.done, 0);
    assert.equal(run.calls.length, 1);
    const { url, options, body } = run.calls[0];
    assert.equal(url, 'https://api.github.com/repos/Jason-Vaughan/TangleClaw-Website/dispatches');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.headers['Content-Length'], Buffer.byteLength(JSON.stringify(body)));
    assert.deepEqual(body, {
      event_type: 'tangleclaw-release-sync',
      client_payload: { tag: 'v6.9.2', version: '6.9.2', sha: SHA, key: 'Jason-Vaughan/TangleClaw-Website@v6.9.2' }
    });
    assert.equal(run.destroyed, true);
    assert.match(run.out, /accepted.*unverified/i);
    assert.equal(run.err, '');
    assert.doesNotMatch(run.out, /offline-only-canary|6\.9\.2|abababab/);
  });

  it('keeps one key per tag even for a changed commit, leaving enforcement to the receiver', async () => {
    async function send(version, sha) {
      const run = invoke({ args: ['--sha', sha, '--version', version, '--tag', `v${version}`] });
      assert.equal(await run.done, 0);
      return run.calls[0].body.client_payload;
    }
    const first = await send('0.0.1', SHA.toUpperCase());
    assert.equal(first.sha, SHA);
    assert.deepEqual(first, await send('0.0.1', SHA));
    const changed = await send('0.0.1', 'c'.repeat(40));
    assert.equal(first.key, changed.key);
    assert.notEqual(first.sha, changed.sha);
    assert.notEqual(first.key, (await send('0.0.2', SHA)).key);
  });

  it('rejects invalid or ambiguous input before either skip or send, without echoing it', async () => {
    const bad = [
      [], ARGS.slice(0, 4), [...ARGS, '--repo', TOKEN], ['--tag', TOKEN, ...ARGS.slice(0, 4)],
      ['--repo', TOKEN, ...ARGS.slice(2)], ['--tag', 'v6.9.3', ...ARGS.slice(2)],
      ['--tag', '6.9.2', ...ARGS.slice(2)],
      ...['6.9', '06.9.2', '6.09.2', '6.9.02', '6.9.2-rc.1', '6.9.2+build', '6.9.2\n'].map(
        (v) => ['--tag', `v${v}`, '--version', v, '--sha', SHA]),
      ...[TOKEN, 'a'.repeat(39), 'a'.repeat(41), '0'.repeat(40), 'g'.repeat(40), SHA + '\n'].map(
        (sha) => [...ARGS.slice(0, 5), sha])
    ];
    for (const args of bad) {
      for (const token of [null, TOKEN]) {
        const run = invoke({ args, token });
        assert.equal(await run.done, 2);
        assert.equal(run.calls.length, 0);
        assert.equal(run.out, '');
        assert.match(run.err, /Invalid release/);
        assert.ok(!run.err.includes(TOKEN));
      }
    }
  });

  it('skips only an absent or empty token and refuses malformed configuration', async () => {
    for (const token of [null, '', '   ', TOKEN + '\r\n']) {
      const run = invoke({ token });
      const skip = !token;
      assert.equal(await run.done, skip ? 0 : 1);
      assert.equal(run.calls.length, 0);
      assert.match(skip ? run.out : run.err, skip ? /skipped.*unverified/i : /invalid.*unverified/i);
      assert.ok(!(run.err + run.out).includes(TOKEN));
    }
  });

  it('never follows a redirect, retries or prints a payload, response or transport error', async () => {
    for (const response of [200, 202, 301, 307, 308, 401, 429, 503, 'error']) {
      const run = invoke({ response });
      assert.equal(await run.done, 1);
      assert.equal(run.calls.length, 1);
      assert.equal(run.out, '');
      assert.match(run.err, /unverified/i);
      assert.doesNotMatch(run.err, /detail|offline-only-canary|6\.9\.2|abababab|client_payload|example\.net/);
    }
  });

  it('aborts a stalled request after ten seconds without retrying', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = invoke({ response: 'timeout' });
    t.mock.timers.tick(9999);
    assert.equal(run.destroyed, false);
    t.mock.timers.tick(1);
    assert.equal(run.destroyed, true);
    assert.equal(await run.done, 1);
    assert.equal(run.calls.length, 1);
    assert.equal(run.out, '');
    assert.match(run.err, /Delivery unverified/);
  });
});
