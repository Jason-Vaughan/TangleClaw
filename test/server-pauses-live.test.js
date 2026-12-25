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
const net = require('node:net');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { withScratchServer } = require('../scripts/with-scratch-server');

it('a server that stood still says for how long, in its health and in the footer', async (t) => {
  // The footer names a part that is down before a pause (#3958), so the scratch
  // server needs a terminal server of its own: its default port is the host's.
  const terminal = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => terminal.listen(0, '127.0.0.1', resolve));
  t.after(() => terminal.close());

  await withScratchServer(async ({ baseUrl, homeDir }) => {
    /** GET a path as the operator's own page does. */
    const get = async (urlPath) => (await fetch(baseUrl + urlPath, { headers: { Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' } })).json();

    const useTerminalPort = (ttydPort) => {
      const file = path.join(homeDir, 'config.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ttydPort }));
    };
    const footerHealth = async () => (await get('/api/v6/projects/1/telemetry')).metrics.health;
    useTerminalPort(terminal.address().port);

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
    const health = await footerHealth();
    assert.match(health.value, /^server paused \d+(\.\d)? s in the last minute$/);
    assert.equal(health.confidence, 'observed');

    useTerminalPort(1); // nothing listens there
    assert.deepEqual(await footerHealth(), { value: 'degraded (terminal)', confidence: 'observed' }, 'what is down now comes before a pause that is over');
  });
});
