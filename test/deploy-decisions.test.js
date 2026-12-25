'use strict';

// #4034: a deploy decision closes once this install runs the commit it asks
// about, because the Operator can update from the dashboard without answering
// it. The cases use a real repository, the real store and the real decision
// module. A "start" here is the server's own reading of the commit its checkout
// is on, followed by the pass a start makes. The last case is a real server
// started on a database that already holds an open request.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const serverInfo = require('../lib/server-info');
const decisionRouting = require('../lib/decision-routing');
const deployDecisions = require('../lib/deploy-decisions');
const { VERB_ROSTER } = require('../lib/tc-verbs');
const { initRepo } = require('./_temp-repo');
const { withScratchServer } = require('../scripts/with-scratch-server');

const MINUTE = 60 * 1000;
const START = Date.parse('2026-11-03T08:00:00.000Z');

const real = {
  decisionNow: decisionRouting._internal.now,
  now: deployDecisions._internal.now,
  execFile: deployDecisions._internal.execFile,
  repoRoot: serverInfo._internal.repoRoot
};

/** Three released versions in a row, and a commit on a branch that was never merged, which has no version file. */
const commits = {};
let repo;
let storeDir;
let projects;

/**
 * Run git in the test repository.
 * @param {...string} args
 * @returns {string} Its output, trimmed
 */
function git(...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

/**
 * Commit a version file, as a release does.
 * @param {string} version
 * @returns {string} The commit id
 */
function commitVersion(version) {
  fs.writeFileSync(path.join(repo, 'version.json'), JSON.stringify({ version }));
  git('add', 'version.json');
  git('commit', '-q', '-m', `v${version}`);
  return git('rev-parse', 'HEAD');
}

/**
 * Set every clock the module and the decisions read.
 * @param {number} minutes - After {@link START}
 * @returns {void}
 */
function clockAt(minutes) {
  const iso = new Date(START + minutes * MINUTE).toISOString();
  decisionRouting._internal.now = () => iso;
  deployDecisions._internal.now = () => iso;
}

/**
 * Start a session that can raise decisions for a project.
 * @param {number} id - The project
 * @param {string} launchId
 * @returns {{id: number, sessionId: number, launchId: string}}
 */
function startSession(id, launchId) {
  const session = store.sessions.start({
    projectId: id,
    engineId: 'claude',
    launchSequence: {
      launchId, pageBudget: 0, applicability: 'not-applicable',
      notApplicableReason: 'test fixture: no launch steps', preflight: {}, sourceManifest: {}
    }
  });
  return { id, sessionId: session.id, launchId };
}

/**
 * Create a project with a live session.
 * @param {string} name
 * @param {string} [root] - Where its directory goes
 * @returns {{id: number, sessionId: number, launchId: string}}
 */
function liveProject(name, root = storeDir) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  return startSession(store.projects.create({ name, path: dir, engine: 'claude' }).id, `launch-${name}`);
}

let asked = 0;

/**
 * Raise a decision from a project's live session.
 * @param {string|undefined} headSha
 * @param {{gate?: string, project?: object, requiredAuthority?: string, ttlMs?: number}} [over]
 * @returns {object} The open request
 */
function ask(headSha, over = {}) {
  const project = over.project || projects[0];
  const created = decisionRouting.createDecisionRequest({
    idemKey: `ask-${++asked}`, projectId: project.id, sessionId: project.sessionId, launchId: project.launchId,
    headSha, prompt: 'Deploy v2.0.0 to the live install?', choices: ['yes', 'no'],
    requiredAuthority: over.requiredAuthority || 'human', gate: over.gate || 'deploy', ttlMs: over.ttlMs || 24 * 60 * MINUTE
  });
  assert.equal(created.ok, true, created.message);
  return created.request;
}

/** @param {object} request @returns {object} The request as it stands. */
const current = (request) => decisionRouting.getDecisionRequest(request.decisionId);
/** @param {object} request @returns {Array<string|null>} Everything recorded about its answer. */
const answerOf = (request) => {
  const { answer, answeredAt, answeredBySurface, answeredByActor } = current(request);
  return [answer, answeredAt, answeredBySurface, answeredByActor];
};
/** @param {...object} requests @returns {string[]} The states they are in. */
const states = (...requests) => requests.map((request) => current(request).state);
/** @param {...object} requests @returns {string[]} Sorted, since requests raised at one instant have no order. */
const ids = (...requests) => requests.map((request) => request.decisionId).sort();

/**
 * Update from the dashboard, as the route reports it to the module.
 * @param {string} fromSha
 * @param {string} toSha
 * @param {string} toRef
 * @returns {Promise<string[]>} The decisions closed, sorted
 */
