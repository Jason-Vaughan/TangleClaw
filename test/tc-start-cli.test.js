'use strict';

/**
 * The `tc start` slice (Train 21, car 21.3): the two routes, the verb that
 * drives them, and what a pane actually sees.
 *
 * The CLI half matters as much as the protocol: a step the agent cannot
 * acknowledge from what was printed is a step that never gets acknowledged, so
 * the printed page is asserted here, not only the JSON behind it.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const tcVerbs = require('../lib/tc-verbs');
const launchSequence = require('../lib/launch-sequence');
const { createServer } = require('../server');
const { baseDir } = require('../lib/tangleclaw-home');

const TC_BIN = path.join(__dirname, '..', 'bin', 'tc');

/**
 * Run `bin/tc` against the in-process server. Async, like `test/tc-cli.test.js`:
 * a sync spawn would deadlock on the event loop the server answers from.
 * @param {string[]} args - Arguments after `tc`
 * @param {object} env - The pane environment
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
function runTc(args, env) {
  return new Promise((resolve) => {
    execFile(TC_BIN, args, { env: { TANGLECLAW_HOME: baseDir(), ...env }, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

/**
 * One JSON request against the test server.
 * @param {object} server - The listening server
 * @param {string} method - HTTP method
 * @param {string} urlPath - Path
 * @param {object} [headers] - Request headers
 * @param {object} [body] - JSON body
 * @returns {Promise<{status: number, body: object|null}>}
 */
