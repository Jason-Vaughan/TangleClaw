'use strict';

/**
 * The routes that a model picker reads, over HTTP and with a real process for
 * `agy` (#4265). What the lists hold is tested in `engine-models.test.js` and
 * `engine-models-antigravity-and-migrations.test.js`.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
const { createServer } = require('../server');
const { setLevel } = require('../lib/logger');
const { operatorHeaders } = require('./_shared-docs-callers');

setLevel('error');

describe('GET /api/engines/:id/models and /effort, POST /api/engines/:id/models/refresh', () => {
  const kept = {};
  let tmpDir;
  let server;
  let agy;
  let codexList;

  /** Ask the server, and parse its answer. */
  const get = (urlPath, method = 'GET', headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });

  /** Press Refresh, as a page of TangleClaw does. */
  const refresh = (id) => get(`/api/engines/${id}/models/refresh`, 'POST', operatorHeaders(server));

  /** Install a stand-in for `agy` that runs this shell line. */
  const installAgy = (line) => fs.writeFileSync(agy, `#!/bin/sh\n${line}\n`, { mode: 0o755 });

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-engine-models-http-'));
    for (const name of ['PATH', 'CODEX_HOME', 'TANGLECLAW_HOME']) kept[name] = process.env[name];
    process.env.TANGLECLAW_HOME = path.join(tmpDir, 'tangleclaw'); // the list of `agy` is saved there
    store._setBasePath(process.env.TANGLECLAW_HOME);
    store.init();
    server = createServer();
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const bin = path.join(tmpDir, 'bin');
    const codex = path.join(tmpDir, 'codex');
    fs.mkdirSync(bin);
    fs.mkdirSync(codex);
    agy = path.join(bin, 'agy');
    codexList = path.join(codex, 'models_cache.json');
    process.env.PATH = `${bin}${path.delimiter}${kept.PATH}`;
    process.env.CODEX_HOME = codex;
  });

  after(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(kept)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('answers with the list the CLI keeps in its file, and the levels of one of its models', async () => {
    fs.writeFileSync(codexList, JSON.stringify({ fetched_at: new Date().toISOString(), client_version: '0.180.0', account: 'marked-secret', models: [
      { slug: 'gpt-brand-new', display_name: 'Brand New', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'persistent' }] }
    ] }));
    const { status, data } = await get('/api/engines/codex/models');
    assert.equal(status, 200);
    assert.deepEqual(data.models[0], { id: 'gpt-brand-new', label: 'Brand New', available: true, reason: null });
    assert.equal(data.source.kind, 'cli');
    assert.equal(data.source.cliVersion, '0.180.0');
    assert.doesNotMatch(JSON.stringify(data), /marked-secret/);
    const effort = await get('/api/engines/codex/effort?model=gpt-brand-new');
    assert.deepEqual(effort.data.levels.map((level) => level.id), ['low'], 'and not the level TangleClaw does not offer');
  });

  it('runs the CLI again on Refresh, and keeps the last list when that fails', async (t) => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    installAgy('printf "gemini-brand-new\\tBrand New\\n"');
    const first = await refresh('antigravity');
    assert.equal(first.status, 200);
    assert.deepEqual(first.data.models[0], { id: 'gemini-brand-new', label: 'Brand New', available: true, reason: null });
    installAgy('echo marked-secret >&2; exit 7');
    Date.now.mock.mockImplementation(() => now + 60 * 1000);
    const second = await refresh('antigravity');
    assert.equal(second.status, 200);
    assert.equal(second.data.models[0].id, 'gemini-brand-new');
    assert.match(second.data.source.reason, /it failed \(7\)$/);
    assert.doesNotMatch(JSON.stringify(second.data), /marked-secret/);
  });

  it('runs nothing for a request that no page of TangleClaw sent', async () => {
    const ran = path.join(tmpDir, 'agy-ran');
    installAgy(`touch ${ran}`);
    assert.equal((await get('/api/engines/antigravity/models/refresh', 'POST')).status, 403);
    assert.equal(fs.existsSync(ran), false);
  });

  it('refuses an unknown engine and one that is no id', async () => {
    assert.equal((await refresh('not-a-real-engine')).status, 404);
    assert.equal((await refresh('..%2Fx')).status, 400);
  });
});