const update = async (fromSha, toSha, toRef) => (await deployDecisions.afterUpdate({ ok: true, fromSha, toSha, toRef })).sort();

/**
 * Start the server with its checkout on a commit.
 * @param {string} commit
 * @param {number} minutes - After {@link START}
 * @returns {Promise<string[]>} The decisions closed, sorted
 */
async function start(commit, minutes) {
  clockAt(minutes);
  git('checkout', '-q', commit);
  serverInfo.__unsafeResetForTest();
  serverInfo.captureStartup();
  return (await deployDecisions.atServerStart()).sort();
}

/** @returns {object[]} What starts recorded, oldest first. */
const installs = () => store.activity.query({ eventType: deployDecisions.INSTALLED_EVENT })
  .sort((a, b) => a.id - b.id).map((row) => row.detail);

/** A git that never answers, as when the machine is out of processes. */
const brokenGit = (file, args, options, cb) => { cb(Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN' })); };

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-deploy-decisions-repo-'));
  initRepo(repo, ['-b', 'main']);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  commits.v1 = commitVersion('1.0.0');
  commits.v2 = commitVersion('2.0.0');
  commits.v3 = commitVersion('3.0.0');
  git('branch', 'release', commits.v2);
  git('checkout', '-q', '-b', 'unmerged', commits.v1);
  git('rm', '-q', 'version.json');
  git('commit', '-q', '-m', 'no version file');
  commits.unmerged = git('rev-parse', 'HEAD');
});

after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-deploy-decisions-'));
  store._setBasePath(storeDir);
  store.init();
  projects = [liveProject('lane'), liveProject('coordinator')];
  deployDecisions._internal.execFile = execFile;
  serverInfo._internal.repoRoot = repo;
  clockAt(0);
});

afterEach(() => {
  decisionRouting._internal.now = real.decisionNow;
  deployDecisions._internal.now = real.now;
  deployDecisions._internal.execFile = real.execFile;
  serverInfo._internal.repoRoot = real.repoRoot;
  serverInfo.__unsafeResetForTest();
  store.close();
  fs.rmSync(storeDir, { recursive: true, force: true });
});

describe('an update from the dashboard', () => {
  it('closes the request for the commit it installed, and records why and no answer', async () => {
    const request = ask(commits.v2);
    assert.deepEqual(await update(commits.v1, commits.v2, 'v2.0.0'), ids(request));

    assert.deepEqual(states(request), ['superseded']);
    assert.deepEqual(answerOf(request), [null, null, null, null]);
    assert.equal(current(request).auditRationale,
      `TangleClaw v2.0.0 (${commits.v2.slice(0, 9)}) was installed. That is the commit this request asks about.`);
  });

  it('closes a request for an older version it brought in, and names both commits', async () => {
    const request = ask(commits.v2);
    assert.deepEqual(await update(commits.v1, commits.v3, 'v3.0.0'), ids(request));
    assert.equal(current(request).auditRationale,
      `TangleClaw v3.0.0 (${commits.v3.slice(0, 9)}) was installed. It includes the commit this request asks about (${commits.v2.slice(0, 9)}).`);
  });

  it('closes them for every project and authority, however the commit and the gate were typed', async () => {
    const requests = [
      ask(commits.v2.slice(0, 7)),
      ask(commits.v2.toUpperCase(), { project: projects[1], requiredAuthority: 'architect' }),
      ask(commits.v2, { gate: ' Deploy ', requiredAuthority: 'autonomous-within-lease' })
    ];
    assert.deepEqual(await update(commits.v1, commits.v2, 'v2.0.0'), ids(...requests));
  });

  for (const [what, headSha, gate] of [
    ['names no commit', () => undefined],
    ['names a version not installed yet', () => commits.v3],
    ['names a commit that was never merged', () => commits.unmerged],
    ['names a commit of another repository', () => 'c0ffee'.repeat(7).slice(0, 40)],
    ['names a branch, even one that is on the installed commit', () => 'release'],
    ['is about something other than a deploy', () => commits.v2, 'merge']
  ]) {
    it(`leaves a request open when it ${what}`, async () => {
      const request = ask(headSha(), { gate });
      assert.deepEqual(await update(commits.v1, commits.v2, 'v2.0.0'), []);
      assert.deepEqual(states(request), ['waiting_decision']);
    });
  }

  it('keeps an answer given while git was being asked', async () => {
    const request = ask(commits.v2);
    deployDecisions._internal.execFile = (...args) => {
      decisionRouting.answerDecisionRequest(request.decisionId, {
        answer: 'no', answeredBySurface: 'operator', answeredByActor: 'operator', expectedPromptDigest: request.promptDigest
      });
      return execFile(...args);
    };
    assert.deepEqual(await update(commits.v1, commits.v3, 'v3.0.0'), []);
    assert.deepEqual([current(request).state, current(request).answer], ['answered', 'no']);
  });
});

