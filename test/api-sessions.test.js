'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');

const crypto = require('node:crypto');
const store = require('../lib/store');
const serverModule = require('../server');
const { createServer } = serverModule;
const { operatorHeaders, bindProject } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();

/**
 * Make an HTTP request to the test server.
 * @param {http.Server} server
 * @param {string} method
 * @param {string} path
 * @param {object} [body]
 * @param {Record<string, string>} [callerHeaders] - Who is asking
 * @returns {Promise<{ status: number, body: object }>}
 */
function request(server, method, urlPath, body, callerHeaders = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const bodyStr = body != null ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...callerHeaders };
    if (bodyStr != null) {
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const options = {
      hostname: '127.0.0.1',
      port: addr.port,
      path: urlPath,
      method,
      headers
    };

    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });

    req.on('error', reject);

    if (bodyStr != null) {
      req.write(bodyStr);
    }
    req.end();
  });
}

/**
 * A request from the operator's dashboard. Every write this file makes is one
 * the dashboard sends: the command bar, launch, kill, and the wrap drawer's
 * wrap and finalize.
 * @param {http.Server} server
 * @param {string} method
 * @param {string} urlPath
 * @param {object} [body]
 * @returns {Promise<{ status: number, body: object }>}
 */
function operatorRequest(server, method, urlPath, body) {
  return request(server, method, urlPath, body, operatorHeaders(server));
}

