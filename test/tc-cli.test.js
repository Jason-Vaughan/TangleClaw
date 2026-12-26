'use strict';

/**
 * The `tc` in-pane CLI vertical slice (ambient-awareness Chunk 02).
 *
 * The architecture under test, end to end: TangleClaw injects PATH + identity
 * env into every launched pane; a dependency-free `bin/tc` asks the server
 * `GET /api/tc/whoami`; the GET itself records an awareness receipt, so "this
 * session never became aware" is a detectable state instead of a silent one.
 * Failure honesty is load-bearing throughout: a pane without the env, a dead
 * server, and a disabled capability must all SAY SO — an agent that cannot
 * discover it lacks a tool will improvise one (the fabrication that opened
 * the plan).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFile, spawnSync } = require('node:child_process');

/**
 * Run bin/tc asynchronously. The in-process test server answers on THIS event
 * loop, so a sync spawn would deadlock: the child waits on the server while
 * the server waits on the loop the sync wait is blocking.
 * @param {string[]} args
 * @param {object} env
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
function runTc(args, env) {
  return new Promise((resolve) => {
    execFile(TC_BIN, args, { env: { TANGLECLAW_HOME: baseDir(), ...env }, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const medusaRegistry = require('../lib/medusa-registry');
const { createServer } = require('../server');
const { baseDir } = require('../lib/tangleclaw-home');
const { outsidePane } = require('./_tc-env');
const { bindProject } = require('./_shared-docs-callers');

const TC_BIN = path.join(__dirname, '..', 'bin', 'tc');

/** Same request helper shape as the other api-*.test.js files. */
function request(server, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      // A fresh connection per request (#1960). Node 22's default agent keeps
      // sockets alive, and these tests spend seconds in synchronous `tc` spawns
      // between requests. Reusing an idle pooled socket the server is closing
      // is the race Node documents as ECONNRESET with `req.reusedSocket`. A test
      // gains nothing from keep-alive, so it takes none.
      { hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed, reusedSocket: req.reusedSocket });
        });
      }
    );
    req.on('error', (err) => {
      // If a reset ever recurs, say which kind it was: a reused socket (the
      // keep-alive race) or a fresh one (something else, such as a port collision).
      err.message += ` [#1960 diagnostics: reusedSocket=${req.reusedSocket}, `
        + `local=${req.socket && req.socket.localPort}, remote=${addr.port}]`;
      reject(err);
    });
    req.end();
  });
}

