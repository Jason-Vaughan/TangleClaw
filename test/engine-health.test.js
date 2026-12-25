'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { setLevel } = require('../lib/logger');
const engineHealth = require('../lib/engine-health');
const tmux = require('../lib/tmux');
const { uniqueSessionName } = require('./_tmux-session-names');
const { createTmuxSandbox } = require('./helpers/tmux-sandbox');

require('./_tmux-guard').installTmuxGuard();

// #3130's own fix (test/tmux.test.js) never reached this file: `lib/tmux.js`'s
// default-socket calls strip `TMUX` from their own child env so they target
// the TRUE default server rather than whatever socket this process's own
// ambient `$TMUX` names (e.g. a TangleClaw-launched Builder pane, which can
// itself be running on `tangleclaw-tcc-authorized`) — but this file's raw
// `execFileSync` calls against the default server (no `-L`) do not go
// through that stripping, so without this they check a DIFFERENT server
// than production code does whenever this suite runs from inside any tmux
// pane. node:test gives each test FILE its own process, so this is scoped
// to this file alone.
delete process.env.TMUX;

setLevel('error');

const {
  STATES,
  UNRESPONSIVE_STRIKES_FOR_CRASHED,
  HANDOFF_TAIL_LINES,
  probeTmuxEngine,
  probeWebuiEngine,
  createHealthTracker,
  recordProbeResult,
  lastKnownLines,
  buildFailoverHandoffPrime,
  recordCrashTelemetry
} = engineHealth;

describe('recordProbeResult — classification from a run of probes (#109)', () => {
  it('a live, answered probe is HEALTHY and resets strikes', () => {
    const tracker = createHealthTracker();
    const result = recordProbeResult(tracker, 's1', { answered: true, live: true, cause: null });
    assert.equal(result.state, STATES.HEALTHY);
    assert.equal(result.strikes, 0);
  });

  it('an answered probe that says the session is gone is CRASHED immediately, no strikes needed', () => {
    const tracker = createHealthTracker();
    const result = recordProbeResult(tracker, 's1', { answered: true, live: false, cause: null });
    assert.equal(result.state, STATES.CRASHED);
    assert.equal(result.reason, 'session-gone');
  });

  it('one unanswered probe is DEGRADED, not CRASHED', () => {
    const tracker = createHealthTracker();
    const result = recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'read-timed-out' });
    assert.equal(result.state, STATES.DEGRADED);
    assert.equal(result.strikes, 1);
  });

  it(`${UNRESPONSIVE_STRIKES_FOR_CRASHED} consecutive unanswered probes promote DEGRADED to CRASHED`, () => {
    const tracker = createHealthTracker();
    let result;
    for (let i = 0; i < UNRESPONSIVE_STRIKES_FOR_CRASHED; i++) {
      result = recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'read-timed-out' });
    }
    assert.equal(result.state, STATES.CRASHED);
    assert.equal(result.strikes, UNRESPONSIVE_STRIKES_FOR_CRASHED);
  });

  it('two strikes then a healthy probe resets the count — no promotion on the next unanswered probe alone', () => {
    const tracker = createHealthTracker();
    recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'x' });
    recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'x' });
    recordProbeResult(tracker, 's1', { answered: true, live: true, cause: null });
    const result = recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'x' });
    assert.equal(result.state, STATES.DEGRADED);
    assert.equal(result.strikes, 1);
  });

  it('two sessions track strikes independently', () => {
    const tracker = createHealthTracker();
    recordProbeResult(tracker, 'a', { answered: false, live: false, cause: 'x' });
    recordProbeResult(tracker, 'a', { answered: false, live: false, cause: 'x' });
    const b = recordProbeResult(tracker, 'b', { answered: false, live: false, cause: 'x' });
    assert.equal(b.strikes, 1, 'session b must not inherit session a\'s strike count');
  });

  it('suppressProbe (longRunningTask) reports HEALTHY and does not accrue or reset strikes', () => {
    const tracker = createHealthTracker();
    recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'x' });
    recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'x' });
    // Suppressed round: a long-running task is in progress. Must read HEALTHY
    // regardless of what the (ignored) probe result would have said, and must
    // not reset the two strikes already accrued.
    const suppressed = recordProbeResult(
      tracker, 's1', { answered: false, live: false, cause: 'x' }, { suppressProbe: true }
    );
    assert.equal(suppressed.state, STATES.HEALTHY);
    assert.equal(suppressed.strikes, 2, 'a suppressed round must not reset the existing strike count');

    // Suppression lifts: the next real probe resumes from where the strikes were.
    const resumed = recordProbeResult(tracker, 's1', { answered: false, live: false, cause: 'x' });
    assert.equal(resumed.state, STATES.CRASHED, 'the third real strike (2 before + 1 now) must promote to CRASHED');
    assert.equal(resumed.strikes, 3);
  });
});

