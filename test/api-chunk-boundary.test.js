'use strict';

// #2888 (Architect Scope Ruling A501-W1C-R1): the HTTP mounting of
// `lib/chunk-boundary-http.js`'s handlers in `lib/routes/sessions.js`. The
// handlers themselves and the state machine underneath are already
// thoroughly covered (test/chunk-boundary-http.test.js, test/chunk-boundary.
// test.js); this file's only job is the HTTP wiring: project-scoping (a
// receipt id must not be reachable across projects, same discipline as the
// merge-gate and governed-wrap routes), access control, and that the real
// server answers what the handlers themselves already return. A clear bound to a
// recorded intent (#4406) runs here all the way to the pane: tmux and the panes
// are `helpers/pane-model.js`, and no real tmux is reached.

const { PaneModel, takeOverBlockingTmux } = require('./helpers/pane-model');
takeOverBlockingTmux();

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const cb = require('../lib/chunk-boundary');
const control = require('../lib/control-state');
const launchSequence = require('../lib/launch-sequence');
const master = require('../lib/master');
const tmux = require('../lib/tmux');
const { VERB_ROSTER } = require('../lib/tc-verbs');
const serverModule = require('../server');
const { createServer } = serverModule;
const { bindProject, sendAs, operatorOf, operatorHeaders } = require('./_shared-docs-callers');