describe('tc CLI vertical slice (ambient-awareness Chunk 02)', () => {
  let tmpDir;
  let server;
  let project;
  let apiOrigin;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cli-'));
    store._setBasePath(tmpDir);
    store.init();
    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
    const projDir = path.join(projectsDir, 'tc-cli-proj');
    fs.mkdirSync(projDir, { recursive: true });
    project = store.projects.create({ name: 'tc-cli-proj', path: projDir, engine: 'antigravity' });

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    apiOrigin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('GET /api/tc/whoami', () => {
    it('answers identity + capabilities and records the receipt in the same call', async () => {
      const res = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.project, { id: project.id, name: 'tc-cli-proj' });
      assert.match(res.body.api.origin, /^https?:\/\/localhost:\d+$/);
      assert.ok(res.body.operator.host, 'the operator host is reported');
      assert.notEqual(res.body.operator.host, 'localhost', 'operator links never use localhost');
      assert.equal(res.body.receiptRecorded, true);

      const receipts = store.awarenessReceipts.listForProject(project.id);
      assert.equal(receipts.length, 1, 'the GET itself is the receipt');
      assert.equal(receipts[0].verb, 'whoami');
    });

    it('reports capability ABSENCE honestly: a non-opted-in switchboard says you cannot message', async () => {
      const res = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
      const sb = res.body.capabilities.find((c) => c.id === 'switchboard');
      assert.equal(sb.enabled, false);
      assert.match(sb.detail, /CANNOT message/i, 'absence is stated, not omitted');
      assert.match(sb.detail, /rather than improvising/,
        'the anti-fabrication instruction rides the absence');
    });

    it('resolves the LIVE registry binding even when the caller\'s own claim is empty/stale (#2153)', async () => {
      store.projectConfig.save(project.path, { medusaEnabled: true });
      const bound = bindProject(project);
      const registered = medusaRegistry.ensureWorkspaceId(project.path, bound.sessionId, 'tc-cli-proj');
      try {
        // No ?workspaceId= at all — the pane's env var reads empty/stale, as
        // it does for a window after a session restart (the reported bug).
        const res = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.workspaceId, registered,
          'the live registry binding is reported, not a false absence');
        const sb = res.body.capabilities.find((c) => c.id === 'switchboard');
        assert.equal(sb.enabled, true, 'switchboard is NOT falsely reported disabled');
        assert.match(sb.detail, new RegExp(registered.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

        // A stale claim disagreeing with the registry: the registry still wins.
        const res2 = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}&workspaceId=stale-ws-id`);
        assert.equal(res2.status, 200);
        assert.equal(res2.body.workspaceId, registered, 'the registry outranks a stale caller claim');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
        store.projectConfig.save(project.path, { medusaEnabled: false });
      }
    });

    it('a resolved session with no registry binding reports workspaceId null, never a stale claim (R-Gate round 2)', async () => {
      store.projectConfig.save(project.path, { medusaEnabled: true });
      const bound = bindProject(project);
      try {
        // No ensureWorkspaceId call: the registry has nothing recorded for
        // this session — the exact state right after a session starts,
        // before Medusa first mints it an id. The real send path needs a
        // live listener for this session (lib/medusa.js), so a stale claim
        // must not make whoami advertise a binding that cannot work.
        const res = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}&workspaceId=stale-ws-id`);
        assert.equal(res.status, 200);
        assert.equal(res.body.workspaceId, null,
          'an absent registry entry for a resolved session must not fall back to the caller\'s stale claim');
        const sb = res.body.capabilities.find((c) => c.id === 'switchboard');
        assert.equal(sb.enabled, false,
          'switchboard reports disabled rather than advertising a binding the send path cannot corroborate');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
        store.projectConfig.save(project.path, { medusaEnabled: false });
      }
    });

    it('an unresolvable project still records a receipt — the signal is "the CLI was invoked at all"', async () => {
      const before2 = store.awarenessReceipts.listForProject(project.id).length;
      const res = await request(server, 'GET', '/api/tc/whoami?projectId=999999');
      assert.equal(res.status, 200);
      assert.equal(res.body.project, null);
      assert.match(res.body.unresolved, /did not resolve/);
      // Receipt recorded with a null project — count it via a direct query.
      const row = store.getDb().prepare(
        "SELECT COUNT(*) AS n FROM awareness_receipts WHERE project_id IS NULL AND verb = 'whoami'"
      ).get();
      assert.ok(row.n >= 1, 'the invocation itself is recorded even when identity fails');
      assert.equal(store.awarenessReceipts.listForProject(project.id).length, before2,
        'and it is not misattributed to a real project');
    });

    it('still answers when the receipt write fails — loud in the log, honest in the body', async () => {
      // The receipt is the point of the endpoint, but the caller still
      // deserves its identity: a broken ledger must not turn whoami into a
      // 500, and the body must not claim a receipt that was not written.
      const original = store.awarenessReceipts.record;
      store.awarenessReceipts.record = () => { throw new Error('ledger on fire'); };
      try {
        const res = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.project, { id: project.id, name: 'tc-cli-proj' });
        assert.equal(res.body.receiptRecorded, false, 'the body does not fabricate a receipt');
      } finally {
        store.awarenessReceipts.record = original;
      }
    });

    it('role=master answers the Master identity and records a role-attributed receipt (#1141)', async () => {
      const res = await request(server, 'GET', '/api/tc/whoami?role=master');
      assert.equal(res.status, 200);
      assert.equal(res.body.role, 'master');
      assert.equal(res.body.project, null);
      assert.equal(res.body.receiptRecorded, true);
      const readApi = res.body.capabilities.find((c) => c.id === 'read-api');
      assert.ok(readApi && readApi.enabled, 'the Read API roster row ships');
      assert.match(readApi.detail, /\/api\/awareness/);
      assert.match(readApi.detail, /\/api\/shared-docs \(send x-tangleclaw-role: master and x-tangleclaw-launch-id: \$TANGLECLAW_LAUNCH_ID\)/,
        'the Master is told how its shared-docs reads bind (#1626)');
      const checkouts = res.body.capabilities.find((c) => c.id === 'checkouts');
      assert.ok(checkouts && checkouts.enabled, 'the Master is told about the fleet checkout view (#1678)');
      assert.match(checkouts.detail, /tc freshness/);
      const sb = res.body.capabilities.find((c) => c.id === 'switchboard');
      assert.equal(sb.enabled, false, 'switchboard absence stays honest for a default master');
      const row = store.getDb().prepare(
        "SELECT COUNT(*) AS n FROM awareness_receipts WHERE role = 'master'"
      ).get();
      assert.ok(row.n >= 1, 'the receipt carries the master role');
    });

    it('a claimed project outranks a role claim — the role is noise on a project pane', async () => {
      const res = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}&role=master`);
      assert.equal(res.status, 200);
      assert.equal(res.body.role, undefined, 'no master identity for a resolved project');
      assert.deepEqual(res.body.project, { id: project.id, name: 'tc-cli-proj' });
      const receipts = store.awarenessReceipts.listForProject(project.id);
      assert.equal(receipts[0].role, null, 'the receipt stays project-attributed, role NULL');
    });

    it('a junk role records as NULL — junk must not grow the role vocabulary', async () => {
      await request(server, 'GET', '/api/tc/whoami?role=admin');
      const row = store.getDb().prepare(
        "SELECT COUNT(*) AS n FROM awareness_receipts WHERE role = 'admin'"
      ).get();
      assert.equal(row.n, 0);
    });

    it('the SPAWNED tc under TANGLECLAW_ROLE=master renders the Master identity and mints a role receipt (Critic R-1)', async () => {
      // The CLI slice for real: bin/tc must send the x-tangleclaw-role header
      // (no project id in this env) and renderWhoami must take the master
      // branch. Deleting either leaves this red.
      store.getDb().prepare("DELETE FROM awareness_receipts WHERE role = 'master'").run();
      const res = await runTc(['whoami'], {
        PATH: process.env.PATH, TANGLECLAW_API: apiOrigin, TANGLECLAW_ROLE: 'master'
      });
      assert.equal(res.code, 0, res.stderr);
      // This pane carries the role and no launch id, so the Master branch is
      // rendered as a claim: only a launch id the live Master pane holds makes
      // it "You are" (#2233, `test/tc-pane-identity.test.js`).
      assert.match(res.stdout, /^LAUNCH BINDING ABSENT/);
      assert.match(res.stdout, /You claim to be the Project Master\. TangleClaw has not verified that\./);
      assert.doesNotMatch(res.stdout, /TangleClaw-managed session of project/);
      const row = store.getDb().prepare(
        "SELECT COUNT(*) AS n FROM awareness_receipts WHERE role = 'master' AND source = 'tc-cli'"
      ).get();
      assert.ok(row.n >= 1, 'the spawned binary\'s header minted the master receipt');
    });

    it('the DISPATCHER carries the role on non-whoami verbs — and a claimed project outranks it there too (Critic R-2)', async () => {
      store.getDb().prepare("DELETE FROM awareness_receipts WHERE role = 'master'").run();
      // Role alone through the dispatcher path: a master receipt.
      await request(server, 'GET', '/api/tc/sessions', {
        'x-tangleclaw-cli': 'tc', 'x-tangleclaw-verb': 'sessions', 'x-tangleclaw-role': 'master'
      });
      let row = store.getDb().prepare("SELECT COUNT(*) AS n FROM awareness_receipts WHERE role = 'master'").get();
      assert.equal(row.n, 1, 'a role-only dispatcher invocation attributes to the Master');
      // Role BESIDE a resolved project: the shared writer must gate it to
      // NULL, or env leakage mints a false Master `confirmed` on every verb —
      // the converged three-reviewer finding.
      await request(server, 'GET', '/api/tc/sessions', {
        'x-tangleclaw-cli': 'tc', 'x-tangleclaw-verb': 'sessions',
        'x-tangleclaw-role': 'master', 'x-tangleclaw-project-id': String(project.id)
      });
      row = store.getDb().prepare("SELECT COUNT(*) AS n FROM awareness_receipts WHERE role = 'master'").get();
      assert.equal(row.n, 1, 'a claimed project outranks the role claim at the shared writer');
    });

    it('never leaks the M2M service token, even when the gate is enabled', async () => {
      const config = store.config.load();
      const prevEnabled = config.serviceTokenEnabled;
      const prevToken = config.serviceToken;
      config.serviceTokenEnabled = true;
      config.serviceToken = 'tc_live_secret_881122';
      store.config.save(config);
      try {
        const res = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
        assert.ok(!JSON.stringify(res.body).includes('tc_live_secret_881122'),
          'whoami is identity, not a credential dispenser');
      } finally {
        const restore = store.config.load();
        restore.serviceTokenEnabled = prevEnabled;
        restore.serviceToken = prevToken;
        store.config.save(restore);
      }
    });
  });

  describe('bin/tc (spawned for real)', () => {
    it('whoami renders identity and capabilities from a live server', async () => {
      // A pane TangleClaw launched carries its launch id, and whoami says "you
      // are" only for a binding the server verifies (#2233). The session is
      // ended afterwards so no other case in this file finds one active.
      const bound = bindProject(project);
      let res;
      try {
        res = await runTc(['whoami'], {
          ...outsidePane(process.env),
          TANGLECLAW_API: apiOrigin,
          TANGLECLAW_PROJECT_ID: String(project.id),
          TANGLECLAW_LAUNCH_ID: bound.launchId,
          TANGLECLAW_WORKSPACE_ID: 'ws-test-1'
        });
      } finally {
        store.sessions.kill(bound.sessionId, 'test');
      }
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stdout, /TangleClaw-managed session of project "tc-cli-proj"/);
      assert.match(res.stdout, new RegExp(`Launch binding: verified \\(session ${bound.sessionId} is this project's current session\\)`));
      assert.match(res.stdout, new RegExp(`numeric project id ${project.id}`));
      assert.match(res.stdout, /Capabilities:/);
      assert.match(res.stdout, /\[--\] switchboard/, 'a disabled capability renders as absent, not missing');
    });

    it('fails LOUDLY with no TangleClaw environment (exit 1, says what is missing)', () => {
      // A home of the test's own and not one TangleClaw variable: starting `tc`
      // refreshes its staged copy under whatever home it finds (#3967).
      const res = spawnSync(TC_BIN, ['whoami'], {
        env: { PATH: process.env.PATH, HOME: tmpDir }, encoding: 'utf8'
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /TANGLECLAW_API is not set/);
      assert.match(res.stderr, /not launched under TangleClaw/);
    });

    it('fails LOUDLY when the server is unreachable (exit 2, names the URL, warns against improvising)', () => {
      const res = spawnSync(TC_BIN, ['whoami'], {
        env: { PATH: process.env.PATH, TANGLECLAW_HOME: baseDir(), TANGLECLAW_API: 'http://127.0.0.1:1', TANGLECLAW_PROJECT_ID: '1' },
        encoding: 'utf8'
      });
      assert.equal(res.status, 2);
      assert.match(res.stderr, /\[API_UNREACHABLE_FROM_CONTEXT\]/, 'a stable code, in front of the prose');
      assert.match(res.stderr, /the TangleClaw API at http:\/\/127\.0\.0\.1:1\/api\/tc\/whoami\S* is unreachable from this execution context/);
      assert.match(res.stderr, /say so instead of improvising/);
      // #1150: a Codex sandbox blocks loopback while the host service is
      // healthy; "the server may be down" was relayed to the operator as an
      // outage. The message says what was measured and what to do next.
      assert.doesNotMatch(res.stderr, /server may be down/i, 'a failed fetch from here is not an outage verdict');
      assert.match(res.stderr, /not proof the server is down/);
      assert.match(res.stderr, /managed sandbox/);
      assert.match(res.stderr, /host-context check/);
    });

    it('says that a connection was blocked on this side, not that the server is unreachable (#4344)', () => {
      // A sandbox answers EPERM, a server that is down ECONNREFUSED. No sandbox here, so the fetch is a stand-in.
      const stub = path.join(tmpDir, 'blocked-fetch.js');
      fs.writeFileSync(stub, `globalThis.fetch = async () => {
        const one = Object.assign(new Error('connect EPERM'), { code: 'EPERM' });
        const cause = process.env.BLOCKED_AS === 'several' ? new AggregateError([one, one]) : one;
        throw Object.assign(new TypeError('fetch failed'), { cause });
      };`);
      for (const as of ['one', 'several']) {
        const res = spawnSync(TC_BIN, ['whoami'], {
          env: { PATH: process.env.PATH, TANGLECLAW_HOME: baseDir(), TANGLECLAW_API: 'http://localhost:1', TANGLECLAW_PROJECT_ID: '1', NODE_OPTIONS: `--require ${JSON.stringify(stub)}`, BLOCKED_AS: as },
          encoding: 'utf8'
        });
        assert.equal(res.status, 2, res.stderr);
        assert.match(res.stderr, /\[API_UNREACHABLE_FROM_CONTEXT\]/, 'the code callers know stays');
        assert.match(res.stderr, /blocked before it reached the server \(EPERM\), most likely by the engine's sandbox/);
        assert.match(res.stderr, /Run the `tc` command alone, not joined with other commands/);
        assert.match(res.stderr, /the engine's own approval question/);
        assert.doesNotMatch(res.stderr, /launchd|Bypass|network_access|config|rules|settings/i, 'a session is never told to change its own mode, settings or rules');
      }
    });

    it('an unknown verb exits 1 with usage', () => {
      const res = spawnSync(TC_BIN, ['frobnicate'], {
        env: { PATH: process.env.PATH, TANGLECLAW_HOME: baseDir(), TANGLECLAW_API: apiOrigin }, encoding: 'utf8'
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /unknown verb 'frobnicate'/);
      assert.match(res.stderr, /usage: tc/);
    });
  });

  describe('how long a request waits (#2322)', () => {
    const {
      requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, QUEUE_CALL_TIMEOUT_MS,
      LAUNCH_CALL_TIMEOUT_MS, LAUNCH_RECONCILE_TIMEOUT_MS
    } = require('../lib/tc-verbs');

    it('waits ten seconds unless the call names a usable limit of its own', () => {
      assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 10000);
      for (const opts of [undefined, null, {}, { aux: true }, { timeoutMs: undefined }, { timeoutMs: null }, { timeoutMs: 0 },
        { timeoutMs: -1 }, { timeoutMs: 1.5 }, { timeoutMs: '60000' }, { timeoutMs: NaN }, { timeoutMs: Infinity }]) {
        assert.equal(requestTimeoutMs(opts), 10000, JSON.stringify(opts));
      }
      assert.equal(requestTimeoutMs({ timeoutMs: 60000 }), 60000);
      assert.equal(requestTimeoutMs({ timeoutMs: 1, aux: true }), 1);
    });

    it('bin/tc hands every request\'s options to that one rule and names no limit itself', () => {
      const source = fs.readFileSync(TC_BIN, 'utf8');
      assert.equal(source.match(/AbortSignal\.timeout\(/g).length, 1, 'one place decides how long a request waits');
      assert.match(source, /signal: AbortSignal\.timeout\(requestTimeoutMs\(opts\)\)/);
      assert.doesNotMatch(source, /timeoutMs\s*:/, 'no request bin/tc makes for itself (the HOLD banner, for one) passes a limit');
      assert.match(source, /getJson: \(apiPath, opts\) => requestJson\('GET', apiPath, undefined, opts\)/);
      assert.match(source, /postJson: \(apiPath, body, opts\) => requestJson\('POST', apiPath, body, opts\)/);
    });

    it('only queue mutations and continuity launch/reconciliation pass explicit limits, of every call a verb makes', () => {
      // Read from the source of the one file every verb lives in, so a verb
      // added later is covered without being listed here.
      const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'tc-verbs.js'), 'utf8');
      const passed = [...source.matchAll(/timeoutMs\s*:\s*([^,}\n]*)/g)].map((m) => m[1].trim());
      assert.deepEqual(passed.sort(), [
        'Number.isSafeInteger(ctx.launchReconcileTimeoutMs) && ctx.launchReconcileTimeoutMs > 0',
        'Number.isSafeInteger(ctx.launchTimeoutMs) && ctx.launchTimeoutMs > 0 ? ctx.launchTimeoutMs : LAUNCH_CALL_TIMEOUT_MS',
        'QUEUE_CALL_TIMEOUT_MS.advance', 'QUEUE_CALL_TIMEOUT_MS.submit', 'QUEUE_CALL_TIMEOUT_MS.withdraw'
      ]);
      assert.deepEqual(QUEUE_CALL_TIMEOUT_MS, { submit: 60000, withdraw: 60000, advance: 180000 });
      assert.ok(Object.isFrozen(QUEUE_CALL_TIMEOUT_MS));
      assert.equal(LAUNCH_CALL_TIMEOUT_MS, 120000);
      assert.equal(LAUNCH_RECONCILE_TIMEOUT_MS, 30000);
      const other = fs.readdirSync(path.join(__dirname, '..', 'lib')).filter((f) => f.endsWith('.js') && f !== 'tc-verbs.js')
        .filter((f) => /\b(getJson|postJson)\b/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', f), 'utf8')));
      assert.deepEqual(other, [], 'no verb\'s requests are made from another file');
    });

    it('a spawned tc gives up at ten seconds by default and says what it said before, while a queue submit waits on', async () => {
      // A server that is slow and not down: it answers a submit eleven seconds
      // after it arrives, and answers nothing else at all.
      const ENTRY = {
        entryId: 'mqe_1111111111111111', prNumber: 12, headSha: 'a'.repeat(40), position: 1,
        gates: { operator: { status: 'not-required' } }
      };
      const arrived = [];
      const slow = http.createServer((req, res) => {
        arrived.push(`${req.method} ${req.url.split('?')[0]}`);
        req.resume();
        if (req.method === 'POST' && req.url === '/api/merge-queue/entries') {
          setTimeout(() => {
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ entry: ENTRY, queue: { queueId: 'mq_1' } }));
          }, 11000);
        }
      });
      await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${slow.address().port}`;
      const env = { ...outsidePane(process.env), TANGLECLAW_API: origin, TANGLECLAW_PROJECT_ID: '1' };
      delete env.TANGLECLAW_LAUNCH_ID;
      const started = Date.now();
      const timed = (args) => runTc(args, env).then((r) => ({ ...r, ms: Date.now() - started }));
      let whoami;
      let status;
      let submit;
      try {
        [whoami, status, submit] = await Promise.all([
          timed(['whoami']),
          timed(['queue', 'status']),
          timed(['queue', 'submit', '12', '--head', 'a'.repeat(40), '--review', 'r', '--test', 't', '--base', 'b'])
        ]);
      } finally {
        slow.closeAllConnections();
        await new Promise((resolve) => slow.close(resolve));
      }
      assert.deepEqual([...arrived].sort(), ['GET /api/merge-queue', 'GET /api/tc/whoami', 'POST /api/merge-queue/entries']);

      assert.equal(whoami.code, 2);
      assert.ok(whoami.ms >= 10000, `whoami gave up after ${whoami.ms} ms`);
      assert.match(whoami.stderr, /\[API_UNREACHABLE_FROM_CONTEXT\]/);
      // #3461: a genuine AbortSignal.timeout firing (this fixture answers 11 s
      // after a 10 s default timeout) now gets its OWN message, distinct from
      // a refused/reset connection — re-probe language, never "...and stop".
      assert.match(whoami.stderr, /timed out from this execution context \(The operation was aborted due to timeout\)\. A timeout is not proof of an outage/);
      assert.match(whoami.stderr, /re-probe `tc status` or `GET \/api\/health`/);
      assert.doesNotMatch(whoami.stderr, /and stop/, 'the timeout case must not tell the reader to stop checking for mail');

      assert.equal(status.code, 2);
      assert.ok(status.ms >= 10000, `queue status gave up after ${status.ms} ms`);
      assert.equal(status.stderr, 'tc: queue status got no answer from the TangleClaw API in 10 seconds. '
        + 'A read changes nothing: repeat it. An answer that is slow is not proof the server is down.\n');

      assert.equal(submit.code, 0, submit.stderr);
      assert.ok(submit.ms >= 11000, `queue submit answered after ${submit.ms} ms`);
      assert.match(submit.stdout, /^Queued: entry mqe_1111111111111111, PR #12 /);
    });
  });

  describe('renderUsageProbe includes the reset timestamp when present (#3174/Car V654-W1-B)', () => {
    const { renderUsageProbe } = require('../lib/tc-verbs');

    it('appends "(resets <iso>)" to weekly and 5h when their reset timestamps are non-null', () => {
      const out = renderUsageProbe({
        claude: {
          status: 'configured', observedAt: '2026-11-21T00:00:00.000Z',
          weeklyRemainingPct: 98, weeklyResetAt: '2026-11-28T08:49:03.000Z',
          fiveHourRemainingPct: 100, fiveHourResetAt: '2026-11-22T00:55:44.000Z',
          subTiers: {}
        }
      });
      assert.match(out, /claude: weekly 98% left \(resets 2026-11-28T08:49:03\.000Z\) · 5h 100% left \(resets 2026-11-22T00:55:44\.000Z\) \(as of 2026-11-21T00:00:00\.000Z\)/);
    });

    it('renders exactly as before this car when reset timestamps are null (no existing assertion shifts)', () => {
      const out = renderUsageProbe({
        codex: {
          status: 'configured', observedAt: '2026-11-21T00:00:00.000Z',
          weeklyRemainingPct: 90, weeklyResetAt: null,
          fiveHourRemainingPct: null, fiveHourResetAt: null,
          subTiers: {}
        }
      });
      assert.match(out, /codex: weekly 90% left · 5h — \(as of 2026-11-21T00:00:00\.000Z\)/);
      assert.doesNotMatch(out, /resets/);
    });

    it('appends the reset timestamp on a sub-tier row too', () => {
      const out = renderUsageProbe({
        antigravity: {
          status: 'configured', observedAt: '2026-11-21T00:00:00.000Z',
          weeklyRemainingPct: 39, weeklyResetAt: null,
          fiveHourRemainingPct: 88, fiveHourResetAt: null,
          subTiers: {
            'claude-and-gpt-models': {
              weeklyRemainingPct: 100, weeklyResetAt: '2026-11-24T00:21:45.000Z',
              fiveHourRemainingPct: 100, fiveHourResetAt: '2026-11-17T05:21:45.000Z'
            }
          }
        }
      });
      assert.match(out, /claude-and-gpt-models: weekly 100% left \(resets 2026-11-24T00:21:45\.000Z\) · 5h 100% left \(resets 2026-11-17T05:21:45\.000Z\)/);
    });
  });

  describe('the test client itself (#1960)', () => {
    it('opens a fresh connection per request, so no request can race a closing keep-alive socket', async () => {
      const first = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
      const second = await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(second.reusedSocket, false, 'a reused socket is where Node documents the ECONNRESET race');
    });
  });

  describe('receipt provenance — a browser cannot fabricate awareness', () => {
    it('a plain GET records source=http; the tc client records source=tc-cli', async () => {
      await request(server, 'GET', `/api/tc/whoami?projectId=${project.id}`);
      const plain = store.awarenessReceipts.listForProject(project.id)[0];
      assert.equal(plain.source, 'http',
        'an operator opening the endpoint in a browser is not the session becoming aware');

      const res = await runTc(['whoami'], {
        ...outsidePane(process.env), TANGLECLAW_API: apiOrigin, TANGLECLAW_PROJECT_ID: String(project.id)
      });
      assert.equal(res.code, 0, res.stderr);
      const viaCli = store.awarenessReceipts.listForProject(project.id)[0];
      assert.equal(viaCli.source, 'tc-cli', 'the CLI identifies itself, and the row says so');
    });

    it('the store refuses an unknown source', () => {
      assert.throws(() => store.awarenessReceipts.record({ verb: 'whoami', source: 'trust-me' }),
        /source must be one of/);
    });
  });

  describe('awareness receipts store', () => {
    it('requires a verb and round-trips nullable ids', () => {
      assert.throws(() => store.awarenessReceipts.record({}), /verb is required/);
      const r = store.awarenessReceipts.record({ verb: 'whoami', workspaceId: 'ws-x' });
      assert.equal(r.projectId, null);
      assert.equal(r.sessionId, null);
      assert.equal(r.workspaceId, 'ws-x');
    });

    it('lists per session oldest-first', () => {
      store.awarenessReceipts.record({ verb: 'whoami', sessionId: 4242 });
      store.awarenessReceipts.record({ verb: 'whoami', sessionId: 4242 });
      const rows = store.awarenessReceipts.listForSession(4242);
      assert.equal(rows.length, 2);
      assert.ok(rows[0].id < rows[1].id);
    });

    it('prunes per project to the retention cap — a recorded lifecycle, not an accidental keep-forever', () => {
      store._setAwarenessReceiptRetention(3);
      try {
        for (let i = 0; i < 7; i++) {
          store.awarenessReceipts.record({ verb: 'whoami', projectId: 77770, workspaceId: `w${i}` });
        }
        const rows = store.awarenessReceipts.listForProject(77770, { limit: 100 });
        assert.equal(rows.length, 3, 'oldest rows beyond the cap are pruned');
        assert.equal(rows[0].workspaceId, 'w6', 'the newest survives');
      } finally {
        store._setAwarenessReceiptRetention(200);
      }
    });
  });
});

describe('launch env injection — the pane gets tc on PATH (ambient-awareness Chunk 02)', () => {
  let tmpDir;
  let projectsDir;
  let sessions;
  const _restores = [];
  function stub(obj, key, value) {
    _restores.push([obj, key, Object.getOwnPropertyDescriptor(obj, key)]);
    obj[key] = value;
  }

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-env-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
    sessions = require('../lib/sessions');
  });

  after(() => {
    while (_restores.length) {
      const [obj, key, d] = _restores.pop();
      if (d) Object.defineProperty(obj, key, d); else delete obj[key];
    }
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('the launch command re-asserts the PATH floor AFTER rc processing — the env prepend alone gets rebuilt away (#1140)', () => {
    // Probe-verified on the live host: tmux runs the launch command through
    // the user's shell, whose rc processing (macOS path_helper + user rc)
    // rebuilds PATH before the command body runs. The -e env prepend was
    // stripped from every pane and `which tc` failed fleet-wide, so no
    // session could ever earn a confirmed receipt. The export embedded in
    // the command body executes after the rc files and survives.
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    let created = false;
    let capturedCommand = null;
    stub(tmux, 'hasSession', () => created);
    stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
    stub(tmux, 'createSession', (name, options) => {
      capturedCommand = options.command;
      created = true;
      return true;
    });
    stub(tmux, 'sendKeys', () => true);
    stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));

    const projDir = path.join(projectsDir, 'floor-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const project = store.projects.create({ name: 'floor-proj', path: projDir, engine: 'claude' });
    try {
      const result = sessions.launchSession('floor-proj');
      assert.equal(result.error, null);
      const binDir = path.join(__dirname, '..', 'bin');
      // #2866: the merge-role-guard `gh` wrapper dir rides the SAME
      // rc-survives-because-it's-in-the-command-body fix #1140 made for
      // bin/ -- one combined floor (lib/sessions.js#_withMergeGuardFloor),
      // never two stacked `export PATH=...; ` prefixes (that shape is
      // deliberately NOT what lib/recorded-launch-command.js#_withoutPathFloor
      // strips -- see that module's own #2228 regression coverage).
      const guardDir = path.join(store._getBasePath(), 'merge-role-guard-wrapper');
      assert.ok(capturedCommand.startsWith(`export PATH="${binDir}:${guardDir}:$PATH"; `),
        'the command body opens by re-prepending tc\'s bin dir and the merge-role-guard wrapper dir');
      assert.ok(capturedCommand.length > `export PATH="${binDir}:${guardDir}:$PATH"; `.length,
        'the engine launch command follows the export — the wrapper never swallows it');
      store.sessions.kill(result.session.id, 'test cleanup');
    } finally {
      store.projects.delete(project.id);
    }
  });

  it('_withPathFloor degrades honestly: no command passes through, an unsafe bin dir refuses the wrapper', () => {
    // No command (bare interactive pane): nothing to ride — the env prepend
    // is the only floor, unchanged.
    assert.equal(sessions._withPathFloor(undefined), undefined);
    assert.equal(sessions._withPathFloor(''), '');
    // The real bin dir is safe, so the wrapper applies.
    assert.match(sessions._withPathFloor('claude --json'), /^export PATH="[^"]+\/bin:\$PATH"; claude --json$/);
    // A bin dir that could break out of the double quotes refuses the wrapper
    // rather than composing a broken (or injectable) command — the raw launch
    // command survives untouched.
    for (const evil of ['/tmp/a"b/bin', '/tmp/a`b/bin', '/tmp/a$b/bin', '/tmp/a\\b/bin']) {
      assert.equal(sessions._withPathFloor('claude --json', evil), 'claude --json');
    }
  });

  it('launchSession injects PATH + TANGLECLAW_* into the tmux pane env; profile env wins on collision', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    let created = false;
    let capturedEnv = null;
    stub(tmux, 'hasSession', () => created);
    stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
    stub(tmux, 'createSession', (name, options) => {
      capturedEnv = options.env;
      created = true;
      return true;
    });
    stub(tmux, 'sendKeys', () => true);
    stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));

    const projDir = path.join(projectsDir, 'env-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const project = store.projects.create({ name: 'env-proj', path: projDir, engine: 'claude' });

    try {
      const result = sessions.launchSession('env-proj');
      assert.equal(result.error, null);
      assert.ok(capturedEnv, 'the pane env reached tmux.createSession');
      const binDir = path.join(__dirname, '..', 'bin');
      assert.ok(capturedEnv.PATH.startsWith(`${binDir}:`),
        'tc\'s bin dir is PREPENDED to the pane PATH');
      assert.ok(capturedEnv.PATH.includes(process.env.PATH),
        'the existing PATH survives after the prepend');
      assert.match(capturedEnv.TANGLECLAW_API, /^https?:\/\/localhost:\d+$/);
      assert.equal(capturedEnv.TANGLECLAW_PROJECT_ID, String(project.id));
      assert.equal(capturedEnv.TANGLECLAW_WORKSPACE_ID, undefined,
        'no workspace id is claimed when none was minted — absence stays honest');

      store.sessions.kill(result.session.id, 'test cleanup');
    } finally {
      store.projects.delete(project.id);
    }
  });

  it('an unresolvable API origin OMITS TANGLECLAW_API — never a sentence-shaped URL', () => {
    // The origin resolver used to return English prose on failure, written for
    // prime text; fed into the pane env it would send tc fetching a
    // sentence-shaped URL and misdirect the diagnosis. Absence is the honest
    // failure: tc reports a missing TANGLECLAW_API loudly.
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    const httpsSetup = require('../lib/https-setup');
    let created = false;
    let capturedEnv = null;
    stub(tmux, 'hasSession', () => created);
    stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
    stub(tmux, 'createSession', (name, options) => { capturedEnv = options.env; created = true; return true; });
    stub(tmux, 'sendKeys', () => true);
    stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
    stub(httpsSetup, 'effectiveServerProtocol', () => { throw new Error('config unreadable'); });

    const projDir = path.join(projectsDir, 'no-origin-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const project = store.projects.create({ name: 'no-origin-proj', path: projDir, engine: 'claude' });
    try {
      const result = sessions.launchSession('no-origin-proj');
      assert.equal(result.error, null);
      assert.equal(capturedEnv.TANGLECLAW_API, undefined,
        'no origin → no var; tc will say the pane was not launched under TangleClaw');
      assert.equal(capturedEnv.TANGLECLAW_PROJECT_ID, String(project.id),
        'the identity that IS known still ships');
      store.sessions.kill(result.session.id, 'test cleanup');
    } finally {
      store.projects.delete(project.id);
    }
  });
});