describe('lastKnownLines — the handoff prime\'s source for terminal output (#109)', () => {
  it('is null for a session that was never probed', () => {
    const tracker = createHealthTracker();
    assert.equal(lastKnownLines(tracker, 'never-seen'), null);
  });

  it('caches the lines from the most recent live probe that captured any', () => {
    const tracker = createHealthTracker();
    recordProbeResult(tracker, 's1', { answered: true, live: true, cause: null, lines: ['a', 'b'] });
    assert.deepEqual(lastKnownLines(tracker, 's1'), ['a', 'b']);
  });

  it('survives past the crash that follows it — nothing left to capture once gone, so the cache is what a handoff prime quotes', () => {
    const tracker = createHealthTracker();
    recordProbeResult(tracker, 's1', { answered: true, live: true, cause: null, lines: ['last', 'known', 'output'] });
    recordProbeResult(tracker, 's1', { answered: true, live: false, cause: null });
    assert.deepEqual(lastKnownLines(tracker, 's1'), ['last', 'known', 'output']);
  });

  it('a live probe with no fresh capture does not overwrite a previously cached one', () => {
    const tracker = createHealthTracker();
    recordProbeResult(tracker, 's1', { answered: true, live: true, cause: null, lines: ['kept'] });
    recordProbeResult(tracker, 's1', { answered: true, live: true, cause: null, lines: null });
    assert.deepEqual(lastKnownLines(tracker, 's1'), ['kept']);
  });
});

describe('buildFailoverHandoffPrime — the context a swapped-to engine receives (#109)', () => {
  it('names the previous engine and when it ended', () => {
    const prime = buildFailoverHandoffPrime({ previousEngine: 'Claude Code', crashedAt: '2026-11-08T20:00:00Z' });
    assert.match(prime, /Claude Code/);
    assert.match(prime, /2026-11-08T20:00:00Z/);
  });

  it('includes the last action when given one', () => {
    const prime = buildFailoverHandoffPrime({
      previousEngine: 'Codex', crashedAt: '2026-11-08T20:00:00Z', lastAction: 'Running test suite...'
    });
    assert.match(prime, /Running test suite\.\.\./);
  });

  it('includes up to HANDOFF_TAIL_LINES of terminal output when given', () => {
    const tail = Array.from({ length: HANDOFF_TAIL_LINES }, (_, i) => `line ${i}`);
    const prime = buildFailoverHandoffPrime({
      previousEngine: 'Codex', crashedAt: '2026-11-08T20:00:00Z', lastTerminalLines: tail
    });
    assert.match(prime, /line 0/);
    assert.match(prime, new RegExp(`line ${HANDOFF_TAIL_LINES - 1}`));
  });

  it('omits the terminal-output section entirely when there is none to show', () => {
    const prime = buildFailoverHandoffPrime({ previousEngine: 'Codex', crashedAt: '2026-11-08T20:00:00Z' });
    assert.doesNotMatch(prime, /Last terminal output/);
  });
});

describe('recordCrashTelemetry — a running, in-process diagnostic log (#109)', () => {
  it('prepends newest-first', () => {
    const log = [];
    recordCrashTelemetry(log, { engine: 'Codex', durationMs: 1000, crashedAt: '2026-11-08T20:00:00Z', reason: 'r1' });
    recordCrashTelemetry(log, { engine: 'Claude Code', durationMs: 2000, crashedAt: '2026-11-08T20:01:00Z', reason: 'r2' });
    assert.equal(log.length, 2);
    assert.equal(log[0].engine, 'Claude Code', 'the most recently recorded crash must be first');
    assert.equal(log[1].engine, 'Codex');
  });

  it('defaults lastAction to null rather than omitting the field', () => {
    const log = [];
    recordCrashTelemetry(log, { engine: 'Codex', durationMs: 1000, crashedAt: '2026-11-08T20:00:00Z', reason: 'r1' });
    assert.equal(log[0].lastAction, null);
  });
});