function request(server, method, urlPath, headers = {}, body = undefined) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: urlPath,
      method,
      headers: payload ? { ...headers, 'content-type': 'application/json' } : headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('tc start (car 21.3)', () => {
  let tmpDir;
  let server;
  let apiOrigin;
  let project;
  let sequence;
  let paneEnv;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-start-'));
    store._setBasePath(tmpDir);
    store.init();
    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);

    const dir = path.join(projectsDir, 'start-project');
    fs.mkdirSync(dir, { recursive: true });
    project = store.projects.create({ name: 'start-project', path: dir, engine: 'claude' });
    store.sessionRules.create({ projectId: project.id, content: 'A rule the pulled governance step carries.' });

    // Bind a sequence the way a launch does, without starting a pane.
    const sessions = require('../lib/sessions');
    const engine = store.engines.get('claude');
    const launchId = launchSequence.mintLaunchId();
    const rendered = sessions.renderLaunchSteps(project, engine, { operatorHost: 'operator.example.test' });
    const snapshot = launchSequence.buildSnapshot({
      launchId,
      project,
      engineProfile: engine,
      applicability: { applicable: true, reason: null },
      rendered,
      rules: store.sessionRules.listActiveForProject(project.id),
      // This suite drives the HAPPY path to READY, so it must state an
      // explicitly evaluated benign preflight. Omitting it is missing evidence,
      // which owes recovery, and READY would be refused RECOVERY_UNCLEARED —
      // correctly, but this file is not testing that gate.
      preflight: {
        verdict: 'ok',
        reason: 'nothing was left behind',
        requiresRecovery: false,
        requiresReconciliation: false,
        worktreeDirty: false,
        evaluationFailed: false,
        evaluationMissing: false
      }
    });
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', launchSequence: snapshot });
    sequence = store.launchSequences.getBySession(session.id);

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    apiOrigin = `http://127.0.0.1:${server.address().port}`;
    paneEnv = {
      PATH: process.env.PATH,
      TANGLECLAW_API: apiOrigin,
      TANGLECLAW_PROJECT_ID: String(project.id),
      TANGLECLAW_LAUNCH_ID: sequence.launchId
    };
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** The headers a launched pane's tc sends. */
  const paneHeaders = () => ({
    'x-tangleclaw-cli': 'tc',
    'x-tangleclaw-verb': 'start.next',
    'x-tangleclaw-project-id': String(project.id),
    'x-tangleclaw-launch-id': sequence.launchId
  });

  it('GET /api/tc/start/status answers the pane that has a sequence', async () => {
    const res = await request(server, 'GET', '/api/tc/start/status', paneHeaders());
    assert.equal(res.status, 200);
    assert.equal(res.body.sequence, 'present');
    assert.equal(res.body.sequenceId, sequence.id);
    assert.equal(res.body.steps.length, 4);
  });

  it('GET /api/tc/start/status tells a pane with no launch id that it has none', async () => {
    const res = await request(server, 'GET', '/api/tc/start/status', { 'x-tangleclaw-project-id': String(project.id) });
    assert.equal(res.status, 200);
    assert.equal(res.body.sequence, 'none');
  });

  it('POST /api/tc/start/next serves a step and refuses a pane with no launch id', async () => {
    const served = await request(server, 'POST', '/api/tc/start/next', paneHeaders(), {});
    assert.equal(served.status, 200);
    assert.equal(served.body.step.id, 'identity');

    const legacy = await request(server, 'POST', '/api/tc/start/next',
      { 'x-tangleclaw-project-id': String(project.id) }, {});
    assert.equal(legacy.status, 409);
    assert.equal(legacy.body.code, 'LAUNCH_ID_REQUIRED');
  });

  it('the Project Master\'s launch id is not a sequence: it gets the no-sequence answer, not LAUNCH_NOT_BOUND (#1626)', async () => {
    // The Master pane exports TANGLECLAW_LAUNCH_ID as its shared-docs binding,
    // and `bin/tc` sends it on every request with the role header and no
    // project claim. An id the store has never seen would otherwise read as a
    // launch still recording.
    const masterHeaders = {
      'x-tangleclaw-cli': 'tc', 'x-tangleclaw-role': 'master',
      'x-tangleclaw-launch-id': launchSequence.mintLaunchId()
    };
    const status = await request(server, 'GET', '/api/tc/start/status', masterHeaders);
    assert.equal(status.status, 200);
    assert.equal(status.body.sequence, 'none');
    for (const route of ['/api/tc/start/next', '/api/tc/start/ready']) {
      const res = await request(server, 'POST', route, masterHeaders, {});
      assert.equal(res.status, 409, route);
      assert.equal(res.body.code, 'LAUNCH_ID_REQUIRED', route);
    }
    // A project pane is not exempted by adding the role header.
    const project = await request(server, 'POST', '/api/tc/start/next',
      { ...paneHeaders(), 'x-tangleclaw-launch-id': launchSequence.mintLaunchId(), 'x-tangleclaw-role': 'master' }, {});
    assert.equal(project.body.code, 'LAUNCH_NOT_BOUND');
  });

  it('the refusal body carries the code and the retry hint a client branches on', async () => {
    const unbound = await request(server, 'POST', '/api/tc/start/next', {
      ...paneHeaders(), 'x-tangleclaw-launch-id': launchSequence.mintLaunchId()
    }, {});
    assert.equal(unbound.status, 409);
    assert.equal(unbound.body.code, 'LAUNCH_NOT_BOUND');
    assert.equal(unbound.body.retryAfterMs, launchSequence.NOT_BOUND_RETRY_MS);
  });

  it('POST /api/tc/start/ready is wired to the sequence, and needs a launch id', async () => {
    // Deliberately independent of how far the other tests have advanced this
    // sequence: any cursor short of four is the same refusal, so the assertion
    // is about the route being wired rather than about test order.
    const early = await request(server, 'POST', '/api/tc/start/ready', paneHeaders(), {
      schema: 'tc.ready/1',
      // Must match the sequence's stored verdict, which this suite sets to an
      // explicitly evaluated `ok`. A mismatch is its own refusal, and this test
      // is about the route being wired and demanding a launch id — so the
      // verdict must not be the thing that fails.
      preflightVerdict: 'ok',
      proposedFirstAction: 'confirm the next chunk with the operator'
    });
    assert.equal(early.status, 409);
    assert.equal(early.body.code, 'STEPS_UNACKED');

    const legacy = await request(server, 'POST', '/api/tc/start/ready',
      { 'x-tangleclaw-project-id': String(project.id) }, { schema: 'tc.ready/1' });
    assert.equal(legacy.status, 409);
    assert.equal(legacy.body.code, 'LAUNCH_ID_REQUIRED');
  });

  it('records one awareness receipt per invocation, labelled by subverb', async () => {
    store.getDb().prepare('DELETE FROM awareness_receipts').run();
    await request(server, 'POST', '/api/tc/start/next', paneHeaders(), {});
    const rows = store.getDb().prepare("SELECT verb, source FROM awareness_receipts WHERE verb LIKE 'start.%'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].verb, 'start.next');
    assert.equal(rows[0].source, 'tc-cli');
    assert.equal(tcVerbs.receiptVerbLabel('start', ['status']), 'start.status');

    // This test's only goal is the receipt row above, but the POST it sends
    // to get one is the real `/api/tc/start/next` route, on the SAME shared
    // `sequence` the rest of this file's tests serve pages from (`before`
    // above). That marks the identity step's first page served as a side
    // effect, which a later test (serving pages for real) must not inherit —
    // undo it, the same way the DELETE above undoes this test's receipt row.
    store.getDb().prepare(
      "UPDATE launch_sequence_steps SET pages_served = '[]', served_at = NULL WHERE sequence_id = ? AND step_id = 'identity'"
    ).run(sequence.id);
  });

  it('a spawned tc prints a page an agent can act on, and acknowledges it', async () => {
    let served = await runTc(['start', 'next'], paneEnv);
    assert.equal(served.code, 0, served.stderr);
    assert.match(served.stdout, /# Session Start — start-project/);
    assert.match(served.stdout, /\[tc start · step 1\/4 identity · page \d+\/\d+ · revision 1\]/);

    // Drive to the step's LAST page before acking — the ack command only
    // prints there (lib/launch-page.js), and a step's page count is a
    // function of its rendered content length, not a constant this test
    // may assume. A page short of the last prints "Next page: tc start
    // next" instead, which re-fetches with no args.
    let command = /tc start next --ack (\S+)/.exec(served.stdout);
    while (!command) {
      assert.match(served.stdout, /Next page: tc start next\b/,
        'expected either an ack command or a next-page prompt');
      served = await runTc(['start', 'next'], paneEnv);
      assert.equal(served.code, 0, served.stderr);
      command = /tc start next --ack (\S+)/.exec(served.stdout);
    }
    const acked = await runTc(['start', 'next', '--ack', command[1]], paneEnv);
    assert.equal(acked.code, 0, acked.stderr);
    assert.match(acked.stdout, /step 2\/4 governance/);
    assert.equal(store.launchSequences.getByLaunchId(sequence.launchId).cursor, 1);
  });

  it('a spawned tc relays a refusal with its code instead of inventing success', async () => {
    const wrong = await runTc(['start', 'next', '--ack', 'governance:1:ffffffffffffffff'], paneEnv);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /ACK_DIGEST_MISMATCH/);
    assert.match(wrong.stderr, /Do not assume/);
  });

  it('a spawned tc renders status, and refuses bad arguments locally', async () => {
    const status = await runTc(['start', 'status'], paneEnv);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /Launch sequence \d+ .*acknowledged/);
    assert.match(status.stdout, /Preflight: ok/);
    // The disclosure three records promise, asserted where the reader meets it:
    // drop it from the payload or the renderer and this goes red.
    assert.match(status.stdout, /Pages are sized to \d+ characters, against this engine's measured \d+-character tool-output limit\./);
    // The recovery gate shipped (#1587), so there is nothing left to declare
    // pending — and the line says THAT rather than trailing off after a colon.
    assert.match(status.stdout, /Nothing is pending: /);
    assert.doesNotMatch(status.stdout, /Not in this version:/);
    assert.match(status.stdout, /READY: not attested yet\./);

    for (const args of [['start'], ['start', 'sideways'], ['start', 'next', '--ack', 'nope'], ['start', 'next', '--page', 'x']]) {
      const bad = await runTc(args, paneEnv);
      assert.equal(bad.code, 1, `${args.join(' ')} is a usage error`);
      assert.match(bad.stderr, /usage: tc start/);
    }
  });

  it('prints an ASSUMED limit as assumed, which is the case codex, aider and antigravity are in', () => {
    // Rendered directly: the assumed branch belongs to engines that declare no
    // measurement, and the printed sentence is what tells a session its pages
    // rest on a guess. Asserting only the response body would leave the pane
    // silent while the suite stayed green.
    const printed = tcVerbs.renderStartStatus({
      sequence: 'present',
      sessionId: 7,
      sequenceId: 3,
      revision: 1,
      applicability: 'applicable',
      preflight: { verdict: 'not-evaluated' },
      pageBudget: 7800,
      toolOutput: { maxChars: 8000, measured: false, reason: 'the engine declares no measured tool-output limit, so 8000 characters is assumed' },
      pending: { stages: ['recovery'], reason: 'later versions' },
      status: { cursor: 0, ready: false, recovery: 'none', unready: false },
      steps: [{ index: 0, id: 'identity', pageCount: 1, pagesServed: [], servedAt: null, ackedAt: null }]
    });
    assert.match(printed, /against an ASSUMED 8000-character tool-output limit/);
    assert.doesNotMatch(printed, /recorded no render context/,
      'a snapshot WITH a render context says nothing about one');
    assert.match(printed, /no measured tool-output limit/);
    assert.match(printed, /If a page arrives cut short, say so rather than guessing/);
    assert.ok(!printed.includes('measured 8000'), 'an assumed limit is never presented as measured');
  });

  it('prints which handoff the launch consumed, and says so when it consumed none (#1675)', () => {
    const base = {
      sequence: 'present', sessionId: 7, sequenceId: 3, revision: 1, applicability: 'applicable',
      preflight: { verdict: 'ok' }, pageBudget: 7800, toolOutput: null, pending: null,
      status: { cursor: 4, ready: true, recovery: 'none', unready: false }, steps: []
    };
    const withOne = tcVerbs.renderStartStatus({ ...base, handoff: { publicationId: 'v5pGX', digest: 'f'.repeat(64) } });
    assert.match(withOne, new RegExp(`Handoff consumed: publication v5pGX, digest ${'f'.repeat(64)}\\.`));
    const withNone = tcVerbs.renderStartStatus({ ...base, handoff: { publicationId: null, digest: null } });
    assert.match(withNone, /Handoff consumed: none/);
    assert.doesNotMatch(tcVerbs.renderStartStatus(base), /Handoff consumed/, 'an older server that sends no field prints nothing');
  });

  it('reports a project file that disagrees with the recovery mode on record, in the resolver\'s own words (#1937)', () => {
    /**
     * Render a status whose current-mode block is the variable under test.
     * @param {object} [projectRecovery] - The block, or undefined for a server that sends none
     * @returns {string} The printed page
     */
    const render = (projectRecovery) => tcVerbs.renderStartStatus({
      sequence: 'present',
      sessionId: 7,
      sequenceId: 3,
      revision: 1,
      applicability: 'applicable',
      preflight: { verdict: 'ok' },
      pageBudget: 19332,
      status: { cursor: 0, ready: false, recovery: 'none', recoveryMode: 'operator', recoveryRevision: 1, unready: false },
      ...(projectRecovery ? { projectRecovery } : {}),
      steps: [{ index: 0, id: 'identity', pageCount: 1, pagesServed: [], servedAt: null, ackedAt: null }]
    });
    const pinned = render({
      projectRecoveryMode: 'operator',
      projectRecoverySource: 'pinned',
      projectRecoveryDiscrepancy: 'the operator pinned this project to operator-cleared recovery, and project.json holds recoveryMode "advisory"; the pin decides'
    });
    assert.match(pinned, /Recovery mode discrepancy: the operator pinned this project/);
    assert.match(pinned, /now operator \(pinned\)/);
    assert.match(pinned, /this launch keeps the mode it started with/);

    const invalid = render({
      projectRecoveryMode: 'operator',
      projectRecoverySource: 'invalid',
      projectRecoveryDiscrepancy: 'the operator chose advisory recovery, and project.json holds an unrecognised recoveryMode "Advisory"; recovery stays operator-cleared until the file is corrected'
    });
    assert.match(invalid, /now operator \(invalid\)/);
    assert.doesNotMatch(invalid, /pinned/, 'a project held by an unrecognised value is not described as pinned');

    const agreeing = render({ projectRecoveryMode: 'operator', projectRecoverySource: 'pinned', projectRecoveryDiscrepancy: null });
    assert.doesNotMatch(agreeing, /discrepancy/i, 'nothing is said when the file and the record agree');
    assert.doesNotMatch(render(), /discrepancy/i, 'an older server that sends no block prints nothing');
  });

  it('tells a session in recovery what is blocking it, and who can open it', () => {
    // A session in OPERATOR recovery has just been told by `tc start next` that
    // its task step is withheld, and `status` is where it looks to find out
    // whether anything changed. Printing nothing left it reading a status that
    // mentioned no obstacle at all, which reads as "carry on".
    /**
     * Render a status whose recovery block is the variable under test.
     * @param {object} status - The status block to render
     * @returns {string} The printed page
     */
    const render = (status) => tcVerbs.renderStartStatus({
      sequence: 'present',
      sessionId: 7,
      sequenceId: 3,
      revision: 1,
      applicability: 'applicable',
      preflight: { verdict: 'handoff-behind' },
      pageBudget: 19332,
      toolOutput: { maxChars: 20000, measured: true },
      pending: { stages: [], reason: 'every stage ships' },
      renderContext: 'recorded',
      status,
      steps: [{ index: 0, id: 'identity', pageCount: 1, pagesServed: [], servedAt: null, ackedAt: null }]
    });

    const withheld = render({ cursor: 3, ready: false, recovery: 'required', recoveryMode: 'operator', recoveryRevision: 4, unready: false });
    assert.match(withheld, /Recovery required \(handoff-behind\), operator-cleared/);
    assert.match(withheld, /the task step is withheld and READY is refused/);
    assert.match(withheld, /recovery revision 4/);
    assert.match(withheld, /nothing you can run opens it/i,
      'the session is told not to keep trying, because retrying is what it would otherwise do');

    const advisory = render({ cursor: 3, ready: false, recovery: 'required', recoveryMode: 'advisory', recoveryRevision: 1, unready: false });
    assert.match(advisory, /Recovery required \(handoff-behind\), advisory/);
    assert.match(advisory, /--reconciliation/, 'advisory recovery names the flag that clears it');
    assert.doesNotMatch(advisory, /withheld/, 'the advisory task step IS served');

    const cleared = render({ cursor: 4, ready: false, recovery: 'cleared', recoveryMode: 'operator', recoveryRevision: 4, unready: false });
    assert.match(cleared, /Recovery: cleared/);
    assert.doesNotMatch(cleared, /withheld|--reconciliation/);

    const none = render({ cursor: 1, ready: false, recovery: 'none', recoveryMode: 'operator', recoveryRevision: 1, unready: false });
    assert.doesNotMatch(none, /Recovery/,
      'a launch that owes none is not told about a gate it will never meet');
  });

  it('does not tell a session to `tc start next` into a step the operator is withholding (#1937)', () => {
    const steps = ['identity', 'governance', 'state', 'task'].map((id, index) => ({
      index, id, pageCount: 1, pagesServed: [0], servedAt: 'x', ackedAt: index < 3 ? 'x' : null
    }));
    /**
     * Render a four-step status at the task step.
     * @param {object} status - The status block to render
     * @returns {string} The printed page
     */
    const render = (status) => tcVerbs.renderStartStatus({
      sequence: 'present', sessionId: 7, sequenceId: 3, revision: 1, applicability: 'applicable',
      preflight: { verdict: 'crash-recovery' }, pageBudget: 19332, toolOutput: null, pending: null,
      renderContext: 'recorded', status, steps
    });
    // `taskWithheld` is the server gate's own answer; the page reads it rather
    // than re-deciding from recovery, mode and cursor.
    const withheld = render({ cursor: 3, ready: false, recovery: 'required', recoveryMode: 'operator', recoveryRevision: 2, unready: true, taskWithheld: true });
    assert.doesNotMatch(withheld, /Run `tc start next` to continue/);
    assert.doesNotMatch(withheld, /advisory/, 'the page describes the gate; it does not advertise another mode');
    const advisory = render({ cursor: 3, ready: false, recovery: 'required', recoveryMode: 'advisory', recoveryRevision: 2, unready: true, taskWithheld: false });
    assert.match(advisory, /Run `tc start next` to continue/, 'an advisory task step is served, so it is still pointed at');
    const early = render({ cursor: 1, ready: false, recovery: 'required', recoveryMode: 'operator', recoveryRevision: 2, unready: true, taskWithheld: false });
    assert.match(early, /Run `tc start next` to continue/, 'the steps before the task step are still served in recovery');
    const older = render({ cursor: 3, ready: false, recovery: 'required', recoveryMode: 'operator', recoveryRevision: 2, unready: true });
    assert.match(older, /Run `tc start next` to continue/,
      'a server that predates the field is not second-guessed: `tc start next` itself says withheld');
  });

  it('prints the server\'s own sentence for a held launch, and its old one for a server that sends none (#1937)', () => {
    const steps = ['identity', 'governance', 'state', 'task'].map((id, index) => ({
      index, id, pageCount: 1, pagesServed: [0], servedAt: 'x', ackedAt: index < 3 ? 'x' : null
    }));
    const held = { cursor: 3, ready: false, recovery: 'required', recoveryMode: 'operator', recoveryRevision: 2, unready: true, taskWithheld: true };
    /**
     * Render a status held at the task step.
     * @param {object} extra - Further fields of the status block
     * @returns {string} The printed page
     */
    const render = (extra) => tcVerbs.renderStartStatus({
      sequence: 'present', sessionId: 7, sequenceId: 3, revision: 1, applicability: 'applicable',
      preflight: { verdict: 'crash-recovery' }, pageBudget: 19332, toolOutput: null, pending: null,
      renderContext: 'recorded', status: { ...held, ...extra }, steps
    });
    // What can be done depends on the login gate, which only the server knows.
    // A stood-down login is the case the client's own sentence got wrong: it
    // pointed at a clear the server refuses there.
    const recoveryHint = 'This project is pinned to operator-cleared recovery by the operator. It cannot be cleared right now: '
      + 'TangleClaw\'s login is stood down behind Caddy\'s. Tell the operator; the clear works again once they restore the '
      + 'login and end the fallback.';
    const told = render({ recoveryHint });
    assert.ok(told.includes(`(recovery revision 2). ${recoveryHint}`), told);
    assert.doesNotMatch(told, /Launch readiness/, 'the client adds no way through of its own');
    assert.equal(told.split('\n').filter((line) => line.startsWith('Recovery required')).length, 1, 'one recovery line, not two');
    for (const absent of [{}, { recoveryHint: '' }, { recoveryHint: null }, { recoveryHint: 7 }]) {
      const older = render(absent);
      assert.match(older, /until the operator clears it from Settings → Project Rules → Launch readiness \(recovery revision 2\)/,
        JSON.stringify(absent));
    }
    const advisory = render({ recoveryMode: 'advisory', taskWithheld: false, recoveryHint });
    assert.ok(!advisory.includes(recoveryHint), 'an advisory launch is not held, so a stray sentence is not printed');
  });

  it('prints the reconciliation a launch still owes pre-READY, and a post-READY one owed against live drift (#2146, #2191)', () => {
    /**
     * Render a status whose readiness block is the variable under test.
     * @param {object} readiness - The readiness block
     * @returns {string} The printed page
     */
    const render = (readiness) => tcVerbs.renderStartStatus({
      sequence: 'present', sessionId: 7, sequenceId: 3, revision: 1, applicability: 'applicable',
      preflight: { verdict: 'ok' }, pageBudget: 7800, toolOutput: null, pending: null,
      readiness: { unreadyAt: null, nudgeCount: 0, lastNudgedAt: null, ...readiness },
      status: { cursor: 4, ready: !!readiness.readyAt, recovery: 'none', unready: false }, steps: []
    });
    const owed = render({ readyAt: null, reconciliationRequired: 'the governing rules changed' });
    assert.match(owed, /READY: not attested yet\./);
    assert.match(owed, /Your attestation will need a reconciliation: the governing rules changed\./);
    // `status` now recomputes this field fresh against LIVE drift once READY
    // is attested (#2191, `_postReadyReconciliation`), so a non-null value
    // alongside `readyAt` is a genuine, currently-owed obligation, not a stale
    // echo of the pre-READY reason — the `#2146` worry a prior version of this
    // test encoded. Rendered with different wording from the pre-READY case:
    // the attestation on record is never rewritten by recording one.
    const attested = render({ readyAt: '2026-10-15 22:27:28', reconciliationRequired: 'the governing rules changed since this launch attested READY — x' });
    assert.match(attested, /READY attested 2026-10-15 22:27:28\./);
    assert.match(attested, /A post-READY reconciliation is owed: the governing rules changed since this launch attested READY — x\./);
    assert.match(attested, /tc start ready --reconciliation/);
    // Nothing outstanding post-READY (`_postReadyReconciliation` answered
    // null): the line is silent, same as before #2191 existed.
    const clear = render({ readyAt: '2026-10-15 22:27:28', reconciliationRequired: null });
    assert.doesNotMatch(clear, /reconciliation/i);
  });

  it('lists recorded post-READY reconciliations beside the readiness receipt (#2191)', () => {
    const printed = tcVerbs.renderStartStatus({
      sequence: 'present', sessionId: 7, sequenceId: 3, revision: 2, applicability: 'applicable',
      preflight: { verdict: 'ok' }, pageBudget: 7800, toolOutput: null, pending: null,
      readiness: { readyAt: '2026-10-15 22:27:28', unreadyAt: null, nudgeCount: 0, lastNudgedAt: null, reconciliationRequired: null },
      postReadyReconciliations: [
        { revision: 1, driftDigest: 'abc123', recordedAt: '2026-10-20 10:00:00' }
      ],
      status: { cursor: 4, ready: true, recovery: 'none', unready: false }, steps: []
    });
    assert.match(printed, /Recorded post-READY reconciliation\(s\): 1\./);
    assert.match(printed, /revision 1, drift abc123, recorded 2026-10-20 10:00:00\./);
    const none = tcVerbs.renderStartStatus({
      sequence: 'present', sessionId: 7, sequenceId: 3, revision: 1, applicability: 'applicable',
      preflight: { verdict: 'ok' }, pageBudget: 7800, toolOutput: null, pending: null,
      readiness: { readyAt: null, unreadyAt: null, nudgeCount: 0, lastNudgedAt: null, reconciliationRequired: null },
      status: { cursor: 0, ready: false, recovery: 'none', unready: false }, steps: []
    });
    assert.doesNotMatch(none, /post-READY reconciliation/i, 'an older server that sends none prints nothing');
  });

  it('prints the missing render context, because a re-render can then be thinner', () => {
    // The status payload and the printed page are two halves of one
    // disclosure; delete either and a session loses the only warning it gets
    // that a mid-session re-render may drop launch-time facts.
    const printed = tcVerbs.renderStartStatus({
      sequence: 'present',
      sessionId: 7,
      sequenceId: 3,
      revision: 1,
      applicability: 'applicable',
      preflight: { verdict: 'not-evaluated' },
      pageBudget: 7800,
      toolOutput: { maxChars: 8000, measured: false, reason: 'no measured tool-output limit' },
      renderContext: 'absent',
      pending: { stages: ['recovery'], reason: 'later versions' },
      readiness: { readyAt: null, unreadyAt: null, nudgeCount: 0, lastNudgedAt: null, reconciliationRequired: null },
      status: { cursor: 0, ready: false, recovery: 'none', unready: false },
      steps: [{ index: 0, id: 'identity', pageCount: 1, pagesServed: [], servedAt: null, ackedAt: null }]
    });
    assert.match(printed, /recorded no render context/);
    assert.match(printed, /may omit launch-time facts/);
    assert.match(printed, /Say so if a step changes shape mid-session/);
  });

  it('a pane with no launch id is told it has no sequence rather than refused', async () => {
    const { TANGLECLAW_LAUNCH_ID: _dropped, ...legacyEnv } = paneEnv;
    const status = await runTc(['start', 'status'], legacyEnv);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /No launch sequence/);

    const next = await runTc(['start', 'next'], legacyEnv);
    assert.equal(next.code, 2);
    assert.match(next.stderr, /LAUNCH_ID_REQUIRED/);
  });

  it('retries only an unbound launch, then reports LAUNCH_UNKNOWN rather than hanging', async () => {
    const waited = [];
    const attempts = [];
    const notBound = () => {
      const err = new Error('409');
      err.code = 'LAUNCH_NOT_BOUND';
      err.body = { code: 'LAUNCH_NOT_BOUND', retryAfterMs: 1000 };
      return err;
    };
    // A clock the test owns, so the retry window is exercised exactly rather
    // than waited out: each sleep advances it by what the server asked for.
    let clock = 1_000_000;
    const ctx = {
      argv: ['next'],
      env: {},
      now: () => clock,
      sleep: (ms) => { waited.push(ms); clock += ms; return Promise.resolve(); },
      postJson: () => { attempts.push('post'); return Promise.reject(notBound()); },
      getJson: () => Promise.reject(notBound())
    };
    await assert.rejects(() => tcVerbs.VERB_ROSTER.find((v) => v.id === 'start').run(ctx), (err) => {
      assert.equal(err.code, 'LAUNCH_UNKNOWN');
      assert.match(err.message, /still not recorded/);
      return true;
    });
    assert.ok(attempts.length > 1, 'it retried');
    assert.ok(waited.every((ms) => ms === 1000), "it honours the server's retry hint");
    assert.equal(waited.reduce((a, b) => a + b, 0), tcVerbs.LAUNCH_BIND_WAIT_MS,
      'it uses the whole window and never sleeps past it');
  });

  it('does not retry a refusal that will not resolve by itself', async () => {
    let calls = 0;
    const ctx = {
      argv: ['next'],
      env: {},
      sleep: () => Promise.reject(new Error('must not sleep')),
      postJson: () => {
        calls++;
        const err = new Error('409');
        err.code = 'SEQUENCE_SESSION_MISMATCH';
        err.body = { code: 'SEQUENCE_SESSION_MISMATCH' };
        return Promise.reject(err);
      }
    };
    await assert.rejects(() => tcVerbs.VERB_ROSTER.find((v) => v.id === 'start').run(ctx),
      (err) => err.code === 'SEQUENCE_SESSION_MISMATCH');
    assert.equal(calls, 1);
  });
  describe('tc start review (#1761)', () => {
    /**
     * A second project whose launch is driven all the way to READY, so the
     * shared sequence above stays unattested for the tests that need it so.
     * @param {object} [opts] - Launch variations
     * @param {boolean} [opts.reconcile] - Record a preflight that demands a
     *   reconciliation, and attest with one
     * @returns {Promise<{env: object, headers: object, launchId: string}>}
     */
    async function attestedPane(opts = {}) {
      const sessions = require('../lib/sessions');
      const engine = store.engines.get('claude');
      const dir = path.join(store.config.load().projectsDir, `review-${Math.random().toString(36).slice(2, 8)}`);
      fs.mkdirSync(dir, { recursive: true });
      const p = store.projects.create({ name: path.basename(dir), path: dir, engine: 'claude' });
      const launchId = launchSequence.mintLaunchId();
      const snapshot = launchSequence.buildSnapshot({
        launchId,
        project: p,
        engineProfile: engine,
        applicability: { applicable: true, reason: null },
        rendered: sessions.renderLaunchSteps(p, engine, { operatorHost: 'operator.example.test' }),
        rules: store.sessionRules.listActiveForProject(p.id),
        preflight: {
          verdict: 'ok', reason: 'nothing was left behind', requiresRecovery: false, requiresReconciliation: !!opts.reconcile,
          worktreeDirty: false, evaluationFailed: false, evaluationMissing: false
        }
      });
      store.sessions.start({ projectId: p.id, engineId: 'claude', launchSequence: snapshot });
      const id = { launchId, projectId: p.id };
      for (let i = 0; i < store.LAUNCH_STEP_IDS.length; i++) {
        let body = launchSequence.next(id).body;
        while (!body.ack) body = launchSequence.next({ ...id, page: body.page.index + 1 }).body;
        launchSequence.next({ ...id, ack: { step: body.step.id, revision: body.revision, digest: body.ack.digest } });
      }
      const attested = launchSequence.ready({
        ...id,
        artifact: {
          schema: 'tc.ready/1', preflightVerdict: 'ok', proposedFirstAction: 'ask the operator',
          ...(opts.reconcile ? { reconciliation: 'The preflight asked me to reconcile; I re-read the handoff it named and nothing I had planned changes.' } : {})
        }
      });
      assert.equal(attested.status, 200, JSON.stringify(attested.body));
      return {
        launchId,
        env: { ...paneEnv, TANGLECLAW_PROJECT_ID: String(p.id), TANGLECLAW_LAUNCH_ID: launchId },
        headers: {
          'x-tangleclaw-cli': 'tc', 'x-tangleclaw-verb': 'start.review',
          'x-tangleclaw-project-id': String(p.id), 'x-tangleclaw-launch-id': launchId
        }
      };
    }

    it('GET /api/tc/start/review refuses an unattested launch and a pane with no launch id', async () => {
      const early = await request(server, 'GET', '/api/tc/start/review', paneHeaders());
      assert.equal(early.status, 409);
      assert.equal(early.body.code, 'NOT_READY');

      const legacy = await request(server, 'GET', '/api/tc/start/review', { 'x-tangleclaw-project-id': String(project.id) });
      assert.equal(legacy.status, 409);
      assert.equal(legacy.body.code, 'LAUNCH_ID_REQUIRED');
    });

    it('GET /api/tc/start/review parses the step and page it is asked for', async () => {
      const pane = await attestedPane();
      const byNumber = await request(server, 'GET', '/api/tc/start/review?step=2', pane.headers);
      assert.equal(byNumber.status, 200, JSON.stringify(byNumber.body));
      assert.equal(byNumber.body.step.id, 'governance');
      const byId = await request(server, 'GET', '/api/tc/start/review?step=task&page=0', pane.headers);
      assert.equal(byId.body.step.id, 'task');
      const badPage = await request(server, 'GET', '/api/tc/start/review?step=task&page=x', pane.headers);
      assert.equal(badPage.status, 400);
      assert.equal(badPage.body.code, 'PAGE_OUT_OF_RANGE');
    });

    it('a spawned tc re-reads the attested context and leaves the sequence where it was', async () => {
      const pane = await attestedPane();
      const statusBefore = await runTc(['start', 'status'], pane.env);
      let first = await runTc(['start', 'review'], pane.env);
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stdout, /^\[read-only re-read of the launch context this session attested READY at /);
      assert.match(first.stdout, /# Session Start — review-/);
      assert.doesNotMatch(first.stdout, /--ack/);

      // Drive through every page of the identity step before expecting the
      // transition to the next STEP (governance) — a step's page count
      // depends on its rendered content length, not a constant this test
      // may assume.
      let nextLine = /^Next page: (tc start review .+)$/m.exec(first.stdout);
      assert.ok(nextLine, 'expected a "Next page" prompt');
      while (/--step identity\b/.test(nextLine[1])) {
        const args = nextLine[1].split(/\s+/).slice(1); // drop the leading "tc"
        const paged = await runTc(args, pane.env);
        assert.equal(paged.code, 0, paged.stderr);
        nextLine = /^Next page: (tc start review .+)$/m.exec(paged.stdout);
        assert.ok(nextLine, 'expected a further "Next page" prompt');
      }
      assert.match(nextLine[1], /--step governance/);

      const task = await runTc(['start', 'review', '--step', 'task'], pane.env);
      assert.equal(task.code, 0, task.stderr);
      assert.match(task.stdout, /step 4\/4 task/);

      const statusAfter = await runTc(['start', 'status'], pane.env);
      assert.equal(statusAfter.stdout, statusBefore.stdout, 'tc start status reads the same before and after');
    });

    it('a spawned tc start status owes no reconciliation once READY answered it (#2146)', async () => {
      const pane = await attestedPane({ reconcile: true });
      const status = await runTc(['start', 'status'], pane.env);
      assert.equal(status.code, 0, status.stderr);
      assert.match(status.stdout, /READY attested /);
      assert.doesNotMatch(status.stdout, /will need a reconciliation/,
        'the attestation answered the demand, so nothing is owed in the future tense');
    });

    it('a spawned tc relays NOT_READY, and refuses bad arguments locally', async () => {
      const early = await runTc(['start', 'review'], paneEnv);
      assert.equal(early.code, 2);
      assert.match(early.stderr, /NOT_READY/);
      for (const args of [['start', 'review', '--step'], ['start', 'review', '--step', 'Bad Id'],
        ['start', 'review', '--page', '-1'], ['start', 'review', '--ack', 'x']]) {
        const bad = await runTc(args, paneEnv);
        assert.equal(bad.code, 1, `${args.join(' ')} is a usage error`);
        assert.match(bad.stderr, /usage: tc start/);
      }
    });

    it('builds the query from its flags and labels its receipt by subverb', async () => {
      let asked;
      const out = await tcVerbs.VERB_ROSTER.find((v) => v.id === 'start').run({
        argv: ['review', '--step', '3', '--page', '1'],
        env: {},
        getJson: (url) => {
          asked = asked || url;
          return Promise.resolve({
            step: { index: 2, id: 'state', of: 4 }, page: { index: 1, of: 2, continued: false }, revision: 1,
            content: 'state page two', review: { readyAt: '2026-09-24 21:58:21' }, nextRef: null
          });
        }
      });
      assert.equal(asked, '/api/tc/start/review?step=3&page=1');
      assert.equal(out.code, 0);
      assert.match(out.stdout, /End of the attested launch context\. Nothing was acknowledged or changed\./);
      assert.equal(tcVerbs.receiptVerbLabel('start', ['review']), 'start.review');
    });
  });

  describe('tc start ready (car 21.4)', () => {
    /**
     * Drive the `start` verb in-process with a stub transport.
     * @param {string[]} argv - Arguments after `tc start`
     * @param {(path: string, body: object) => object} post - The POST stub
     * @returns {Promise<object>} The verb result
     */
    function runReady(argv, post) {
      return tcVerbs.VERB_ROSTER.find((v) => v.id === 'start').run({
        argv,
        env: {},
        postJson: (path, body) => Promise.resolve(post(path, body))
      });
    }

    it('refuses locally when the verdict is missing, and says why it is the agent\'s to supply', async () => {
      const out = await runReady(['ready', '--first-action', 'ask the operator'], () => {
        throw new Error('must not reach the server');
      });
      assert.equal(out.code, 1);
      assert.match(out.stderr, /--verdict is required/);
      assert.match(out.stderr, /shows you read it/);
      assert.match(out.stderr, /usage: tc start/);
    });

    it('refuses locally when the proposed first action is missing', async () => {
      const out = await runReady(['ready', '--verdict', 'not-evaluated'], () => {
        throw new Error('must not reach the server');
      });
      assert.equal(out.code, 1);
      assert.match(out.stderr, /--first-action is required/);
    });

    it('sends a tc.ready\/1 artifact and prints that it authorizes nothing', async () => {
      let sent;
      const out = await runReady(
        ['ready', '--verdict', 'not-evaluated', '--first-action', 'confirm the chunk', '--reconciliation', 'the rules changed under me and I re-read the governance step'],
        (path, body) => {
          assert.equal(path, '/api/tc/start/ready');
          sent = body;
          return { schema: 'tc.ready/1', accepted: true, duplicate: false, readyAt: '2026-09-17 20:00:00' };
        }
      );
      assert.equal(out.code, 0);
      assert.deepEqual(sent, {
        schema: 'tc.ready/1',
        preflightVerdict: 'not-evaluated',
        proposedFirstAction: 'confirm the chunk',
        reconciliation: 'the rules changed under me and I re-read the governance step'
      });
      assert.match(out.stdout, /attested READY at 2026-09-17 20:00:00/);
      assert.match(out.stdout, /authorizes nothing/);
    });

    it('says a duplicate left the record alone', async () => {
      const out = await runReady(['ready', '--verdict', 'ok', '--first-action', 'carry on'],
        () => ({ schema: 'tc.ready/1', accepted: true, duplicate: true, readyAt: '2026-09-17 19:00:00' }));
      assert.match(out.stdout, /already attested READY at 2026-09-17 19:00:00/);
      assert.match(out.stdout, /unchanged/);
    });

    it('reports an appended post-READY reconciliation as recorded, not as a fresh READY attestation (#2191)', async () => {
      const out = await runReady(
        ['ready', '--verdict', 'ok', '--first-action', 'carry on', '--reconciliation', 'a shared document changed after I attested and I read it'],
        () => ({
          schema: 'tc.ready/1', accepted: true, reconciled: true, readyAt: '2026-09-17 19:00:00',
          reconciliation: { recordedAt: '2026-10-20 10:00:00', driftDigest: 'abc123' }
        })
      );
      assert.equal(out.code, 0);
      assert.match(out.stdout, /A post-READY reconciliation was recorded \(drift abc123, 2026-10-20 10:00:00\)/);
      assert.match(out.stdout, /original attestation at 2026-09-17 19:00:00 stands unchanged/);
      assert.doesNotMatch(out.stdout, /^Launch sequence attested READY/,
        'this is not reported as a fresh attestation — the original one is untouched');
    });

    it('rejects an unknown argument rather than guessing what was meant', async () => {
      const out = await runReady(['ready', '--verdict', 'ok', '--first-action', 'x', '--force'], () => ({}));
      assert.equal(out.code, 1);
      assert.match(out.stderr, /unknown argument '--force'/);
    });
  });
});
