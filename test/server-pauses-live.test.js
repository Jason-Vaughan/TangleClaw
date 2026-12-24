'use strict';

/*
 * A real server that stood still says so by itself (#4035): in
 * `GET /api/system/health`, which the next release check reads, and in the
 * footer of the Fleet View. Stopping its process is a pause nothing in it can
 * see coming, as a long piece of work on its one thread is.
 */

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { withScratchServer } = require('../scripts/with-scratch-server');

it('a server that stood still says for how long, in its health and in the footer', async () => {
  await withScratchServer(async ({ baseUrl, homeDir }) => {
    /** GET a path as the operator's own page does. */
    const get = async (urlPath) => (await fetch(baseUrl + urlPath, { headers: { Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' } })).json();

    let before = null;
    while (!before) {
      await sleep(20);
      before = (await get('/api/system/health')).pauses; // null until its first samples
    }

    const [, pid] = fs.readFileSync(path.join(homeDir, 'logs', 'tangleclaw.log'), 'utf8').match(/ listening on .* pid=(\d+)/);
    process.kill(Number(pid), 'SIGSTOP');
    await sleep(1500);
    process.kill(Number(pid), 'SIGCONT');

    const { pauses } = await get('/api/system/health');
    assert.ok(pauses.maxMs >= 1400, JSON.stringify(pauses));
    assert.ok(pauses.pausedMs - before.pausedMs >= 1400, `${JSON.stringify(before)}, then ${JSON.stringify(pauses)}`);
    const { health } = (await get('/api/v6/projects/1/telemetry')).metrics;
    assert.match(health.value, /^server paused \d+(\.\d)? s in the last minute$/);
    assert.equal(health.confidence, 'observed');
  });
});