describe('probeWebuiEngine — HTTP healthcheck for webui-mode sessions (#109)', () => {
  it('a 2xx response is answered and live', async () => {
    const fetchImpl = async () => ({ ok: true, status: 200 });
    const result = await probeWebuiEngine('http://example.invalid/health', { fetchImpl });
    assert.deepEqual(result, { answered: true, live: true, cause: null });
  });

  it('a non-2xx response is unanswered, with the status as the cause', async () => {
    const fetchImpl = async () => ({ ok: false, status: 503 });
    const result = await probeWebuiEngine('http://example.invalid/health', { fetchImpl });
    assert.equal(result.answered, false);
    assert.equal(result.cause, 'http-503');
  });

  it('a network error is unanswered', async () => {
    const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
    const result = await probeWebuiEngine('http://example.invalid/health', { fetchImpl });
    assert.equal(result.answered, false);
    assert.equal(result.cause, 'ECONNREFUSED');
  });

  it('a request that never resolves is unanswered once the timeout fires', async () => {
    const fetchImpl = (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const result = await probeWebuiEngine('http://example.invalid/health', { fetchImpl, timeoutMs: 20 });
    assert.equal(result.answered, false);
    assert.equal(result.cause, 'timed-out');
  });
});

describe('probeTmuxEngine — against a real tmux session (#109)', () => {
  const sessionName = uniqueSessionName('tc-engine-health');
  let created = false;
  // Private tmux server for this describe (#3254): raw execFileSync calls
  // with no socket override otherwise reach the host's shared tmux server.
  const sandbox = createTmuxSandbox();
  before(() => sandbox.start());

  after(() => {
    if (created) {
      try { execFileSync('tmux', ['kill-session', '-t', sessionName]); } catch { /* already gone */ }
    }
    sandbox.stop();
  });

  it('a live session is answered and live, and captures pane output', () => {
    execFileSync('tmux', ['new-session', '-d', '-s', sessionName, '-x', '80', '-y', '24']);
    created = true;
    const result = probeTmuxEngine(sessionName);
    assert.equal(result.answered, true);
    assert.equal(result.live, true);
    assert.ok(Array.isArray(result.lines), 'a live, capturable pane should return captured lines');
  });

  it('a session killed without going through this module reads CRASHED-shaped: answered, not live', () => {
    execFileSync('tmux', ['kill-session', '-t', sessionName]);
    created = false;
    const result = probeTmuxEngine(sessionName);
    assert.equal(result.answered, true);
    assert.equal(result.live, false);
    assert.equal(result.lines, null);
  });

  it('a session that never existed reads the same as one that just crashed', () => {
    const result = probeTmuxEngine(uniqueSessionName('tc-engine-health-never-existed'));
    assert.equal(result.answered, true);
    assert.equal(result.live, false);
  });
});

describe('probeTmuxEngineAsync — one time limit for the whole probe (#4166)', () => {
  const savedExec = tmux._async.execFile;
  afterEach(() => { tmux._async.execFile = savedExec; });

  /**
   * Probe a session of a modelled tmux, on a clock that only the test moves.
   * @param {object} t - The test, for its mock timers
   * @param {(args: string[]) => {ms: number, out: string}} answer - What tmux prints for a command, and after how long
   * @returns {Promise<{result: object, took: number, limits: number[]}>} The probe's answer, the milliseconds it took, and the time each tmux command was given
   */
  async function probe(t, answer) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const limits = [];
    tmux._async.execFile = (bin, args, { timeout }, done) => {
      limits.push(timeout);
      const { ms, out } = answer(args);
      if (ms < timeout) setTimeout(done, ms, null, out, '');
      else setTimeout(done, timeout, Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' }), '', '');
    };
    const began = Date.now();
    let result = null;
    let took = null;
    const probing = engineHealth.probeTmuxEngineAsync('modelled', { timeout: 5000 }).then((r) => { result = r; took = Date.now() - began; });
    for (let i = 0; i < 400 && !result; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve); });
      if (!result) t.mock.timers.tick(50);
    }
    assert.ok(result, 'the probe answers at all');
    await probing;
    return { result, took, limits };
  }

  /** Whether a command asks for the window's width, whatever else it asks with it. */
  const asksWidth = (args) => args.some((a) => a.startsWith('#{window_width}'));

  /** What a wide, ordinary pane answers. */
  const pane = (args) => {
    if (asksWidth(args)) return '200 latest';
    if (args.includes('capture-pane')) return 'last line';
    return args.includes('display-message') ? '0,node' : '';
  };

  it('a tmux that answers gives the lines', async (t) => {
    const { result, took } = await probe(t, (args) => ({ ms: 50, out: pane(args) }));
    assert.deepEqual(result, { answered: true, live: true, cause: null, lines: ['last line'] });
    assert.ok(took < 5000);
  });

  it('a slow tmux does not get the limit once for each question', async (t) => {
    const { result, took, limits } = await probe(t, (args) => ({ ms: 3000, out: pane(args) }));
    assert.deepEqual(result, { answered: true, live: true, cause: null, lines: null });
    assert.equal(took, 5000);
    assert.deepEqual(limits, [5000, 2000], 'the capture is given only the time that is left');
  });

  it('nor when the capture itself outlasts its time, widening a narrow window', async (t) => {
    const slow = (args) => asksWidth(args) || args.includes('resize-window');
    const { result, took } = await probe(t, (args) => ({ ms: slow(args) ? 4000 : 50, out: asksWidth(args) ? '40 latest' : pane(args) }));
    assert.deepEqual(result, { answered: true, live: true, cause: null, lines: null });
    assert.equal(took, 5000);
  });

  it('a tmux that says nothing is unanswered when the limit is up', async (t) => {
    const { result, took } = await probe(t, () => ({ ms: 60000, out: '' }));
    assert.deepEqual(result, { answered: false, live: false, cause: 'read-timed-out', lines: null });
    assert.equal(took, 5000);
  });
});