describe('api-sessions', () => {
  let tmpDir;
  let server;
  let projectsDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-sessions-'));
    store._setBasePath(tmpDir);
    store.init();

    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);

    // Create a test project
    const projDir = path.join(projectsDir, 'api-sess-test');
    fs.mkdirSync(projDir, { recursive: true });
    store.projects.create({
      name: 'api-sess-test',
      path: projDir,
      engine: 'claude'
    });

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('GET /api/sessions/:project/status', () => {
    it('returns inactive status when no session', async () => {
      const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
      assert.equal(res.status, 200);
      assert.equal(res.body.active, false);
      assert.equal(res.body.project, 'api-sess-test');
    });

    it('returns 404 for unknown project', async () => {
      const res = await request(server, 'GET', '/api/sessions/nonexistent/status');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'NOT_FOUND');
    });

    it('no pane output can surface a wrap request: status carries no such flag and the ack route is gone (#2027)', async () => {
      const monitor = require('../lib/engine-error-monitor');
      const saved = { ...monitor._internal };
      try {
        monitor._internal.listLiveAll = () => [{ id: 777, projectId: 1, sessionMode: 'tmux', tmuxSession: 'x', engineId: 'claude' }];
        monitor._internal.capturePane = () => ({ lines: ['done', ['TANGLECLAW', 'WRAP'].join('_')] });
        await monitor._internal.tick();
        await monitor._internal.tick();
        const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(res.status, 200);
        assert.equal('wrapRequested' in res.body, false);
        const ack = await request(server, 'POST', '/api/sessions/api-sess-test/wrap-sentinel/ack');
        assert.equal(ack.status, 404);
      } finally {
        Object.assign(monitor._internal, saved);
        monitor.stop();
      }
    });
  });

  /**
   * Bind a launch sequence to a freshly started session of a project, without
   * starting a pane — mirrors `test/api-launch-sequences.test.js`'s own
   * `bind` helper, which this admission gate's effects are read beside.
   * @param {object} project - Project record
   * @param {{applicable: boolean, reason: string|null}} [applicability]
   * @param {{verdict: string, requiresRecovery: boolean, reason: string}} [preflight]
   * @returns {{sequence: object, session: object}}
   */
  function bindLaunchSequence(project, applicability = { applicable: true, reason: null }, preflight) {
    const launchSequence = require('../lib/launch-sequence');
    const sessionsLib = require('../lib/sessions');
    const engine = store.engines.get('claude');
    const launchId = launchSequence.mintLaunchId();
    const rendered = applicability.applicable ? sessionsLib.renderLaunchSteps(project, engine, {}) : null;
    const snapshot = launchSequence.buildSnapshot({
      launchId, project, engineProfile: engine, applicability, rendered, rules: [], ...(preflight ? { preflight } : {})
    });
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', launchSequence: snapshot });
    return { sequence: store.launchSequences.getBySession(session.id), session };
  }

  it('shows the wake warning for the live session and keeps the status poll read-only (#4457)', async (t) => {
    const project = store.projects.getByName('api-sess-test');
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'test-wake' });
    const terminal = require('../lib/tmux');
    t.mock.method(terminal, 'probeSessionAsync', async () => ({ live: true, answered: true, cause: null }));
    const pane = t.mock.method(terminal, 'readPaneAsync', async () => ({ cap: { lines: [] }, cursor: null }));
    const block = { reason: 'busy', since: '2026-12-30T01:00:00.000Z',
      reasonSince: '2026-12-30T01:01:00.000Z', observedAt: '2026-12-30T01:01:30.000Z' };
    t.mock.method(require('../lib/medusa-wake'), 'wakeBlockFor', (active) => {
      assert.equal(active.id, session.id);
      return block;
    });
    try {
      const r = await request(server, 'GET', '/api/sessions/api-sess-test/status');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.wakeBlock, block);
      assert.equal(pane.mock.callCount(), 1, 'only the existing status read');
    } finally {
      store.sessions.kill(session.id, 'test cleanup');
    }
  });

  describe('GET /api/sessions/:project/status — startupReadiness (#1633)', () => {
    it('reads "starting", with the step cursor, fresh off a launch', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session } = bindLaunchSequence(project);
      try {
        const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(res.status, 200);
        assert.equal(res.body.startupReadiness.state, 'starting');
        assert.equal(res.body.startupReadiness.step, 'Starting — step 1 of 4');
        assert.equal(res.body.startupReadiness.readyAt, null);
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('reads "ready" once the session has attested READY', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session, sequence } = bindLaunchSequence(project);
      try {
        store.launchSequences.markReady(sequence.id, sequence.revision, { kind: 'tc.ready/1' }, 'deadbeef');
        const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(res.body.startupReadiness.state, 'ready');
        assert.ok(res.body.startupReadiness.readyAt);
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('reads "needs-attention" once the unready monitor has marked the launch unready', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session, sequence } = bindLaunchSequence(project);
      try {
        store.launchSequences.markUnready(sequence.id);
        const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(res.body.startupReadiness.state, 'needs-attention');
        assert.equal(res.body.startupReadiness.blocker, 'unready');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('reads "needs-attention" for a sequence-less launch with a damaged handoff (#1623)', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session } = bindLaunchSequence(
        project,
        { applicable: false, reason: 'the engine declares no launch-sequence support' },
        { verdict: 'handoff-corrupt', requiresRecovery: true, reason: 'the handoff file could not be parsed' }
      );
      try {
        const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(res.body.startupReadiness.state, 'needs-attention');
        assert.equal(res.body.startupReadiness.blocker, 'handoff-corrupt');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('reads "ready" for a sequence-less launch with a clean preflight', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session } = bindLaunchSequence(
        project,
        { applicable: false, reason: 'the engine declares no launch-sequence support' },
        { verdict: 'ok', requiresRecovery: false, reason: 'a current eligible publication' }
      );
      try {
        const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(res.body.startupReadiness.state, 'ready');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('reads "ready" once a sequence-less damaged handoff\'s recovery is cleared (#1633 R2 Fix 4)', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session, sequence } = bindLaunchSequence(
        project,
        { applicable: false, reason: 'the engine declares no launch-sequence support' },
        { verdict: 'handoff-corrupt', requiresRecovery: true, reason: 'the handoff file could not be parsed' }
      );
      try {
        store.launchSequences.clearRecoveryAsOperator(sequence.id, {
          sessionId: session.id, recoveryRevision: sequence.recoveryRevision,
          clearance: 'operator-verified', clearedBy: 'test'
        });
        const res = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(res.body.startupReadiness.state, 'ready');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('fails CLOSED with "needs-attention" (missing-launch-sequence) for an active session with no bound launch sequence, and refuses commands with 409 STARTUP_NOT_READY', async () => {
      const project = store.projects.getByName('api-sess-test');
      // No `tmuxSession`, matching `bindLaunchSequence` above: one names a
      // pane tmux would have to confirm, and confirming it live is not what
      // this fixture is testing, so the status route's tmux-liveness reap
      // must stay out of the way and leave the session active.
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude' });
      assert.equal(store.launchSequences.getBySession(session.id), null, 'the fixture must actually carry no launch_sequences row');
      try {
        const status = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(status.body.startupReadiness.state, 'needs-attention');
        assert.equal(status.body.startupReadiness.blocker, 'missing-launch-sequence');

        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls' });
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'STARTUP_NOT_READY');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });

  describe('GET /api/sessions/:project/history', () => {
    it('returns empty history for new project', async () => {
      const res = await request(server, 'GET', '/api/sessions/api-sess-test/history');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.sessions));
      assert.equal(typeof res.body.total, 'number');
    });

    it('returns 404 for unknown project', async () => {
      const res = await request(server, 'GET', '/api/sessions/nonexistent/history');
      assert.equal(res.status, 404);
    });

    it('respects limit query param', async () => {
      // Create some sessions in the store directly
      const project = store.projects.getByName('api-sess-test');
      for (let i = 0; i < 3; i++) {
        const s = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: `hist-${i}`
        });
        store.sessions.wrap(s.id, `Wrap ${i}`);
      }

      const res = await request(server, 'GET', '/api/sessions/api-sess-test/history?limit=2');
      assert.equal(res.status, 200);
      assert.equal(res.body.sessions.length, 2);
      assert.ok(res.body.total >= 3);
    });
  });

  describe('POST /api/sessions/:project/command', () => {
    it('returns 400 when command missing', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', {});
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'BAD_REQUEST');
    });

    it('returns 404 when no active session', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', {
        command: 'ls'
      });
      assert.equal(res.status, 404);
    });

    it('rejects commands exceeding 4096 characters', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', {
        command: 'x'.repeat(4097)
      });
      assert.equal(res.status, 400);
      assert.ok(res.body.error.includes('maximum length'));
    });

    it('rejects an unknown rawKey with 400 INVALID_RAW_KEY', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'bogus' });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'INVALID_RAW_KEY');
    });

    describe('CLI gate choice keys as raw keystrokes, operator only (#3626, PRR-B R1 C5)', () => {
      const CHOICE_KEYS = ['1', '2', '3', '4', '5', 'y', 'n', 'p'];
      /** @returns {Record<string, string>} The dashboard's full operator proof on this open install. */
      const proofHeaders = () => ({ ...operatorHeaders(server), 'X-TC-Open-Token': require('../lib/open-install-token').mint() });

      /**
       * Stub tmux's two senders and stand up an active session for `api-sess-test`.
       * @param {string} tmuxSession
       * @returns {{raw: Array, typed: Array, cleanup: () => void}}
       */
      function primeGatePane(tmuxSession) {
        const tmux = require('../lib/tmux');
        const realRaw = tmux.sendRawKey;
        const realKeys = tmux.sendKeys;
        const raw = [];
        const typed = [];
        tmux.sendRawKey = (ts, key) => { raw.push({ tmuxSession: ts, key }); };
        tmux.sendKeys = (...args) => { typed.push(args); };
        const project = store.projects.getByName('api-sess-test');
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession });
        return {
          raw, typed,
          cleanup: () => { tmux.sendRawKey = realRaw; tmux.sendKeys = realKeys; store.sessions.kill(session.id, 'test cleanup'); }
        };
      }

      it('a genuine operator (full proof) sends each choice key as exactly one raw keystroke, never a typed command', async () => {
        const pane = primeGatePane('api-sess-gate-operator');
        try {
          for (const key of CHOICE_KEYS) {
            const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: key }, proofHeaders());
            assert.equal(res.status, 200, `${key}: ${JSON.stringify(res.body)}`);
            assert.deepEqual(res.body, { ok: true, project: 'api-sess-test', rawKey: key });
          }
          assert.deepEqual(pane.raw.map((c) => c.key), CHOICE_KEYS);
          assert.ok(pane.raw.every((c) => c.tmuxSession === 'api-sess-gate-operator'));
          assert.deepEqual(pane.typed, [], 'no choice went through the bracketed-paste + Enter path');
        } finally {
          pane.cleanup();
        }
      });

      it('same-origin alone (no open-install token) is refused for every choice key, with zero tmux calls', async () => {
        const pane = primeGatePane('api-sess-gate-notoken');
        try {
          for (const key of CHOICE_KEYS) {
            const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: key });
            assert.equal(res.status, 403, `${key}: ${JSON.stringify(res.body)}`);
            assert.equal(res.body.code, 'OPEN_INSTALL_TOKEN_INVALID', key);
          }
          assert.deepEqual(pane.raw, []);
        } finally {
          pane.cleanup();
        }
      });

      it('a request with no proof at all cannot approve a trust prompt (y), with zero tmux calls', async () => {
        const pane = primeGatePane('api-sess-gate-anon');
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'y' });
          assert.ok(res.status === 401 || res.status === 403, JSON.stringify(res.body));
          assert.deepEqual(pane.raw, []);
        } finally {
          pane.cleanup();
        }
      });

      it('a verified binding to ANOTHER project is refused RAW_KEY_OPERATOR_ONLY for every choice key, with zero tmux calls', async () => {
        const callerProject = store.projects.create({ name: `gate-caller-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gate-caller-')), engine: 'claude' });
        const bound = bindProject(callerProject);
        const pane = primeGatePane('api-sess-gate-crossproj');
        try {
          for (const key of CHOICE_KEYS) {
            const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: key }, bound.headers);
            assert.equal(res.status, 403, `${key}: ${JSON.stringify(res.body)}`);
            assert.equal(res.body.code, 'RAW_KEY_OPERATOR_ONLY', key);
          }
          assert.deepEqual(pane.raw, [], 'the recipient pane is never typed into');
        } finally {
          pane.cleanup();
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });

      it('a session may not answer its OWN pane\'s gate either -- that would approve its own request', async () => {
        const project = store.projects.create({ name: `gate-self-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gate-self-')), engine: 'claude' });
        const launchSequence = require('../lib/launch-sequence');
        const launchId = launchSequence.mintLaunchId();
        const snapshot = launchSequence.buildSnapshot({
          launchId, project, engineProfile: store.engines.get('claude'),
          applicability: { applicable: false, reason: 'test binding' }, rendered: null, rules: []
        });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'gate-self-pane', launchSequence: snapshot });
        const headers = { 'x-tangleclaw-project-id': String(project.id), 'x-tangleclaw-launch-id': launchId };
        const tmux = require('../lib/tmux');
        const real = tmux.sendRawKey;
        const calls = [];
        tmux.sendRawKey = (ts, key) => { calls.push({ tmuxSession: ts, key }); };
        try {
          for (const key of ['y', '2', 'p']) {
            const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(project.name)}/command`, { rawKey: key }, headers);
            assert.equal(res.status, 403, `${key}: ${JSON.stringify(res.body)}`);
            assert.equal(res.body.code, 'RAW_KEY_OPERATOR_ONLY', key);
          }
          assert.deepEqual(calls, []);
        } finally {
          tmux.sendRawKey = real;
          store.sessions.kill(session.id, 'test cleanup');
        }
      });

      it('a project binding cannot elevate itself by also sending dashboard-shaped headers and a token -- still refused', async () => {
        const callerProject = store.projects.create({ name: `gate-forged-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gate-forged-')), engine: 'claude' });
        const bound = bindProject(callerProject);
        const pane = primeGatePane('api-sess-gate-forged');
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'y' }, { ...bound.headers, ...proofHeaders() });
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'RAW_KEY_OPERATOR_ONLY');
          assert.deepEqual(pane.raw, []);
        } finally {
          pane.cleanup();
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });

      it('keys beside the choice set stay refused: 0, 6, Y, a multi-character string, and a tmux key-name macro', async () => {
        for (const key of ['0', '6', 'Y', '12', 'yes', 'C-y']) {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: key }, proofHeaders());
          assert.equal(res.status, 400, key);
          assert.equal(res.body.code, 'INVALID_RAW_KEY', key);
        }
      });
    });

    describe('rawKey "M-m" (Send Immediately / Alt+M) own-project-or-operator authorization (#3539, PRR-B/Ruling A3539-R5)', () => {
      /** @returns {Record<string, string>} The dashboard's full operator proof on this open install (genuine operator, not just same-origin). */
      const mmProofHeaders = () => ({ ...operatorHeaders(server), 'X-TC-Open-Token': require('../lib/open-install-token').mint() });

      /**
       * Stub `tmux.sendRawKey` and stand up an active session for a project.
       * @param {{id: number}} project
       * @param {string} tmuxSession
       * @returns {{session: object, calls: Array, cleanup: () => void}}
       */
      function primeRawKeySession(project, tmuxSession) {
        const tmux = require('../lib/tmux');
        const real = tmux.sendRawKey;
        const calls = [];
        tmux.sendRawKey = (ts, key) => { calls.push({ tmuxSession: ts, key }); };
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession });
        return { session, calls, cleanup: () => { tmux.sendRawKey = real; store.sessions.kill(session.id, 'test cleanup'); } };
      }

      it('a genuine operator (full proof, not just same-origin) succeeds with exactly one atomic call', async () => {
        const project = store.projects.getByName('api-sess-test');
        const primed = primeRawKeySession(project, 'api-sess-altm-operator');
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'M-m' }, mmProofHeaders());
          assert.equal(res.status, 200);
          assert.deepEqual(res.body, { ok: true, project: 'api-sess-test', rawKey: 'M-m' });
          assert.deepEqual(primed.calls, [{ tmuxSession: 'api-sess-altm-operator', key: 'M-m' }]);
        } finally {
          primed.cleanup();
        }
      });

      it('same-origin alone (no open-install token) is refused -- it is not the full operator proof', async () => {
        const project = store.projects.getByName('api-sess-test');
        const primed = primeRawKeySession(project, 'api-sess-altm-notoken');
        try {
          const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'M-m' });
          assert.equal(res.status, 403);
          assert.equal(res.body.code, 'OPEN_INSTALL_TOKEN_INVALID');
          assert.deepEqual(primed.calls, []);
        } finally {
          primed.cleanup();
        }
      });

      it('a verified SAME-project launch binding succeeds exactly once', async () => {
        const project = store.projects.create({ name: `mm-same-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mm-same-')), engine: 'claude' });
        // Built like `bindProject` (test/_shared-docs-callers.js), but with a
        // real `tmuxSession` on the SAME `start()` call -- `bindProject`
        // itself never starts a pane, and there is no supported way to add
        // one to an already-started session afterward.
        const launchSequence = require('../lib/launch-sequence');
        const launchId = launchSequence.mintLaunchId();
        const snapshot = launchSequence.buildSnapshot({
          launchId, project, engineProfile: store.engines.get('claude'),
          applicability: { applicable: false, reason: 'test binding' }, rendered: null, rules: []
        });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'mm-same-pane', launchSequence: snapshot });
        const headers = { 'x-tangleclaw-project-id': String(project.id), 'x-tangleclaw-launch-id': launchId };
        const tmux = require('../lib/tmux');
        const real = tmux.sendRawKey;
        const calls = [];
        tmux.sendRawKey = (ts, key) => { calls.push({ tmuxSession: ts, key }); };
        try {
          const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(project.name)}/command`,
            { rawKey: 'M-m' }, headers);
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.deepEqual(calls, [{ tmuxSession: 'mm-same-pane', key: 'M-m' }]);
        } finally {
          tmux.sendRawKey = real;
          store.sessions.kill(session.id, 'test cleanup');
        }
      });

      it('a verified binding to project A targeting project B is refused 403, with zero tmux calls', async () => {
        const callerProject = store.projects.create({ name: `mm-caller-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mm-caller-')), engine: 'claude' });
        const bound = bindProject(callerProject);
        const targetProject = store.projects.getByName('api-sess-test');
        const primed = primeRawKeySession(targetProject, 'api-sess-altm-crossproj');
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'M-m' }, bound.headers);
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'RAW_KEY_OWN_PROJECT_ONLY');
          assert.deepEqual(primed.calls, [], 'the recipient pane is never typed into');
        } finally {
          primed.cleanup();
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });

      it('a cross-project binding cannot elevate itself by also sending dashboard/same-origin-shaped headers -- still 403, zero tmux calls', async () => {
        const callerProject = store.projects.create({ name: `mm-forged-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mm-forged-')), engine: 'claude' });
        const bound = bindProject(callerProject);
        const targetProject = store.projects.getByName('api-sess-test');
        const primed = primeRawKeySession(targetProject, 'api-sess-altm-forged');
        try {
          const forgedHeaders = { ...bound.headers, ...operatorHeaders(server), 'X-TC-Open-Token': require('../lib/open-install-token').mint() };
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'M-m' }, forgedHeaders);
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'RAW_KEY_OWN_PROJECT_ONLY', 'the launch binding is judged on its own merits, never waved through by the extra dashboard-shaped headers');
          assert.deepEqual(primed.calls, [], 'the recipient pane is never typed into');
        } finally {
          primed.cleanup();
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });

      it('a preexisting non-M-m raw key (e.g. "Up") keeps its prior cross-project reach -- this patch did not redefine the older UTH contract', async () => {
        const callerProject = store.projects.create({ name: `mm-uth-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mm-uth-')), engine: 'claude' });
        const bound = bindProject(callerProject);
        const targetProject = store.projects.getByName('api-sess-test');
        const primed = primeRawKeySession(targetProject, 'api-sess-uth-crossproj');
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { rawKey: 'Up' }, bound.headers);
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.deepEqual(primed.calls, [{ tmuxSession: 'api-sess-uth-crossproj', key: 'Up' }]);
        } finally {
          primed.cleanup();
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });
    });

    it('returns 409 STARTUP_DIALOG, naming the dialog, while the pane shows one (#2128)', async () => {
      const tmux = require('../lib/tmux');
      const real = { hasSession: tmux.hasSession, capturePane: tmux.capturePane, sendKeys: tmux.sendKeys, probeSession: tmux.probeSession };
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'api-sess-dialog' });
      let typed = 0;
      tmux.hasSession = () => true;
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.sendKeys = () => { typed += 1; };
      tmux.capturePane = () => ({
        lines: [' Accessing workspace:', ' ❯ No, exit', '   Yes, I trust this folder', ' Enter to confirm · Esc to cancel'],
        alternateScreen: false
      });
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', startupIntervention: true });
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'STARTUP_DIALOG');
        assert.equal(res.body.startupDialog.code, 'trust_required');
        assert.match(res.body.error, /^trust_required: /);
        assert.equal(typed, 0);

        const status = await request(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(status.body.launchBlocker.code, 'trust_required');
      } finally {
        Object.assign(tmux, real);
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('returns 409 WRAP_RUNNING, typing nothing, while the project\'s wrap is running (#2269)', async () => {
      const tmux = require('../lib/tmux');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      const real = { hasSession: tmux.hasSession, capturePane: tmux.capturePane, sendKeys: tmux.sendKeys, probeSession: tmux.probeSession };
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'api-sess-wrap-running' });
      let typed = 0;
      tmux.hasSession = () => true;
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.sendKeys = () => { typed += 1; };
      // No dialog on the pane — a clean Claude Code composer — so the
      // startup-dialog guard clears and the wrap-running guard is what answers.
      tmux.capturePane = () => ({ lines: ['──────────', '❯ ', '──────────', '  ? for shortcuts'], alternateScreen: false });
      const claim = wrapRunRegistry.begin('api-sess-test', null, {});
      assert.equal(claim.ok, true);
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', startupIntervention: true });
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'WRAP_RUNNING');
        assert.equal(res.body.wrapRunning.code, 'WRAP_RUNNING');
        assert.match(res.body.error, /^WRAP_RUNNING: /);
        assert.equal(typed, 0);
      } finally {
        wrapRunRegistry.finish('api-sess-test', claim.runId, null);
        wrapRunRegistry._resetForTests();
        Object.assign(tmux, real);
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });

  describe('POST /api/sessions/:project/command — verified-caller hardening (#2402)', () => {
    /**
     * Start a live-looking session for 'api-sess-test' and stub tmux so the
     * injection actually "succeeds", capturing exactly the text that would
     * have been typed into the pane.
     * @returns {{session: object, real: object, typed: string[], cleanup: () => void}}
     */
    function primeInjectableSession() {
      const tmux = require('../lib/tmux');
      const real = { hasSession: tmux.hasSession, capturePane: tmux.capturePane, sendKeys: tmux.sendKeys, probeSession: tmux.probeSession };
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: `api-sess-2402-${Math.random().toString(36).slice(2)}` });
      const typed = [];
      tmux.hasSession = () => true;
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.sendKeys = (_s, text) => { typed.push(text); };
      tmux.capturePane = () => ({ lines: ['──────────', '❯ ', '──────────', '  ? for shortcuts'], alternateScreen: false });
      return {
        session, typed,
        cleanup: () => { Object.assign(tmux, real); store.sessions.kill(session.id, 'test cleanup'); }
      };
    }

    it('refuses a leading slash from a verified peer project with 403 SLASH_COMMAND_OPERATOR_ONLY', async () => {
      const caller = store.projects.create({ name: `caller-2402-${Math.random().toString(36).slice(2)}`, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-2402-')), engine: 'claude' });
      const bound = bindProject(caller);
      const primed = primeInjectableSession();
      try {
        const res = await request(server, 'POST', '/api/sessions/api-sess-test/command',
          { command: '/clear', startupIntervention: true }, bound.headers);
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
        assert.equal(primed.typed.length, 0, 'the recipient pane is never typed into');
      } finally {
        primed.cleanup();
      }
    });

    it('refuses a leading slash from the Master with 403 SLASH_COMMAND_OPERATOR_ONLY', async () => {
      const master = require('../lib/master');
      const real = master.liveMasterLaunchId;
      master.liveMasterLaunchId = () => ({ launchId: 'master-2402-launch', answered: true, cause: null });
      const primed = primeInjectableSession();
      try {
        const res = await request(server, 'POST', '/api/sessions/api-sess-test/command',
          { command: ' /clear', startupIntervention: true },
          { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'master-2402-launch' });
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
        assert.equal(primed.typed.length, 0);
      } finally {
        master.liveMasterLaunchId = real;
        primed.cleanup();
      }
    });

    it('an unbound (no-header) caller never reaches the slash guard — the launch binding floor (#2233) refuses it first', async () => {
      // `lib/launch-binding-guard.js` already floors every mutating route,
      // this one included, to operator/project/Master. A bare request is
      // refused there before the handler — and so before this car's
      // slash-guard — ever runs. Documented here as a regression guard: were
      // that floor ever to exempt this route, the slash guard is the layer
      // this test would then need to rely on instead.
      const primed = primeInjectableSession();
      try {
        const res = await request(server, 'POST', '/api/sessions/api-sess-test/command',
          { command: '/clear', startupIntervention: true }, {});
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'LAUNCH_BINDING_REQUIRED');
        assert.equal(primed.typed.length, 0);
      } finally {
        primed.cleanup();
      }
    });

    it('still lets the operator send a leading-slash command, unstamped', async () => {
      const primed = primeInjectableSession();
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: '/clear', startupIntervention: true });
        assert.equal(res.status, 200);
        assert.deepEqual(primed.typed, ['/clear']);
        assert.equal(res.body.receipt.stamped, false);
        assert.deepEqual(res.body.receipt.verifiedCaller, { kind: 'operator' });
        assert.equal(typeof res.body.receipt.submittedAt, 'string');
      } finally {
        primed.cleanup();
      }
    });

    it('stamps an ordinary command from a verified peer project with a non-forgeable prefix, and returns a receipt', async () => {
      const caller = store.projects.create({ name: `caller-2402b-${Math.random().toString(36).slice(2)}`, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-2402b-')), engine: 'claude' });
      const bound = bindProject(caller);
      const primed = primeInjectableSession();
      try {
        const res = await request(server, 'POST', '/api/sessions/api-sess-test/command',
          { command: 'ls -la', startupIntervention: true }, bound.headers);
        assert.equal(res.status, 200);
        assert.equal(primed.typed.length, 1);
        // #2854: a single-line serverPrefix joins to a single-line command with a space, not a
        // newline -- a newline join turns a single-line peer injection into a two-line bracketed
        // paste some engine TUIs submit on the first Enter, stranding the stamp's own line.
        assert.match(primed.typed[0], new RegExp(`^\\[DIRECT INPUT from project "${caller.name}" session ${bound.sessionId}, verified by TangleClaw\\] ls -la$`));
        assert.equal(res.body.command, 'ls -la', 'the receipt echoes the submitted command, not the stamped text');
        assert.equal(res.body.receipt.stamped, true);
        assert.deepEqual(res.body.receipt.verifiedCaller, { kind: 'project', projectId: caller.id, sessionId: bound.sessionId });
      } finally {
        primed.cleanup();
      }
    });

    it('a 4096-char command from a verified peer project still succeeds — the stamp must not count against the caller\'s own limit', async () => {
      // R2 fix: the route used to concatenate the stamp onto `body.command`
      // and hand the combined text to `injectCommand`, whose OWN 4096-char
      // check then rejected it — and the route reported that as 500
      // INTERNAL_ERROR, not even the right status for a caller-size problem.
      // A documented-size submission from a verified peer must succeed exactly
      // as it would for the operator.
      const caller = store.projects.create({ name: `caller-2402c-${Math.random().toString(36).slice(2)}`, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-2402c-')), engine: 'claude' });
      const bound = bindProject(caller);
      const primed = primeInjectableSession();
      const atLimit = 'x'.repeat(4096);
      try {
        const res = await request(server, 'POST', '/api/sessions/api-sess-test/command',
          { command: atLimit, startupIntervention: true }, bound.headers);
        assert.equal(res.status, 200);
        assert.equal(primed.typed.length, 1);
        // #2854: single-line command, so the stamp joins with a space, not a newline.
        assert.equal(primed.typed[0], `[DIRECT INPUT from project "${caller.name}" session ${bound.sessionId}, verified by TangleClaw] ${atLimit}`);
        assert.equal(res.body.command, atLimit);
      } finally {
        primed.cleanup();
      }
    });

    it('still refuses a command over 4096 characters from a verified peer project with 400, not 500', async () => {
      const caller = store.projects.create({ name: `caller-2402d-${Math.random().toString(36).slice(2)}`, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-2402d-')), engine: 'claude' });
      const bound = bindProject(caller);
      const primed = primeInjectableSession();
      try {
        const res = await request(server, 'POST', '/api/sessions/api-sess-test/command',
          { command: 'x'.repeat(4097), startupIntervention: true }, bound.headers);
        assert.equal(res.status, 400);
        assert.equal(primed.typed.length, 0);
      } finally {
        primed.cleanup();
      }
    });

    it('stamps an ordinary command from the Master, and returns a receipt', async () => {
      const master = require('../lib/master');
      const real = master.liveMasterLaunchId;
      master.liveMasterLaunchId = () => ({ launchId: 'master-2402b-launch', answered: true, cause: null });
      const primed = primeInjectableSession();
      try {
        const res = await request(server, 'POST', '/api/sessions/api-sess-test/command',
          { command: 'ls -la', startupIntervention: true },
          { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'master-2402b-launch' });
        assert.equal(res.status, 200);
        assert.equal(primed.typed.length, 1);
        // #2854: single-line command, so the stamp joins with a space, not a newline.
        assert.equal(primed.typed[0], '[DIRECT INPUT from the Admin-PM, verified by TangleClaw] ls -la');
        assert.deepEqual(res.body.receipt.verifiedCaller, { kind: 'master' });
      } finally {
        master.liveMasterLaunchId = real;
        primed.cleanup();
      }
    });

  });

  describe('POST /api/sessions/:project/command — governed /clear for a delegated coordinator (#2824)', () => {
    /**
     * Grant `delegateProject` lifecycle authority over `targetProject`
     * through a real open control assignment, as the operator.
     * @param {object} targetProject
     * @param {object} delegateProject
     * @returns {Promise<string>} Assignment id
     */
    async function grantLifecycleAuthority(targetProject, delegateProject) {
      const res = await operatorRequest(server, 'POST', '/api/control/assignments', {
        projectId: targetProject.id, requestId: crypto.randomUUID(), issueRef: '#2824',
        authority: { lifecycle: [`project:${delegateProject.id}`] }
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.assignment.assignmentId;
    }

    /**
     * Give the target session a current `complete`/`safe-to-clear` receipt
     * and stub the activity observer at-rest, so it genuinely composes
     * AVAILABLE/safe-to-clear — the exact boundary the governed /clear
     * depends on, not merely "an assignment exists".
     * @param {object} bound - From `bindProject`
     * @returns {() => void} Restores the observer stub
     */
    async function makeSafeToClear(bound) {
      const res = await request(server, 'POST', '/api/tc/workload',
        { schema: 'tc.workload/1', state: 'complete', clearance: 'safe-to-clear', summary: 'chunk shipped' },
        { ...bound.headers, 'x-tangleclaw-cli': 'tc', 'x-tangleclaw-verb': 'workload.set' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const real = serverModule._activityObserver.get;
      serverModule._activityObserver.get = () => ({ activity: 'at-rest', reason: 'test', observedAt: null, ageSeconds: 0 });
      return () => { serverModule._activityObserver.get = real; };
    }

    function newProject(prefix) {
      return store.projects.create({
        name: `${prefix}-${Math.random().toString(36).slice(2)}`,
        path: fs.mkdtempSync(path.join(os.tmpdir(), `tc-${prefix}-`)), engine: 'claude'
      });
    }

    describe('POST /api/sessions/:project/switch-model — delegated lifecycle authority (#3083)', () => {
      const modelSwitch = require('../lib/model-switch');
      let realSwitch;
      let calls;
      before(() => {
        realSwitch = modelSwitch.switchSessionModel;
        modelSwitch.switchSessionModel = async (projectName, req, ctx) => { calls.push({ projectName, req, ctx }); return { ok: true, switched: true }; };
      });
      after(() => { modelSwitch.switchSessionModel = realSwitch; });

      it('lets a session with delegated lifecycle authority switch the target lane\'s model at a boundary', async () => {
        calls = [];
        const pm = newProject('pm-3083a');
        const target = newProject('target-3083a');
        const pmBound = bindProject(pm);
        const targetBound = bindProject(target);
        await grantLifecycleAuthority(target, pm);
        try {
          const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
            { model: 'claude-opus-5-5' }, pmBound.headers);
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.equal(calls.length, 1);
          assert.equal(calls[0].ctx.requester.projectId, pm.id);
        } finally {
          store.sessions.kill(pmBound.sessionId, 'test cleanup');
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });

      it('still refuses a session without that authority, and refuses a delegated outage-takeover of a lane that is not verifiably stuck (#3514)', async () => {
        calls = [];
        const pm = newProject('pm-3083b');
        const stranger = newProject('stranger-3083b');
        const target = newProject('target-3083b');
        const pmBound = bindProject(pm);
        const strangerBound = bindProject(stranger);
        const targetBound = bindProject(target);
        await grantLifecycleAuthority(target, pm);
        try {
          const nope = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
            { model: 'claude-opus-5-5' }, strangerBound.headers);
          assert.equal(nope.status, 403);
          assert.equal(nope.body.code, 'FORBIDDEN');
          // #3514: delegated authority now reaches the takeover evidence gate,
          // but a healthy lane — READY, with a current workload receipt for its
          // own launch, freshly at rest — is refused there, never taken. A
          // bindProject launch can never read READY (its handoff is not
          // applicable), so the healthy lane is a real applicable launch.
          const healthy = newProject('target-3083b-ok');
          const { session: hs, sequence: hseq } = bindLaunchSequence(healthy);
          store.launchSequences.markReady(hseq.id, hseq.revision, { kind: 'tc.ready/1' }, 'deadbeef');
          store.workloadReceipts.append({
            project_id: healthy.id, session_id: hs.id, launch_id: hseq.launchId, assignment_id: null,
            state: 'complete', clearance: 'safe-to-clear', summary: 'chunk shipped', wait_kind: null, wait_detail: null,
            refs_json: '{"issues":[],"prs":[],"tasks":[]}', branch: null, head_sha: null, source: 'tc-cli', received_at: new Date().toISOString()
          }, { minIntervalMs: 0, nowMs: Date.now() });
          await grantLifecycleAuthority(healthy, pm);
          const realGet = serverModule._activityObserver.get;
          serverModule._activityObserver.get = () => ({ activity: 'at-rest', reason: 'test', observedAt: new Date().toISOString(), ageSeconds: 0 });
          let takeover;
          try {
            takeover = await request(server, 'POST', `/api/sessions/${encodeURIComponent(healthy.name)}/switch-model`,
              { model: 'claude-opus-5-5', mode: 'outage-takeover' }, pmBound.headers);
          } finally {
            serverModule._activityObserver.get = realGet;
            store.sessions.kill(hs.id, 'test cleanup');
          }
          assert.equal(takeover.status, 409, JSON.stringify(takeover.body));
          assert.equal(takeover.body.code, 'TAKEOVER_TARGET_HEALTHY', JSON.stringify(takeover.body));
          assert.equal(takeover.body.takeoverEligibility.authority, 'delegated-lifecycle');
          assert.equal(calls.length, 0);
        } finally {
          for (const b of [pmBound, strangerBound, targetBound]) store.sessions.kill(b.sessionId, 'test cleanup');
        }
      });

      it('answers 503 when the target\'s authority matrix is unreadable, rather than reading it as no authority', async () => {
        calls = [];
        const pm = newProject('pm-3083c');
        const target = newProject('target-3083c');
        const pmBound = bindProject(pm);
        const targetBound = bindProject(target);
        await grantLifecycleAuthority(target, pm);
        const origGetOpen = store.control.getOpenForProject;
        store.control.getOpenForProject = function (projectId) {
          const row = origGetOpen.call(store.control, projectId);
          return row && projectId === target.id ? { ...row, authority_json: '{not json' } : row;
        };
        try {
          const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
            { model: 'claude-opus-5-5' }, pmBound.headers);
          assert.equal(res.status, 503, JSON.stringify(res.body));
          assert.equal(res.body.code, 'CONTROL_STATE_UNAVAILABLE');
          assert.equal(calls.length, 0);
        } finally {
          store.control.getOpenForProject = origGetOpen;
          store.sessions.kill(pmBound.sessionId, 'test cleanup');
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });
    });

    it('a delegated coordinator may /clear a target lane that composes AVAILABLE/safe-to-clear', async () => {
      const pm = newProject('pm-2824a');
      const target = newProject('target-2824a');
      const pmBound = bindProject(pm);
      const targetBound = bindProject(target);
      await grantLifecycleAuthority(target, pm);
      const restore = await makeSafeToClear(targetBound);
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: '/clear', startupIntervention: true }, pmBound.headers);
        assert.notEqual(res.status, 403, JSON.stringify(res.body));
        assert.notEqual(res.body && res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
      } finally {
        restore();
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    // #3126: a governed /clear runs as a slash command in the recipient's
    // own pane — a prepended sender stamp would be typed as part of it,
    // which is exactly what `governedClear ? null : _verifiedSenderStamp(...)`
    // exists to prevent. `governedClear` used to be declared INSIDE the
    // slash-command gate's own `if` block, so it was never actually in scope
    // at the stamp line below — this pins the fix, not just the refusal.
    it('a governed /clear carries no sender stamp — it would run as part of the command', async () => {
      const pm = newProject('pm-3126a');
      const target = newProject('target-3126a');
      const pmBound = bindProject(pm);
      const targetBound = bindProject(target);
      await grantLifecycleAuthority(target, pm);
      const restore = await makeSafeToClear(targetBound);
      const sessionsMod = require('../lib/sessions');
      const realInject = sessionsMod.injectCommandAsync;
      const injected = [];
      sessionsMod.injectCommandAsync = (name, command, options) => { injected.push({ name, command, options }); return { ok: true, error: null }; };
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: '/clear', startupIntervention: true }, pmBound.headers);
        assert.notEqual(res.status, 403, JSON.stringify(res.body));
        assert.equal(injected.length, 1);
        assert.equal(injected[0].command, '/clear');
        assert.equal(injected[0].options.serverPrefix, null, 'no stamp — it would be typed as part of the slash command');
      } finally {
        sessionsMod.injectCommandAsync = realInject;
        restore();
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    it('a lane that takes up work while the governed /clear is on the way is not cleared: the same retryable 409 (#4139)', async () => {
      const pm = newProject('pm-4139');
      const target = newProject('target-4139');
      const pmBound = bindProject(pm);
      const targetBound = bindProject(target);
      await grantLifecycleAuthority(target, pm);
      const restore = await makeSafeToClear(targetBound);
      const sessionsMod = require('../lib/sessions');
      const realInject = sessionsMod.injectCommandAsync;
      const asked = [];
      sessionsMod.injectCommandAsync = async (_name, _command, options) => {
        asked.push(options.recheck());
        serverModule._activityObserver.get = () => ({ activity: 'busy', reason: 'test', observedAt: null, ageSeconds: 0 });
        return options.recheck();
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: '/clear', startupIntervention: true }, pmBound.headers);
        assert.deepEqual(asked, [null], 'until then it may be cleared');
        assert.deepEqual([res.status, res.body.code, res.body.engineState, res.body.retryable], [409, 'TARGET_NOT_SAFE_TO_CLEAR', 'busy', true]);
      } finally {
        sessionsMod.injectCommandAsync = realInject;
        restore();
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    it('an ordinary (non-/clear) delegated send still carries its sender stamp', async () => {
      const pm = newProject('pm-3126b');
      const target = newProject('target-3126b');
      const pmBound = bindProject(pm);
      const targetBound = bindProject(target);
      await grantLifecycleAuthority(target, pm);
      const sessionsMod = require('../lib/sessions');
      const realInject = sessionsMod.injectCommandAsync;
      const injected = [];
      sessionsMod.injectCommandAsync = (name, command, options) => { injected.push({ name, command, options }); return { ok: true, error: null }; };
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: 'ls -la', startupIntervention: true }, pmBound.headers);
        assert.notEqual(res.status, 403, JSON.stringify(res.body));
        assert.equal(injected.length, 1);
        assert.ok(injected[0].options.serverPrefix, 'an ordinary send is never mistaken for the operator\'s own typing');
        assert.match(injected[0].options.serverPrefix, new RegExp(`project "${pm.name}"`));
      } finally {
        sessionsMod.injectCommandAsync = realInject;
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    // #3687: an AUTHORIZED coordinator whose target is busy is told the lane
    // is not ready yet (a retryable 409 naming its state), not refused as if
    // it had no permission.
    it('a delegated coordinator gets a retryable 409 TARGET_NOT_SAFE_TO_CLEAR while the target lane is busy', async () => {
      const pm = newProject('pm-2824b');
      const target = newProject('target-2824b');
      const pmBound = bindProject(pm);
      const targetBound = bindProject(target);
      await grantLifecycleAuthority(target, pm);
      const real = serverModule._activityObserver.get;
      serverModule._activityObserver.get = () => ({ activity: 'busy', reason: 'test', observedAt: null, ageSeconds: 0 });
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: '/clear', startupIntervention: true }, pmBound.headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'TARGET_NOT_SAFE_TO_CLEAR');
        assert.equal(res.body.workloadState, 'WORKING');
        assert.equal(res.body.clearance, 'do-not-clear');
        assert.equal(res.body.engineState, 'busy');
        assert.equal(res.body.retryable, true);
      } finally {
        serverModule._activityObserver.get = real;
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    it('delegated lifecycle authority covers /clear only, never another slash command', async () => {
      const pm = newProject('pm-2824c');
      const target = newProject('target-2824c');
      const pmBound = bindProject(pm);
      const targetBound = bindProject(target);
      await grantLifecycleAuthority(target, pm);
      const restore = await makeSafeToClear(targetBound);
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: '/not-clear', startupIntervention: true }, pmBound.headers);
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
      } finally {
        restore();
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    it('a PROJECT caller with no delegated authority is refused /clear even on a safe-to-clear lane', async () => {
      const stranger = newProject('stranger-2824');
      const target = newProject('target-2824d');
      const strangerBound = bindProject(stranger);
      const targetBound = bindProject(target);
      // No grantLifecycleAuthority call: stranger holds nothing over target.
      const restore = await makeSafeToClear(targetBound);
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: '/clear', startupIntervention: true }, strangerBound.headers);
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
      } finally {
        restore();
        store.sessions.kill(strangerBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    it('an unreadable target authority matrix answers 503 CONTROL_STATE_UNAVAILABLE, not a caller-blaming refusal', async () => {
      const pm = newProject('pm-2824e');
      const target = newProject('target-2824e');
      const pmBound = bindProject(pm);
      const targetBound = bindProject(target);
      await grantLifecycleAuthority(target, pm);
      const restore = await makeSafeToClear(targetBound);
      const origGetOpen = store.control.getOpenForProject;
      store.control.getOpenForProject = (projectId) => {
        const row = origGetOpen.call(store.control, projectId);
        return row ? { ...row, authority_json: '{not json' } : row;
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
          { command: '/clear', startupIntervention: true }, pmBound.headers);
        assert.equal(res.status, 503, JSON.stringify(res.body));
        assert.equal(res.body.code, 'CONTROL_STATE_UNAVAILABLE');
      } finally {
        store.control.getOpenForProject = origGetOpen;
        restore();
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    // #3687 + #3707 item 1: WHO may clear is decided before, and apart from,
    // whether the target is ready. An authorized caller with a target not
    // ready yet gets a retryable 409 naming the lane's composed state; anyone
    // without the authority, and any slash command but an exact `/clear`,
    // gets the same 403 whatever the target's state, so it is no oracle.
    describe('authority before readiness: retryable 409 TARGET_NOT_SAFE_TO_CLEAR (#3687) and Project Master /clear (#3707)', () => {
      const master = require('../lib/master');
      const masterAuthority = require('../lib/master-authority');
      const sessionsMod = require('../lib/sessions');
      const MASTER_LAUNCH = 'master-3707-launch';
      const MASTER_TOKEN = 'tok-3707-master-secret';

      /**
       * Post a workload receipt for `bound` and stub the activity observer.
       * @param {object} bound - From `bindProject`
       * @param {{state: string, clearance: string, wait?: string}} receipt
       * @param {string} activity - The observer's engine activity
       * @returns {Promise<Function>} Restores the observer
       */
      async function setLane(bound, receipt, activity) {
        const res = await request(server, 'POST', '/api/tc/workload',
          Object.assign({ schema: 'tc.workload/1', summary: 'test lane' }, receipt),
          { ...bound.headers, 'x-tangleclaw-cli': 'tc', 'x-tangleclaw-verb': 'workload.set' });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        const real = serverModule._activityObserver.get;
        serverModule._activityObserver.get = () => ({ activity, reason: 'test', observedAt: null, ageSeconds: 0 });
        return () => { serverModule._activityObserver.get = real; };
      }

      /**
       * Capture what the route would type into the target pane.
       * @returns {{injected: object[], restore: Function}}
       */
      function captureInject() {
        const real = sessionsMod.injectCommandAsync;
        const injected = [];
        sessionsMod.injectCommandAsync = (name, command, options) => { injected.push({ name, command, options }); return { ok: true, error: null }; };
        return { injected, restore: () => { sessionsMod.injectCommandAsync = real; } };
      }

      /**
       * Give the install a live, read-write Project Master: an enabled API
       * token and an operator-recorded write grant, through the real
       * `masterAuthority` (nothing about its verdict is stubbed), and a live
       * Master launch id for `resolveAccess` to bind.
       * @param {string} [accessLevel] - `write` (default) or `read-only`
       * @returns {{generation: number, headers: Function, restore: Function}}
       */
      function liveMaster(accessLevel = 'write') {
        const saved = JSON.parse(JSON.stringify(store.config.load()));
        const cfg = store.config.load();
        cfg.master = Object.assign({}, cfg.master, { apiTokenEnabled: true, apiToken: MASTER_TOKEN });
        const next = masterAuthority.applyOperatorAuthorityChange(cfg, { accessLevel, actor: 'test-operator-3707' });
        store.config.save(cfg);
        const realLaunch = master.liveMasterLaunchId;
        master.liveMasterLaunchId = () => ({ launchId: MASTER_LAUNCH, answered: true, cause: null });
        const headers = (over = {}) => {
          const h = {
            'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': MASTER_LAUNCH,
            authorization: `Bearer ${MASTER_TOKEN}`, 'x-tangleclaw-authority-generation': String(next.generation)
          };
          for (const [k, v] of Object.entries(over)) { if (v === undefined) delete h[k]; else h[k] = v; }
          return h;
        };
        return {
          generation: next.generation,
          headers,
          restore: () => { master.liveMasterLaunchId = realLaunch; store.config.save(saved); }
        };
      }

      /**
       * POST a command to `target` as `headers`.
       * @param {object} target - Project row
       * @param {string} command
       * @param {object} headers
       * @returns {Promise<{status: number, body: object}>}
       */
      const send = (target, command, headers) => request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/command`,
        { command, startupIntervention: true }, headers);

      // ── delegated coordinator ──

      for (const [label, receipt, activity, want] of [
        ['still settling (complete/safe-to-clear, engine not at rest)', { state: 'complete', clearance: 'safe-to-clear' }, 'not-at-rest',
          { workloadState: 'COMPLETE_NOT_CLEAR', engineState: 'not-at-rest' }],
        ['working', { state: 'working', clearance: 'do-not-clear' }, 'at-rest', { workloadState: 'WORKING', clearance: 'do-not-clear' }],
        ['do-not-clear', { state: 'complete', clearance: 'do-not-clear' }, 'at-rest', { workloadState: 'COMPLETE_NOT_CLEAR', clearance: 'do-not-clear' }],
        ['WAITING + safe-to-clear (a coordinator still needs AVAILABLE)', { state: 'waiting-external', clearance: 'safe-to-clear', wait: 'review' }, 'at-rest',
          { workloadState: 'WAITING', clearance: 'safe-to-clear' }]
      ]) {
        it(`a delegated coordinator gets 409 TARGET_NOT_SAFE_TO_CLEAR with the composed state when the target is ${label}`, async () => {
          const pm = newProject('pm-3687');
          const target = newProject('target-3687');
          const pmBound = bindProject(pm);
          const targetBound = bindProject(target);
          await grantLifecycleAuthority(target, pm);
          const restore = await setLane(targetBound, receipt, activity);
          const cap = captureInject();
          try {
            const res = await send(target, '/clear', pmBound.headers);
            assert.equal(res.status, 409, JSON.stringify(res.body));
            assert.equal(res.body.code, 'TARGET_NOT_SAFE_TO_CLEAR');
            for (const [k, v] of Object.entries(want)) assert.equal(res.body[k], v, k);
            assert.equal(res.body.retryable, true);
            assert.ok(Array.isArray(res.body.reasons));
            assert.equal(cap.injected.length, 0, 'nothing is typed onto a lane that is not ready');
          } finally {
            cap.restore();
            restore();
            store.sessions.kill(pmBound.sessionId, 'test cleanup');
            store.sessions.kill(targetBound.sessionId, 'test cleanup');
          }
        });
      }

      it('a delegated coordinator /clear on an AVAILABLE/safe-to-clear target is typed, unstamped, and answers 200', async () => {
        const pm = newProject('pm-3687ok');
        const target = newProject('target-3687ok');
        const pmBound = bindProject(pm);
        const targetBound = bindProject(target);
        await grantLifecycleAuthority(target, pm);
        const restore = await setLane(targetBound, { state: 'complete', clearance: 'safe-to-clear' }, 'at-rest');
        const cap = captureInject();
        try {
          const res = await send(target, '/clear', pmBound.headers);
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.deepEqual(cap.injected.map((i) => [i.command, i.options.serverPrefix]), [['/clear', null]]);
        } finally {
          cap.restore();
          restore();
          store.sessions.kill(pmBound.sessionId, 'test cleanup');
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });

      for (const [laneLabel, receipt, activity] of [
        ['busy', { state: 'working', clearance: 'do-not-clear' }, 'busy'],
        ['safe-to-clear', { state: 'complete', clearance: 'safe-to-clear' }, 'at-rest']
      ]) {
        it(`an unprivileged sibling, and an authorized coordinator's non-/clear slash command, both get 403 on a ${laneLabel} target (no readiness oracle)`, async () => {
          const pm = newProject('pm-3687n');
          const sibling = newProject('sib-3687n');
          const target = newProject('target-3687n');
          const pmBound = bindProject(pm);
          const sibBound = bindProject(sibling);
          const targetBound = bindProject(target);
          await grantLifecycleAuthority(target, pm);
          const restore = await setLane(targetBound, receipt, activity);
          const cap = captureInject();
          try {
            const sib = await send(target, '/clear', sibBound.headers);
            assert.equal(sib.status, 403, JSON.stringify(sib.body));
            assert.equal(sib.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
            assert.equal(sib.body.workloadState, undefined, 'a refused caller learns nothing of the lane');
            for (const cmd of ['/compact', '/exit', '/clear extra', '/clearx']) {
              const r = await send(target, cmd, pmBound.headers);
              assert.equal(r.status, 403, `${cmd}: ${JSON.stringify(r.body)}`);
              assert.equal(r.body.code, 'SLASH_COMMAND_OPERATOR_ONLY', cmd);
            }
            assert.equal(cap.injected.length, 0);
          } finally {
            cap.restore();
            restore();
            for (const b of [pmBound, sibBound, targetBound]) store.sessions.kill(b.sessionId, 'test cleanup');
          }
        });
      }

      it('a coordinator delegated over ANOTHER lane (cross-fleet) gets 403 here, busy target or not', async () => {
        const pm = newProject('pm-3687x');
        const theirs = newProject('theirs-3687x');
        const target = newProject('target-3687x');
        const pmBound = bindProject(pm);
        const theirsBound = bindProject(theirs);
        const targetBound = bindProject(target);
        await grantLifecycleAuthority(theirs, pm);
        const restore = await setLane(targetBound, { state: 'working', clearance: 'do-not-clear' }, 'busy');
        try {
          const res = await send(target, '/clear', pmBound.headers);
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
        } finally {
          restore();
          for (const b of [pmBound, theirsBound, targetBound]) store.sessions.kill(b.sessionId, 'test cleanup');
        }
      });

      // ── Project Master (#3707 item 1) ──

      for (const [label, receipt] of [
        ['AVAILABLE (complete/safe-to-clear)', { state: 'complete', clearance: 'safe-to-clear' }],
        ['WAITING + safe-to-clear', { state: 'waiting-external', clearance: 'safe-to-clear', wait: 'review' }]
      ]) {
        it(`the Project Master with live read-write authority may /clear a target that is ${label} and at rest`, async () => {
          const target = newProject('target-3707');
          const targetBound = bindProject(target);
          const restore = await setLane(targetBound, receipt, 'at-rest');
          const m = liveMaster();
          const cap = captureInject();
          try {
            const res = await send(target, '/clear', m.headers());
            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.deepEqual(cap.injected.map((i) => [i.command, i.options.serverPrefix]), [['/clear', null]]);
          } finally {
            cap.restore();
            m.restore();
            restore();
            store.sessions.kill(targetBound.sessionId, 'test cleanup');
          }
        });
      }

      for (const [label, receipt, activity, want] of [
        ['settling (complete/safe-to-clear, engine not at rest)', { state: 'complete', clearance: 'safe-to-clear' }, 'not-at-rest', { engineState: 'not-at-rest' }],
        ['WAITING + safe-to-clear with an engine not known to be at rest', { state: 'waiting-external', clearance: 'safe-to-clear', wait: 'review' }, 'unknown',
          { workloadState: 'WAITING', engineState: 'unknown' }],
        ['do-not-clear', { state: 'complete', clearance: 'do-not-clear' }, 'at-rest', { clearance: 'do-not-clear' }],
        ['busy', { state: 'working', clearance: 'do-not-clear' }, 'busy', { workloadState: 'WORKING', engineState: 'busy' }]
      ]) {
        it(`the Project Master gets 409 TARGET_NOT_SAFE_TO_CLEAR when the target is ${label}`, async () => {
          const target = newProject('target-3707n');
          const targetBound = bindProject(target);
          const restore = await setLane(targetBound, receipt, activity);
          const m = liveMaster();
          const cap = captureInject();
          try {
            const res = await send(target, '/clear', m.headers());
            assert.equal(res.status, 409, JSON.stringify(res.body));
            assert.equal(res.body.code, 'TARGET_NOT_SAFE_TO_CLEAR');
            for (const [k, v] of Object.entries(want)) assert.equal(res.body[k], v, k);
            assert.equal(res.body.retryable, true);
            assert.equal(cap.injected.length, 0);
          } finally {
            cap.restore();
            m.restore();
            restore();
            store.sessions.kill(targetBound.sessionId, 'test cleanup');
          }
        });
      }

      for (const [laneLabel, receipt, activity] of [
        ['safe-to-clear', { state: 'complete', clearance: 'safe-to-clear' }, 'at-rest'],
        ['busy', { state: 'working', clearance: 'do-not-clear' }, 'busy']
      ]) {
        it(`a Project Master call without live read-write authority gets 403 on a ${laneLabel} target, never the lane's state`, async () => {
          const target = newProject('target-3707f');
          const targetBound = bindProject(target);
          const restore = await setLane(targetBound, receipt, activity);
          const m = liveMaster();
          const cap = captureInject();
          try {
            for (const [why, headers] of [
              ['stale generation', m.headers({ 'x-tangleclaw-authority-generation': String(m.generation - 1) })],
              ['future generation', m.headers({ 'x-tangleclaw-authority-generation': String(m.generation + 1) })],
              ['missing generation header', m.headers({ 'x-tangleclaw-authority-generation': undefined })],
              ['malformed generation header', m.headers({ 'x-tangleclaw-authority-generation': '2abc' })],
              ['wrong token', m.headers({ authorization: 'Bearer not-the-token' })],
              ['missing token', m.headers({ authorization: undefined })]
            ]) {
              const res = await send(target, '/clear', headers);
              assert.equal(res.status, 403, `${why}: ${JSON.stringify(res.body)}`);
              assert.equal(res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY', why);
              assert.equal(res.body.workloadState, undefined, why);
            }
            const compact = await send(target, '/compact', m.headers());
            assert.equal(compact.status, 403, 'only an exact /clear, never another slash command');
            assert.equal(cap.injected.length, 0);
          } finally {
            cap.restore();
            m.restore();
            restore();
            store.sessions.kill(targetBound.sessionId, 'test cleanup');
          }
        });
      }

      it('a read-only (revoked) Project Master gets 403 on a safe-to-clear target', async () => {
        const target = newProject('target-3707ro');
        const targetBound = bindProject(target);
        const restore = await setLane(targetBound, { state: 'complete', clearance: 'safe-to-clear' }, 'at-rest');
        const m = liveMaster('read-only');
        const cap = captureInject();
        try {
          const res = await send(target, '/clear', m.headers());
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'SLASH_COMMAND_OPERATOR_ONLY');
          assert.equal(cap.injected.length, 0);
        } finally {
          cap.restore();
          m.restore();
          restore();
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });

      // ── Round 1 M1: authority before EVERY target-scoped gate ──

      const controlGate = require('../lib/control-gate');
      const coordinatorRotation = require('../lib/coordinator-rotation');
      const GENERIC_403 = {
        error: 'A command beginning with "/" runs a slash command in the recipient session and is refused from anyone but the operator.',
        code: 'SLASH_COMMAND_OPERATOR_ONLY'
      };

      /**
       * Put `target` behind one target-scoped gate, the way the route meets
       * it: a durable HOLD or STOP (`controlGate.checkMutation`), or a
       * coordinator rotation/refresh fence (`coordinatorRotation.gate`). Each
       * refusal carries target-specific fields an oracle would leak.
       * @param {'HOLD'|'STOP'|'FENCED'} kind
       * @param {object} target - Project row
       * @returns {Function} Restores the gate
       */
      function gateTarget(kind, target) {
        if (kind === 'FENCED') {
          const real = coordinatorRotation.gate;
          coordinatorRotation.gate = (args) => (args.projectId === target.id
            ? { status: 409, body: { error: 'fenced for an overdue refresh', code: 'COORDINATOR_REFRESH_FENCED', rotationId: 'rot-3687', projectId: target.id } }
            : real(args));
          return () => { coordinatorRotation.gate = real; };
        }
        const real = controlGate.checkMutation;
        const code = kind === 'HOLD' ? 'CONTROL_HELD' : 'CONTROL_STOPPED';
        controlGate.checkMutation = (args) => (args.subject && args.subject.kind === 'target' && args.subject.projectId === target.id
          ? { status: 423, message: `held: ${code}`, code, details: { projectId: target.id, assignmentId: 'asg-3687', generation: 7 } }
          : real(args));
        return () => { controlGate.checkMutation = real; };
      }

      for (const kind of ['HOLD', 'STOP', 'FENCED']) {
        it(`a ${kind} target: every unauthorized shape gets the identical generic 403 with no target fields, and nothing is typed`, async () => {
          const pm = newProject('pm-3687g');
          const sibling = newProject('sib-3687g');
          const theirs = newProject('theirs-3687g');
          const target = newProject('target-3687g');
          const pmBound = bindProject(pm);
          const sibBound = bindProject(sibling);
          const theirsBound = bindProject(theirs);
          const targetBound = bindProject(target);
          await grantLifecycleAuthority(target, pm);
          const crossPm = newProject('xpm-3687g');
          const crossBound = bindProject(crossPm);
          await grantLifecycleAuthority(theirs, crossPm);
          const restoreLane = await setLane(targetBound, { state: 'complete', clearance: 'safe-to-clear' }, 'at-rest');
          const m = liveMaster();
          const restoreGate = gateTarget(kind, target);
          const cap = captureInject();
          try {
            for (const [who, command, headers] of [
              ['unprivileged sibling /clear', '/clear', sibBound.headers],
              ['cross-fleet coordinator /clear', '/clear', crossBound.headers],
              ['Master at a stale generation /clear', '/clear', m.headers({ 'x-tangleclaw-authority-generation': String(m.generation - 1) })],
              ['Master with no generation /clear', '/clear', m.headers({ 'x-tangleclaw-authority-generation': undefined })],
              ['Master with a wrong token /clear', '/clear', m.headers({ authorization: 'Bearer nope' })],
              ['authorized coordinator /compact', '/compact', pmBound.headers],
              ['authorized coordinator /clear extra', '/clear extra', pmBound.headers],
              ['valid Master /compact', '/compact', m.headers()]
            ]) {
              const res = await send(target, command, headers);
              assert.equal(res.status, 403, `${who}: ${JSON.stringify(res.body)}`);
              assert.deepEqual(res.body, GENERIC_403, `${who}: the body is the generic refusal and nothing else`);
            }
            assert.equal(cap.injected.length, 0);
          } finally {
            cap.restore();
            restoreGate();
            m.restore();
            restoreLane();
            for (const b of [pmBound, sibBound, theirsBound, targetBound, crossBound]) store.sessions.kill(b.sessionId, 'test cleanup');
          }
        });

        it(`a ${kind} target: an AUTHORIZED /clear (coordinator or Master) still meets that gate, never bypasses it`, async () => {
          const pm = newProject('pm-3687h');
          const target = newProject('target-3687h');
          const pmBound = bindProject(pm);
          const targetBound = bindProject(target);
          await grantLifecycleAuthority(target, pm);
          const restoreLane = await setLane(targetBound, { state: 'complete', clearance: 'safe-to-clear' }, 'at-rest');
          const m = liveMaster();
          const restoreGate = gateTarget(kind, target);
          const cap = captureInject();
          try {
            const wantCode = { HOLD: 'CONTROL_HELD', STOP: 'CONTROL_STOPPED', FENCED: 'COORDINATOR_REFRESH_FENCED' }[kind];
            for (const [who, headers] of [['coordinator', pmBound.headers], ['Master', m.headers()]]) {
              const res = await send(target, '/clear', headers);
              assert.equal(res.body.code, wantCode, `${who}: ${JSON.stringify(res.body)}`);
            }
            assert.equal(cap.injected.length, 0, 'a gated lane is never typed into');
          } finally {
            cap.restore();
            restoreGate();
            m.restore();
            restoreLane();
            store.sessions.kill(pmBound.sessionId, 'test cleanup');
            store.sessions.kill(targetBound.sessionId, 'test cleanup');
          }
        });
      }

      it('an ordinary (non-slash) command keeps its order: a HOLD still answers it first', async () => {
        const sibling = newProject('sib-3687o');
        const target = newProject('target-3687o');
        const sibBound = bindProject(sibling);
        const targetBound = bindProject(target);
        const restoreGate = gateTarget('HOLD', target);
        try {
          const res = await send(target, 'ls -la', sibBound.headers);
          assert.equal(res.body.code, 'CONTROL_HELD', JSON.stringify(res.body));
        } finally {
          restoreGate();
          store.sessions.kill(sibBound.sessionId, 'test cleanup');
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });

      // ── Round 1 M2: every Master /clear attempt writes exactly one authority receipt ──

      /**
       * The Master's `clear` authority decisions, newest (highest row id)
       * first: rows written within the same second come back in no fixed
       * order, so the id, not the timestamp, says which is new.
       * @returns {object[]}
       */
      const clearDecisions = () => store.activity.query({ eventType: 'master.lifecycle-authority-decision', limit: 100000 })
        .map((e) => Object.assign({ id: e.id }, typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail))
        .filter((d) => d && d.action === 'clear')
        .sort((a, b) => b.id - a.id);

      it('every Project Master /clear attempt, admitted or refused, writes exactly one authority receipt', async () => {
        const target = newProject('target-3707a');
        const targetBound = bindProject(target);
        const restoreLane = await setLane(targetBound, { state: 'complete', clearance: 'safe-to-clear' }, 'at-rest');
        const cap = captureInject();
        try {
          let m = liveMaster();
          const cases = [
            ['admitted', m.headers(), 200, 'allow', 'ok'],
            ['missing generation', m.headers({ 'x-tangleclaw-authority-generation': undefined }), 403, 'refuse', 'generation-stale'],
            ['malformed generation', m.headers({ 'x-tangleclaw-authority-generation': '2abc' }), 403, 'refuse', 'generation-stale'],
            ['stale generation', m.headers({ 'x-tangleclaw-authority-generation': String(m.generation - 1) }), 403, 'refuse', 'generation-stale'],
            ['future generation', m.headers({ 'x-tangleclaw-authority-generation': String(m.generation + 1) }), 403, 'refuse', 'generation-stale'],
            ['wrong token', m.headers({ authorization: 'Bearer nope' }), 403, 'refuse', null],
            ['missing token', m.headers({ authorization: undefined }), 403, 'refuse', null]
          ];
          for (const [why, headers, status, decision, reason] of cases) {
            const before = clearDecisions().length;
            const res = await send(target, '/clear', headers);
            assert.equal(res.status, status, `${why}: ${JSON.stringify(res.body)}`);
            const after = clearDecisions();
            assert.equal(after.length - before, 1, `${why}: exactly one authority receipt`);
            assert.equal(after[0].decision, decision, why);
            if (reason) assert.equal(after[0].reason, reason, why);
          }
          m.restore();
          m = liveMaster('read-only');
          const before = clearDecisions().length;
          const ro = await send(target, '/clear', m.headers());
          assert.equal(ro.status, 403);
          const after = clearDecisions();
          assert.equal(after.length - before, 1, 'read-only: exactly one authority receipt');
          assert.deepEqual([after[0].decision, after[0].reason], ['refuse', 'read-only']);
          m.restore();
          const notClear = clearDecisions().length;
          m = liveMaster();
          await send(target, '/compact', m.headers());
          assert.equal(clearDecisions().length, notClear, 'a non-/clear slash command is no clear attempt and writes no clear receipt');
          m.restore();
        } finally {
          cap.restore();
          restoreLane();
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });
    });
  });

  describe('POST /api/sessions/:project/switch-model & /recover-retired-model — coordinator 403 diagnostics (#3507)', () => {
    /** Make `project` a verified Fleet Coordinator: the flag on disk, the role in the DB. */
    function makeCoordinator(project) {
      const config = store.projectConfig.load(project.path);
      store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
      store.coordinatorRoles.grant({
        roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
      });
    }

    function newProject(name) {
      return store.projects.create({
        name, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3507-coord-')), engine: 'claude'
      });
    }

    for (const routeSuffix of ['switch-model', 'recover-retired-model']) {
      const body = routeSuffix === 'switch-model' ? { model: 'claude-opus-5-5' } : undefined;

      it(`POST .../${routeSuffix}: a caller that is not a Fleet Coordinator at all gets failedPredicate NOT_FLEET_COORDINATOR`, async () => {
        const caller = newProject(`c3507a-${Math.random().toString(36).slice(2)}`);
        const target = newProject(`t3507a-${Math.random().toString(36).slice(2)}`);
        const callerBound = bindProject(caller);
        const targetBound = bindProject(target);
        try {
          const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/${routeSuffix}`, body, callerBound.headers);
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'FORBIDDEN');
          assert.equal(res.body.failedPredicate.code, 'NOT_FLEET_COORDINATOR', JSON.stringify(res.body));
          assert.equal(typeof res.body.failedPredicate.reason, 'string');
          assert.doesNotMatch(res.body.failedPredicate.reason, /\//, 'must disclose no filesystem path');
        } finally {
          store.sessions.kill(callerBound.sessionId, 'test cleanup');
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });

      it(`POST .../${routeSuffix}: a verified Fleet Coordinator acting OUTSIDE its own namespace gets failedPredicate OUTSIDE_FLEET_NAMESPACE`, async () => {
        const suffix = Math.random().toString(36).slice(2);
        const pm = newProject(`Fleet3507b-${suffix}-PM`);
        makeCoordinator(pm);
        const outsider = newProject(`unrelated3507b-${suffix}`);
        const pmBound = bindProject(pm);
        const outsiderBound = bindProject(outsider);
        try {
          const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(outsider.name)}/${routeSuffix}`, body, pmBound.headers);
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'FORBIDDEN');
          assert.equal(res.body.failedPredicate.code, 'OUTSIDE_FLEET_NAMESPACE', JSON.stringify(res.body));
        } finally {
          store.sessions.kill(pmBound.sessionId, 'test cleanup');
          store.sessions.kill(outsiderBound.sessionId, 'test cleanup');
        }
      });

      it(`POST .../${routeSuffix}: a failed coordinator predicate never blocks a separately-held delegated-lifecycle authority`, async () => {
        const suffix = Math.random().toString(36).slice(2);
        // Deliberately NOT a Fleet Coordinator at all (so the coordinator
        // predicate fails with NOT_FLEET_COORDINATOR) — admission must still
        // come through on delegated lifecycle authority alone.
        const delegate = newProject(`delegate3507c-${suffix}`);
        const target = newProject(`target3507c-${suffix}`);
        const delegateBound = bindProject(delegate);
        const targetBound = bindProject(target);
        const grantRes = await operatorRequest(server, 'POST', '/api/control/assignments', {
          projectId: target.id, requestId: crypto.randomUUID(), issueRef: '#3507',
          authority: { lifecycle: [`project:${delegate.id}`] }
        });
        assert.equal(grantRes.status, 201, JSON.stringify(grantRes.body));
        try {
          const res = await request(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/${routeSuffix}`, body, delegateBound.headers);
          // Admitted through delegated-lifecycle authority: never the 403 the
          // failed coordinator predicate alone would produce. (The downstream
          // call may still fail for an unrelated reason — e.g. no live
          // session for `/recover-retired-model` — but it must not be 403
          // FORBIDDEN with this caller blamed for lacking authority.)
          assert.notEqual(res.status, 403, JSON.stringify(res.body));
        } finally {
          store.sessions.kill(delegateBound.sessionId, 'test cleanup');
          store.sessions.kill(targetBound.sessionId, 'test cleanup');
        }
      });
    }
  });

  describe('POST /api/sessions/:project/command — startup admission gate (#1633)', () => {
    it('refuses ordinary task submission with 409 STARTUP_NOT_READY while the launch is starting', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session } = bindLaunchSequence(project);
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls' });
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'STARTUP_NOT_READY');
        assert.equal(res.body.startupReadiness.state, 'starting');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('admits a startupIntervention send while the launch is starting', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session } = bindLaunchSequence(project);
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', {
          command: 'ls', startupIntervention: true
        });
        assert.notEqual(res.body.code, 'STARTUP_NOT_READY');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    describe('priority: true (#3083)', () => {
      /** @returns {Record<string, string>} The dashboard's full operator proof on this open install. */
      const proofHeaders = () => ({ ...operatorHeaders(server), 'X-TC-Open-Token': require('../lib/open-install-token').mint() });

      it('lets a proven operator\'s priority send past the startup gate, and says so in the receipt', async () => {
        const project = store.projects.getByName('api-sess-test');
        const { session } = bindLaunchSequence(project);
        const sessionsMod = require('../lib/sessions');
        const realInject = sessionsMod.injectCommandAsync;
        const injected = [];
        sessionsMod.injectCommandAsync = (name, command, options) => { injected.push({ name, command, options }); return { ok: true, error: null }; };
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', priority: true }, proofHeaders());
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.equal(res.body.receipt.priority, true);
          assert.equal(injected.length, 1);
          assert.equal(injected[0].options.priority, true, 'the model-admission skip reaches injectCommand');
          const ordinary = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls' }, proofHeaders());
          assert.equal(ordinary.body.code, 'STARTUP_NOT_READY', 'without priority the same send still waits');
          assert.equal(injected.length, 1);
        } finally {
          sessionsMod.injectCommandAsync = realInject;
          store.sessions.kill(session.id, 'test cleanup');
        }
      });

      it('refuses priority from a caller without the full operator proof, instead of sending it at ordinary priority', async () => {
        const project = store.projects.getByName('api-sess-test');
        const { session } = bindLaunchSequence(project);
        try {
          const noToken = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', priority: true });
          assert.equal(noToken.status, 403, JSON.stringify(noToken.body));
          assert.equal(noToken.body.code, 'OPEN_INSTALL_TOKEN_INVALID');
        } finally {
          store.sessions.kill(session.id, 'test cleanup');
        }
      });

      it('refuses priority from a project session, even one dressed as the dashboard (403 OPERATOR_ONLY)', async () => {
        const peer = store.projects.create({ name: `peer-3083-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-peer-3083-')), engine: 'claude' });
        const bound = bindProject(peer);
        try {
          const plain = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', priority: true }, bound.headers);
          assert.equal(plain.status, 403, JSON.stringify(plain.body));
          assert.equal(plain.body.code, 'OPERATOR_ONLY');
          const dressed = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', priority: true },
            { ...proofHeaders(), ...bound.headers });
          assert.equal(dressed.status, 403, JSON.stringify(dressed.body));
          assert.equal(dressed.body.code, 'OPERATOR_ONLY');
        } finally {
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });

      it('refuses a non-boolean priority (400), and treats priority: false as an ordinary send', async () => {
        const bad = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', priority: 'yes' }, proofHeaders());
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, 'BAD_REQUEST');
        const project = store.projects.getByName('api-sess-test');
        const { session } = bindLaunchSequence(project);
        try {
          const off = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls', priority: false }, proofHeaders());
          assert.equal(off.body.code, 'STARTUP_NOT_READY');
        } finally {
          store.sessions.kill(session.id, 'test cleanup');
        }
      });
    });

    describe('an operator first turn past an unobserved model hold (#3673)', () => {
      /** @returns {Record<string, string>} The dashboard's full operator proof on this open install. */
      const proofHeaders = () => ({ ...operatorHeaders(server), 'X-TC-Open-Token': require('../lib/open-install-token').mint() });

      /**
       * A READY launch whose only blocker is its model admission: the launch's
       * durable verification observed nothing, and the reconciler's recheck
       * (stubbed, so no real `~/.codex` is read) answers `observed`.
       * @param {object|null} observed - What the recheck sees: `null` (still nothing), or a model.
       * @returns {{session: object, restore: () => void}}
       */
      function heldLaunch(observed) {
        const project = store.projects.getByName('api-sess-test');
        const { session, sequence } = bindLaunchSequence(project);
        store.launchSequences.markReady(sequence.id, sequence.revision, { kind: 'tc.ready/1' }, 'deadbeef');
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
          detail: { model: 'gpt-5.6-sol', effort: null, engine: 'codex', ok: false, state: 'hold', observed: null }
        });
        const reconciler = require('../lib/profile-reconciler');
        const realRecheck = reconciler.recheckUnobservedModel;
        reconciler.recheckUnobservedModel = () => ({ ok: false, observed });
        return { session, restore: () => { reconciler.recheckUnobservedModel = realRecheck; store.sessions.kill(session.id, 'test cleanup'); } };
      }

      /**
       * Stub `injectCommand` for one test, recording each call.
       * @param {object} [answer] - What it returns.
       * @returns {{calls: object[], restore: () => void}}
       */
      function stubInject(answer = { ok: true, error: null }) {
        const sessionsMod = require('../lib/sessions');
        const real = sessionsMod.injectCommandAsync;
        const calls = [];
        sessionsMod.injectCommandAsync = (name, command, options) => { calls.push({ name, command, options }); return answer; };
        return { calls, restore: () => { sessionsMod.injectCommandAsync = real; } };
      }

      it('lets a proven operator\'s ordinary send through as the first turn while nothing has been observed, and says so in the receipt', async () => {
        const held = heldLaunch(null);
        const inject = stubInject();
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'hello' }, proofHeaders());
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.equal(res.body.receipt.operatorFirstTurn, true);
          assert.equal(res.body.receipt.priority, false, 'not a priority send');
          assert.equal(inject.calls.length, 1);
          assert.equal(inject.calls[0].options.operatorFirstTurn, true);
        } finally {
          inject.restore();
          held.restore();
        }
      });

      it('still refuses the operator once the engine was seen running a different model (the mismatch the hold exists for)', async () => {
        const held = heldLaunch({ engine: 'codex', model: 'gpt-6-luna' });
        const inject = stubInject();
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'hello' }, proofHeaders());
          assert.equal(res.status, 409, JSON.stringify(res.body));
          assert.equal(res.body.code, 'STARTUP_NOT_READY');
          assert.equal(res.body.startupReadiness.blocker, 'model-unverified');
          assert.equal(inject.calls.length, 0, 'nothing was sent');
        } finally {
          inject.restore();
          held.restore();
        }
      });

      it('keeps a peer\'s send to the held lane at its retryable 409, never an operator refusal', async () => {
        const held = heldLaunch(null);
        const inject = stubInject();
        const peer = store.projects.create({ name: `peer-3673-${Math.random().toString(36).slice(2)}`,
          path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-peer-3673-')), engine: 'claude' });
        const bound = bindProject(peer);
        try {
          const res = await request(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'hello' }, bound.headers);
          assert.equal(res.status, 409, JSON.stringify(res.body));
          assert.equal(res.body.code, 'STARTUP_NOT_READY');
          assert.equal(inject.calls.length, 0);
        } finally {
          store.sessions.kill(bound.sessionId, 'test cleanup');
          inject.restore();
          held.restore();
        }
      });

      it('asks a request shaped like the operator\'s for the full proof before it is the first turn', async () => {
        const held = heldLaunch(null);
        const inject = stubInject();
        try {
          const noToken = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'hello' });
          assert.equal(noToken.status, 403, JSON.stringify(noToken.body));
          assert.equal(noToken.body.code, 'OPEN_INSTALL_TOKEN_INVALID');
          assert.equal(inject.calls.length, 0);
        } finally {
          inject.restore();
          held.restore();
        }
      });

      it('answers a model-admission hold from injectCommand as 409 MODEL_ADMISSION_HELD, not a 500', async () => {
        const project = store.projects.getByName('api-sess-test');
        const { session, sequence } = bindLaunchSequence(project);
        store.launchSequences.markReady(sequence.id, sequence.revision, { kind: 'tc.ready/1' }, 'deadbeef');
        const inject = stubInject({ ok: false, error: 'Session 1 is held from admission (model-unverified): post-launch model verification has not succeeded',
          code: 'MODEL_ADMISSION_HELD', modelAdmission: 'model-unverified' });
        try {
          const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'hello' });
          assert.equal(res.status, 409, JSON.stringify(res.body));
          assert.equal(res.body.code, 'MODEL_ADMISSION_HELD');
          assert.equal(res.body.modelAdmission, 'model-unverified');
        } finally {
          inject.restore();
          store.sessions.kill(session.id, 'test cleanup');
        }
      });
    });

    it('admits ordinary task submission once the launch is READY', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session, sequence } = bindLaunchSequence(project);
      try {
        store.launchSequences.markReady(sequence.id, sequence.revision, { kind: 'tc.ready/1' }, 'deadbeef');
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls' });
        assert.notEqual(res.body.code, 'STARTUP_NOT_READY');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('admits ordinary task submission for a sequence-less launch with a clean preflight', async () => {
      const project = store.projects.getByName('api-sess-test');
      const { session } = bindLaunchSequence(
        project,
        { applicable: false, reason: 'the engine declares no launch-sequence support' },
        { verdict: 'ok', requiresRecovery: false, reason: 'a current eligible publication' }
      );
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/command', { command: 'ls' });
        assert.notEqual(res.body.code, 'STARTUP_NOT_READY');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });

  describe('sessions.injectCommand — refused while this project\'s wrap is running (#2269)', () => {
    // A clean Claude Code composer: no dialog, nothing typed, nothing stored —
    // so the startup-dialog guard clears and the wrap-running guard is what is
    // under test (lifted from test/card-session-contract.test.js's proven shape).
    const CLEAN_COMPOSER = Object.freeze(['──────────', '❯ ', '──────────', '  ? for shortcuts']);

    /**
     * Stand up a tmux-stubbed, dialog-free session and return cleanup helpers.
     * @returns {{session: object, typed: () => number, cleanup: () => void}}
     */
    function readySession() {
      const tmux = require('../lib/tmux');
      const real = { hasSession: tmux.hasSession, probeSession: tmux.probeSession, capturePane: tmux.capturePane, sendKeys: tmux.sendKeys };
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'api-sess-wrap-guard' });
      let typed = 0;
      tmux.hasSession = () => true;
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.capturePane = () => ({ lines: CLEAN_COMPOSER, alternateScreen: false });
      tmux.sendKeys = () => { typed += 1; };
      return {
        session,
        typed: () => typed,
        cleanup: () => { Object.assign(tmux, real); store.sessions.kill(session.id, 'test cleanup'); }
      };
    }

    it('refuses with WRAP_RUNNING and types nothing while a wrap is claimed for this project', () => {
      const sessions = require('../lib/sessions');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      const { typed, cleanup } = readySession();
      const claim = wrapRunRegistry.begin('api-sess-test', null, {});
      assert.equal(claim.ok, true);
      try {
        const result = sessions.injectCommand('api-sess-test', 'ls');
        assert.equal(result.ok, false);
        assert.equal(result.wrapRunning.code, 'WRAP_RUNNING');
        assert.match(result.error, /^WRAP_RUNNING: /);
        assert.equal(typed(), 0, 'nothing was typed into the pane');
      } finally {
        wrapRunRegistry.finish('api-sess-test', claim.runId, null);
        wrapRunRegistry._resetForTests();
        cleanup();
      }
    });

    it('a priority send skips the model-admission hold, but never a running wrap (#3083)', () => {
      const sessions = require('../lib/sessions');
      const reconciler = require('../lib/profile-reconciler');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      const { session, typed, cleanup } = readySession();
      reconciler.setDesiredProfile(`session:${session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });
      try {
        const held = sessions.injectCommand('api-sess-test', 'ls');
        assert.equal(held.code, 'MODEL_ADMISSION_HELD', 'precondition: an ordinary send is held');
        assert.equal(sessions.injectCommand('api-sess-test', 'ls', { priority: true }).ok, true);
        assert.equal(typed(), 1);
        const claim = wrapRunRegistry.begin('api-sess-test', null, {});
        try {
          const refused = sessions.injectCommand('api-sess-test', 'ls', { priority: true });
          assert.equal(refused.ok, false);
          assert.equal(refused.wrapRunning.code, 'WRAP_RUNNING');
          assert.equal(typed(), 1, 'nothing more was typed');
        } finally {
          wrapRunRegistry.finish('api-sess-test', claim.runId, null);
        }
      } finally {
        wrapRunRegistry._resetForTests();
        reconciler._resetForTests();
        cleanup();
      }
    });

    it('an operator first turn passes a hold that observed nothing, is recorded, and never passes an observed mismatch (#3673)', () => {
      const sessions = require('../lib/sessions');
      const reconciler = require('../lib/profile-reconciler');
      const { session, typed, cleanup } = readySession();
      const project = store.projects.getByName('api-sess-test');
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
        detail: { model: 'gpt-5.6-sol', effort: null, engine: 'codex', ok: false, state: 'hold', observed: null }
      });
      const realRecheck = reconciler.recheckUnobservedModel;
      let observed = null;
      reconciler.recheckUnobservedModel = () => ({ ok: false, observed });
      try {
        const held = sessions.injectCommand('api-sess-test', 'hello');
        assert.equal(held.code, 'MODEL_ADMISSION_HELD', 'an ordinary send is held');
        assert.equal(sessions.modelHoldIsUnobservedOnly(session.id), true);
        assert.equal(sessions.activeModelHoldIsUnobservedOnly(project), true);
        assert.equal(sessions.injectCommand('api-sess-test', 'hello', { operatorFirstTurn: true }).ok, true);
        assert.equal(typed(), 1);
        const audit = store.activity.query({ sessionId: session.id, eventType: sessions.MODEL_ADMISSION_OPERATOR_FIRST_TURN_EVENT });
        assert.equal(audit.length, 1);
        assert.equal(audit[0].detail.modelAdmission, 'model-unverified');

        // The recheck now sees the engine running another model: the same flag no longer passes.
        observed = { engine: 'codex', model: 'gpt-6-luna' };
        const refused = sessions.injectCommand('api-sess-test', 'hello', { operatorFirstTurn: true });
        assert.equal(refused.code, 'MODEL_ADMISSION_HELD');
        assert.equal(sessions.modelHoldIsUnobservedOnly(session.id), false);
        assert.equal(typed(), 1, 'nothing more was typed');
      } finally {
        reconciler.recheckUnobservedModel = realRecheck;
        cleanup();
      }
    });

    it('an operator first turn never passes a launch whose own verification observed a mismatch (#3673)', () => {
      const sessions = require('../lib/sessions');
      const reconciler = require('../lib/profile-reconciler');
      const { session, typed, cleanup } = readySession();
      const project = store.projects.getByName('api-sess-test');
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
        detail: { model: 'gpt-5.6-sol', effort: null, engine: 'codex', ok: false, state: 'hold', observed: { engine: 'codex', model: 'gpt-6-luna' } }
      });
      const realRecheck = reconciler.recheckUnobservedModel;
      reconciler.recheckUnobservedModel = () => { throw new Error('a confirmed mismatch is never rechecked'); };
      try {
        assert.equal(sessions.modelHoldIsUnobservedOnly(session.id), false);
        const refused = sessions.injectCommand('api-sess-test', 'hello', { operatorFirstTurn: true });
        assert.equal(refused.code, 'MODEL_ADMISSION_HELD');
        assert.equal(typed(), 0);
      } finally {
        reconciler.recheckUnobservedModel = realRecheck;
        cleanup();
      }
    });

    it('a launch-owned first turn clears only an UNOBSERVED hold and remains fail-closed on a mismatch (#3727)', () => {
      const sessions = require('../lib/sessions');
      const reconciler = require('../lib/profile-reconciler');
      const { session, typed, cleanup } = readySession();
      const project = store.projects.getByName('api-sess-test');
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
        detail: { model: 'gpt-5.6-sol', effort: null, engine: 'codex', ok: false, state: 'hold', observed: null }
      });
      const realRecheck = reconciler.recheckUnobservedModel;
      let observed = null;
      reconciler.recheckUnobservedModel = () => ({ ok: false, observed });
      try {
        assert.equal(sessions.injectCommand('api-sess-test', 'tc start next', { launchSend: true }).ok, true,
          'the server-owned startup turn can create Codex rollout evidence');
        assert.equal(typed(), 1);
        const audit = store.activity.query({ sessionId: session.id, eventType: sessions.MODEL_ADMISSION_LAUNCH_FIRST_TURN_EVENT });
        assert.equal(audit.length, 1);
        observed = { engine: 'codex', model: 'gpt-6-luna' };
        const refused = sessions.injectCommand('api-sess-test', 'tc start next', { launchSend: true });
        assert.equal(refused.code, 'MODEL_ADMISSION_HELD');
        assert.equal(typed(), 1, 'an observed mismatch never receives a second launch-owned turn');
      } finally {
        reconciler.recheckUnobservedModel = realRecheck;
        cleanup();
      }
    });

    it('proceeds once the wrap has finished', () => {
      const sessions = require('../lib/sessions');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      const { typed, cleanup } = readySession();
      const claim = wrapRunRegistry.begin('api-sess-test', null, {});
      wrapRunRegistry.finish('api-sess-test', claim.runId, null);
      try {
        const result = sessions.injectCommand('api-sess-test', 'ls');
        assert.equal(result.ok, true);
        assert.equal(typed(), 1);
      } finally {
        wrapRunRegistry._resetForTests();
        cleanup();
      }
    });

    it('withholds the send when the registry cannot be read, same as a confirmed-running wrap', () => {
      const sessions = require('../lib/sessions');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      const { typed, cleanup } = readySession();
      const realGet = wrapRunRegistry.get;
      wrapRunRegistry.get = () => { throw new Error('registry exploded'); };
      try {
        const result = sessions.injectCommand('api-sess-test', 'ls');
        assert.equal(result.ok, false);
        assert.equal(result.wrapRunning.code, 'WRAP_RUNNING');
        assert.equal(typed(), 0);
      } finally {
        wrapRunRegistry.get = realGet;
        wrapRunRegistry._resetForTests();
        cleanup();
      }
    });
  });

  describe('GET /api/sessions/:project/status', () => {
    it('a stored blocker on a half-drawn frame is served as stored, with no sleep on the server (#2194)', async () => {
      const tmux = require('../lib/tmux');
      const startupDialog = require('../lib/startup-dialog');
      const real = { hasSession: tmux.hasSession, capturePane: tmux.capturePane, probeSession: tmux.probeSession, cursorInfo: tmux.cursorInfo };
      const realSettle = startupDialog._internal.settleSync;
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'api-sess-half-drawn' });
      store.sessions.setLaunchBlocker(session.id, { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude' });
      let settles = 0;
      tmux.hasSession = () => true;
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.cursorInfo = () => null;
      // One of the dialog's two markers drawn, and no prompt below it yet.
      tmux.capturePane = () => ({ lines: [' Accessing workspace:', '', ' ❯ No, exit'], alternateScreen: false });
      startupDialog._internal.settleSync = () => { settles += 1; };
      try {
        startupDialog.check('api-sess-half-drawn', store.engines.get('claude'));
        assert.equal(settles, 1, 'the frame is one a sender would read again');
        settles = 0;
        const status = await operatorRequest(server, 'GET', '/api/sessions/api-sess-test/status');
        assert.equal(status.status, 200);
        assert.equal(status.body.launchBlocker.code, 'trust_required');
        assert.equal(settles, 0);
        assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
      } finally {
        Object.assign(tmux, real);
        startupDialog._internal.settleSync = realSettle;
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });

  describe('POST /api/sessions/:project/wrap', () => {
    it('returns 404 when no active session', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {});
      assert.equal(res.status, 404);
    });

    it('returns 403 when password required but missing', async () => {
      // Set a password
      const config = store.config.load();
      const crypto = require('node:crypto');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync('testpass', salt, 64).toString('hex');
      config.deletePassword = `${salt}:${hash}`;
      store.config.save(config);

      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {});
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'FORBIDDEN');

      // Clean up password
      config.deletePassword = null;
      store.config.save(config);
    });
  });

  /**
   * The wrap POST answers 202 once the run is claimed. Wait for that run to
   * settle and return its outcome from /wrap/status — the payload the drawer
   * renders.
   * @param {object} srv - The test server
   * @param {{status: number, body: object}} accepted - The POST's response
   * @returns {Promise<object>} The run's result payload
   */
  async function settledWrapResult(srv, accepted) {
    assert.equal(accepted.status, 202, 'the POST answers once the run is claimed');
    for (let i = 0; i < 500; i++) {
      const status = await request(srv, 'GET', '/api/sessions/api-sess-test/wrap/status');
      if (status.body.runId === accepted.body.runId && !status.body.running && status.body.result) {
        return status.body.result;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    return assert.fail('the wrap never settled');
  }

  describe('POST /api/sessions/:project/wrap response (#139 Chunk 10)', () => {
    it('threads options from body to runWrapPipeline and surfaces pipelineResult', async () => {
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-pipeline-options-test'
      });
      // Stub the runner — Chunk 10's options-threading contract is what
      // we're pinning here, not the runner's internal behavior.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      let receivedOptions;
      wrapPipelineMod.runWrapPipeline = async (_name, options) => {
        receivedOptions = options;
        return {
          ok: true,
          blockedAt: null,
          results: [{ stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'deadbeef' }, blockers: [] }],
          commitSha: 'deadbeef',
          summary: null,
          error: null
        };
      };

      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {
          options: { skipTests: true, prHandling: { 42: 'defer' } }
        });
        const result = await settledWrapResult(server, res);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.status, 'wrapping');
        assert.match(res.body.runId, /^[0-9a-f]{32}$/);
        assert.equal(res.body.streamUrl, `/api/sessions/api-sess-test/wrap/stream/${res.body.runId}`);
        assert.equal(res.body.statusUrl, '/api/sessions/api-sess-test/wrap/status');
        assert.equal(res.body.pipelineResult, undefined, 'the 202 carries a handle, never a result');
        // #583's threading contract: body options pass through unchanged,
        // plus the wrap-run registry's progress hook rides along — named
        // here rather than swept into `userOptions`, which would let a
        // future hook land in the user-options assertion unnoticed.
        // #1404 adds a second server-owned key, `resumeFrom` — never the body's.
        // #1585 adds a third, `wrapRunId`: the identity a handoff publication binds to.
        // #1707 adds the registry's cancel hooks, and #1708 the server-resolved
        // keep-running answer with its source (always set, whatever the body said).
        const { onStepEvent, resumeFrom, wrapRunId, admitStep, isCancelRequested, controlGate, keepSessionRunning, keepSource, ...userOptions } = receivedOptions;
        assert.deepEqual(userOptions, { skipTests: true, prHandling: { 42: 'defer' } });
        assert.equal(typeof admitStep, 'function', '#1707 step admission threaded to the runner');
        assert.equal(typeof isCancelRequested, 'function', '#1707 cancel read threaded to the runner');
        assert.equal(typeof controlGate, 'function', '#1861 control gate threaded to the runner');
        assert.equal(keepSessionRunning, false, '#1708 resolved: the body did not say, the project never chose');
        assert.equal(keepSource, 'default');
        assert.equal(typeof onStepEvent, 'function', '#583/#185 progress hook threaded to the runner');
        assert.equal(resumeFrom, null, '#1404 resume record is server-set; no blocked predecessor here');
        assert.match(wrapRunId, /^[0-9a-f]{32}$/, '#1585 run id is server-set, never from the body');
        assert.ok(result.pipelineResult, 'the run\'s result must surface pipelineResult');
        assert.equal(result.pipelineResult.commitSha, 'deadbeef');
        assert.equal(result.status, 'wrapping');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        // Clean up the active session.
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'cleanup');
      }
    });

    it('records status:"blocked" as the run\'s result when the pipeline halts (not a server error)', async () => {
      const project = store.projects.getByName('api-sess-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-pipeline-blocked-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => ({
        ok: false,
        blockedAt: 'test',
        results: [
          { stepId: 'test', kind: 'test', status: 'blocked', output: { exitCode: 1 }, blockers: ['Test suite failed (exit 1)'] }
        ],
        commitSha: null,
        summary: null,
        error: null
      });

      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {});
        // A blocked pipeline is NOT a server error — drawer needs the
        // structured result to render decision widgets.
        const result = await settledWrapResult(server, res);
        assert.equal(result.ok, false);
        assert.equal(result.status, 'blocked');
        assert.equal(result.pipelineResult.blockedAt, 'test');
        assert.equal(result.pipelineResult.results[0].status, 'blocked');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'cleanup');
      }
    });

    it('records the pipeline\'s error as the run\'s result when it throws (pipelineResult absent)', async () => {
      const project = store.projects.getByName('api-sess-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-pipeline-threw-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => { throw new Error('synthetic'); };

      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {});
        // The run was claimed before it threw, so the POST accepted it; the
        // failure is the run's outcome.
        const result = await settledWrapResult(server, res);
        assert.equal(result.ok, false);
        assert.match(result.error || '', /synthetic/);
        assert.equal(result.pipelineResult, undefined);
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'cleanup');
      }
    });

    it('threads prHandling map verbatim from request body to runner (M5)', async () => {
      const project = store.projects.getByName('api-sess-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-pipeline-prhandling-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      let receivedOptions;
      wrapPipelineMod.runWrapPipeline = async (_n, opts) => {
        receivedOptions = opts;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };

      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {
          options: { prHandling: { '42': 'merge', '43': 'defer' } }
        });
        await settledWrapResult(server, res);
        // #583: user options unchanged + the registry progress hook, and
        // #1404's server-set resume record, #1707's cancel hooks and #1708's
        // resolved keep-running answer.
        const { onStepEvent, resumeFrom, wrapRunId, admitStep, isCancelRequested, controlGate, keepSessionRunning, keepSource, ...userOptions } = receivedOptions;
        assert.deepEqual(userOptions, { prHandling: { '42': 'merge', '43': 'defer' } });
        assert.equal(typeof onStepEvent, 'function');
        assert.equal(resumeFrom, null);

        // Pin the key-type contract: string-keyed PR numbers reach the
        // runner unchanged, matching `_normalizeHandling`'s
        // `String(key)` lookup (lib/wrap-steps/pr-check.js).
        assert.equal(typeof Object.keys(receivedOptions.prHandling)[0], 'string');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'cleanup');
      }
    });

    it('ignores non-object options bodies (defensive coercion)', async () => {
      const project = store.projects.getByName('api-sess-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-pipeline-bad-options-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      let received = 'sentinel';
      wrapPipelineMod.runWrapPipeline = async (_n, opts) => {
        received = opts;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };

      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {
          options: 'not-an-object'
        });
        await settledWrapResult(server, res);
        // #583: a discarded options body still reaches the runner carrying
        // ONLY server-owned keys — the registry progress hook (onStepEvent)
        // and #1404's resume record — and no user keys invented from the
        // malformed body.
        assert.deepEqual(Object.keys(received).sort(),
          ['admitStep', 'controlGate', 'isCancelRequested', 'keepSessionRunning', 'keepSource', 'onStepEvent', 'resumeFrom', 'wrapRunId'],
          'non-object options bodies must be discarded before reaching the runner (only server-owned keys remain)');
        assert.equal(received.resumeFrom, null);
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'cleanup');
      }
    });
  });

  // #3282 Arc R-Gate BLOCKING 1: a present, non-boolean options.auto (e.g. the
  // string "true") must be refused before any run is claimed, never silently
  // read downstream as auto: false (lib/wrap-steps/session-files.js's own
  // `opts.auto === true` check already treats anything but the literal
  // boolean as "not auto" -- with no validation here that reads as success).
  describe('POST /api/sessions/:project/wrap — options.auto validation (#3282 Arc R-Gate)', () => {
    it('admits options.auto: true and echoes it back true', async () => {
      const project = store.projects.getByName('api-sess-test');
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'wrap-auto-valid-test' });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => ({ ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null });

      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', { options: { auto: true } });
        assert.equal(res.status, 202);
        assert.equal(res.body.auto, true);
        await settledWrapResult(server, res);
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'cleanup');
      }
    });

    for (const bad of ['true', 1, null]) {
      it(`refuses options.auto: ${JSON.stringify(bad)} with 400 BAD_REQUEST, before any run is claimed`, async () => {
        const project = store.projects.getByName('api-sess-test');
        store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: `wrap-auto-invalid-${JSON.stringify(bad)}-test` });
        const wrapPipelineMod = require('../lib/wrap-pipeline');
        const realRun = wrapPipelineMod.runWrapPipeline;
        let ranPipeline = false;
        wrapPipelineMod.runWrapPipeline = async () => {
          ranPipeline = true;
          return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
        };

        try {
          const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', { options: { auto: bad } });
          assert.equal(res.status, 400);
          assert.equal(res.body.code, 'BAD_REQUEST');
          assert.equal(ranPipeline, false, 'the pipeline must never be claimed for a rejected request');
          // The run was never claimed, so a now-valid retry is not blocked by
          // a phantom WRAP_IN_PROGRESS from the refused attempt.
          const retry = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', { options: { auto: true } });
          assert.equal(retry.status, 202);
          await settledWrapResult(server, retry);
        } finally {
          wrapPipelineMod.runWrapPipeline = realRun;
          const active = store.sessions.getActive(project.id);
          if (active) store.sessions.kill(active.id, 'cleanup');
        }
      });
    }
  });

  describe('POST /api/sessions/:project/wrap response', () => {
    it('includes wrapSteps and captureFields in the run\'s result', async () => {
      // Create an active session to wrap
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-response-test'
      });

      // Stub the runner — this pins the response's legacy-surviving
      // field shape, not the pipeline's internals (those are covered in
      // wrap-pipeline tests).
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => ({
        ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null
      });

      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap', {});
        const result = await settledWrapResult(server, res);
        assert.equal(result.ok, true);
        assert.equal(result.status, 'wrapping');
        assert.ok(Array.isArray(result.wrapSteps));
        assert.ok(Array.isArray(result.captureFields));
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        // Cleanup
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'cleanup');
      }
    });
  });

  describe('POST /api/sessions/:project/wrap/complete', () => {
    it('returns 404 when there is no session to complete', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap/complete', {});
      assert.equal(res.status, 404);
    });

    it('completes the wrapping session with summary', async () => {
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-complete-test'
      });

      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap/complete', {
        summary: 'Manual wrap summary'
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.session.status, 'wrapped');
      assert.equal(res.body.session.wrapSummary, 'Manual wrap summary');
    });

    it('returns 409 SESSION_CHANGED when the named session is no longer current', async () => {
      // At the ROUTE, not just the library. The identity check's whole purpose is
      // that a stale client view reads as a stale view — a 500 reaches the page as
      // a server fault, and its finalizer latches permanently on that. This test
      // is also what pins the mapping to the route that PRODUCES the error: the
      // first version of it landed on DELETE /:project, which calls `killSession`
      // and can never emit this message.
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-complete-stale'
      });
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap/complete', {
          sessionId: session.id + 999
        });
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'SESSION_CHANGED');
        assert.equal(store.sessions.get(session.id).status, 'active',
          'the session it did not name is untouched');
      } finally {
        const still = store.sessions.get(session.id);
        if (still && still.status !== 'wrapped') store.sessions.kill(session.id, 'cleanup');
      }
    });

    it('returns 409, not 500, when the session ends mid-finalize', async () => {
      // This pins the ROUTE's half of the contract only: given the code, it
      // answers 409. The producer is stubbed here, so it cannot vouch that
      // `completeWrap` still emits the field — `test/sessions.test.js` asserts
      // that at the producer, and both halves are needed. The library's refusal
      // is a stale client view, not a server fault, and a 500 reaches the page
      // as one — its finalizer latches permanently on that. Same class as the
      // identity-check 409 above, one race later.
      const sessionsLifecycle = require('../lib/sessions');
      const original = sessionsLifecycle.completeWrap;
      sessionsLifecycle.completeWrap = () => ({
        session: null,
        code: 'SESSION_CHANGED',
        error: 'Session 5 for "api-sess-test" ended before this finalize could record it — nothing was changed.'
      });
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap/complete', {});
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'SESSION_CHANGED');
      } finally {
        sessionsLifecycle.completeWrap = original;
      }
    });

    it('accepts a request naming the current session', async () => {
      const project = store.projects.getByName('api-sess-test');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-complete-match'
      });

      const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test/wrap/complete', {
        sessionId: session.id,
        summary: 'Named wrap summary'
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.session.status, 'wrapped');
    });
  });

  describe('GET /api/sessions/:project/peek', () => {
    it('returns 404 when no active session', async () => {
      const res = await request(server, 'GET', '/api/sessions/api-sess-test/peek');
      assert.equal(res.status, 404);
    });

    // #3661: `composer=1` opts in to the composer's own reading, which sees
    // Claude Code's dim (SGR 2) suggested prompt that the uncoloured captured
    // lines cannot. Each case runs against a real active session row with
    // tmux's pane reads stubbed.
    describe('the opt-in composer reading (#3661)', () => {
      /**
       * Run `fn` with an active session of `engineId` (the project's own
       * engine is claude) and tmux's pane reads stubbed: the capture answers
       * one line, and the composer read answers `draft` (or throws).
       * @param {string} engineId
       * @param {object|Error} draft - What `tmux._readDraft` returns, or throws.
       * @param {Function} fn - Receives the composer reads recorded.
       * @returns {Promise<void>}
       */
      async function withPane(engineId, draft, fn) {
        const tmux = require('../lib/tmux');
        const project = store.projects.getByName('api-sess-test');
        const session = store.sessions.start({ projectId: project.id, engineId, tmuxSession: 'peek-composer-3661' });
        const real = { probeSessionAsync: tmux.probeSessionAsync, capturePaneAsync: tmux.capturePaneAsync, readPaneAsync: tmux.readPaneAsync, _readDraft: tmux._readDraft };
        const reads = [];
        const cap = { lines: ['❯ run the tests'], alternateScreen: false };
        tmux.probeSessionAsync = async () => ({ answered: true, live: true, cause: null });
        tmux.capturePaneAsync = async () => cap;
        tmux.readPaneAsync = async () => ({ cap, above: 0, cursor: null });
        tmux._readDraft = (tmuxSession, engine) => {
          reads.push({ tmuxSession, engine });
          if (draft instanceof Error) throw draft;
          return draft;
        };
        try {
          await fn(reads);
        } finally {
          Object.assign(tmux, real);
          store.sessions.kill(session.id, 'test cleanup');
        }
      }

      it('without composer=1 the response keeps its legacy shape and the composer is never read', async () => {
        await withPane('claude', { state: 'empty', text: '' }, async (reads) => {
          const res = await request(server, 'GET', '/api/sessions/api-sess-test/peek?lines=40');
          assert.equal(res.status, 200);
          assert.deepEqual(Object.keys(res.body).sort(), ['alternateScreen', 'lines', 'project', 'tmuxSession']);
          assert.equal(reads.length, 0);
          const other = await request(server, 'GET', '/api/sessions/api-sess-test/peek?lines=40&composer=true');
          assert.equal(Object.hasOwn(other.body, 'composer'), false, 'only the exact composer=1 opts in');
        });
        await withPane('claude', { state: 'empty', text: '' }, async () => {
          const result = await require('../lib/sessions').peek('api-sess-test', { lines: 40 });
          assert.equal(Object.hasOwn(result, 'composer'), false, 'the lib result has no composer key either');
        });
      });

      it('empty: a dim suggestion reads as an empty composer, with no text', async () => {
        await withPane('claude', { state: 'empty', text: '', reason: null, rows: 1 }, async () => {
          const res = await request(server, 'GET', '/api/sessions/api-sess-test/peek?lines=40&composer=1');
          assert.equal(res.status, 200);
          assert.deepEqual(res.body.composer, { state: 'empty', text: '' });
          assert.deepEqual(res.body.lines, ['❯ run the tests'], 'the captured lines are unchanged');
        });
      });

      it('draft: typed text comes back, and nothing but state and text leaves', async () => {
        await withPane('claude', { state: 'draft', text: 'run the tests', reason: 'internal', draftPresent: true, rows: 1, complete: true }, async () => {
          const res = await request(server, 'GET', '/api/sessions/api-sess-test/peek?lines=40&composer=1');
          assert.deepEqual(res.body.composer, { state: 'draft', text: 'run the tests' });
        });
      });

      it('not-located: the reader\'s diagnostic reason is not disclosed, and a throw reads the same', async () => {
        await withPane('claude', { state: 'not-located', text: 'x', reason: 'engine "claude" declares no composer profile at /secret/path' }, async () => {
          const res = await request(server, 'GET', '/api/sessions/api-sess-test/peek?lines=40&composer=1');
          assert.deepEqual(res.body.composer, { state: 'not-located', text: '' });
          assert.doesNotMatch(JSON.stringify(res.body), /secret|declares no composer/);
        });
        await withPane('claude', new Error('tmux went away'), async () => {
          const res = await request(server, 'GET', '/api/sessions/api-sess-test/peek?lines=40&composer=1');
          assert.equal(res.status, 200);
          assert.deepEqual(res.body.composer, { state: 'not-located', text: '' });
        });
      });

      it('reads the composer with the ACTIVE session\'s engine, not the project\'s', async () => {
        await withPane('codex', { state: 'empty', text: '' }, async (reads) => {
          await request(server, 'GET', '/api/sessions/api-sess-test/peek?lines=40&composer=1');
          assert.deepEqual(reads, [{ tmuxSession: 'peek-composer-3661', engine: 'codex' }]);
        });
      });
    });
  });

  describe('DELETE /api/sessions/:project', () => {
    it('returns 404 when no active session', async () => {
      const res = await operatorRequest(server, 'DELETE', '/api/sessions/api-sess-test', {});
      assert.equal(res.status, 404);
    });

    it('returns 403 when password required but wrong', async () => {
      const config = store.config.load();
      const crypto = require('node:crypto');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync('secret', salt, 64).toString('hex');
      config.deletePassword = `${salt}:${hash}`;
      store.config.save(config);

      const res = await operatorRequest(server, 'DELETE', '/api/sessions/api-sess-test', {
        password: 'wrong'
      });
      assert.equal(res.status, 403);

      config.deletePassword = null;
      store.config.save(config);
    });

    it('returns 200 with reconciled:true when killSession reports orphan tmux cleanup (#105)', async () => {
      // Stub the lifecycle layer to simulate "no DB row but tmux orphan was killed".
      const sessionsLifecycle = require('../lib/sessions');
      const original = sessionsLifecycle.killSession;
      sessionsLifecycle.killSession = () => ({ session: null, reconciled: true, error: null });

      try {
        const res = await operatorRequest(server, 'DELETE', '/api/sessions/api-sess-test', {});
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.reconciled, true);
        assert.equal(res.body.project, 'api-sess-test');
        // No session id is surfaced — there was no DB row to update.
        assert.equal(res.body.sessionId, undefined);
      } finally {
        sessionsLifecycle.killSession = original;
      }
    });

    it('returns 200 with sessionId when killSession kills a session stuck mid-wrap (#105)', async () => {
      const sessionsLifecycle = require('../lib/sessions');
      const original = sessionsLifecycle.killSession;
      sessionsLifecycle.killSession = () => ({
        session: { id: 9999, durationSeconds: 42, status: 'killed' },
        error: null
      });

      try {
        const res = await operatorRequest(server, 'DELETE', '/api/sessions/api-sess-test', {});
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.sessionId, 9999);
        assert.equal(res.body.status, 'killed');
        assert.equal(res.body.durationSeconds, 42);
        assert.notEqual(res.body.reconciled, true);
      } finally {
        sessionsLifecycle.killSession = original;
      }
    });
  });

  describe('POST /api/sessions/:project (launch)', () => {
    it('returns 404 for unknown project', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/nonexistent', {});
      assert.equal(res.status, 404);
    });

    it('answers 409 ENGINE_PROFILE_INVALID, not 500, when the engine profile is not the profile asked for; nothing is started (#2128)', async () => {
      // THE MUTATION THIS CATCHES: dropping the code branch in the route, so the
      // refusal falls through to the prose matcher and out as a 500. The remedy
      // is to repair a profile file; nothing internal failed.
      const store2 = require('../lib/store');
      const tmux = require('../lib/tmux');
      const enginesLib = require('../lib/engines');
      const project = store2.projects.getByName('api-sess-test');
      const realGet = store2.engines.get;
      const realDetect = enginesLib.detectEngine;
      const realCreate = tmux.createSession;
      const realHas = tmux.hasSession;
      const real = realGet.call(store2.engines, project.engineId || 'claude');
      const { id: _dropped, ...identityless } = real;
      let detected = 0;
      let created = 0;
      store2.engines.get = (id) => (id === real.id ? identityless : realGet.call(store2.engines, id));
      enginesLib.detectEngine = () => { detected += 1; return { available: true }; };
      tmux.createSession = () => { created += 1; throw new Error('a pane must not be created'); };
      tmux.hasSession = () => false;
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test', {});
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'ENGINE_PROFILE_INVALID');
        assert.match(res.body.error, /was not launched: its profile ".*" is not usable \(what the store returned does not carry an `id`\)/);
        assert.match(res.body.error, /Nothing was started\.$/);
        assert.equal(detected, 0, 'the engine was not looked for');
        assert.equal(created, 0, 'no pane was created');
        assert.equal(store2.sessions.getActive(project.id), null, 'and no session row was started');
      } finally {
        store2.engines.get = realGet;
        enginesLib.detectEngine = realDetect;
        tmux.createSession = realCreate;
        tmux.hasSession = realHas;
      }
    });

    it('answers 503, not 500, when tmux would not say whether a session is running', async () => {
      // The refusal exists because a wedged tmux must not have a running session
      // written off (#900) — but a refusal that reaches the browser as
      // `500 INTERNAL_ERROR` tells the operator the opposite of the truth twice
      // over: nothing internal failed, and nothing was changed.
      //
      // THE MUTATION THIS CATCHES: dropping the code branch in the route, so the
      // refusal falls through to the prose matcher and out as a 500. It also
      // pins the code path itself — classifying by substring means a reworded
      // message silently changes the status.
      const tmux = require('../lib/tmux');
      const store2 = require('../lib/store');
      const project = store2.projects.getByName('api-sess-test');
      const session = store2.sessions.start({
        projectId: project.id, engineId: 'claude', tmuxSession: 'tc-api-sess-wedge'
      });
      const realProbe = tmux.probeSession;
      tmux.probeSession = () => ({ live: false, answered: false, cause: 'read-timed-out' });
      try {
        const res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test', {});

        assert.equal(res.status, 503);
        assert.equal(res.body.code, 'LIVENESS_UNKNOWN');
        assert.match(res.body.error, /could not determine/i);
        assert.equal(store2.sessions.get(session.id).status, 'active',
          'and the record it could not verify is still there');
      } finally {
        tmux.probeSession = realProbe;
        if (store2.sessions.get(session.id).status === 'active') {
          store2.sessions.kill(session.id, 'test cleanup');
        }
      }
    });

    describe('launchModeWarning (#3507)', () => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      const launchBootstrap = require('../lib/launch-bootstrap');
      const launchKickoff = require('../lib/launch-kickoff');
      const store2 = require('../lib/store');
      const real = {};

      before(() => {
        Object.assign(real, {
          createSession: tmux.createSession, hasSession: tmux.hasSession,
          killSession: tmux.killSession, sendKeys: tmux.sendKeys,
          detectEngine: enginesModule.detectEngine,
          bootstrap: launchBootstrap.bootstrap, kickoff: launchKickoff.kickoff
        });
        tmux.sendKeys = () => true;
        tmux.hasSession = () => false;
        tmux.killSession = () => true;
        tmux.createSession = () => true;
        enginesModule.detectEngine = () => ({ available: true, path: '/opt/fake/bin/claude' });
        launchBootstrap.bootstrap = () => Promise.resolve('fired');
        launchKickoff.kickoff = () => Promise.resolve('not-silent');
      });

      after(() => {
        tmux.createSession = real.createSession;
        tmux.hasSession = real.hasSession;
        tmux.killSession = real.killSession;
        tmux.sendKeys = real.sendKeys;
        enginesModule.detectEngine = real.detectEngine;
        launchBootstrap.bootstrap = real.bootstrap;
        launchKickoff.kickoff = real.kickoff;
      });

      it('a configured defaultLaunchMode the engine does not honor surfaces a structured launchModeWarning on a real synchronous launch', async () => {
        const project = store2.projects.getByName('api-sess-test');
        const config = store2.projectConfig.load(project.path);
        store2.projectConfig.save(project.path, { ...config, defaultLaunchMode: 'yesAlways' });
        let res;
        try {
          res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test', {});
          assert.equal(res.status, 201, JSON.stringify(res.body));
          assert.ok(res.body.launchModeWarning, 'a non-default mode the engine does not honor must be reported');
          assert.equal(res.body.launchModeWarning.engine, 'claude');
          assert.equal(res.body.launchModeWarning.configuredMode, 'yesAlways');
          assert.equal(res.body.launchModeWarning.appliedMode, 'default');
        } finally {
          store2.projectConfig.save(project.path, { ...config, defaultLaunchMode: 'default' });
          const active = store2.sessions.getActive(project.id);
          if (active) store2.sessions.kill(active.id, 'test cleanup');
        }
      });

      it('an explicit body.launchMode always wins outright and emits no stale-default warning', async () => {
        const project = store2.projects.getByName('api-sess-test');
        const config = store2.projectConfig.load(project.path);
        store2.projectConfig.save(project.path, { ...config, defaultLaunchMode: 'yesAlways' });
        let res;
        try {
          res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test', { launchMode: 'default' });
          assert.equal(res.status, 201, JSON.stringify(res.body));
          assert.equal(res.body.launchModeWarning, null, 'an explicit launchMode must suppress the stale-default warning entirely');
        } finally {
          store2.projectConfig.save(project.path, { ...config, defaultLaunchMode: 'default' });
          const active = store2.sessions.getActive(project.id);
          if (active) store2.sessions.kill(active.id, 'test cleanup');
        }
      });

      it('a configured mode the engine already honors reports no warning (nothing silently dropped)', async () => {
        const project = store2.projects.getByName('api-sess-test');
        const config = store2.projectConfig.load(project.path);
        store2.projectConfig.save(project.path, { ...config, defaultLaunchMode: 'default' });
        let res;
        try {
          res = await operatorRequest(server, 'POST', '/api/sessions/api-sess-test', {});
          assert.equal(res.status, 201, JSON.stringify(res.body));
          assert.equal(res.body.launchModeWarning, null);
        } finally {
          const active = store2.sessions.getActive(project.id);
          if (active) store2.sessions.kill(active.id, 'test cleanup');
        }
      });
    });
  });

  describe('GET /api/activity', () => {
    it('returns activity entries', async () => {
      const res = await request(server, 'GET', '/api/activity');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.entries));
    });

    it('filters by event type', async () => {
      const res = await request(server, 'GET', '/api/activity?type=session.wrapped');
      assert.equal(res.status, 200);
      for (const entry of res.body.entries) {
        assert.equal(entry.eventType, 'session.wrapped');
      }
    });

    it('respects limit', async () => {
      const res = await request(server, 'GET', '/api/activity?limit=2');
      assert.equal(res.status, 200);
      assert.ok(res.body.entries.length <= 2);
    });

    it('entries have expected fields', async () => {
      const res = await request(server, 'GET', '/api/activity?limit=1');
      if (res.body.entries.length > 0) {
        const entry = res.body.entries[0];
        assert.ok('id' in entry);
        assert.ok('eventType' in entry);
        assert.ok('createdAt' in entry);
        // projectName enrichment
        assert.ok('projectName' in entry);
      }
    });

    it('filters by project name', async () => {
      const res = await request(server, 'GET', '/api/activity?project=api-sess-test');
      assert.equal(res.status, 200);
      // All entries should be for this project
      for (const entry of res.body.entries) {
        if (entry.projectName) {
          assert.equal(entry.projectName, 'api-sess-test');
        }
      }
    });
  });

  describe('POST /api/master/wrap (#3137)', () => {
    it('is refused without operator proof', async () => {
      const res = await request(server, 'POST', '/api/master/wrap', {});
      assert.equal(res.status, 403);
    });

    it('captures and persists a continuity capsule, without ever touching a real tmux session', async () => {
      const tmux = require('../lib/tmux');
      const realProbe = tmux.probeSession;
      const realKill = tmux.killSession;
      // `answered: true, live: false` is the ordinary "no Master running"
      // reading — ensureMasterSession's relaunch path then falls straight
      // into the plain launch branch (no kill), which the tmux guard at the
      // top of this file stops. The throwing killSession stub is a
      // tripwire: if that reasoning is ever wrong, the test fails loudly
      // instead of silently touching this machine's real `tangleclaw-master`
      // session (same discipline test/master.test.js's own top comment states).
      tmux.probeSession = () => ({ live: false, answered: true, cause: null });
      tmux.killSession = () => { throw new Error('must never attempt to kill a real tmux session in this test'); };
      try {
        const res = await operatorRequest(server, 'POST', '/api/master/wrap', {});
        assert.ok(res.body.capsule, 'the capsule must be reported regardless of how the relaunch half resolves');
        assert.equal(res.body.capsule.schema, 'tangleclaw-continuity/v1');
        assert.match(res.body.capsule.digest, /^[0-9a-f]{64}$/);
        assert.ok(fs.existsSync(res.body.capsule.path), 'the capsule file must actually be on disk');
        const onDisk = JSON.parse(fs.readFileSync(res.body.capsule.path, 'utf8'));
        assert.equal(onDisk.generation, res.body.capsule.generation);
        assert.equal(onDisk.lifecycle.transition, 'finalize-relaunch');
      } finally {
        tmux.probeSession = realProbe;
        tmux.killSession = realKill;
      }
    });
  });

  describe('Admin-PM attachments (#3137)', () => {
    // A minimal, real, valid 1x1 PNG — `readImageFile` checks the byte
    // signature, not just the extension, so a fixture has to actually be one.
    const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';

    after(async () => {
      // Best-effort cleanup so a failed assertion mid-suite does not leak a
      // pending attachment into a later test in this same file.
      await operatorRequest(server, 'DELETE', '/api/master/attachments/w2c-test.png');
    });

    it('every route is refused without operator proof', async () => {
      const post = await request(server, 'POST', '/api/master/attachments', { filename: 'x.png', content: TINY_PNG_BASE64 });
      assert.equal(post.status, 403);
      const get = await request(server, 'GET', '/api/master/attachments');
      assert.equal(get.status, 403);
      const img = await request(server, 'GET', '/api/master/attachments/x.png');
      assert.equal(img.status, 403);
      const del = await request(server, 'DELETE', '/api/master/attachments/x.png');
      assert.equal(del.status, 403);
    });

    it('tells a verified project what only the operator may do, naming Admin-PM (#4016)', async () => {
      const bound = bindProject(store.projects.create({ name: 'caller-4016', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4016-')), engine: 'claude' }));
      for (const [method, url, action] of [
        ['POST', '/api/master/wrap', 'wrap and relaunch Admin-PM'],
        ['POST', '/api/master/attachments', 'attach a photo or screenshot for Admin-PM'],
        ['GET', '/api/master/attachments', "list Admin-PM's pending attachments"],
        ['GET', '/api/master/attachments/x.png', 'preview a pending Admin-PM attachment'],
        ['DELETE', '/api/master/attachments/x.png', 'delete a pending Admin-PM attachment']
      ]) {
        const res = await request(server, method, url, method === 'POST' ? {} : undefined, bound.headers);
        assert.equal(res.status, 403, url);
        assert.ok(res.body.error.includes(`Only the operator can ${action}`), res.body.error);
      }
    });

    it('rejects a missing filename or empty content before ever writing anything', async () => {
      const noFilename = await operatorRequest(server, 'POST', '/api/master/attachments', { content: TINY_PNG_BASE64 });
      assert.equal(noFilename.status, 400);
      const noContent = await operatorRequest(server, 'POST', '/api/master/attachments', { filename: 'w2c-test.png', content: '' });
      assert.equal(noContent.status, 400);
    });

    it('saves a photo, lists it, previews it, and deletes it — the full lifecycle', async () => {
      // The route's un-stubbed notify path calls `master.injectMasterCommand`,
      // which probes the REAL `tangleclaw-master` tmux session — on a machine
      // where that session genuinely happens to be live, an un-stubbed probe
      // here would risk a real `sendKeys` into the operator's actual Admin-PM
      // pane. Same discipline as the wrap test above: answered-but-absent,
      // never the real tmux state.
      const tmux = require('../lib/tmux');
      const realProbe = tmux.probeSession;
      const realSendKeys = tmux.sendKeys;
      tmux.probeSession = () => ({ live: false, answered: true, cause: null });
      tmux.sendKeys = () => { throw new Error('must never type into a real tmux session in this test'); };
      let saved;
      try {
        saved = await operatorRequest(server, 'POST', '/api/master/attachments', {
          filename: 'w2c-test.png', content: TINY_PNG_BASE64
        });
      } finally {
        tmux.probeSession = realProbe;
        tmux.sendKeys = realSendKeys;
      }
      assert.equal(saved.status, 200);
      assert.equal(saved.body.ok, true);
      assert.equal(saved.body.relPath, 'secrets/w2c-test.png');
      // Admin-PM's pane notification is best-effort (no real Master runs in
      // this suite), so only its SHAPE is asserted — never whether it
      // actually reached a pane.
      assert.equal(typeof saved.body.notified, 'boolean');
      assert.equal(saved.body.notified, false, 'the Master is not running in this test, so the notify attempt must report failure, not silently succeed');

      const listed = await operatorRequest(server, 'GET', '/api/master/attachments');
      assert.equal(listed.status, 200);
      assert.ok(listed.body.files.some((f) => f.filename === 'w2c-test.png'));

      const previewed = await operatorRequest(server, 'GET', '/api/master/attachments/w2c-test.png');
      assert.equal(previewed.status, 200);

      const deleted = await operatorRequest(server, 'DELETE', '/api/master/attachments/w2c-test.png');
      assert.equal(deleted.status, 200);
      assert.equal(deleted.body.deleted, true);

      const listedAfter = await operatorRequest(server, 'GET', '/api/master/attachments');
      assert.ok(!listedAfter.body.files.some((f) => f.filename === 'w2c-test.png'));
    });

    it('a second write with notify:false is not announced to the pane', async () => {
      const res = await operatorRequest(server, 'POST', '/api/master/attachments', {
        filename: 'w2c-test.png', content: TINY_PNG_BASE64, notify: false
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.notified, false);
    });

    it('404s a preview or delete of a name that was never saved', async () => {
      const previewed = await operatorRequest(server, 'GET', '/api/master/attachments/never-saved.png');
      assert.equal(previewed.status, 404);
      const deleted = await operatorRequest(server, 'DELETE', '/api/master/attachments/never-saved.png');
      assert.equal(deleted.status, 404);
    });
  });
});