describe('#2888: /api/sessions/:project/chunk-boundary/* routes (lib/routes/sessions.js)', () => {
  let tmpDir;
  let server;
  let project;
  let binding;
  let writeHeaders;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-chunk-boundary-'));
    store._setBasePath(tmpDir);
    store.init();

    const dir = path.join(tmpDir, 'proj-dir');
    fs.mkdirSync(dir, { recursive: true });
    project = store.projects.create({ name: 'chunk-boundary-route-project', path: dir, engine: 'claude' });
    binding = bindProject(project);

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    writeHeaders = await operatorOf(server)();
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const base = () => `/api/sessions/${encodeURIComponent(project.name)}/chunk-boundary`;

  /** @see test/chunk-boundary-http.test.js#validInput, minus projectId -- the route derives it from the URL. */
  function body(overrides = {}) {
    return {
      train: 'v5.67.0', lane: 'TC-Lane-D', planRef: '.tangleclaw/plans/v5670-sprint-charter.md#car-67-b',
      builder: 'TC-Lane-D', assignmentId: 'asg-1', chunkNumber: 1, commitSha: 'a'.repeat(40),
      verificationReceipt: { suite: 'testament-small', passed: 100 }, planCheckpoint: { step: 1 },
      reflectionComplete: true, childAccountingComplete: true, builderAcknowledged: true,
      ...overrides
    };
  }

  /**
   * Run `tc chunk-boundary` in-process against this file's real routes.
   * @param {object} headers - The caller's launch headers
   * @param {object} caller - The caller's project row
   * @returns {function(...string): Promise<{code: number, stdout?: string, stderr?: string}>}
   */
  function tcAs(headers, caller) {
    const request = (method) => async (p, sent) => {
      if (p.startsWith('/api/tc/whoami')) return { project: { id: caller.id, name: caller.name }, sessionId: null };
      const r = await sendAs(server, method, p, sent, headers);
      if (r.status < 400) return r.data;
      throw Object.assign(new Error(`answered ${r.status}`), { status: r.status, code: r.data.code, body: r.data });
    };
    const verb = VERB_ROSTER.find((v) => v.id === 'chunk-boundary');
    return (...argv) => verb.run({ argv, env: {}, getJson: request('GET'), postJson: request('POST') });
  }

  it('tc chunk-boundary takes a chunk through the whole protocol, and is held to the same refusals (#4406)', async () => {
    const own = tcAs(binding.headers, project);
    const evidence = path.join(tmpDir, 'evidence.json');
    fs.writeFileSync(evidence, '{"passed":1}');
    const create = (commit) => own('create', '--assignment', 'asg-tc', '--train', 'v6.9.1', '--chunk', '1', '--commit', commit, '--plan', 'p.md',
      '--verification-file', evidence, '--checkpoint-file', evidence, '--reflection-complete', '--children-accounted', '--acknowledge');
    const next = () => own('validate-next-dispatch', '--assignment', 'asg-tc', '--train', 'v6.9.1', '--next-chunk', '2');

    const created = await create('c'.repeat(40));
    assert.equal(created.code, 0, created.stderr);
    const id = /receipt (cbr_[0-9a-f]+)/.exec(created.stdout)[1];
    assert.match((await create('c'.repeat(40))).stdout, /^Already recorded/);
    assert.match((await create('d'.repeat(40))).stderr, /differs in commitSha/);
    assert.match((await next()).stderr, /HOLD \[boundary-incomplete\]/);

    const strangerDir = fs.mkdtempSync(path.join(tmpDir, 'tc-stranger-'));
    const stranger = store.projects.create({ name: 'chunk-boundary-tc-stranger', path: strangerDir, engine: 'claude' });
    const refusedStranger = await tcAs(bindProject(stranger).headers, stranger)('clear-intent', id, '--session', '1', '--project', project.name);
    assert.deepEqual([refusedStranger.code, /\[FORBIDDEN\]/.test(refusedStranger.stderr)], [2, true], refusedStranger.stderr);

    assert.match((await own('clear-intent', id, '--session', String(binding.sessionId))).stderr, /CHUNK_BOUNDARY_TRANSITION_INVALID/, 'not before ready-to-clear');
    assert.equal((await own('ready-to-clear', id)).code, 0);
    assert.equal((await own('clear-intent', id, '--session', String(binding.sessionId))).code, 0);
    const unseen = await own('clear', id);
    assert.deepEqual([unseen.code, /nothing was sent\. The pane of .* could not be seen/.test(unseen.stderr)], [2, true], 'this session has no pane');
    assert.match((await own('ready-after-clear', id)).stderr, /CHUNK_BOUNDARY_OUTCOME_NOT_SUCCESSFUL/);
    assert.equal((await own('clear-outcome', id, '--outcome', 'success')).code, 0);
    assert.match((await own('clear-outcome', id, '--outcome', 'failed')).stderr, /CHUNK_BOUNDARY_OUTCOME_ALREADY_RECORDED/);
    assert.equal((await own('ready-after-clear', id)).code, 0);
    const admitted = await next();
    assert.deepEqual([admitted.code, /may be dispatched/.test(admitted.stdout)], [0, true], admitted.stderr);
    assert.match((await own('list', '--assignment', 'asg-tc')).stdout, /^Chunk 1 .*ready_after_clear[^\n]*\nChunk 2 of asg-tc has no receipt/);
  });

  it('tc calls a repeated create with other or missing details different, and the same one recorded (#4406)', async () => {
    const own = tcAs(binding.headers, project);
    const evidence = path.join(tmpDir, 'details.json');
    fs.writeFileSync(evidence, '{"passed":1}');
    const create = (asg, ...details) => own('create', '--assignment', asg, '--train', 'v6.9.1', '--chunk', '1', '--commit', 'c'.repeat(40), '--plan', 'p.md',
      '--verification-file', evidence, '--checkpoint-file', evidence, '--reflection-complete', '--children-accounted', '--acknowledge', ...details);
    const both = ['--reflection-detail', 'no defect', '--children-detail', 'none ran'];
    assert.match((await create('asg-plain')).stdout, /^Recorded/);
    assert.match((await create('asg-plain')).stdout, /^Already recorded/, 'the store holds a detail nobody gave as null');
    assert.match((await create('asg-plain', ...both)).stderr, /differs in reflectionDetail, childAccountingDetail\./);
    assert.match((await create('asg-told', ...both)).stdout, /^Recorded/);
    assert.match((await create('asg-told', ...both)).stdout, /^Already recorded/);
    assert.match((await create('asg-told')).stderr, /differs in reflectionDetail, childAccountingDetail\./);
  });

  describe('a clear bound to its recorded intent (#4406)', () => {
    const realExec = tmux._async.execFile;
    const realActivity = serverModule._activityObserver.get;
    let activity;
    let model;
    let count = 0;

    beforeEach(() => {
      model = new PaneModel();
      model.install(tmux);
      activity = 'at-rest';
      serverModule._activityObserver.get = () => ({ activity, reason: 'test', observedAt: null, ageSeconds: 0 });
    });
    after(async () => {
      await tmux.settleSends();
      tmux._async.execFile = realExec;
      serverModule._activityObserver.get = realActivity;
    });

    /**
     * A project of its own with a bound session.
     * @param {string} what - Part of its name
     * @returns {{project: object, headers: object, sessionId: number}}
     */
    function caller(what) {
      count += 1;
      const row = store.projects.create({ name: `cbc-${what}-${count}`, path: fs.mkdtempSync(path.join(tmpDir, `${what}-`)), engine: 'claude' });
      return { project: row, ...bindProject(row) };
    }

    /**
     * A lane with a pane, ready and safe to clear, whose receipt announces a
     * clear, and the coordinator its assignment lets clear it.
     * @param {object} [options]
     * @param {boolean} [options.started=true] - Whether its launch is ready for work
     * @param {string} [options.draft] - What already stands in its input line
     * @returns {Promise<object>}
     */
    async function announced({ started = true, draft = '' } = {}) {
      count += 1;
      const name = `cbc-lane-${count}`;
      const row = store.projects.create({ name, path: fs.mkdtempSync(path.join(tmpDir, 'lane-')), engine: 'claude' });
      const start = () => store.sessions.start({
        projectId: row.id, engineId: 'claude', tmuxSession: name,
        launchSequence: launchSequence.buildSnapshot({
          launchId: launchSequence.mintLaunchId(), project: row, engineProfile: store.engines.get('claude'), rules: [], rendered: null,
          applicability: { applicable: false, reason: 'test' },
          ...(started && { preflight: { verdict: 'ok', reason: 'nothing was left behind', requiresRecovery: false, requiresReconciliation: false,
            worktreeDirty: false, evaluationFailed: false, evaluationMissing: false } })
        })
      });
      const session = start();
      const headers = { 'x-tangleclaw-project-id': String(row.id), 'x-tangleclaw-launch-id': store.launchSequences.getBySession(session.id).launchId };
      const coordinator = caller('coordinator');
      const { assignment } = control.create({
        projectId: row.id, requestId: `cbc-${row.id}`, authority: { lifecycle: [`project:${coordinator.project.id}`], hold: [`project:${coordinator.project.id}`] }
      }, { principal: 'operator', operatorProof: 'verified-session' });
      const said = await sendAs(server, 'POST', '/api/tc/workload', { schema: 'tc.workload/1', state: 'complete', clearance: 'safe-to-clear', summary: 'chunk shipped' },
        { ...headers, 'x-tangleclaw-cli': 'tc', 'x-tangleclaw-verb': 'workload.set' });
      assert.equal(said.status, 201, JSON.stringify(said.data));
      const { receipt } = cb.createChunkBoundaryReceipt({ ...body({ assignmentId: `asg-${name}`, lane: name, builder: name }), projectId: row.id });
      cb.markReadyToClear(receipt.receiptId);
      cb.recordClearIntent(receipt.receiptId, { targetSessionId: session.id });
      const bound = { receiptId: receipt.receiptId, attempt: 1, sessionId: session.id };
      const url = `/api/sessions/${name}/command`;
      return {
        project: row, name, session, headers, coordinator, assignment, bound, url, start, pane: model.add(name, { composer: draft }),
        clear: (sent = { chunkBoundaryClear: bound }, as = coordinator.headers) => sendAs(server, 'POST', url, sent, as)
      };
    }

    /** Assert that nothing was pasted into a lane. @param {object} l - From `announced` @param {string} what @returns {void} */
    function nothingPasted(l, what) {
      assert.deepEqual([l.pane.submitted, model.typed.filter((t) => t.endsWith('paste'))], [[], []], what);
    }

    /** What can happen to an announced clear before it goes in, and what the refusal then says. */
    const CHANGES = {
      'an outcome was recorded': [(l) => cb.recordClearOutcome(l.bound.receiptId, { outcome: 'uncertain' }), /attempt 1 already ended as "uncertain"/],
      'it was superseded': [(l) => cb.supersedeChunkBoundaryReceipt(l.bound.receiptId, { reason: 're-planned' }), /was superseded/],
      'the next attempt was announced': [(l) => cb.recordClearIntent(l.bound.receiptId, { targetSessionId: l.session.id }), /is at clear attempt 2, not 1/],
      'the intent names another session': [
        (l) => store.getDb().prepare('UPDATE chunk_boundary_receipts SET clear_target_session_id = 999999 WHERE receipt_id = ?').run(l.bound.receiptId),
        /names session 999999, not/],
      'no clear is announced any more': [
        (l) => store.getDb().prepare("UPDATE chunk_boundary_receipts SET state = 'ready_to_clear' WHERE receipt_id = ?").run(l.bound.receiptId), /is at ready_to_clear/]
    };

    it('tc clear types exactly /clear, once and unsigned, into the session the intent names', async () => {
      const l = await announced();
      const r = await tcAs(l.coordinator.headers, l.coordinator.project)('clear', l.bound.receiptId, '--project', l.name);
      assert.deepEqual([r.code, r.stderr], [0, undefined]);
      assert.deepEqual([l.pane.submitted, l.pane.composer, model.typed], [['/clear'], '', [`${l.name} C-u`, `${l.name} paste`, `${l.name} Enter`]],
        'the input line is emptied first, as before every paste');
      const own = await tcAs(l.headers, l.project)('clear', l.bound.receiptId);
      assert.deepEqual([own.code, /did not paste \/clear\. Refused \[SLASH_COMMAND_OPERATOR_ONLY\]/.test(own.stderr)], [2, true], 'a lane may not clear itself');
      assert.equal(l.pane.submitted.length, 1);
    });

    it('is refused on admission when anything it was bound to has changed', async () => {
      const replaced = [(l) => { store.sessions.kill(l.session.id, 'replaced'); l.start(); }, /no longer the project's active session/];
      const ended = [(l) => store.sessions.kill(l.session.id, 'ended'), /no longer the project's active session/];
      for (const [what, [change, why]] of Object.entries({ ...CHANGES, 'its session was replaced': replaced, 'its session ended': ended })) {
        const l = await announced();
        change(l);
        let asked = 0;
        model.onCommand = () => { asked += 1; };
        const r = await l.clear();
        model.onCommand = null;
        assert.deepEqual([r.status, r.data.code, asked], [409, 'CLEAR_BINDING_CHANGED', 0], `${what}, before tmux is asked anything: ${JSON.stringify(r.data)}`);
        assert.match(r.data.error, why, what);
        nothingPasted(l, what);
      }
    });

    it('reads a receipt of another project as one that does not exist', async () => {
      const l = await announced();
      const other = await announced();
      const foreign = await l.clear({ chunkBoundaryClear: { ...l.bound, receiptId: other.bound.receiptId } });
      const unknown = await l.clear({ chunkBoundaryClear: { ...l.bound, receiptId: 'cbr_none' } });
      assert.deepEqual([foreign.status, foreign.data.code], [409, 'CLEAR_BINDING_CHANGED']);
      assert.deepEqual(foreign.data, unknown.data);
      nothingPasted(l, 'foreign receipt');
      nothingPasted(other, 'foreign lane');
    });

    it('is asked again before the first key and again right before the paste', async () => {
      for (const [what, [change, why]] of Object.entries(CHANGES)) {
        for (const moment of ['load-buffer', 'C-u']) {
          const l = await announced({ draft: moment === 'C-u' ? 'a draft' : '' });
          let changed = 0;
          model.onCommand = (command, args) => {
            if (changed || (command !== moment && !args.includes(moment))) return;
            changed += 1;
            change(l);
          };
          const r = await l.clear();
          model.onCommand = null;
          assert.deepEqual([changed, r.status, r.data.code], [1, 409, 'CLEAR_BINDING_CHANGED'], `${what} at ${moment}: ${JSON.stringify(r.data)}`);
          assert.match(r.data.error, why, what);
          nothingPasted(l, `${what} at ${moment}`);
        }
      }
    });

    it('does not reach the session that replaces the bound one while it is on its way', async () => {
      for (const moment of ['load-buffer', 'C-u']) {
        const l = await announced({ draft: moment === 'C-u' ? 'a draft' : '' });
        model.onCommand = (command, args) => {
          if (command !== moment && !args.includes(moment)) return;
          model.onCommand = null;
          store.sessions.kill(l.session.id, 'replaced');
          l.start();
        };
        const r = await tcAs(l.coordinator.headers, l.coordinator.project)('clear', l.bound.receiptId, '--project', l.name);
        assert.equal(r.code, 2, moment);
        assert.match(r.stderr, /may or may not have been typed.*Do not send it again/, 'the ended session keeps the 404 it always had, which is not taken as proof');
        nothingPasted(l, moment);
      }
    });

    it('answers a caller who may not clear the lane the same for every receipt, and reads none', async () => {
      const l = await announced();
      const stranger = caller('stranger');
      const realLaunch = master.liveMasterLaunchId;
      const realRead = cb.getChunkBoundaryReceipt;
      let reads = 0;
      master.liveMasterLaunchId = () => ({ launchId: 'cbc-master-launch', answered: true, cause: null });
      cb.getChunkBoundaryReceipt = (id) => { reads += 1; return realRead(id); };
      try {
        for (const [who, as, code] of [
          ['the lane itself', l.headers, 'SLASH_COMMAND_OPERATOR_ONLY'], ['a stranger', stranger.headers, 'SLASH_COMMAND_OPERATOR_ONLY'],
          ['no launch', {}, 'LAUNCH_BINDING_REQUIRED'],
          ['the Admin-PM without its authority generation', { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'cbc-master-launch' }, 'SLASH_COMMAND_OPERATOR_ONLY']
        ]) {
          const answers = [];
          for (const over of [{}, { sessionId: l.session.id + 1 }, { attempt: 2 }, { receiptId: 'cbr_none' }]) {
            const r = await l.clear({ chunkBoundaryClear: { ...l.bound, ...over } }, as);
            assert.deepEqual([r.status, r.data.code], [403, code], `${who}: ${JSON.stringify(r.data)}`);
            answers.push(r.data);
          }
          for (const a of answers) assert.deepEqual(a, answers[0], who);
        }
        assert.equal(reads, 0);
      } finally {
        master.liveMasterLaunchId = realLaunch;
        cb.getChunkBoundaryReceipt = realRead;
      }
      nothingPasted(l, 'unauthorised');
    });

    it('meets every gate an ordinary clear meets, with the code it always had', async () => {
      const held = await announced();
      control.hold({ assignmentId: held.assignment.assignmentId, requestId: 'cbc-hold', reasonCode: 'boundary' }, { principal: `project:${held.coordinator.project.id}` });
      const refusals = [[held, 423, 'CONTROL_HELD']];
      const fenced = await announced();
      store.coordinatorRotations.insert({
        rotationId: 'rot_cbc_fence', attemptKey: 'cbc-fence-0001', projectId: fenced.project.id, sessionId: fenced.session.id,
        launchId: fenced.headers['x-tangleclaw-launch-id'], engineId: 'claude', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'old-thread',
        checkpointSchema: 1, checkpointDigest: 'f'.repeat(64), checkpoint: {}, inboxIds: [], roleId: 'role-cbc', authorityVersion: 1, checkout: {}, github: [],
        now: new Date().toISOString()
      });
      refusals.push([fenced, 409, 'COORDINATOR_FENCED'], [await announced({ started: false }), 409, 'STARTUP_NOT_READY']);
      for (const [l, status, code] of refusals) {
        const r = await l.clear();
        assert.deepEqual([r.status, r.data.code], [status, code], JSON.stringify(r.data));
        nothingPasted(l, code);
      }
      const busy = await announced();
      activity = 'busy';
      const r = await busy.clear();
      assert.deepEqual([r.status, r.data.code, r.data.engineState], [409, 'TARGET_NOT_SAFE_TO_CLEAR', 'busy']);
      nothingPasted(busy, 'busy');
    });

    it('takes no other field beside or inside it, and no value of another kind', async () => {
      const l = await announced();
      const inside = (over) => ({ chunkBoundaryClear: { ...l.bound, ...over } });
      const without = (key) => { const rest = { ...l.bound }; delete rest[key]; return { chunkBoundaryClear: rest }; };
      const forms = [
        ...[['command', '/clear'], ['rawKey', 'Enter'], ['enter', true], ['enter', false], ['priority', true], ['startupIntervention', true], ['other', null]]
          .map(([key, value]) => ({ ...inside(), [key]: value })),
        ...[null, true, 'cbr_1', [], {}].map((value) => ({ chunkBoundaryClear: value })),
        ...['receiptId', 'attempt', 'sessionId'].map(without),
        ...[{ extra: 1 }, { receiptId: '' }, { receiptId: ' ' }, { receiptId: 7 }, { attempt: 0 }, { attempt: '1' }, { attempt: 1.5 },
          { sessionId: String(l.bound.sessionId) }, { sessionId: -1 }, { sessionId: null }].map(inside)
      ];
      for (const form of forms) {
        const r = await l.clear(form);
        assert.deepEqual([r.status, r.data.code], [400, 'BAD_REQUEST'], JSON.stringify(form));
      }
      nothingPasted(l, 'mixed forms');
    });

    it('names an attempt and does not use it up: two requests before an outcome both go in, a known limit', async () => {
      const l = await announced();
      const got = await Promise.all([l.clear(), l.clear()]);
      assert.deepEqual([got.map((r) => r.status), l.pane.submitted], [[200, 200], ['/clear', '/clear']], 'why one sender and one try is the documented rule');
      cb.recordClearOutcome(l.bound.receiptId, { outcome: 'success' });
      assert.equal((await l.clear()).data.code, 'CLEAR_BINDING_CHANGED');
      assert.equal(l.pane.submitted.length, 2);
    });

    it('is announced where a receipt is read by its ID', async () => {
      const l = await announced();
      const r = await sendAs(server, 'GET', `/api/sessions/${l.name}/chunk-boundary/${l.bound.receiptId}`, undefined, l.coordinator.headers);
      assert.deepEqual([r.status, r.data.boundClear, r.data.receipt.receiptId], [200, true, l.bound.receiptId]);
    });
  });

  it('404s for an unknown project', async () => {
    const r = await sendAs(server, 'GET', '/api/sessions/does-not-exist/chunk-boundary/does-not-exist', undefined, writeHeaders);
    assert.equal(r.status, 404);
  });

  it('new reconcile route rejects a non-coordinator and then a missing or mismatched bound engine thread', async () => {
    const route = '/api/tc/chunk-boundary/reconcile';
    const headers = { ...binding.headers, 'content-type': 'application/json' };
    const staleLaunch = await sendAs(server, 'POST', route, { assignmentId: 'asg-1', train: 'v5.67.0' }, {
      ...headers, 'x-tangleclaw-launch-id': 'launch-spoofed'
    });
    assert.equal(staleLaunch.status, 403);
    const noRole = await sendAs(server, 'POST', route, { assignmentId: 'asg-1', train: 'v5.67.0' }, headers);
    assert.equal(noRole.status, 403);
    assert.equal(noRole.data.code, 'CHUNK_BOUNDARY_COORDINATOR_REQUIRED');

    store.coordinatorRoles.grant({
      roleId: 'role-chunk-boundary-api-test', projectId: project.id,
      role: 'project-manager', note: null, now: new Date().toISOString()
    });
    const missingThread = await sendAs(server, 'POST', route, { assignmentId: 'asg-1', train: 'v5.67.0' }, headers);
    assert.equal(missingThread.status, 403);
    assert.equal(missingThread.data.code, 'CHUNK_BOUNDARY_THREAD_MISMATCH');

    const staleThread = await sendAs(server, 'POST', route, { assignmentId: 'asg-1', train: 'v5.67.0' }, {
      ...headers, 'x-tangleclaw-engine-thread': 'thread-spoofed'
    });
    assert.equal(staleThread.status, 403);
    assert.equal(staleThread.data.code, 'CHUNK_BOUNDARY_THREAD_MISMATCH');

  });

  it('new reconcile route refuses a caller without a verified launch binding', async () => {
    const r = await sendAs(server, 'POST', '/api/tc/chunk-boundary/reconcile', {
      assignmentId: 'asg-1', train: 'v5.67.0'
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.code, 'LAUNCH_BINDING_REQUIRED');
  });

  it('new reconcile route is refused while the coordinator rotation fence is active', async () => {
    const now = new Date().toISOString();
    store.coordinatorRotations.insert({
      rotationId: 'rot_chunk_boundary_fence', attemptKey: 'chunk-boundary-fence-0001',
      projectId: project.id, sessionId: binding.sessionId, launchId: binding.launchId,
      engineId: 'claude', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'old-thread',
      checkpointSchema: 1, checkpointDigest: 'f'.repeat(64), checkpoint: {}, inboxIds: [],
      roleId: 'role-chunk-boundary-api-test', authorityVersion: 1, checkout: {}, github: [], now
    });
    try {
      const r = await sendAs(server, 'POST', '/api/tc/chunk-boundary/reconcile', {
        assignmentId: 'asg-1', train: 'v5.67.0'
      }, {
        ...binding.headers, 'content-type': 'application/json', 'x-tangleclaw-engine-thread': 'old-thread'
      });
      assert.equal(r.status, 409, JSON.stringify(r.data));
      assert.equal(r.data.code, 'COORDINATOR_FENCED');
    } finally {
      store.getDb().prepare("DELETE FROM coordinator_rotations WHERE rotation_id = 'rot_chunk_boundary_fence'").run();
    }
  });

  it('creates a receipt with projectId forced from the URL, ignoring a spoofed body value', async () => {
    const r = await sendAs(server, 'POST', `${base()}`, { ...body(), projectId: 999999 }, binding.headers);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.receipt.projectId, project.id);
    assert.equal(r.data.statusSurface.status, 'prepare_clear');
  });

  it('a replay of the same (project, assignment, chunk) answers 200 with the existing receipt', async () => {
    const first = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-replay' }), binding.headers);
    assert.equal(first.status, 201);
    const replay = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-replay' }), binding.headers);
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replay, true);
    assert.equal(replay.data.receipt.receiptId, first.data.receipt.receiptId);
  });

  it('a read with no verified access at all is refused on a write, but reads are open to anyone who can name the project', async () => {
    const refused = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-noauth' }), {});
    assert.ok([401, 403].includes(refused.status));
  });

  it('get-by-id -> ready-to-clear -> clear-intent -> clear-outcome -> ready-after-clear, through the real HTTP routes', async () => {
    const created = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-lifecycle' }), binding.headers);
    const receiptId = created.data.receipt.receiptId;

    const got = await sendAs(server, 'GET', `${base()}/${receiptId}`, undefined, writeHeaders);
    assert.equal(got.status, 200);
    assert.equal(got.data.receipt.receiptId, receiptId);

    const ready = await sendAs(server, 'POST', `${base()}/${receiptId}/ready-to-clear`, {}, binding.headers);
    assert.equal(ready.status, 200, JSON.stringify(ready.data));
    assert.equal(ready.data.receipt.state, 'ready_to_clear');

    const intent = await sendAs(server, 'POST', `${base()}/${receiptId}/clear-intent`, { targetSessionId: binding.sessionId }, binding.headers);
    assert.equal(intent.status, 200, JSON.stringify(intent.data));
    assert.equal(intent.data.receipt.state, 'clear_intent_sent');

    const outcome = await sendAs(server, 'POST', `${base()}/${receiptId}/clear-outcome`, { outcome: 'success' }, binding.headers);
    assert.equal(outcome.status, 200, JSON.stringify(outcome.data));

    const acked = await sendAs(server, 'POST', `${base()}/${receiptId}/ready-after-clear`, {}, binding.headers);
    assert.equal(acked.status, 200, JSON.stringify(acked.data));
    assert.equal(acked.data.receipt.state, 'ready_after_clear');
    assert.equal(acked.data.statusSurface.status, 'ready_after_clear');
  });

  it('admits a delegated lifecycle caller only for coordinator-owned clear-intent and clear-outcome transitions', async () => {
    const delegateDir = fs.mkdtempSync(path.join(tmpDir, 'delegate-proj-dir-'));
    const delegate = store.projects.create({ name: 'chunk-boundary-clear-delegate', path: delegateDir, engine: 'claude' });
    const delegateBinding = bindProject(delegate);
    const assignment = await sendAs(server, 'POST', '/api/control/assignments', {
      projectId: project.id,
      requestId: 'chunk-boundary-delegated-clear-assignment',
      issueRef: '#3639',
      authority: { lifecycle: [`project:${delegate.id}`] }
    }, operatorHeaders(server));
    assert.equal(assignment.status, 201, JSON.stringify(assignment.data));

    const created = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-delegated-clear' }), binding.headers);
    const receiptId = created.data.receipt.receiptId;
    const ready = await sendAs(server, 'POST', `${base()}/${receiptId}/ready-to-clear`, {}, binding.headers);
    assert.equal(ready.status, 200, JSON.stringify(ready.data));

    const intent = await sendAs(server, 'POST', `${base()}/${receiptId}/clear-intent`, {
      targetSessionId: binding.sessionId
    }, delegateBinding.headers);
    assert.equal(intent.status, 200, JSON.stringify(intent.data));
    assert.equal(intent.data.receipt.state, 'clear_intent_sent');

    const outcome = await sendAs(server, 'POST', `${base()}/${receiptId}/clear-outcome`, {
      outcome: 'success'
    }, delegateBinding.headers);
    assert.equal(outcome.status, 200, JSON.stringify(outcome.data));

    const builderOnly = await sendAs(server, 'POST', `${base()}/${receiptId}/ready-after-clear`, {}, delegateBinding.headers);
    assert.equal(builderOnly.status, 403, JSON.stringify(builderOnly.data));
    assert.equal(builderOnly.data.code, 'FORBIDDEN');

    const acked = await sendAs(server, 'POST', `${base()}/${receiptId}/ready-after-clear`, {}, binding.headers);
    assert.equal(acked.status, 200, JSON.stringify(acked.data));
    assert.equal(acked.data.receipt.state, 'ready_after_clear');
  });

  it('answers 503 when delegated-clear authority is unreadable', async () => {
    const targetDir = fs.mkdtempSync(path.join(tmpDir, 'unreadable-target-proj-dir-'));
    const target = store.projects.create({ name: 'chunk-boundary-unreadable-target', path: targetDir, engine: 'claude' });
    const targetBinding = bindProject(target);
    const targetBase = `/api/sessions/${encodeURIComponent(target.name)}/chunk-boundary`;
    const delegateDir = fs.mkdtempSync(path.join(tmpDir, 'unreadable-delegate-proj-dir-'));
    const delegate = store.projects.create({ name: 'chunk-boundary-unreadable-delegate', path: delegateDir, engine: 'claude' });
    const delegateBinding = bindProject(delegate);
    const assignment = await sendAs(server, 'POST', '/api/control/assignments', {
      projectId: target.id,
      requestId: 'chunk-boundary-unreadable-clear-assignment',
      issueRef: '#3639',
      authority: { lifecycle: [`project:${delegate.id}`] }
    }, operatorHeaders(server));
    assert.equal(assignment.status, 201, JSON.stringify(assignment.data));
    const created = await sendAs(server, 'POST', targetBase, body({ assignmentId: 'asg-unreadable-clear' }), targetBinding.headers);
    const receiptId = created.data.receipt.receiptId;
    const ready = await sendAs(server, 'POST', `${targetBase}/${receiptId}/ready-to-clear`, {}, targetBinding.headers);
    assert.equal(ready.status, 200, JSON.stringify(ready.data));

    const realGetOpen = store.control.getOpenForProject;
    store.control.getOpenForProject = function (projectId) {
      const row = realGetOpen.call(store.control, projectId);
      return row && projectId === target.id ? { ...row, authority_json: '{not json' } : row;
    };
    try {
      const refused = await sendAs(server, 'POST', `${targetBase}/${receiptId}/clear-intent`, {
        targetSessionId: targetBinding.sessionId
      }, delegateBinding.headers);
      assert.equal(refused.status, 503, JSON.stringify(refused.data));
      assert.equal(refused.data.code, 'CONTROL_STATE_UNAVAILABLE');
    } finally {
      store.control.getOpenForProject = realGetOpen;
    }
  });

  it('supersede answers the superseded receipt, and a second call replays idempotently', async () => {
    const created = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-supersede' }), binding.headers);
    const receiptId = created.data.receipt.receiptId;
    const first = await sendAs(server, 'POST', `${base()}/${receiptId}/supersede`, { reason: 're-planned' }, binding.headers);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.ok(first.data.receipt.supersededAt);
    const second = await sendAs(server, 'POST', `${base()}/${receiptId}/supersede`, { reason: 're-planned again' }, binding.headers);
    assert.equal(second.status, 200);
    assert.equal(second.data.replay, true);
  });

  it('an invalid transition answers 409 with the handler\'s own code', async () => {
    const created = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-bad-transition' }), binding.headers);
    const receiptId = created.data.receipt.receiptId;
    // Still prepare_clear -- clear-intent is only valid from ready_to_clear/clear_intent_sent.
    const r = await sendAs(server, 'POST', `${base()}/${receiptId}/clear-intent`, { targetSessionId: binding.sessionId }, binding.headers);
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, 'CHUNK_BOUNDARY_TRANSITION_INVALID');
  });

  it('get-by-chunk reads the receipt on record for (assignment, chunkNumber), and 400s on a missing/invalid chunkNumber', async () => {
    const created = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-by-chunk', chunkNumber: 3 }), binding.headers);
    const byChunk = await sendAs(server, 'GET', `${base()}?assignmentId=asg-by-chunk&chunkNumber=3`, undefined, writeHeaders);
    assert.equal(byChunk.status, 200, JSON.stringify(byChunk.data));
    assert.equal(byChunk.data.receipt.receiptId, created.data.receipt.receiptId);

    const missing = await sendAs(server, 'GET', `${base()}?assignmentId=asg-by-chunk`, undefined, writeHeaders);
    assert.equal(missing.status, 400);

    const bad = await sendAs(server, 'GET', `${base()}?assignmentId=asg-by-chunk&chunkNumber=not-a-number`, undefined, writeHeaders);
    assert.equal(bad.status, 400);
  });

  it('validate-next-dispatch admits Chunk 2 once Chunk 1\'s receipt reached ready_after_clear, and holds otherwise', async () => {
    const assignmentId = 'asg-dispatch';
    const created = await sendAs(server, 'POST', `${base()}`, body({ assignmentId, chunkNumber: 1 }), binding.headers);
    const receiptId = created.data.receipt.receiptId;

    const holdBeforeReady = await sendAs(server, 'POST', `${base()}/validate-next-dispatch`, {
      candidate: { train: 'v5.67.0', lane: 'TC-Lane-D', builder: 'TC-Lane-D', assignmentId, nextChunkNumber: 2 }
    }, writeHeaders);
    assert.equal(holdBeforeReady.status, 200);
    assert.equal(holdBeforeReady.data.hold, true);

    cb.markReadyToClear(receiptId);
    cb.recordClearIntent(receiptId, { targetSessionId: binding.sessionId });
    cb.recordClearOutcome(receiptId, { outcome: 'success' });
    cb.acknowledgeReadyAfterClear(receiptId);

    const admitted = await sendAs(server, 'POST', `${base()}/validate-next-dispatch`, {
      candidate: { train: 'v5.67.0', lane: 'TC-Lane-D', builder: 'TC-Lane-D', assignmentId, nextChunkNumber: 2 }
    }, writeHeaders);
    assert.equal(admitted.status, 200, JSON.stringify(admitted.data));
    assert.equal(admitted.data.ok, true);
    assert.equal(admitted.data.admission.status, 'admitted');
  });

  it('a project launch bound to a DIFFERENT project may not reach a receipt id through its own :project URL', async () => {
    const otherDir = path.join(tmpDir, 'other-proj-dir');
    fs.mkdirSync(otherDir, { recursive: true });
    const otherProject = store.projects.create({ name: 'other-chunk-boundary-project', path: otherDir, engine: 'claude' });
    const otherBinding = bindProject(otherProject);

    const created = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-cross-project' }), binding.headers);
    const receiptId = created.data.receipt.receiptId;

    const otherBase = `/api/sessions/${encodeURIComponent(otherProject.name)}/chunk-boundary`;
    const read = await sendAs(server, 'GET', `${otherBase}/${receiptId}`, undefined, writeHeaders);
    assert.equal(read.status, 404, JSON.stringify(read.data));
    assert.equal(read.data.code, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');

    const mutate = await sendAs(server, 'POST', `${otherBase}/${receiptId}/ready-to-clear`, {}, otherBinding.headers);
    assert.equal(mutate.status, 404, JSON.stringify(mutate.data));
    assert.equal(mutate.data.code, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');

    const stillPrepareClear = await sendAs(server, 'GET', `${base()}/${receiptId}`, undefined, writeHeaders);
    assert.equal(stillPrepareClear.data.receipt.state, 'prepare_clear', 'the cross-project attempt changed nothing');
  });

  it('a project launch bound to a DIFFERENT project may not write to THIS project\'s own :project URL by naming it directly (I-Gate R1)', async () => {
    // The exact shape the reviewer reproduced: the attacker names the
    // VICTIM's own URL directly (not its own, as the sibling test above
    // does with a victim receipt id) -- the URL target and the caller's
    // verified project must match, or the create route alone would let any
    // bound launch assert builderAcknowledged:true onto another project's
    // durable chunk-boundary evidence.
    const otherDir = fs.mkdtempSync(path.join(tmpDir, 'attacker-proj-dir-'));
    const attackerProject = store.projects.create({ name: 'chunk-boundary-attacker-project', path: otherDir, engine: 'claude' });
    const attackerBinding = bindProject(attackerProject);

    const forgedCreate = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-forged-create' }), attackerBinding.headers);
    assert.equal(forgedCreate.status, 403, JSON.stringify(forgedCreate.data));
    assert.equal(forgedCreate.data.code, 'FORBIDDEN');

    const byChunk = await sendAs(server, 'GET', `${base()}?assignmentId=asg-forged-create&chunkNumber=1`, undefined, writeHeaders);
    assert.equal(byChunk.data.receipt, null, 'the forged create never happened -- no receipt exists under this project for that chunk');

    // And at least one transition on an EXISTING, legitimately-created
    // receipt of THIS project, attempted through this project's own URL by
    // the same foreign binding.
    const legit = await sendAs(server, 'POST', `${base()}`, body({ assignmentId: 'asg-forged-transition' }), binding.headers);
    const receiptId = legit.data.receipt.receiptId;
    const forgedTransition = await sendAs(server, 'POST', `${base()}/${receiptId}/ready-to-clear`, {}, attackerBinding.headers);
    assert.equal(forgedTransition.status, 403, JSON.stringify(forgedTransition.data));
    assert.equal(forgedTransition.data.code, 'FORBIDDEN');

    const ready = await sendAs(server, 'POST', `${base()}/${receiptId}/ready-to-clear`, {}, binding.headers);
    assert.equal(ready.status, 200, JSON.stringify(ready.data));
    for (const [path, payload] of [
      ['clear-intent', { targetSessionId: binding.sessionId }],
      ['clear-outcome', { outcome: 'success' }]
    ]) {
      const refused = await sendAs(server, 'POST', `${base()}/${receiptId}/${path}`, payload, attackerBinding.headers);
      assert.equal(refused.status, 403, `${path}: ${JSON.stringify(refused.data)}`);
      assert.equal(refused.data.code, 'FORBIDDEN');
    }

    const stillReadyToClear = await sendAs(server, 'GET', `${base()}/${receiptId}`, undefined, writeHeaders);
    assert.equal(stillReadyToClear.data.receipt.state, 'ready_to_clear', 'the forged clear attempts changed nothing');
  });

  it('answers 404 for an unknown receipt id on every mutation route, before any transition check', async () => {
    for (const path of ['ready-to-clear', 'clear-intent', 'clear-outcome', 'ready-after-clear', 'supersede']) {
      const r = await sendAs(server, 'POST', `${base()}/does-not-exist/${path}`, {}, binding.headers);
      assert.equal(r.status, 404, `${path}: ${JSON.stringify(r.data)}`);
      assert.equal(r.data.code, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');
    }
  });
});