describe('engine-health-routes — HTTP surface (#109)', () => {
  let tmpDir;
  let store;
  let server;
  let routes;
  let operatorHeaders;
  let bindProject;
  let openInstallToken;
  // Private tmux server for this describe (#3254): the real-tmux routes
  // below create real sessions with no socket override.
  const sandbox = createTmuxSandbox();

  /** Headers for a write route on an open (no-login) install: same-origin plus the anti-forgery token. */
  function writeHeaders() {
    return { ...operatorHeaders(server), 'x-tc-open-token': openInstallToken.mint() };
  }

  function request(method, urlPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const options = {
        hostname: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: { 'Content-Type': 'application/json', ...headers }
      };
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      if (bodyStr) options.headers['Content-Length'] = Buffer.byteLength(bodyStr);
      const req = http.request(options, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try { data = JSON.parse(raw); } catch { data = raw; }
          resolve({ status: res.statusCode, data });
        });
      });
      req.on('error', reject);
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  }

  function makeProject(name) {
    const projPath = path.join(tmpDir, name);
    fs.mkdirSync(projPath, { recursive: true });
    return store.projects.create({ name, path: projPath, engine: 'claude' });
  }

  before(async () => {
    sandbox.start();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-engine-health-routes-'));
    store = require('../lib/store');
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    const config = store.config.load();
    config.deletePassword = null;
    store.config.save(config);
    ({ operatorHeaders, bindProject } = require('./_shared-docs-callers'));
    openInstallToken = require('../lib/open-install-token');
    const serverModule = require('../server');
    routes = require('../lib/routes/engine-health-routes');
    server = serverModule.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  });

  after(async () => {
    routes.stopEngineHealthProbeLoop();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    sandbox.stop();
  });

  beforeEach(() => {
    // Each test gets a clean probe tracker/suppression/telemetry slate —
    // these are module-level (one process, one fleet), so a prior test's
    // strikes must not leak into the next one's assertions.
    routes._tracker.clear();
    routes._suppressed.clear();
    routes._telemetry.length = 0;
  });

  describe('GET /api/sessions/:project/engine-health', () => {
    it('404s for an unknown project', async () => {
      const { status, data } = await request('GET', '/api/sessions/no-such-project/engine-health', undefined, writeHeaders());
      assert.equal(status, 404);
      assert.equal(data.code, 'NOT_FOUND');
    });

    it('reports active:false for a project with no session', async () => {
      makeProject('eh-idle');
      const { status, data } = await request('GET', '/api/sessions/eh-idle/engine-health', undefined, writeHeaders());
      assert.equal(status, 200);
      assert.equal(data.active, false);
      assert.equal(data.state, null);
    });

    it('reports a real tmux session\'s probed state without the GET itself perturbing strikes', async () => {
      const project = makeProject('eh-live');
      const sessionName = uniqueSessionName('tc-engine-health-route');
      execFileSync('tmux', ['new-session', '-d', '-s', sessionName, '-x', '80', '-y', '24']);
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: sessionName });
      try {
        routes._probeOnce(); // one real probe round against the live tmux session
        const { status, data } = await request('GET', '/api/sessions/eh-live/engine-health', undefined, writeHeaders());
        assert.equal(status, 200);
        assert.equal(data.active, true);
        assert.equal(data.state, STATES.HEALTHY);

        const again = await request('GET', '/api/sessions/eh-live/engine-health', undefined, writeHeaders());
        assert.equal(again.data.strikes, 0, 'reading status must not itself count as a probe');
      } finally {
        try { execFileSync('tmux', ['kill-session', '-t', sessionName]); } catch { /* already gone */ }
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('reports CRASHED after the tmux session disappears, not HEALTHY (PRR-B/Architect F1)', async () => {
      // Before the fix: `recordProbeResult` resolved CRASHED with `strikes: 0`
      // (the immediate-crash path needs no strike count), but never persisted
      // `state` on the tracker entry, so `_statusPayload` re-derived from
      // `strikes` alone and reported HEALTHY — the modal never opened for
      // exactly the primary crash case.
      const project = makeProject('eh-crashed');
      const sessionName = uniqueSessionName('tc-engine-health-crashed');
      execFileSync('tmux', ['new-session', '-d', '-s', sessionName, '-x', '80', '-y', '24']);
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: sessionName });
      try {
        execFileSync('tmux', ['kill-session', '-t', sessionName]); // disappears without going through this module
        routes._probeOnce();
        const { status, data } = await request('GET', '/api/sessions/eh-crashed/engine-health', undefined, writeHeaders());
        assert.equal(status, 200);
        assert.equal(data.state, STATES.CRASHED);
        assert.equal(data.strikes, 0, 'the immediate-crash path carries no strike count — state alone must say CRASHED');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('reports CRASHED (not "no session") when the faster status-poll detector already marked the row crashed (PRR-B/Architect recovery-404 finding)', async () => {
      // Simulates `lib/sessions.js`'s own, faster tmux-crash detection
      // (every `pollStatus` tick) winning the race against this family's
      // own, slower probe interval — `getActive` already returns null by
      // the time this GET runs. Before the fix, that read the project as
      // having no session at all (`active: false, state: null`), the same
      // as a project that was never launched.
      const project = makeProject('eh-already-crashed-get');
      const bound = bindProject(project);
      store.sessions.markCrashed(bound.sessionId, 'tmux session died');

      const { status, data } = await request('GET', '/api/sessions/eh-already-crashed-get/engine-health', undefined, writeHeaders());
      assert.equal(status, 200);
      assert.equal(data.active, false, 'there really is no active row — this is not claiming otherwise');
      assert.equal(data.state, STATES.CRASHED, 'a crashed-but-not-yet-recovered row must still read CRASHED, not null');
    });

    it('does not re-record telemetry with a reset duration on every tick while still CRASHED (PRR-B/Architect F2)', async () => {
      // Before the fix: the store row stays `active` after a crash (nothing
      // here ends it), so `_startedAtMs` was deleted and immediately
      // re-seeded to `Date.now()` on every subsequent `_probeOnce()` tick,
      // and telemetry was re-appended every tick — clobbering
      // `recentCrashes[0]` with a `durationMs` near zero forever.
      const project = makeProject('eh-crashed-repeat');
      const sessionName = uniqueSessionName('tc-engine-health-crashed-repeat');
      execFileSync('tmux', ['new-session', '-d', '-s', sessionName, '-x', '80', '-y', '24']);
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: sessionName });
      try {
        execFileSync('tmux', ['kill-session', '-t', sessionName]);
        routes._probeOnce();
        const afterFirst = routes._telemetry.length;
        const firstEntry = routes._telemetry[0];
        routes._probeOnce();
        routes._probeOnce();
        assert.equal(routes._telemetry.length, afterFirst, 'a still-CRASHED session must not append a new telemetry entry on every tick');
        assert.strictEqual(routes._telemetry[0], firstEntry, 'the original crash entry must not be replaced');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });

  describe('POST /api/sessions/:project/engine-health/suppress', () => {
    it('400s without a boolean suppressProbe', async () => {
      makeProject('eh-suppress-bad');
      const { status } = await request('POST', '/api/sessions/eh-suppress-bad/engine-health/suppress', {}, writeHeaders());
      assert.equal(status, 400);
    });

    it('toggles suppression on and off, scoped to the active session', async () => {
      // Suppression is session-id-scoped (PRR-B Round 2 finding), so there
      // must be an active session for the toggle to have anything to scope
      // it to.
      const project = makeProject('eh-suppress');
      const bound = bindProject(project);
      const on = await request('POST', '/api/sessions/eh-suppress/engine-health/suppress', { suppressProbe: true }, writeHeaders());
      assert.equal(on.status, 200);
      assert.equal(on.data.suppressed, true);
      assert.equal(routes._suppressed.get('eh-suppress'), bound.sessionId);

      const off = await request('POST', '/api/sessions/eh-suppress/engine-health/suppress', { suppressProbe: false }, writeHeaders());
      assert.equal(off.data.suppressed, false);
      assert.ok(!routes._suppressed.has('eh-suppress'));
      store.sessions.kill(bound.sessionId, 'test cleanup');
    });
  });

  // #3369: `_probeOnceAsync` awaits a real probe per session, so a round
  // scanning a fleet can itself take longer than `DEFAULT_PROBE_INTERVAL_MS`.
  // These two pin the overlap and generation guards that keep a slow round
  // from racing the next scheduled one, or from mutating state a mid-flight
  // `stopEngineHealthProbeLoop()` call meant to leave alone. Driven through
  // the `_probeTmuxEngineAsync` seam with a deferred probe, rather than a
  // real tmux session, so the guard — not tmux's own timing — is what the
  // assertions depend on.
  describe('_probeOnceAsync — in-flight and generation guards (#3369)', () => {
    let savedProbe;
    beforeEach(() => { savedProbe = routes._probeTmuxEngineAsync; });
    afterEach(() => { routes._probeTmuxEngineAsync = savedProbe; });

    it('a second round while the first is still awaiting the tmux probe is a no-op (in-flight guard)', async () => {
      const project = makeProject('eh-async-inflight');
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'fake-tmux-session' });
      try {
        let releaseFirst;
        let probes = 0;
        routes._probeTmuxEngineAsync = () => {
          probes += 1;
          return new Promise((resolve) => { releaseFirst = () => resolve({ answered: true, live: true, cause: null, lines: ['ok'] }); });
        };
        const firstRound = routes._probeOnceAsync();
        await new Promise((r) => setImmediate(r));
        assert.equal(probes, 1, 'the first round started its probe');
        const secondRound = routes._probeOnceAsync();
        await new Promise((r) => setImmediate(r));
        assert.equal(probes, 1, 'a round already in flight blocks a second one from starting its own probe');
        releaseFirst();
        await firstRound;
        await secondRound;
        assert.equal(routes._tracker.get('eh-async-inflight').state, STATES.HEALTHY,
          'the in-flight round still completed its own probe exactly once');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('stopEngineHealthProbeLoop() mid-round is honored: the round abandons itself instead of mutating state it just cleared', async () => {
      const project = makeProject('eh-async-stop-midround');
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'fake-tmux-session-2' });
      try {
        let releaseProbe;
        routes._probeTmuxEngineAsync = () => new Promise((resolve) => {
          releaseProbe = () => resolve({ answered: true, live: true, cause: null, lines: ['ok'] });
        });
        const round = routes._probeOnceAsync();
        await new Promise((r) => setImmediate(r));
        assert.ok(releaseProbe, 'the probe is in flight');
        routes.stopEngineHealthProbeLoop();
        releaseProbe();
        await round;
        assert.ok(!routes._tracker.has('eh-async-stop-midround'),
          'the stale round never recorded a classification for state stop() already means to leave alone');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });

  describe('POST /api/sessions/:project/engine-failover — never auto-swap (#109)', () => {
    it('refuses without userConfirmed: true, before anything else is checked', async () => {
      const { status, data } = await request(
        'POST', '/api/sessions/no-such-project/engine-failover', { action: 'kill' }, writeHeaders()
      );
      assert.equal(status, 400);
      assert.equal(data.code, 'USER_CONFIRMATION_REQUIRED');
    });

    it('refuses userConfirmed: "true" (a string, not the literal boolean)', async () => {
      const { status, data } = await request(
        'POST', '/api/sessions/no-such-project/engine-failover',
        { action: 'kill', userConfirmed: 'true' }, writeHeaders()
      );
      assert.equal(status, 400);
      assert.equal(data.code, 'USER_CONFIRMATION_REQUIRED');
    });

    it('rejects an unknown action', async () => {
      makeProject('eh-badaction');
      const { status, data } = await request(
        'POST', '/api/sessions/eh-badaction/engine-failover',
        { action: 'teleport', userConfirmed: true }, writeHeaders()
      );
      assert.equal(status, 400);
      assert.equal(data.code, 'BAD_REQUEST');
    });

    it('rejects a swap with no targetEngine', async () => {
      makeProject('eh-swapnotarget');
      const { status } = await request(
        'POST', '/api/sessions/eh-swapnotarget/engine-failover',
        { action: 'swap', userConfirmed: true }, writeHeaders()
      );
      assert.equal(status, 400);
    });

    it('404s for an unknown project even with userConfirmed: true', async () => {
      const { status, data } = await request(
        'POST', '/api/sessions/no-such-project/engine-failover',
        { action: 'kill', userConfirmed: true }, writeHeaders()
      );
      assert.equal(status, 404);
      assert.equal(data.code, 'NOT_FOUND');
    });

    it('"continue-manually" acknowledges without touching the session', async () => {
      const project = makeProject('eh-continue');
      const bound = bindProject(project);
      const { status, data } = await request(
        'POST', '/api/sessions/eh-continue/engine-failover',
        { action: 'continue-manually', userConfirmed: true }, writeHeaders()
      );
      assert.equal(status, 200);
      assert.equal(data.action, 'continue-manually');
      assert.equal(store.sessions.get(bound.sessionId).status, 'active', 'continue-manually must not end the session');
      store.sessions.kill(bound.sessionId, 'test cleanup');
    });

    it('"continue-manually" stops the next poll from re-opening the modal over a real crash (PRR-B/Architect F3)', async () => {
      // Before the fix: continue-manually returned 200 without touching
      // `_suppressed` or the tracker, so the next GET (the session page's
      // poll runs every few seconds) still read CRASHED and the
      // non-dismissible modal reopened right back over the operator's own
      // choice.
      const project = makeProject('eh-continue-crashed');
      const sessionName = uniqueSessionName('tc-engine-health-continue');
      execFileSync('tmux', ['new-session', '-d', '-s', sessionName, '-x', '80', '-y', '24']);
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: sessionName });
      try {
        execFileSync('tmux', ['kill-session', '-t', sessionName]);
        routes._probeOnce();
        const before = await request('GET', '/api/sessions/eh-continue-crashed/engine-health', undefined, writeHeaders());
        assert.equal(before.data.state, STATES.CRASHED);

        const ack = await request(
          'POST', '/api/sessions/eh-continue-crashed/engine-failover',
          { action: 'continue-manually', userConfirmed: true }, writeHeaders()
        );
        assert.equal(ack.status, 200);

        routes._probeOnce(); // the next poll tick, same as the real cadence
        const after = await request('GET', '/api/sessions/eh-continue-crashed/engine-health', undefined, writeHeaders());
        assert.equal(after.data.state, STATES.HEALTHY, 'acknowledging the crash must stop it from reopening the modal');
        assert.equal(after.data.suppressed, true);

        // PRR-B Round 2 finding: suppression must not outlive the session
        // it was acknowledged for. End this one (any way — not through
        // this family's own restart/swap cleanup) and start a brand new
        // one for the same project; the new session must NOT inherit the
        // old suppression.
        store.sessions.kill(session.id, 'test cleanup');
        const newSessionName = uniqueSessionName('tc-engine-health-continue-new');
        execFileSync('tmux', ['new-session', '-d', '-s', newSessionName, '-x', '80', '-y', '24']);
        const newSession = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: newSessionName });
        try {
          // PRR-B Round 3 finding, caught because this GET runs BEFORE
          // `_probeOnce` ever sees the new session: `_tracker`'s entry for
          // this project name is still the OLD session's CRASHED verdict
          // (keyed by project name alone), and — now that suppression
          // correctly does NOT match the new session id — nothing was left
          // to mask it. Without the fix, this reads CRASHED for a brand
          // new, never-probed, perfectly healthy session.
          const beforeProbe = await request('GET', '/api/sessions/eh-continue-crashed/engine-health', undefined, writeHeaders());
          assert.equal(beforeProbe.data.suppressed, false);
          assert.equal(beforeProbe.data.state, STATES.HEALTHY, 'a new session must read HEALTHY (not-yet-probed), never the prior session\'s stale CRASHED verdict');

          routes._probeOnce();
          const forNewSession = await request('GET', '/api/sessions/eh-continue-crashed/engine-health', undefined, writeHeaders());
          assert.equal(forNewSession.data.suppressed, false, 'a new session must not inherit an earlier session\'s suppression');
          assert.equal(forNewSession.data.state, STATES.HEALTHY);
        } finally {
          try { execFileSync('tmux', ['kill-session', '-t', newSessionName]); } catch { /* already gone */ }
          store.sessions.kill(newSession.id, 'test cleanup');
        }
      } finally {
        store.sessions.kill(session.id, 'test cleanup'); // no-op if already killed above
      }
    });

    it('"kill" ends the active session (no real tmux pane needed — killSession tolerates one that never existed)', async () => {
      const project = makeProject('eh-kill');
      const bound = bindProject(project);
      const { status, data } = await request(
        'POST', '/api/sessions/eh-kill/engine-failover',
        { action: 'kill', userConfirmed: true }, writeHeaders()
      );
      assert.equal(status, 200);
      assert.equal(data.killed, true);
      assert.equal(store.sessions.get(bound.sessionId).status, 'killed');
    });

    it('404s "kill" for a project with no active session', async () => {
      makeProject('eh-killidle');
      const { status, data } = await request(
        'POST', '/api/sessions/eh-killidle/engine-failover',
        { action: 'kill', userConfirmed: true }, writeHeaders()
      );
      assert.equal(status, 404);
      assert.equal(data.code, 'NOT_FOUND');
    });

    it('"kill" succeeds idempotently when the row is already marked crashed by the faster status-poll detector (PRR-B/Architect recovery-404 finding)', async () => {
      // Simulates `lib/sessions.js`'s own status read (every `pollStatus`
      // tick) already having called `store.sessions.markCrashed` before
      // this request's own `getActive` lookup — the row is terminal, not
      // "active". Before the fix, `killSession` returned `No active
      // session`, and this route turned that into a 404.
      const project = makeProject('eh-already-crashed-kill');
      const bound = bindProject(project);
      store.sessions.markCrashed(bound.sessionId, 'tmux session died');
      assert.equal(store.sessions.get(bound.sessionId).status, 'crashed');

      const { status, data } = await request(
        'POST', '/api/sessions/eh-already-crashed-kill/engine-failover',
        { action: 'kill', userConfirmed: true }, writeHeaders()
      );
      assert.equal(status, 200);
      assert.equal(data.killed, true);
    });

    it('"restart" on an already-crashed row skips the kill and goes straight to relaunch (same finding)', async () => {
      const project = makeProject('eh-already-crashed-restart');
      const bound = bindProject(project);
      store.sessions.markCrashed(bound.sessionId, 'tmux session died');

      const { status, data } = await request(
        'POST', '/api/sessions/eh-already-crashed-restart/engine-failover',
        { action: 'restart', userConfirmed: true }, writeHeaders()
      );
      // The tmux guard stops the relaunch, as in the plain "restart" test
      // below — the fix under test is that this reaches the relaunch attempt
      // at all, never a 404 on the already-crashed row.
      assert.notEqual(status, 404);
    });

    it('"restart" kills the session, then reports the relaunch failure rather than silently losing the kill', async () => {
      // A real relaunch spawns a real engine CLI in a real tmux pane — not
      // something this unit suite does. The tmux guard at the top of this
      // file stops it where an engine is installed, and `launchSession` stops
      // sooner where none is, so the relaunch always fails here. What this
      // proves is the thing this route actually adds: the kill already
      // happened and is reported, not silently swallowed by the relaunch's
      // own failure.
      const project = makeProject('eh-restart');
      const bound = bindProject(project);
      const { status, data } = await request(
        'POST', '/api/sessions/eh-restart/engine-failover',
        { action: 'restart', userConfirmed: true }, writeHeaders()
      );
      assert.equal(store.sessions.get(bound.sessionId).status, 'killed', 'the kill half must have happened regardless of the relaunch outcome');
      assert.equal(status, 500);
      assert.equal(data.killedFirst, true);
    });
  });
});
