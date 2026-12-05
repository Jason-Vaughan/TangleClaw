'use strict';

/*
 * #3578 (v6.8.7 hotfix) — the model-admission recheck, end to end on the
 * Claude side: the reconciler's read-only re-read of Claude's own transcript,
 * the one sessions-layer operation the status poll and the route share, the
 * Operator-only `POST /api/sessions/:project/model-recheck` route (which must
 * work while the lane is CONTROL_HELD, because that is the deadlock it
 * exists for), and the banner's Re-verify action.
 *
 * Real isolated store, real temp project directories, a real HTTP server for
 * the route cases (the same `store._setBasePath`/`store.init()` pattern
 * `test/session-hierarchy.test.js` uses), a real temp `CLAUDE_CONFIG_DIR`
 * holding transcript fixtures for the reader, and a `vm` context for the two
 * browser functions (the `test/session-ui.test.js` pattern).
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const store = require('../lib/store');
const reconciler = require('../lib/profile-reconciler');
const launchSequence = require('../lib/launch-sequence');
const control = require('../lib/control-state');
const sessions = require('../lib/sessions');
const tmux = require('../lib/tmux');
const serverModule = require('../server');
const openInstallToken = require('../lib/open-install-token');
const { bindProject, sendAs, operatorHeaders } = require('./_shared-docs-callers');
const { liftDeclaration } = require('./helpers/lift');

const SESSION_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');

const OPERATOR = { principal: 'operator', operatorProof: 'verified-session' };
const PM = { principal: 'project:74' };
let ridSeq = 0;
/** @returns {string} A fresh control request id. */
const rid = () => { ridSeq += 1; return `recheck-${ridSeq}`; };

/**
 * Write one Claude transcript under `<claudeHome>/projects/<dir>/<id>.jsonl`.
 * @param {string} claudeHome
 * @param {string} id - The transcript's basename (Claude's own session id).
 * @param {object[]} records - JSONL records, oldest first.
 * @returns {string} The file path.
 */