describe('a server start', () => {
  it('closes what a pull or an update by hand settled, older versions included', async () => {
    await start(commits.v1, 0);
    clockAt(1);
    const older = ask(commits.v2);
    const exact = ask(commits.v3);
    assert.deepEqual(await start(commits.v3, 2), ids(older, exact));
    assert.match(current(exact).auditRationale, /^TangleClaw v3\.0\.0 \(/);
  });

  it('keeps a request to go back to an older version open until that version is installed', async () => {
    await start(commits.v2, 0);
    clockAt(1);
    const back = ask(commits.v1);
    assert.deepEqual(await start(commits.v2, 2), [], 'a plain restart answers nothing');
    assert.deepEqual(await update(commits.v2, commits.v3, 'v3.0.0'), [], 'and neither does moving forward');
    assert.deepEqual(await start(commits.v3, 3), []);
    assert.deepEqual(await start(commits.v1, 4), ids(back));
  });

  it('closes only the exact commit while nothing says what was installed when a request was raised', async () => {
    const older = ask(commits.v2);
    const exact = ask(commits.v3.slice(0, 9));
    assert.deepEqual(await start(commits.v3, 1), ids(exact));
    assert.deepEqual(await start(commits.v3, 2), [], 'a later start knows no more');
    assert.deepEqual(states(older), ['waiting_decision']);
  });

  it('records each change of the installed commit once', async () => {
    await start(commits.v1, 0);
    await start(commits.v1, 1);
    await start(commits.v2, 2);
    await start(commits.v1, 3);
    assert.deepEqual(installs().map((record) => [record.commit, record.version]), [
      [commits.v1, 'v1.0.0'], [commits.v2, 'v2.0.0'], [commits.v1, 'v1.0.0']
    ]);
  });

  it('leaves a request open when git gives no answer, checks the others, and closes it at the next start', async () => {
    await start(commits.v1, 0);
    clockAt(1);
    const needsGit = ask(commits.v2);
    clockAt(1.5);
    const exact = ask(commits.v3);
    deployDecisions._internal.execFile = brokenGit;
    assert.deepEqual(await start(commits.v3, 2), ids(exact), 'an exact match needs no git');
    assert.deepEqual(states(needsGit), ['waiting_decision']);

    deployDecisions._internal.execFile = execFile;
    assert.deepEqual(await start(commits.v3, 3), ids(needsGit));
  });

  it('names the commit alone when the running version cannot be read', async () => {
    const request = ask(commits.unmerged);
    assert.deepEqual(await start(commits.unmerged, 1), ids(request));
    assert.equal(current(request).auditRationale,
      `TangleClaw (${commits.unmerged.slice(0, 9)}) was installed. That is the commit this request asks about.`);
  });

  it('closes and records nothing when the running commit is not known', async () => {
    const request = ask(commits.v2);
    serverInfo.__unsafeResetForTest();
    serverInfo._internal.repoRoot = storeDir;
    serverInfo.captureStartup();
    assert.deepEqual(await deployDecisions.atServerStart(), []);
    assert.deepEqual([states(request), installs()], [['waiting_decision'], []]);
  });
});

describe('a pass that cannot run at all', () => {
  it('is reported to nobody as a failure, so the update and the start go on', async () => {
    git('checkout', '-q', commits.v2);
    serverInfo.captureStartup();
    store.close();
    assert.deepEqual(await deployDecisions.afterUpdate({ fromSha: commits.v1, toSha: commits.v2, toRef: 'v2.0.0' }), []);
    assert.deepEqual(await deployDecisions.atServerStart(), []);
    store.init();
  });
});

describe('an answer given after a request was closed', () => {
  /**
   * Close a request, then answer it.
   * @param {object} answer - Who answers
   * @returns {{request: object, late: object}} The request and the reply to the answer
   */
  function answerLate(answer) {
    const request = ask(commits.v2);
    decisionRouting.supersedeDecisionRequest(request.decisionId, { reason: 'the release was installed' });
    const late = decisionRouting.answerDecisionRequest(request.decisionId, {
      answer: 'yes', expectedPromptDigest: request.promptDigest, ...answer
    });
    return { request, late };
  }

  it('is refused with the reason it was closed, and is not recorded', () => {
    const { request, late } = answerLate({ answeredBySurface: 'operator', answeredByActor: 'operator' });
    assert.deepEqual([late.ok, late.code], [false, 'DECISION_REQUEST_CLOSED']);
    assert.equal(late.message, 'This decision request was closed without an answer: the release was installed');
    assert.match(late.recovery, /the session that asked can raise a new decision request/);
    assert.equal(store.sessions.getActive(projects[0].id).id, projects[0].sessionId, 'the session that asked is still live');
    assert.doesNotMatch(`${late.message} ${late.recovery}`, /no longer current/, 'so the refusal does not say it is gone');

    assert.deepEqual([states(request), answerOf(request)], [['superseded'], [null, null, null, null]]);
    assert.equal(current(request).auditRationale, 'the release was installed');
  });

  it('is refused the same way when it comes through a release lease', () => {
    const { late } = answerLate({
      answeredBySurface: 'delegated_release_lease',
      delegation: { leaseId: 'lease_x', callerProjectId: projects[1].id, callerProjectName: 'coordinator', proof: {} }
    });
    assert.deepEqual([late.ok, late.code], [false, 'DECISION_REQUEST_CLOSED']);
    assert.match(late.message, /closed without an answer: the release was installed$/);
  });
});

describe('the open requests on a gate', () => {
  /** @returns {string[]} The ids listed for the deploy gate, in the order of the list. */
  const openIds = () => decisionRouting.listOpenDecisionRequestsForGate('deploy').map((request) => request.decisionId);

  it('are those of every project, oldest first', () => {
    const first = ask(commits.v2);
    clockAt(1);
    const second = ask(commits.v2, { project: projects[1], requiredAuthority: 'architect' });
    assert.deepEqual(openIds(), [first.decisionId, second.decisionId]);
  });

  it('are matched as the asking session typed the gate, but on the whole name', () => {
    const typed = ask(commits.v2, { gate: ' Deploy ' });
    ask(commits.v2, { gate: 'deploy-docs' });
    assert.deepEqual(openIds(), [typed.decisionId]);
  });

  it('leave out one that is answered, closed or past its deadline, and one whose session was replaced', () => {
    const answered = ask(commits.v2);
    decisionRouting.answerDecisionRequest(answered.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator', expectedPromptDigest: answered.promptDigest
    });
    decisionRouting.supersedeDecisionRequest(ask(commits.v2).decisionId, { reason: 'done' });
    ask(commits.v2, { ttlMs: MINUTE });
    const open = ask(commits.v2);
    clockAt(2);
    assert.deepEqual(openIds(), [open.decisionId]);

    startSession(projects[0].id, 'launch-that-replaces-it');
    assert.deepEqual(openIds(), []);
  });
});

