'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const server = require('../server');
const applier = require('../lib/update-applier');
const updateRunner = require('../lib/update-runner');
const store = require('../lib/store');
const decisionRouting = require('../lib/decision-routing');
const { bindProject } = require('./_shared-docs-callers');

// The route asks the control gate before applying (#1861), and a gate that
// cannot read control state fails closed. A running server always has its
// store; so does this harness, a scratch one with no lane held.
let storeDir;
before(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-update-apply-'));
  store._setBasePath(storeDir);
  store.init();
});
after(() => {
  store.close();
  fs.rmSync(storeDir, { recursive: true, force: true });
});

/**
 * Invoke the matched route handler with a mock res that captures the status +
 * parsed JSON body, driving the real applier through its `_internal` seam.
 * @returns {Promise<{ status: number, body: object }>}
 */
async function callRoute(body = null) {
  const matched = server.matchRoute('POST', '/api/update/apply');
  assert.ok(matched, 'POST /api/update/apply should be registered');
  const cap = {};
  const res = {
    writeHead: (status) => { cap.status = status; },
    end: (out) => { cap.body = out ? JSON.parse(out) : null; }
  };
  await matched.handler({}, res, matched.params, body);
  return cap;
}

describe('POST /api/update/apply (UB #228/#229)', () => {
  let origGit, origCheck, origRun;

  beforeEach(() => {
    origGit = applier._internal.git;
    origCheck = applier._internal.checkForUpdate;
    // The update runs in a process of its own, which these stubs do not reach
    // (`test/update-runner.test.js` has that half). Here it runs in this one.
    origRun = updateRunner._internal.run;
    updateRunner._internal.run = async (opts, over) => { over(); return applier.applyUpdate(opts); };
  });
  afterEach(() => {
    applier._internal.git = origGit;
    applier._internal.checkForUpdate = origCheck;
    updateRunner._internal.run = origRun;
  });

  it('returns 200 with the shas on a successful apply', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    let revParseCount = 0;
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') { revParseCount++; return revParseCount === 1 ? 'old\n' : 'new\n'; }
      if (key === 'status --porcelain') return '';
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (key === 'fetch --tags origin') return '';
      if (key === 'ls-remote --tags origin') return 'sha\trefs/tags/v9.9.9\n';
      if (key === 'checkout --no-overwrite-ignore v9.9.9') return '';
      if (key === 'diff --name-status -z --no-renames HEAD v9.9.9') return ''; // #1730: preflight
      if (key === 'diff --name-only old new') return ''; // #711: provisioning diff
      throw new Error(`unexpected git: ${key}`);
    };
    const { status, body } = await callRoute();
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.toRef, 'v9.9.9');
    assert.equal(body.fromSha, 'old');
    assert.equal(body.toSha, 'new');
  });

  it('closes the open request to deploy the version it installed, and only when the update succeeded (#4034)', async () => {
    const [from, to] = ['a'.repeat(40), 'b'.repeat(40)];
    const dir = path.join(storeDir, 'asking-lane');
    fs.mkdirSync(dir);
    const project = store.projects.create({ name: 'asking-lane', path: dir, engine: 'claude' });
    const binding = bindProject(project);
    const { request } = decisionRouting.createDecisionRequest({
      idemKey: 'deploy-9.9.9', projectId: project.id, sessionId: binding.sessionId,
      launchId: binding.launchId, headSha: to, prompt: 'Deploy v9.9.9?', choices: ['yes', 'no'],
      requiredAuthority: 'human', gate: 'deploy', ttlMs: 60 * 60 * 1000
    });
    /** Let the pass the route left running finish. @returns {Promise<object>} The request after it. */
    const settled = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return decisionRouting.getDecisionRequest(request.decisionId);
    };

    let head = from;
    let fetchFails = true;
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return `${head}\n`;
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (key === 'fetch --tags origin' && fetchFails) throw new Error('network down');
      if (key === 'ls-remote --tags origin') return 'sha\trefs/tags/v9.9.9\n';
      if (key === 'checkout --no-overwrite-ignore v9.9.9') head = to;
      return '';
    };
    assert.equal((await callRoute()).status, 500);
    assert.equal((await settled()).state, 'waiting_decision');

    fetchFails = false;
    assert.equal((await callRoute()).status, 200);
    const closed = await settled();
    assert.deepEqual([closed.state, closed.answer], ['superseded', null]);
    assert.match(closed.auditRationale, /^TangleClaw v9\.9\.9 \(bbbbbbbbb\) was installed\./);
  });

  it('the route discard gate is a strict boolean — a truthy string changes nothing (#711)', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    const calls = [];
    applier._internal.git = (args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'rev-parse HEAD') return 'old\n';
      if (key === 'status --porcelain') return ' M .claude/settings.json\n';
      // A committed settings file carrying a hook TangleClaw retires; the
      // working copy below is that file after the retirement write.
      if (key === 'show HEAD:.claude/settings.json') {
        return JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'bash data/hooks/sessionstart-prime-claude.sh' }] }] } });
      }
      throw new Error(`unexpected git: ${key}`);
    };
    const origRead = applier._internal.readFile;
    applier._internal.readFile = () => JSON.stringify({});
    let status, body;
    try {
      ({ status, body } = await callRoute({ discardDirty: 'yes' }));
    } finally {
      applier._internal.readFile = origRead;
    }
    assert.equal(status, 409, 'a truthy string must refuse like no flag at all');
    assert.equal(body.code, 'dirty-tree');
    assert.deepEqual(body.dirty, { discardable: ['.claude/settings.json'], realWork: [], carried: [] },
      'the refusal payload must reach the wire');
    assert.equal(calls.some((c) => c.startsWith('checkout --')), false, 'and nothing is discarded');
  });

  it('returns 409 with a stable code on a refused guard (dirty tree)', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return 'old\n';
      if (key === 'status --porcelain') return ' M lib/x.js\n';
      throw new Error(`unexpected git: ${key}`);
    };
    const { status, body } = await callRoute();
    assert.equal(status, 409);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'dirty-tree');
  });

  it('returns 500 on an unexpected git failure mid-flow', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return 'old\n';
      if (key === 'status --porcelain') return '';
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (key === 'fetch --tags origin') throw new Error('network down');
      throw new Error(`unexpected git: ${key}`);
    };
    const { status, body } = await callRoute();
    assert.equal(status, 500);
    assert.equal(body.code, 'git-error');
    assert.equal(body.fromSha, 'old');
  });

  describe('the #1730 codes reach the wire with their status and body', () => {
    let origApply;
    beforeEach(() => { origApply = applier.applyUpdate; });
    afterEach(() => { applier.applyUpdate = origApply; });

    it('reconcile-required is a 409, with every reconcile entry intact', async () => {
      const result = {
        ok: false, code: 'reconcile-required', error: 'the update needs these files reconciled first — nothing was changed',
        fromSha: 'old', toRef: null, toSha: null,
        reconcile: [{ path: 'data/global-rules.md', reason: 'merge-conflict', action: 'Open Global Rules…' }]
      };
      applier.applyUpdate = () => result;
      const { status, body } = await callRoute();
      assert.equal(status, 409, 'a refusal that changed nothing is a 409');
      assert.deepEqual(body, result);
    });

    it('recovery-failed is a 500, never a 409, with recovery intact', async () => {
      // THE MUTATION THIS CATCHES: dropping recovery-failed from the 500 set.
      // A 409 tells every consumer that nothing moved, which is exactly what
      // this code exists to say it cannot promise.
      const result = {
        ok: false, code: 'recovery-failed', error: 'the update failed at "write-merged" — manual recovery is required',
        fromSha: 'old', toRef: null, toSha: null,
        recovery: {
          fromSha: 'old', fromRef: 'main', backup: ['/b/global-rules.old-v9.md'], failedStep: 'write-merged',
          observed: { headSha: 'old', ref: 'main', fileMatchesOriginal: false, flagsMatchOriginal: null }
        }
      };
      applier.applyUpdate = () => result;
      const { status, body } = await callRoute();
      assert.equal(status, 500);
      assert.deepEqual(body, result);
    });
  });
});