function writeTranscript(claudeHome, id, records) {
  const dir = path.join(claudeHome, 'projects', 'any-encoding');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

/**
 * A transcript that shows `model` in an assistant turn, for `projectPath`,
 * with every timestamp at or after `fromMs` (and at least a second past it,
 * so the reader's second-aligned ambiguity rule cannot bite a launch whose
 * start time is SQLite's second-resolution clock).
 * @param {string} projectPath
 * @param {string} model
 * @param {number} fromMs
 * @returns {object[]}
 */
function claudeTurn(projectPath, model, fromMs) {
  const t0 = new Date(fromMs + 1500).toISOString();
  const t1 = new Date(fromMs + 2500).toISOString();
  return [
    { type: 'user', cwd: projectPath, timestamp: t0, sessionId: 'claude-s1', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', cwd: projectPath, timestamp: t1, sessionId: 'claude-s1', message: { role: 'assistant', model } }
  ];
}

describe('#3578 model-admission recheck — Claude, the shared operation, the route and the banner', () => {
  let prevBase;
  let prevClaudeHome;
  let tempDir;
  let claudeHome;
  let projectPath;
  let project;

  before(() => {
    prevBase = store._getBasePath();
    prevClaudeHome = process.env.CLAUDE_CONFIG_DIR;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3578-'));
    claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3578-claude-home-'));
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3578-project-')));
    process.env.CLAUDE_CONFIG_DIR = claudeHome;
    store.close();
    store._setBasePath(tempDir);
    store.init();
    project = store.projects.create({ name: 'Recheck-Lane', path: projectPath, engine: 'claude' });
  });

  after(() => {
    if (prevClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevClaudeHome;
    store.close();
    store._setBasePath(prevBase);
    for (const dir of [tempDir, claudeHome, projectPath]) fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    reconciler._resetForTests();
    fs.rmSync(path.join(claudeHome, 'projects'), { recursive: true, force: true });
  });

  // ------------------------------------------------------------------------
  // lib/profile-reconciler.js — the Claude branch of recheckUnobservedModel.
  // ------------------------------------------------------------------------
  describe('recheckUnobservedModel for claude (read-only, fail-closed)', () => {
    it('declares exactly codex and claude as recheckable, through the one shared predicate', () => {
      assert.deepEqual([...reconciler.RECHECKABLE_ENGINES], ['codex', 'claude']);
      assert.equal(reconciler.canRecheckUnobserved('claude'), true);
      assert.equal(reconciler.canRecheckUnobserved('codex'), true);
      for (const other of ['grok', 'aider', 'antigravity', 'webui', '', undefined]) {
        assert.equal(reconciler.canRecheckUnobserved(other), false, `${other} must not be recheckable`);
      }
    });

    it('verifies once a transcript for THIS project shows an assistant turn on the requested model', () => {
      const startedAtMs = Date.now() - 10_000;
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMs));
      const r = reconciler.recheckUnobservedModel('session:1', 'claude', 'claude-sonnet-5', { projectPath, startedAtMs });
      assert.equal(r.ok, true);
      assert.deepEqual(r.observed, { engine: 'claude', model: 'claude-sonnet-5' });
      assert.equal(reconciler.getAdmissionState('session:1'), 'verified');
    });

    it('records a DIFFERENT observed model as a mismatch, never as verified', () => {
      const startedAtMs = Date.now() - 10_000;
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-opus-5-5', startedAtMs));
      const r = reconciler.recheckUnobservedModel('session:2', 'claude', 'claude-sonnet-5', { projectPath, startedAtMs });
      assert.equal(r.ok, false);
      assert.deepEqual(r.observed, { engine: 'claude', model: 'claude-opus-5-5' });
      assert.equal(reconciler.getAdmissionState('session:2'), 'pending', 'a mismatch never sets admission state');
    });

    it('stays unverified while no turn has run yet (no transcript) — the retryable case', () => {
      const r = reconciler.recheckUnobservedModel('session:3', 'claude', 'claude-sonnet-5', { projectPath, startedAtMs: Date.now() - 10_000 });
      assert.deepEqual(r, { ok: false, observed: null });
      assert.equal(reconciler.getAdmissionState('session:3'), 'pending');
    });

    it('excludes a PREDECESSOR transcript whose first timestamp predates this launch, and one named in excludeSessionIds', () => {
      const startedAtMs = Date.now() - 10_000;
      // The predecessor: same project, right model, but it began before this launch.
      writeTranscript(claudeHome, 'claude-old', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMs - 60_000));
      const byTime = reconciler.recheckUnobservedModel('session:4', 'claude', 'claude-sonnet-5', { projectPath, startedAtMs });
      assert.equal(byTime.ok, false, 'an older transcript is never this launch\'s evidence');
      // A transcript that passes the time rules but is explicitly excluded by identity.
      writeTranscript(claudeHome, 'claude-excluded', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMs));
      const byId = reconciler.recheckUnobservedModel('session:4', 'claude', 'claude-sonnet-5', { projectPath, startedAtMs, excludeSessionIds: ['claude-excluded'] });
      assert.equal(byId.ok, false);
      assert.equal(reconciler.getAdmissionState('session:4'), 'pending');
    });

    it('never counts a REJECTED /model exchange or a pre-launch assistant row as the applied model', () => {
      const startedAtMs = Date.now() - 10_000;
      const t = (ms) => new Date(startedAtMs + ms).toISOString();
      writeTranscript(claudeHome, 'claude-s1', [
        { type: 'user', cwd: projectPath, timestamp: t(1500), uuid: 'inv', message: { role: 'user', content: '<command-name>/model</command-name><command-args>claude-sonnet-5</command-args>' } },
        { type: 'system', subtype: 'local_command', cwd: projectPath, timestamp: t(1600), parentUuid: 'inv', content: '<local-command-stdout>Model \'claude-sonnet-5\' not found</local-command-stdout>', commandRun: { command: 'model', args: 'claude-sonnet-5' } }
      ]);
      const r = reconciler.recheckUnobservedModel('session:5', 'claude', 'claude-sonnet-5', { projectPath, startedAtMs });
      assert.equal(r.ok, false);
    });

    it('fails closed without projectPath or a finite startedAtMs, touching no admission state', () => {
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-sonnet-5', Date.now() - 10_000));
      assert.equal(reconciler.recheckUnobservedModel('session:6', 'claude', 'claude-sonnet-5', { startedAtMs: Date.now() - 10_000 }).ok, false);
      assert.equal(reconciler.recheckUnobservedModel('session:6', 'claude', 'claude-sonnet-5', { projectPath }).ok, false);
      assert.equal(reconciler.getAdmissionState('session:6'), 'pending');
    });

    it('leaves the codex branch exactly as before (a non-recheckable engine still answers {ok:false, observed:null})', () => {
      assert.deepEqual(reconciler.recheckUnobservedModel('session:7', 'grok', 'grok-4.7', { projectPath, startedAtMs: Date.now() }), { ok: false, observed: null });
      assert.equal(reconciler.getAdmissionState('session:7'), 'pending');
    });
  });

  // ------------------------------------------------------------------------
  // lib/sessions.js — the one shared operation, driven through the durable
  // rows a real launch leaves behind (admission state in memory is `pending`
  // with no desired profile, exactly the post-restart shape).
  // ------------------------------------------------------------------------
  describe('sessions.recheckModelAdmission — the passive/route-shared operation', () => {
    let session;

    /**
     * Start an active session for `project` with an applicable, not-yet-READY
     * launch sequence, and the durable rows of a Claude launch whose
     * verification timed out UNOBSERVED.
     * @param {object} [detailExtra] - Extra keys on the verified row.
     * @returns {object} The session row.
     */
    function startUnverifiedClaudeSession(detailExtra = {}) {
      const launchId = launchSequence.mintLaunchId();
      const snapshot = launchSequence.buildSnapshot({
        launchId, project, engineProfile: store.engines.get('claude'),
        applicability: { applicable: false, reason: 'test' }, rendered: null, rules: []
      });
      const s = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'tc-3578-recheck', launchSequence: snapshot });
      store.activity.log({ projectId: project.id, sessionId: s.id, eventType: 'session.model-launch-requested', detail: { model: 'claude-sonnet-5', engine: 'claude' } });
      store.activity.log({
        projectId: project.id, sessionId: s.id, eventType: 'session.model-launch-verified',
        detail: { model: 'claude-sonnet-5', effort: null, engine: 'claude', ok: false, state: 'hold', observed: null, ...detailExtra }
      });
      return s;
    }

    /** @returns {number} The active session's start, as the production code parses it. */
    function startedAtMsOf(s) {
      return reconciler.parseLaunchTimestampMs(store.sessions.get(s.id).startedAt);
    }

    afterEach(() => {
      if (session) store.sessions.kill(session.id, 'test cleanup');
      session = null;
    });

    it('reads needs-attention/model-unverified before any turn, then verified once the transcript shows the model — the passive self-heal', () => {
      session = startUnverifiedClaudeSession();
      const before = sessions.activeStartupReadiness(project);
      assert.equal(before.state, 'needs-attention');
      assert.equal(before.blocker, 'model-unverified');
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMsOf(session)));
      // Inside the passive cooldown the standing verdict is repeated without
      // a read; the next poll after it is what self-heals. Collapse the
      // interval rather than wait it out.
      sessions._setModelRecheckCooldownMsForTests(0);
      let after;
      try {
        after = sessions.activeStartupReadiness(project);
      } finally {
        sessions._setModelRecheckCooldownMsForTests();
      }
      assert.notEqual(after.blocker, 'model-unverified', 'the status poll alone clears a stale UNOBSERVED once a turn exists');
      const rows = store.activity.query({ sessionId: session.id, eventType: 'session.model-launch-verified' });
      const newest = rows.reduce((best, row) => (best === null || row.id > best.id ? row : best), null);
      assert.equal(newest.detail.ok, true, 'a fresh ok:true row is the durable record of the recheck');
      assert.deepEqual(newest.detail.observed, { engine: 'claude', model: 'claude-sonnet-5' });
    });

    it('answers unverified (and leaves the blocker) when the transcript shows a different model or none', () => {
      session = startUnverifiedClaudeSession();
      assert.equal(sessions.recheckModelAdmission(project).outcome, 'unverified', 'no transcript yet');
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-opus-5-5', startedAtMsOf(session)));
      const r = sessions.recheckModelAdmission(project);
      assert.equal(r.outcome, 'unverified');
      assert.equal(r.startupReadiness.blocker, 'model-unverified', 'a mismatch is never silently cleared');
      const rows = store.activity.query({ sessionId: session.id, eventType: 'session.model-launch-verified' });
      assert.equal(rows.every((row) => row.detail.ok === false), true, 'no ok:true row is written for a mismatch');
    });

    it('is idempotent: once verified, a further recheck answers not-applicable and writes nothing', () => {
      session = startUnverifiedClaudeSession();
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMsOf(session)));
      assert.equal(sessions.recheckModelAdmission(project).outcome, 'verified');
      const rowsAfterFirst = store.activity.query({ sessionId: session.id, eventType: 'session.model-launch-verified' }).length;
      const second = sessions.recheckModelAdmission(project);
      assert.equal(second.outcome, 'not-applicable');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: 'session.model-launch-verified' }).length, rowsAfterFirst, 'no second write');
    });

    it('honours the excludeSessionIds the launch recorded on the durable row', () => {
      session = startUnverifiedClaudeSession({ excludeSessionIds: ['claude-s1'] });
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMsOf(session)));
      assert.equal(sessions.recheckModelAdmission(project).outcome, 'unverified', 'the excluded predecessor id is not this launch\'s evidence');
    });

    it('answers not-applicable (never "verified") for a launch that requested no model at all', () => {
      const launchId = launchSequence.mintLaunchId();
      const snapshot = launchSequence.buildSnapshot({
        launchId, project, engineProfile: store.engines.get('claude'),
        applicability: { applicable: false, reason: 'test' }, rendered: null, rules: []
      });
      session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'tc-3578-norequest', launchSequence: snapshot });
      const r = sessions.recheckModelAdmission(project);
      assert.equal(r.outcome, 'not-applicable');
      assert.equal(r.blocker, null);
      assert.equal(store.activity.query({ sessionId: session.id, eventType: 'session.model-launch-verified' }).length, 0, 'nothing written');
    });

    it('reports WHAT the engine showed on a mismatch, and nothing-yet when no turn has run', () => {
      session = startUnverifiedClaudeSession();
      const nothingYet = sessions.recheckModelAdmission(project);
      assert.equal(nothingYet.outcome, 'unverified');
      assert.equal(nothingYet.observed, null, 'no turn observed yet');
      assert.equal(nothingYet.requested, 'claude-sonnet-5');
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-opus-5-5', startedAtMsOf(session)));
      const mismatch = sessions.recheckModelAdmission(project);
      assert.equal(mismatch.outcome, 'unverified');
      assert.deepEqual(mismatch.observed, { engine: 'claude', model: 'claude-opus-5-5' }, 'the Operator is told which model actually runs');
      assert.equal(mismatch.requested, 'claude-sonnet-5');
    });

    it('reports the mismatch the LAUNCH itself persisted when it rightly refuses to re-read it — no engine read, no write, blocker intact', () => {
      session = startUnverifiedClaudeSession({ observed: { engine: 'claude', model: 'claude-opus-5-5' } });
      const real = reconciler.recheckUnobservedModel;
      let reads = 0;
      reconciler.recheckUnobservedModel = (...args) => { reads += 1; return real(...args); };
      try {
        const r = sessions.recheckModelAdmission(project);
        assert.equal(r.outcome, 'unverified');
        assert.deepEqual(r.observed, { engine: 'claude', model: 'claude-opus-5-5' }, 'the persisted launch-time mismatch is the diagnostic');
        assert.equal(r.requested, 'claude-sonnet-5');
        assert.equal(r.startupReadiness.blocker, 'model-unverified', 'nothing is cleared');
        assert.equal(reads, 0, 'a confirmed mismatch is never re-read');
        assert.equal(store.activity.query({ sessionId: session.id, eventType: 'session.model-launch-verified' }).length, 1, 'nothing written');
      } finally {
        reconciler.recheckUnobservedModel = real;
      }
    });

    // Every refusal of the exact durable failed-mismatch contract. The seeded
    // row starts from the real producer's shape ({ model: 'claude-sonnet-5',
    // engine: 'claude', ok: false, state: 'hold', observed: null }) and each
    // row below perturbs exactly one thing; `observed` with a different model
    // is the only shape that may read as a diagnostic.
    const persistedRefusals = [
      ['partial observed: engine only', { observed: { engine: 'claude' } }],
      ['partial observed: model only', { observed: { model: 'claude-opus-5-5' } }],
      ['observed is a string', { observed: 'claude-opus-5-5' }],
      ['observed is an array', { observed: ['claude', 'claude-opus-5-5'] }],
      ['requested model empty', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, model: '' }],
      ['requested model missing', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, model: undefined }],
      ['requested model padded', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, model: ' claude-sonnet-5' }],
      ['ok missing', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, ok: undefined }],
      ['ok true', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, ok: true }],
      ['ok non-boolean falsy', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, ok: 0 }],
      ['ok non-boolean string', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, ok: 'false' }],
      ['requested engine missing', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, engine: undefined }],
      ['requested engine empty', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, engine: '' }],
      ['requested engine padded', { observed: { engine: 'claude', model: 'claude-opus-5-5' }, engine: 'claude ' }],
      ['cross-engine observation', { observed: { engine: 'codex', model: 'gpt-6-luna' } }],
      ['observed engine padded', { observed: { engine: ' claude', model: 'claude-opus-5-5' } }],
      ['observed model padded', { observed: { engine: 'claude', model: 'claude-opus-5-5 ' } }],
      ['observed model empty', { observed: { engine: 'claude', model: '' } }],
      ['observed model equals requested (not a mismatch)', { observed: { engine: 'claude', model: 'claude-sonnet-5' } }],
      ['observed model equals requested only after trimming (still refused: padded)', { observed: { engine: 'claude', model: 'claude-sonnet-5 ' } }]
    ];
    for (const [name, bad] of persistedRefusals) {
      it(`says nothing from a persisted row that breaks the contract: ${name}`, () => {
        const s = startUnverifiedClaudeSession(bad);
        const real = reconciler.recheckUnobservedModel;
        let reads = 0;
        reconciler.recheckUnobservedModel = (...args) => { reads += 1; return real(...args); };
        try {
          const r = sessions.recheckModelAdmission(project);
          assert.equal(r.observed, null, `malformed diagnostics must read as null: ${JSON.stringify(bad)}`);
          if (bad.ok !== true) assert.equal(r.startupReadiness.blocker, 'model-unverified', 'the blocker is never cleared by a diagnostic read');
          assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.model-launch-verified' }).length, 1, 'nothing written');
          // A row whose `observed` is non-null is never re-read; one whose
          // `observed` is a non-object is refused by the same guard.
          if (bad.observed !== undefined && bad.observed !== null) assert.equal(reads, 0, 'no engine read for a row that already observed something');
        } finally {
          reconciler.recheckUnobservedModel = real;
          store.sessions.kill(s.id, 'test cleanup');
        }
      });
    }

    it('rate-limits the PASSIVE recheck per session while the forced Operator path always reads', () => {
      session = startUnverifiedClaudeSession();
      const real = reconciler.recheckUnobservedModel;
      let reads = 0;
      reconciler.recheckUnobservedModel = (...args) => { reads += 1; return real(...args); };
      try {
        sessions.activeStartupReadiness(project);
        sessions.activeStartupReadiness(project);
        sessions.activeStartupReadiness(project);
        assert.equal(reads, 1, 'three status reads inside the cooldown cost one engine-record read');
        sessions.recheckModelAdmission(project);
        assert.equal(reads, 2, 'the Operator\'s re-verify reads regardless of the cooldown');
      } finally {
        reconciler.recheckUnobservedModel = real;
      }
    });

    it('answers no-session with a ready default when the project has no active session', () => {
      const r = sessions.recheckModelAdmission(project);
      assert.equal(r.outcome, 'no-session');
      assert.equal(r.startupReadiness.state, 'ready');
    });

    it('fails closed on a store fault during the durable read', () => {
      session = startUnverifiedClaudeSession();
      writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMsOf(session)));
      const real = store.activity.query;
      store.activity.query = () => { throw new Error('injected store fault'); };
      try {
        const r = sessions.recheckModelAdmission(project);
        assert.equal(r.outcome, 'unverified');
        assert.equal(r.startupReadiness.blocker, 'model-unverified');
      } finally {
        store.activity.query = real;
      }
    });

    // ----------------------------------------------------------------------
    // The route, over a real HTTP server.
    // ----------------------------------------------------------------------
    describe('POST /api/sessions/:project/model-recheck', () => {
      let server;
      let writeHeaders;
      const url = () => `/api/sessions/${encodeURIComponent(project.name)}/model-recheck`;

      before(async () => {
        server = serverModule.createServer();
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        // An operator write on an open install (no login configured in this
        // test server) is proven by a same-origin browser shape plus the
        // open-install token -- the same pair `test/engine-health.test.js`
        // and `test/api-config.test.js` present to operator-only routes.
        writeHeaders = { ...operatorHeaders(server), 'x-tc-open-token': openInstallToken.mint() };
      });

      after(async () => {
        await new Promise((resolve) => server.close(resolve));
      });

      it('refuses a project-bound (non-operator) caller and types nothing', async () => {
        session = startUnverifiedClaudeSession();
        const bound = bindProject(project);
        try {
          const res = await sendAs(server, 'POST', url(), {}, bound.headers);
          assert.ok([401, 403].includes(res.status), `expected an operator refusal, got ${res.status} ${JSON.stringify(res.data)}`);
        } finally {
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });

      it('answers 404 when the project has no active session', async () => {
        const res = await sendAs(server, 'POST', url(), {}, writeHeaders);
        assert.equal(res.status, 404, JSON.stringify(res.data));
        assert.equal(res.data.code, 'NOT_FOUND');
      });

      it('answers 404 for an unknown project', async () => {
        const res = await sendAs(server, 'POST', '/api/sessions/No-Such-Project/model-recheck', {}, writeHeaders);
        assert.equal(res.status, 404);
      });

      it('returns the launch-time persisted mismatch through the route, so the banner can say relaunch rather than take a turn', async () => {
        session = startUnverifiedClaudeSession({ observed: { engine: 'claude', model: 'claude-opus-5-5' } });
        const res = await sendAs(server, 'POST', url(), {}, writeHeaders);
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal(res.data.outcome, 'unverified');
        assert.deepEqual(res.data.observed, { engine: 'claude', model: 'claude-opus-5-5' });
        assert.equal(res.data.requested, 'claude-sonnet-5');
        assert.equal(res.data.startupReadiness.blocker, 'model-unverified');
      });

      it('works while the lane is CONTROL_HELD, injects nothing into the pane, and reports the verdict with the readiness it produced', async () => {
        session = startUnverifiedClaudeSession();
        const a = control.create({ projectId: project.id, requestId: rid(), authority: { hold: ['project:74'], stop: ['project:74'] } }, OPERATOR);
        control.hold({ assignmentId: a.assignment.assignmentId, requestId: rid(), reasonCode: 'boundary' }, PM);
        assert.equal(control.blockingOf(store.control.getOpenForProject(project.id)).code, 'CONTROL_HELD', 'precondition: the lane is held');
        const realSendKeys = tmux.sendKeys;
        const realRawKey = tmux.sendRawKey;
        let typed = 0;
        tmux.sendKeys = () => { typed += 1; };
        tmux.sendRawKey = () => { typed += 1; };
        try {
          const unverified = await sendAs(server, 'POST', url(), {}, writeHeaders);
          assert.equal(unverified.status, 200, JSON.stringify(unverified.data));
          assert.equal(unverified.data.outcome, 'unverified');
          assert.equal(unverified.data.startupReadiness.blocker, 'model-unverified');
          writeTranscript(claudeHome, 'claude-s1', claudeTurn(projectPath, 'claude-sonnet-5', startedAtMsOf(session)));
          const verified = await sendAs(server, 'POST', url(), {}, writeHeaders);
          assert.equal(verified.status, 200, JSON.stringify(verified.data));
          assert.equal(verified.data.outcome, 'verified');
          assert.notEqual(verified.data.startupReadiness.blocker, 'model-unverified');
          const again = await sendAs(server, 'POST', url(), {}, writeHeaders);
          assert.equal(again.data.outcome, 'not-applicable', 'idempotent once verified');
          assert.equal(typed, 0, 'the recheck never types into the pane');
        } finally {
          tmux.sendKeys = realSendKeys;
          tmux.sendRawKey = realRawKey;
          const open = store.control.getOpenForProject(project.id);
          control.release({
            assignmentId: a.assignment.assignmentId, requestId: rid(), reasonCode: 'resolved',
            expectedGeneration: open.state_generation,
            holdIds: store.control.listHolds(a.assignment.assignmentId, { activeOnly: true }).map((h) => h.hold_id)
          }, PM);
        }
      });
    });
  });

  // ------------------------------------------------------------------------
  // public/session.js — the banner's Re-verify action, in a vm context with
  // a minimal document.
  // ------------------------------------------------------------------------
  describe('the Re-verify banner action (public/session.js)', () => {
    /**
     * A minimal element: enough of the DOM for the banner code to render into.
     * @param {string} [id]
     * @returns {object}
     */
    function fakeEl(id) {
      const el = {
        id: id || '', className: '', innerHTML: '', textContent: '', title: '', type: '', disabled: false,
        children: [], attrs: {}, listeners: {},
        classList: {
          add(c) { el.className = [...new Set([...el.className.split(' ').filter(Boolean), c])].join(' '); },
          remove(c) { el.className = el.className.split(' ').filter((x) => x && x !== c).join(' '); },
          contains(c) { return el.className.split(' ').includes(c); }
        },
        setAttribute(k, v) { el.attrs[k] = v; },
        appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
        addEventListener(type, fn) { el.listeners[type] = fn; }
      };
      return el;
    }

    /**
     * Build the context and lift the two functions under test.
     * @param {{fetchImpl: Function}} opts
     * @returns {{ctx: object, banner: object, toasts: Array, created: object[]}}
     */
    function makeContext({ fetchImpl }) {
      const banner = fakeEl('startupReadinessBanner');
      const created = [];
      const toasts = [];
      const body = { contains: () => true, appendChild: () => {} };
      const ctx = vm.createContext({
        document: {
          getElementById: (id) => (id === 'startupReadinessBanner' ? banner : null),
          createElement: (tag) => { const el = fakeEl(); el.tag = tag; created.push(el); return el; },
          body
        },
        projectName: 'Recheck-Lane',
        esc: (s) => String(s),
        tcFetch: fetchImpl,
        showBannerActionToast: (msg, isError) => toasts.push({ msg, isError }),
        encodeURIComponent
      });
      // The real functions, lifted from session.js's own source and RUN here
      // (the `test/helpers/lift.js` + `vm` route the public-behavior guard
      // credits as execution, not a text pin).
      vm.runInContext(
        `${liftDeclaration(SESSION_JS, 'function ensureStartupReadinessBannerEl(')}\n`
        + `${liftDeclaration(SESSION_JS, 'function renderStartupReadinessBanner(')}\n`
        + `${liftDeclaration(SESSION_JS, 'async function reverifyLaunchModel(')}\n`
        + 'this.renderStartupReadinessBanner = renderStartupReadinessBanner; this.reverifyLaunchModel = reverifyLaunchModel;',
        ctx
      );
      return { ctx, banner, toasts, created };
    }

    it('renders the Re-verify button only for the model-unverified blocker', () => {
      const { ctx, banner, created } = makeContext({ fetchImpl: async () => { throw new Error('not called'); } });
      ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'recovery-required' });
      assert.equal(created.length, 0, 'no button for another blocker');
      ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      assert.equal(created.length, 1);
      assert.equal(created[0].id, 'startupReadinessReverify');
      assert.equal(created[0].textContent, 'Re-verify');
      assert.equal(banner.children[0], created[0]);
      ctx.renderStartupReadinessBanner({ state: 'ready' });
      assert.ok(banner.classList.contains('hidden'), 'a ready launch hides the banner and its button');
    });

    it('posts to the model-recheck route, disables the button in flight, and re-renders from the SERVER readiness', async () => {
      const calls = [];
      let resolveFetch;
      const fetchImpl = (url, opts) => {
        calls.push({ url, opts });
        return new Promise((resolve) => { resolveFetch = resolve; });
      };
      const { ctx, banner, toasts, created } = makeContext({ fetchImpl });
      ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      const btn = created[0];
      const pending = ctx.reverifyLaunchModel(btn);
      assert.equal(btn.disabled, true, 'disabled while in flight');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, '/api/sessions/Recheck-Lane/model-recheck');
      assert.equal(calls[0].opts.method, 'POST');
      resolveFetch({ ok: true, status: 200, json: async () => ({ ok: true, outcome: 'verified', startupReadiness: { state: 'ready', blocker: null } }) });
      await pending;
      assert.ok(banner.classList.contains('hidden'), 're-rendered from the server\'s ready readiness');
      assert.equal(toasts.length, 1);
      assert.match(toasts[0].msg, /verified/i);
      assert.equal(toasts[0].isError, false);
    });

    it('says a refusal or failure in a toast and leaves the banner as the server last described it', async () => {
      const refused = async () => ({ ok: false, status: 401, json: async () => ({ error: 'Sign in to re-verify a session\'s launch model.', code: 'UNAUTHENTICATED' }) });
      const { ctx, toasts, created, banner } = makeContext({ fetchImpl: refused });
      ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      await ctx.reverifyLaunchModel(created[0]);
      assert.equal(toasts.length, 1);
      assert.equal(toasts[0].isError, true);
      assert.match(toasts[0].msg, /Sign in/);
      assert.ok(!banner.classList.contains('hidden'), 'a refusal changes nothing about the readiness shown');
      assert.equal(created[0].disabled, false, 're-enabled after the request settles');

      const thrown = async () => { throw new Error('network down'); };
      const second = makeContext({ fetchImpl: thrown });
      second.ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      await second.ctx.reverifyLaunchModel(second.created[0]);
      assert.match(second.toasts[0].msg, /network down/);
      assert.equal(second.toasts[0].isError, true);
    });

    it('reports an unverified outcome honestly as an error toast and keeps the blocker visible', async () => {
      const still = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, outcome: 'unverified', observed: null, requested: 'claude-sonnet-5', startupReadiness: { state: 'needs-attention', blocker: 'model-unverified' } }) });
      const { ctx, toasts, created, banner } = makeContext({ fetchImpl: still });
      ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      await ctx.reverifyLaunchModel(created[0]);
      assert.equal(toasts[0].isError, true);
      assert.match(toasts[0].msg, /Still unverified/);
      assert.match(toasts[0].msg, /Take a turn/);
      assert.ok(!banner.classList.contains('hidden'));
    });

    it('a launch-time persisted mismatch, as the route now returns it, gets the relaunch remedy while an unobserved answer still says take a turn', async () => {
      const persisted = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, outcome: 'unverified', blocker: 'model-unverified', observed: { engine: 'claude', model: 'claude-opus-5-5' }, requested: 'claude-sonnet-5', startupReadiness: { state: 'needs-attention', blocker: 'model-unverified' } }) });
      const a = makeContext({ fetchImpl: persisted });
      a.ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      await a.ctx.reverifyLaunchModel(a.created[0]);
      assert.match(a.toasts[0].msg, /relaunch/i);
      assert.doesNotMatch(a.toasts[0].msg, /Take a turn/);
      const unobserved = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, outcome: 'unverified', blocker: 'model-unverified', observed: null, requested: 'claude-sonnet-5', startupReadiness: { state: 'needs-attention', blocker: 'model-unverified' } }) });
      const b = makeContext({ fetchImpl: unobserved });
      b.ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      await b.ctx.reverifyLaunchModel(b.created[0]);
      assert.match(b.toasts[0].msg, /Take a turn/);
      assert.doesNotMatch(b.toasts[0].msg, /relaunch/i);
    });

    it('tells a mismatch apart from nothing-observed: a relaunch, not another retry', async () => {
      const mismatch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, outcome: 'unverified', observed: { engine: 'claude', model: 'claude-opus-5-5' }, requested: 'claude-sonnet-5', startupReadiness: { state: 'needs-attention', blocker: 'model-unverified' } }) });
      const { ctx, toasts, created } = makeContext({ fetchImpl: mismatch });
      ctx.renderStartupReadinessBanner({ state: 'needs-attention', blocker: 'model-unverified' });
      assert.equal(created[0].className, 'banner-btn', 'styled like its sibling banner buttons');
      await ctx.reverifyLaunchModel(created[0]);
      assert.equal(toasts[0].isError, true);
      assert.match(toasts[0].msg, /Model mismatch/);
      assert.match(toasts[0].msg, /claude-opus-5-5/);
      assert.match(toasts[0].msg, /claude-sonnet-5/);
      assert.match(toasts[0].msg, /relaunch/i);
      assert.doesNotMatch(toasts[0].msg, /Take a turn/);
    });
  });
});