describe('what the session that asked reads', () => {
  /**
   * What `tc decision show` prints for a request.
   * @param {object} request
   * @returns {Promise<string>}
   */
  async function show(request) {
    const verb = VERB_ROSTER.find((v) => v.id === 'decision');
    const result = await verb.run({ argv: ['show', request.decisionId], getJson: async () => ({ request: current(request) }) });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  }

  it('is the reason the request closed, and nothing that looks like an answer', async () => {
    const request = ask(commits.v2);
    assert.doesNotMatch(await show(request), /closed without/);
    await update(commits.v1, commits.v2, 'v2.0.0');
    const text = await show(request);
    assert.match(text, /: superseded\n/);
    assert.match(text, /\n {2}closed without an answer: TangleClaw v2\.0\.0 \([0-9a-f]{9}\) was installed\. That is the commit this request asks about\.\n$/);
    assert.doesNotMatch(text, /answer: (yes|no)|rationale:/);
  });
});

describe('the real server', () => {
  it('closes an open deploy request for the commit it starts on', async () => {
    const checkout = path.join(__dirname, '..');
    const head = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    /**
     * Point this process's store at another base directory.
     * @param {string} dir
     * @returns {void}
     */
    const openStoreIn = (dir) => { store.close(); store._setBasePath(dir); store.init(); };
    let request;
    const seed = ({ homeDir, projectsDir }) => {
      openStoreIn(homeDir);
      decisionRouting._internal.now = real.decisionNow;
      request = ask(head, { project: liveProject('asking-lane', projectsDir) });
      openStoreIn(storeDir);
    };
    await withScratchServer(async ({ homeDir }) => {
      const db = new DatabaseSync(path.join(homeDir, 'tangleclaw.db'), { readOnly: true });
      try {
        const read = () => db.prepare('SELECT state, answer, audit_rationale FROM decision_requests WHERE decision_id = ?').get(request.decisionId);
        for (let i = 0; i < 100 && read().state === 'waiting_decision'; i++) await new Promise((resolve) => setTimeout(resolve, 50));
        const row = read();
        assert.equal(row.state, 'superseded');
        assert.equal(row.answer, null);
        assert.match(row.audit_rationale, new RegExp(`\\(${head.slice(0, 9)}\\) was installed\\. That is the commit this request asks about\\.$`));
      } finally {
        db.close();
      }
    }, { seed });
  });
});
