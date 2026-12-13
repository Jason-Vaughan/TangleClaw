'use strict';

/*
 * HTTP route tests for the session-rules REST API (#347/D1a):
 * GET/POST/PUT/DELETE /api/session-rules. Rules are always project-scoped
 * (the hidden global tier was retired with the Phase A settings cleanup).
 * Mirrors the harness in test/api-actions.test.js (real server on an
 * ephemeral port).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const store = require('../lib/store');
const { createServer } = require('../server');
const { setLevel, setConsoleStream } = require('../lib/logger');
const channel = require('../lib/session-rules-channel');
const rulesRefresh = require('../lib/session-rules-refresh');
const { bindProject, sendAs, operatorOf } = require('./_shared-docs-callers');

// The operator routes that grant authority need a signed-in operator (#2378).
// A suite that calls one turns the login on; this answers the operator's
// signed-in session there, and the dashboard's own shape wherever the login
// is still off, so every other request is sent exactly as before.
const operators = new WeakMap();

/**
 * The headers the operator's browser sends to this server, in whatever state
 * its login is in (see `operatorOf`).
 * @param {import('node:http').Server} server - The listening test server
 * @returns {Promise<Record<string, string>>}
 */
function operatorFor(server) {
  if (!operators.has(server)) operators.set(server, operatorOf(server));
  return operators.get(server)();
}

setLevel('error');

describe('api/session-rules (#347/D1a)', () => {
  let server;
  let port;
  let tmpDir;
  let projectId;

  async function request(method, urlPath, body) {
    const operatorWrite = await operatorFor(server);
    return new Promise((resolve, reject) => {
      const options = {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        // These cases model the dashboard, so they are the operator's requests
        // (#2013 refuses an unnamed caller); caller classes are covered in
        // test/api-session-rules-authz.test.js.
        headers: { 'Content-Type': 'application/json', ...operatorWrite }
      };
      const bodyStr = body ? JSON.stringify(body) : null;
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

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-session-rules-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    const projPath = path.join(tmpDir, 'rules-proj');
    fs.mkdirSync(projPath, { recursive: true });
    projectId = store.projects.create({ name: 'rules-proj', path: projPath, engine: 'claude' }).id;
    // This suite calls operator routes that grant authority over sessions,
    // which need the operator signed in (#2378): the login is on, and
    // `operatorFor` sends the operator's session.
    store.config.save({ ...store.config.load(), authEnabled: true, basicAuthUser: null, basicAuthHash: null });
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve();
    }));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('full lifecycle: create → list → update → delete', async () => {
    // Create
    const created = await request('POST', '/api/session-rules', { content: 'Prefer small commits', projectId });
    assert.equal(created.status, 201);
    assert.equal(created.data.content, 'Prefer small commits');
    assert.equal(created.data.projectId, projectId);
    assert.equal(created.data.createdBy, 'operator');
    const id = created.data.id;

    // List (project scope)
    const listed = await request('GET', `/api/session-rules?projectId=${projectId}`);
    assert.equal(listed.status, 200);
    assert.ok(listed.data.rules.some((r) => r.id === id));

    // Update (disable)
    const updated = await request('PUT', `/api/session-rules/${id}`, { enabled: false });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.enabled, false);

    // Delete
    const deleted = await request('DELETE', `/api/session-rules/${id}`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.ok, true);

    const afterDelete = await request('GET', `/api/session-rules?projectId=${projectId}`);
    assert.ok(!afterDelete.data.rules.some((r) => r.id === id));
  });

  it('rejects a projectId-less create with 400 (global tier retired)', async () => {
    const res = await request('POST', '/api/session-rules', { content: 'global?' });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'BAD_REQUEST');
    assert.match(res.data.error, /projectId is required/);
  });

  describe('#2325 — sessionRulesApi.update(verifiedOperator) applies in one step (store API)', () => {
    it('an active, non-master rule governs its new text immediately — no replacementProposed', () => {
      const rule = store.sessionRules.create({ content: 'original wording', projectId });
      const result = store.sessionRules.update(rule.id, { content: 'operator wording', verifiedOperator: true });
      assert.equal(result.replacementProposed, undefined);
      assert.equal(result.content, 'operator wording');
      assert.equal(result.status, 'active');
      assert.equal(store.sessionRules.get(rule.id).content, 'operator wording', 'the rule itself carries the new text, not a separate proposal row');
      const versions = store.sessionRules.listVersions(rule.id);
      assert.ok(versions.some((v) => v.content === 'original wording'), 'the pre-edit text is kept as an earlier version');
      assert.ok(versions.some((v) => v.content === 'operator wording'));
    });

    it('changedBy: \'operator\' ALONE (no verifiedOperator) still files a replacement proposal — the two are not the same signal', () => {
      const rule = store.sessionRules.create({ content: 'original wording', projectId });
      const result = store.sessionRules.update(rule.id, { content: 'claimed-operator wording', changedBy: 'operator' });
      assert.ok(result.replacementProposed, 'changedBy alone must not be read as verifiedOperator');
      assert.equal(store.sessionRules.get(rule.id).content, 'original wording');
    });

    it('a pending replacement proposal still refuses the verified-operator edit with REPLACEMENT_PENDING', () => {
      const rule = store.sessionRules.create({ content: 'original wording', projectId });
      const proposal = store.sessionRules.create({
        content: 'an ai amendment, not yet decided', projectId, createdBy: 'ai', replacesRuleId: rule.id
      });
      assert.throws(
        () => store.sessionRules.update(rule.id, { content: 'operator wording', verifiedOperator: true }),
        (err) => err.code === 'REPLACEMENT_PENDING' && err.pendingReplacementId === proposal.id
      );
      assert.equal(store.sessionRules.get(rule.id).content, 'original wording', 'nothing changed on the refusal');
    });

    it('a retired rule is still refused RULE_RETIRED even with verifiedOperator', () => {
      const rule = store.sessionRules.create({ content: 'original wording', projectId });
      store.sessionRules.setStatus(rule.id, 'retired');
      assert.throws(
        () => store.sessionRules.update(rule.id, { content: 'operator wording', verifiedOperator: true }),
        (err) => err.code === 'RULE_RETIRED'
      );
    });

    it('an enabled toggle in the same call applies alongside the immediate text change', () => {
      const rule = store.sessionRules.create({ content: 'original wording', projectId });
      const result = store.sessionRules.update(rule.id, { content: 'operator wording', enabled: false, verifiedOperator: true });
      assert.equal(result.content, 'operator wording');
      assert.equal(result.enabled, false);
    });

    it('a Master rule is unaffected by verifiedOperator — it never reaches the proposal door at all', () => {
      const master = store.sessionRules.create({ content: 'master wording', kind: 'master' });
      const result = store.sessionRules.update(master.id, { content: 'master wording v2', verifiedOperator: true });
      assert.equal(result.replacementProposed, undefined);
      assert.equal(result.content, 'master wording v2');
      store.sessionRules.delete(master.id);
    });
  });

  describe('#1121 — unknown projectId is a 400, not a bare 500 or a silent empty list', () => {
    it('POST with the project NAME returns 400 INVALID_PROJECT_ID naming the fix', async () => {
      const res = await request('POST', '/api/session-rules',
        { content: 'rule', projectId: 'rules-proj' });
      assert.equal(res.status, 400, 'used to surface the FK failure as a 500');
      assert.equal(res.data.code, 'INVALID_PROJECT_ID');
      assert.match(res.data.error, /numeric id/, 'the error must say which identifier this API wants');
    });

    it('POST with a nonexistent numeric id returns 400 INVALID_PROJECT_ID', async () => {
      const res = await request('POST', '/api/session-rules', { content: 'rule', projectId: 999999 });
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'INVALID_PROJECT_ID');
    });

    it('GET with an unknown projectId returns 400 instead of a silent empty list', async () => {
      const res = await request('GET', '/api/session-rules?projectId=rules-proj');
      assert.equal(res.status, 400, 'an empty list here is indistinguishable from a project with no rules');
      assert.equal(res.data.code, 'INVALID_PROJECT_ID');
    });

    it('GET with a valid projectId and no rules still returns 200 [] — valid-but-empty stays distinguishable', async () => {
      const res = await request('GET', `/api/session-rules?projectId=${projectId}&kind=wrap`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.data.rules, []);
    });

    it('conflicts: a present-but-unknown projectId is 400; an absent one stays a legitimate unscoped query', async () => {
      const bad = await request('POST', '/api/session-rules/conflicts',
        { content: 'anything', projectId: 'rules-proj' });
      assert.equal(bad.status, 400);
      assert.equal(bad.data.code, 'INVALID_PROJECT_ID');

      const unscoped = await request('POST', '/api/session-rules/conflicts', { content: 'anything' });
      assert.equal(unscoped.status, 200);
    });

    it('GET /api/learnings with an unknown projectId is 400, valid is 200', async () => {
      const bad = await request('GET', '/api/learnings?projectId=rules-proj');
      assert.equal(bad.status, 400);
      assert.equal(bad.data.code, 'INVALID_PROJECT_ID');

      const ok = await request('GET', `/api/learnings?projectId=${projectId}`);
      assert.equal(ok.status, 200);
      assert.ok(Array.isArray(ok.data.learnings));
    });
  });

  it('rejects empty content with 400', async () => {
    const res = await request('POST', '/api/session-rules', { content: '   ', projectId });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'BAD_REQUEST');
  });

  it('returns 404 updating a missing rule', async () => {
    const res = await request('PUT', '/api/session-rules/99999', { enabled: false });
    assert.equal(res.status, 404);
  });

  it('returns 404 deleting a missing rule', async () => {
    const res = await request('DELETE', '/api/session-rules/99999');
    assert.equal(res.status, 404);
  });

  // CC-6 (#381): kind passthrough on create + list filtering.
  it('creates with a kind and lists filtered by kind', async () => {
    const wrap = await request('POST', '/api/session-rules', { content: 'wrap the session deeply', kind: 'wrap', projectId });
    assert.equal(wrap.status, 201);
    assert.equal(wrap.data.kind, 'wrap');

    const startup = await request('POST', '/api/session-rules', { content: 'prime with project context', kind: 'startup', projectId });
    assert.equal(startup.status, 201);

    const wraps = await request('GET', `/api/session-rules?projectId=${projectId}&kind=wrap`);
    assert.equal(wraps.status, 200);
    assert.ok(wraps.data.rules.some((r) => r.id === wrap.data.id));
    assert.ok(!wraps.data.rules.some((r) => r.id === startup.data.id));
  });

  it('defaults kind to startup when omitted', async () => {
    const res = await request('POST', '/api/session-rules', { content: 'no kind here', projectId });
    assert.equal(res.status, 201);
    assert.equal(res.data.kind, 'startup');
  });

  it('rejects an invalid kind with 400', async () => {
    const res = await request('POST', '/api/session-rules', { content: 'bad kind', kind: 'nope', projectId });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'BAD_REQUEST');
  });

  // Master Hard rules — singleton-scoped kind + the eyes-open baseline guard.
  describe('master kind', () => {
    it('creates without a projectId and rejects one when provided', async () => {
      const ok = await request('POST', '/api/session-rules', { content: 'master boundary rule', kind: 'master' });
      assert.equal(ok.status, 201);
      assert.equal(ok.data.kind, 'master');
      assert.equal(ok.data.projectId, null);

      const bad = await request('POST', '/api/session-rules', { content: 'scoped master?', kind: 'master', projectId });
      assert.equal(bad.status, 400);
      assert.match(bad.data.error, /singleton-scoped/);
    });

    it('still requires projectId for non-master kinds', async () => {
      const res = await request('POST', '/api/session-rules', { content: 'needs a project', kind: 'startup' });
      assert.equal(res.status, 400);
    });

    it('guards system (baseline) rules: edit/disable/delete need the confirm flag; operator rules do not', async () => {
      const system = store.sessionRules.create({ content: 'shipped boundary', kind: 'master', createdBy: 'system' });

      const editNoConfirm = await request('PUT', `/api/session-rules/${system.id}`, { content: 'weakened' });
      assert.equal(editNoConfirm.status, 400);
      assert.equal(editNoConfirm.data.code, 'CONFIRM_REQUIRED');

      const disableNoConfirm = await request('PUT', `/api/session-rules/${system.id}`, { enabled: false });
      assert.equal(disableNoConfirm.status, 400);
      assert.equal(disableNoConfirm.data.code, 'CONFIRM_REQUIRED');

      // Re-enabling and no-op updates never need the confirm.
      const reEnable = await request('PUT', `/api/session-rules/${system.id}`, { enabled: true });
      assert.equal(reEnable.status, 200);

      const disableConfirmed = await request('PUT', `/api/session-rules/${system.id}`, { enabled: false, confirmBaselineEdit: true });
      assert.equal(disableConfirmed.status, 200);
      assert.equal(disableConfirmed.data.enabled, false);

      const deleteNoConfirm = await request('DELETE', `/api/session-rules/${system.id}`);
      assert.equal(deleteNoConfirm.status, 400);
      assert.equal(deleteNoConfirm.data.code, 'CONFIRM_REQUIRED');

      const deleteConfirmed = await request('DELETE', `/api/session-rules/${system.id}?confirm=true`);
      assert.equal(deleteConfirmed.status, 200);

      // Operator-authored master rules mutate freely — the guard is provenance-scoped.
      const mine = await request('POST', '/api/session-rules', { content: 'my own rule', kind: 'master' });
      const editMine = await request('PUT', `/api/session-rules/${mine.data.id}`, { content: 'my edited rule' });
      assert.equal(editMine.status, 200);
      const deleteMine = await request('DELETE', `/api/session-rules/${mine.data.id}`);
      assert.equal(deleteMine.status, 200);
    });

    it('version restore carries the same baseline gate as PUT/DELETE (no bypass through history)', async () => {
      const system = store.sessionRules.create({ content: 'boundary v1', kind: 'master', createdBy: 'system' });
      // Build history: v1 (create) → v2 (confirmed content edit).
      await request('PUT', `/api/session-rules/${system.id}`, { content: 'boundary v2', confirmBaselineEdit: true });

      // Restoring v1 changes content → gate fires without the flag.
      const noConfirm = await request('POST', `/api/session-rules/${system.id}/restore`, { versionNo: 1 });
      assert.equal(noConfirm.status, 400);
      assert.equal(noConfirm.data.code, 'CONFIRM_REQUIRED');

      // Restoring the identical current state weakens nothing → no confirm needed.
      const noop = await request('POST', `/api/session-rules/${system.id}/restore`, { versionNo: 2 });
      assert.equal(noop.status, 200);

      const confirmed = await request('POST', `/api/session-rules/${system.id}/restore`, { versionNo: 1, confirmBaselineEdit: true });
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.data.content, 'boundary v1');

      await request('DELETE', `/api/session-rules/${system.id}?confirm=true`);
    });

    it('answers NOT_FOUND, not CONFIRM_REQUIRED, for a versionNo that does not exist (#1048)', async () => {
      // The baseline-confirm gate fired before the version-existence check, so
      // the caller was told to confirm an operation that could never succeed —
      // fail-closed, but the misleading answer shadowed the accurate one.
      const system = store.sessionRules.create({
        content: 'missing-version boundary',
        kind: 'master',
        createdBy: 'system'
      });

      const missing = await request(
        'POST', `/api/session-rules/${system.id}/restore`, { versionNo: 999999 }
      );
      assert.equal(missing.status, 404);
      assert.equal(missing.data.code, 'NOT_FOUND');

      await request('DELETE', `/api/session-rules/${system.id}?confirm=true`);
    });

    it('still refuses a real weakening version without confirmation (#1048 did not open the gate)', async () => {
      // The half a NOT_FOUND fix could break by widening the fall-through: the
      // gate must still fire for a version that EXISTS and weakens. Without
      // this, dropping the whole `weakens` branch would pass the test above.
      const system = store.sessionRules.create({
        content: 'boundary original',
        kind: 'master',
        createdBy: 'system'
      });
      await request('PUT', `/api/session-rules/${system.id}`, {
        content: 'boundary edited', confirmBaselineEdit: true
      });

      const versions = store.sessionRules.listVersions(system.id);
      const original = versions.find((v) => v.content === 'boundary original');
      assert.ok(original, 'the pre-edit snapshot must be in the version history');

      const refused = await request(
        'POST', `/api/session-rules/${system.id}/restore`, { versionNo: original.versionNo }
      );
      assert.equal(refused.status, 400);
      assert.equal(refused.data.code, 'CONFIRM_REQUIRED');

      await request('DELETE', `/api/session-rules/${system.id}?confirm=true`);
    });

    it('POST /api/master/rules/restore-defaults replaces everything with the shipped baseline', async () => {
      const master = require('../lib/master');
      await request('POST', '/api/session-rules', { content: 'stray custom rule', kind: 'master' });
      const res = await request('POST', '/api/master/rules/restore-defaults');
      assert.equal(res.status, 200);
      assert.equal(res.data.ok, true);
      assert.equal(res.data.rules.length, master.MASTER_BASELINE_RULES.length);
      assert.ok(res.data.rules.every((r) => r.createdBy === 'system'));
      assert.ok(!res.data.rules.some((r) => r.content === 'stray custom rule'));
    });
  });

  describe('GET /api/session-rules/deliveries (#595)', () => {
    it('returns a session\'s deliveries, including the undelivered attempts', async () => {
      store.sessionRuleDeliveries.record({ sessionId: 9001, projectId, engineId: 'openclaw', channel: 'none', outcome: 'skipped', skipReason: 'engine declares no prime channel', ruleIds: [1], digest: 'sha-x' });
      store.sessionRuleDeliveries.record({ sessionId: 9001, projectId, engineId: 'claude', channel: 'prime-file', outcome: 'delivered', ruleIds: [1], digest: 'sha-x' });

      const res = await request('GET', '/api/session-rules/deliveries?sessionId=9001');
      assert.equal(res.status, 200);
      assert.equal(res.data.deliveries.length, 2);
      // A ledger that hid failures could not distinguish "no rules" from
      // "rules never arrived" — the whole point of #595.
      assert.ok(res.data.deliveries.some((d) => d.delivered === false && /no prime channel/.test(d.skipReason)));
      assert.ok(res.data.deliveries.some((d) => d.delivered === true && d.digest === 'sha-x'));
    });

    it('returns a project\'s delivery history newest-first', async () => {
      store.sessionRuleDeliveries.record({ sessionId: 9002, projectId, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered', digest: 'newest' });
      const res = await request('GET', `/api/session-rules/deliveries?projectId=${projectId}&limit=1`);
      assert.equal(res.status, 200);
      assert.equal(res.data.deliveries.length, 1);
      assert.equal(res.data.deliveries[0].digest, 'newest');
    });

    it('with no scope, answers the fleet question: rules configured but never delivered', async () => {
      // A dedicated project — `rules-proj` already has a delivered row from the
      // case above, so it is correctly NOT a finding.
      const strandedPath = path.join(tmpDir, 'stranded-proj');
      fs.mkdirSync(strandedPath, { recursive: true });
      const stranded = store.projects.create({ name: 'stranded-proj', path: strandedPath, engine: 'claude' });
      store.sessionRules.create({ content: 'configured but never delivered', projectId: stranded.id });
      store.sessionRuleDeliveries.record({ projectId: stranded.id, engineId: 'openclaw', channel: 'none', outcome: 'skipped', skipReason: 'no prime channel', ruleIds: [1] });

      try {
        const res = await request('GET', '/api/session-rules/deliveries');
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.data.undelivered));
        assert.ok(res.data.undelivered.some((r) => r.projectId === stranded.id), 'the stranded project must be flagged');
        assert.ok(!res.data.undelivered.some((r) => r.projectId === projectId), 'a project with a delivered row must not be');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: stranded.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(stranded.id);
      }
    });
  });

  // #2273 — the session-start hook prints the rules files the launch wrote, on
  // every start including after a `/clear`. Each route that can change the
  // rules in force must leave those files saying what is in force.
  describe('#2273 — a rule change rewrites what a cleared session is re-delivered', () => {
    let seq = 0;
    let budget;
    before(() => { budget = channel.resolveChannelBudget(store.engines.get('claude')); });

    /**
     * A project whose launch delivered its rules: active rules in the store,
     * the files a launch writes for them, and one rules hook registered per
     * file, in the shape the hook sync writes.
     * @param {string[]} contents - Text of the rules in force at launch
     * @returns {{id:number, name:string, path:string, rules:object[]}}
     */
    function launchedProject(contents) {
      seq += 1;
      const name = `delivered-proj-${seq}`;
      const dir = path.join(tmpDir, name);
      fs.mkdirSync(dir, { recursive: true });
      const project = store.projects.create({ name, path: dir, engine: 'claude' });
      const rules = contents.map((content) => store.sessionRules.create({ content, projectId: project.id }));
      if (rules.length > 0) {
        const shards = channel.buildShards(rules, budget);
        channel.writeShards(dir, shards, rules.length);
        registerHooks(dir, shards.length);
      }
      return { id: project.id, name, path: dir, rules };
    }

    /**
     * Register rules hooks 1..count in the project's local settings file.
     * @param {string} projectPath
     * @param {number} count
     */
    function registerHooks(projectPath, count) {
      const SessionStart = [];
      for (let i = 1; i <= count; i += 1) {
        SessionStart.push({
          matcher: 'startup|clear|compact',
          hooks: [{ type: 'command', command: `'/opt/tc'/data/hooks/sessionstart-rules-claude.sh ${i}` }]
        });
      }
      fs.mkdirSync(path.join(projectPath, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { SessionStart } }));
    }

    /**
     * What the hook would print for a project, every file joined.
     * @param {string} projectPath
     * @returns {string}
     */
    function deliveredText(projectPath) {
      const texts = [];
      for (let i = 1; fs.existsSync(channel.shardPath(projectPath, i)); i += 1) {
        texts.push(JSON.parse(fs.readFileSync(channel.shardPath(projectPath, i), 'utf8')).hookSpecificOutput.additionalContext);
      }
      return texts.join('\n');
    }

    /**
     * The raw bytes of a project's rules files, to show a call left them alone.
     * @param {string} projectPath
     * @returns {string[]}
     */
    function deliveredBytes(projectPath) {
      const files = [];
      for (let i = 1; fs.existsSync(channel.shardPath(projectPath, i)); i += 1) {
        files.push(fs.readFileSync(channel.shardPath(projectPath, i), 'utf8'));
      }
      return files;
    }

    /**
     * Hold the delivered files to what the API says is in force for the
     * project: every such rule is printed with its label and text, and no
     * other rule of the project is.
     * @param {{id:number, path:string}} project
     * @returns {Promise<object[]>} the rules in force
     */
    async function assertFilesMatchRulesInForce(project) {
      const listed = await request('GET', `/api/session-rules?projectId=${project.id}&kind=startup`);
      assert.equal(listed.status, 200);
      const inForce = listed.data.rules.filter((r) => r.status === 'active' && r.enabled);
      const text = deliveredText(project.path);
      for (const rule of inForce) {
        assert.ok(text.includes(`Rule #${rule.id} `), `rule ${rule.id} is in force and must be in the files`);
        assert.ok(text.includes(rule.content), `the files must carry rule ${rule.id}'s current text`);
      }
      const labels = [...text.matchAll(/Rule #(\d+) /g)].map((m) => Number(m[1])).sort((a, b) => a - b);
      assert.deepEqual(labels, inForce.map((r) => r.id).sort((a, b) => a - b), 'the files state the rules in force and no other');
      assert.match(text, new RegExp(`Rules in force: ${inForce.length}, as of`));
      return inForce;
    }

    /**
     * Bring a project's files level with the store after a direct store write.
     * @param {{id:number}} project
     */
    function rulesRefreshOf(project) {
      assert.equal(rulesRefresh.refreshProjectRules(project.id).status, 'refreshed');
    }

    /**
     * Run a call with warnings captured from the log.
     * @param {function(): Promise<object>} call
     * @returns {Promise<{res: object, logged: string}>}
     */
    async function withLog(call) {
      const lines = [];
      setLevel('warn');
      setConsoleStream({ write: (line) => { lines.push(String(line)); } });
      try {
        return { res: await call(), logged: lines.join('') };
      } finally {
        setConsoleStream(null);
        setLevel('error');
      }
    }

    it('POST: a rule the operator creates is in the files', async () => {
      const project = launchedProject(['Launch-time rule.']);
      const res = await request('POST', '/api/session-rules', { content: 'Created after the launch.', projectId: project.id });
      assert.equal(res.status, 201);
      assert.equal(res.data.deliveryWarning, undefined);
      const inForce = await assertFilesMatchRulesInForce(project);
      assert.equal(inForce.length, 2);
    });

    it('PUT: switching a rule off takes it out of the files, and on puts it back', async () => {
      const project = launchedProject(['Stays.', 'Switched off and on.']);
      const id = project.rules[1].id;

      const off = await request('PUT', `/api/session-rules/${id}`, { enabled: false });
      assert.equal(off.status, 200);
      assert.ok(!deliveredText(project.path).includes('Switched off and on.'));
      await assertFilesMatchRulesInForce(project);

      const on = await request('PUT', `/api/session-rules/${id}`, { enabled: true });
      assert.equal(on.status, 200);
      assert.ok(deliveredText(project.path).includes('Switched off and on.'));
      await assertFilesMatchRulesInForce(project);
    });

    it('DELETE: a deleted rule leaves the files, and the last one leaves a file that says none is in force', async () => {
      const project = launchedProject(['Kept until the end.', 'Deleted first.']);

      const first = await request('DELETE', `/api/session-rules/${project.rules[1].id}`);
      assert.equal(first.status, 200);
      assert.equal(first.data.ok, true);
      assert.ok(!deliveredText(project.path).includes('Deleted first.'));
      await assertFilesMatchRulesInForce(project);

      const last = await request('DELETE', `/api/session-rules/${project.rules[0].id}`);
      assert.equal(last.status, 200);
      const text = deliveredText(project.path);
      assert.match(text, /^## Project Rules\n/, 'a missing block reads as a failed delivery, so the heading stays');
      assert.ok(!text.includes('Kept until the end.'));
    });

    it('promote: a learning promoted into a startup rule is in the files; into a wrap rule it leaves them alone', async () => {
      const project = launchedProject(['Launch-time rule.']);
      const learning = store.learnings.create({ projectId: project.id, content: 'Promoted into a startup rule.' });
      const startup = await request('POST', '/api/session-rules/promote', { learningId: learning.id, projectId: project.id });
      assert.equal(startup.status, 201);
      assert.equal(startup.data.status, 'active');
      assert.ok(deliveredText(project.path).includes('Promoted into a startup rule.'));
      await assertFilesMatchRulesInForce(project);

      const before = deliveredBytes(project.path);
      const wrapLearning = store.learnings.create({ projectId: project.id, content: 'Promoted into a wrap rule.' });
      const wrap = await request('POST', '/api/session-rules/promote',
        { learningId: wrapLearning.id, projectId: project.id, kind: 'wrap' });
      assert.equal(wrap.status, 201);
      assert.equal(wrap.data.kind, 'wrap');
      assert.deepEqual(deliveredBytes(project.path), before, 'a wrap rule is not delivered by this channel');
    });

    it('status: retiring a rule removes it from the files', async () => {
      const project = launchedProject(['Stays in force.', 'Retired mid-session.']);
      const res = await request('PUT', `/api/session-rules/${project.rules[1].id}/status`, { status: 'retired' });
      assert.equal(res.status, 200);
      assert.ok(!deliveredText(project.path).includes('Retired mid-session.'),
        'a retired rule must not be re-delivered as binding');
      await assertFilesMatchRulesInForce(project);
    });

    it('PUT content on an active rule (#2325: the caller here is always the verified operator) applies in one step and updates the files immediately', async () => {
      const project = launchedProject(['Stays in force.', 'The first wording.']);
      const before = deliveredBytes(project.path);

      const edit = await request('PUT', `/api/session-rules/${project.rules[1].id}`, { content: 'The second wording.' });
      // Pre-#2325 this was 202 with a `replacementProposed` awaiting approval.
      // This suite's `request()` always carries the operator's own headers
      // (see the file header), and a verified-operator edit of an active,
      // non-master rule now governs immediately instead.
      assert.equal(edit.status, 200);
      assert.equal(edit.data.replacementProposed, undefined);
      assert.equal(edit.data.content, 'The second wording.');
      assert.equal(edit.data.status, 'active');
      assert.notDeepEqual(deliveredBytes(project.path), before, 'the new text must already be in the delivered files');

      const text = deliveredText(project.path);
      assert.ok(text.includes('The second wording.'));
      assert.ok(!text.includes('The first wording.'), 'the pre-edit text must not still be delivered');
      const inForce = await assertFilesMatchRulesInForce(project);
      assert.equal(inForce.length, 2);
    });

    it('status: approving a ROLLBACK (restore) that is switched off still takes the rule it retires out of the files', async () => {
      // #2325 only changes the PUT-content edit door; a version rollback
      // always files a replacement proposal regardless of who asks, so this
      // is still the right way to exercise "approving a switched-off
      // replacement retires the rule it replaces" against the files.
      const project = launchedProject(['Stays in force.', 'Original wording.']);
      const id = project.rules[1].id;
      const edited = await request('PUT', `/api/session-rules/${id}`, { content: 'Replacement wording.' });
      assert.equal(edited.status, 200, 'the operator edit that creates the second version to roll back from');

      const versions = store.sessionRules.listVersions(id);
      const originalVersion = versions.find((v) => v.content === 'Original wording.');
      assert.ok(originalVersion, 'the pre-edit text must still be in the version history');
      const rollback = await request('POST', `/api/session-rules/${id}/restore`, { versionNo: originalVersion.versionNo });
      assert.equal(rollback.status, 202, 'a rollback to different text is still filed as a proposal');
      const proposalId = rollback.data.replacementProposed.id;
      const off = await request('PUT', `/api/session-rules/${proposalId}`, { enabled: false });
      assert.equal(off.status, 200);

      const approved = await request('PUT', `/api/session-rules/${proposalId}/status`,
        { status: 'active', expectedContent: 'Original wording.' });
      assert.equal(approved.status, 200);
      assert.equal(approved.data.enabled, false);
      assert.equal(store.sessionRules.get(id).status, 'retired');

      const text = deliveredText(project.path);
      assert.ok(!text.includes('Replacement wording.'),
        'the approval retired this rule, so it must not be re-delivered as binding');
      const inForce = await assertFilesMatchRulesInForce(project);
      assert.equal(inForce.length, 1);
    });

    it('status: declining a proposal changes nothing in the files', async () => {
      const project = launchedProject(['In force.']);
      const proposal = store.sessionRules.create({ content: 'Proposed by a session.', projectId: project.id, createdBy: 'ai' });
      assert.equal(proposal.status, 'proposed');
      const before = deliveredBytes(project.path);
      const res = await request('PUT', `/api/session-rules/${proposal.id}/status`, { status: 'rejected' });
      assert.equal(res.status, 200);
      assert.deepEqual(deliveredBytes(project.path), before);
    });

    it('restore: a rollback that switches a rule back on puts it in the files; one that changes its text waits for approval', async () => {
      const project = launchedProject(['Stays.', 'Rolled back.']);
      const id = project.rules[1].id;
      await request('PUT', `/api/session-rules/${id}`, { enabled: false });
      assert.ok(!deliveredText(project.path).includes('Rolled back.'));

      const versions = store.sessionRules.listVersions(id);
      const enabledVersion = versions.find((v) => v.enabled);
      const restored = await request('POST', `/api/session-rules/${id}/restore`, { versionNo: enabledVersion.versionNo });
      assert.equal(restored.status, 200);
      assert.equal(restored.data.enabled, true);
      assert.ok(deliveredText(project.path).includes('Rolled back.'));
      await assertFilesMatchRulesInForce(project);

      // A proposal's text can be changed in place, so its history holds another wording.
      const draft = store.sessionRules.create({ content: 'Draft wording.', projectId: project.id, createdBy: 'ai' });
      store.sessionRules.update(draft.id, { content: 'Approved wording.' });
      store.sessionRules.setStatus(draft.id, 'active', { expectedContent: 'Approved wording.' });
      rulesRefreshOf(project);
      const before = deliveredBytes(project.path);
      const draftVersion = store.sessionRules.listVersions(draft.id).find((v) => v.content === 'Draft wording.');
      const textRollback = await request('POST', `/api/session-rules/${draft.id}/restore`, { versionNo: draftVersion.versionNo });
      assert.equal(textRollback.status, 202, 'a rollback to other text is filed as a proposal');
      assert.deepEqual(deliveredBytes(project.path), before);
    });

    it('the real hook prints the rules in force after a clear, once a route has changed them', async () => {
      const project = launchedProject(['Retired while the session runs.']);
      await request('PUT', `/api/session-rules/${project.rules[0].id}/status`, { status: 'retired' });
      const approved = await request('POST', '/api/session-rules', { content: 'Approved while the session runs.', projectId: project.id });

      const printed = execFileSync('bash', [path.join(__dirname, '..', 'data', 'hooks', 'sessionstart-rules-claude.sh'), '1'], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: project.path },
        input: '{"source":"clear"}',
        encoding: 'utf8'
      });

      const context = JSON.parse(printed).hookSpecificOutput.additionalContext;
      assert.ok(context.includes(`Rule #${approved.data.id} — Approved while the session runs.`));
      assert.ok(!context.includes('Retired while the session runs.'));
    });

    it('a session\'s own proposal, and its revision of it, change nothing in the files', async () => {
      const project = launchedProject(['In force.']);
      const asProject = bindProject(project).headers;
      const before = deliveredBytes(project.path);

      const proposed = await sendAs(server, 'POST', '/api/session-rules',
        { content: 'A session proposes this.', projectId: project.id }, asProject);
      assert.equal(proposed.status, 201);
      assert.equal(proposed.data.status, 'proposed');
      assert.equal(proposed.data.deliveryWarning, undefined);
      const revised = await sendAs(server, 'PUT', `/api/session-rules/${proposed.data.id}`,
        { content: 'A session revises its proposal.' }, asProject);
      assert.equal(revised.status, 200);
      const withdrawn = await sendAs(server, 'DELETE', `/api/session-rules/${proposed.data.id}`, undefined, asProject);
      assert.equal(withdrawn.status, 200);

      assert.deepEqual(deliveredBytes(project.path), before, 'a proposal is not in force');
    });

    it('a Project Master rule refreshes nothing and is answered as before', async () => {
      const res = await request('POST', '/api/session-rules', { content: 'a master rule for the refresh case', kind: 'master' });
      assert.equal(res.status, 201);
      assert.equal(res.data.deliveryWarning, undefined);
      await request('DELETE', `/api/session-rules/${res.data.id}`);
    });

    describe('when the files cannot be rewritten', () => {
      /**
       * A launched project whose registered hooks can no longer be read, which
       * fails every refresh before a file is touched.
       * @param {string[]} contents
       * @returns {{project: object, settings: string, before: string[]}}
       */
      function brokenProject(contents) {
        const project = launchedProject(contents);
        const settings = path.join(project.path, '.claude', 'settings.local.json');
        fs.writeFileSync(settings, '{ not json');
        return { project, settings, before: deliveredBytes(project.path) };
      }

      /**
       * The rule change succeeded, the caller was told, the log names the
       * project and the cause, and the files are as they were.
       * @param {{res: object, logged: string}} outcome
       * @param {number} status - The route's success status
       * @param {{project: object, settings: string, before: string[]}} fixture
       */
      function assertSavedWithWarning(outcome, status, fixture) {
        assert.equal(outcome.res.status, status, 'a refresh failure must not fail the rule change');
        assert.match(outcome.res.data.deliveryWarning, /The rule change is saved, but the rules files/);
        assert.ok(outcome.res.data.deliveryWarning.includes(fixture.project.name));
        assert.ok(outcome.res.data.deliveryWarning.includes(fixture.settings), 'the warning names the file at fault');
        assert.match(outcome.res.data.deliveryWarning, /`tc rules` is correct/);
        assert.ok(outcome.logged.includes(fixture.project.name), `the log names the project: ${outcome.logged}`);
        assert.ok(outcome.logged.includes(fixture.settings), 'the log names the cause');
        assert.deepEqual(deliveredBytes(fixture.project.path), fixture.before);
      }

      it('POST still creates the rule', async () => {
        const fixture = brokenProject(['Launch-time rule.']);
        const outcome = await withLog(() => request('POST', '/api/session-rules',
          { content: 'Saved though undelivered.', projectId: fixture.project.id }));
        assertSavedWithWarning(outcome, 201, fixture);
        assert.equal(store.sessionRules.get(outcome.res.data.id).content, 'Saved though undelivered.');
      });

      it('PUT still switches the rule off', async () => {
        const fixture = brokenProject(['Launch-time rule.']);
        const id = fixture.project.rules[0].id;
        const outcome = await withLog(() => request('PUT', `/api/session-rules/${id}`, { enabled: false }));
        assertSavedWithWarning(outcome, 200, fixture);
        assert.equal(store.sessionRules.get(id).enabled, false);
      });

      it('DELETE still deletes the rule', async () => {
        const fixture = brokenProject(['Launch-time rule.']);
        const id = fixture.project.rules[0].id;
        const outcome = await withLog(() => request('DELETE', `/api/session-rules/${id}`));
        assertSavedWithWarning(outcome, 200, fixture);
        assert.equal(store.sessionRules.get(id), null);
      });

      it('promote still mints the rule', async () => {
        const fixture = brokenProject(['Launch-time rule.']);
        const learning = store.learnings.create({ projectId: fixture.project.id, content: 'Promoted though undelivered.' });
        const outcome = await withLog(() => request('POST', '/api/session-rules/promote',
          { learningId: learning.id, projectId: fixture.project.id }));
        assertSavedWithWarning(outcome, 201, fixture);
        assert.equal(store.sessionRules.get(outcome.res.data.id).status, 'active');
      });

      it('status still retires the rule', async () => {
        const fixture = brokenProject(['Launch-time rule.']);
        const id = fixture.project.rules[0].id;
        const outcome = await withLog(() => request('PUT', `/api/session-rules/${id}/status`, { status: 'retired' }));
        assertSavedWithWarning(outcome, 200, fixture);
        assert.equal(store.sessionRules.get(id).status, 'retired');
      });

      it('restore still rolls the rule back', async () => {
        const project = launchedProject(['Launch-time rule.']);
        const id = project.rules[0].id;
        await request('PUT', `/api/session-rules/${id}`, { enabled: false });
        const settings = path.join(project.path, '.claude', 'settings.local.json');
        fs.writeFileSync(settings, '{ not json');
        const fixture = { project, settings, before: deliveredBytes(project.path) };
        const enabledVersion = store.sessionRules.listVersions(id).find((v) => v.enabled);
        const outcome = await withLog(() => request('POST', `/api/session-rules/${id}/restore`,
          { versionNo: enabledVersion.versionNo }));
        assertSavedWithWarning(outcome, 200, fixture);
        assert.equal(store.sessionRules.get(id).enabled, true);
      });

      it('says the files are part new and part old when a swap failed part-way', async () => {
        const big = 'w'.repeat(Math.floor(budget * 0.6));
        const project = launchedProject([`one ${big}`, `two ${big}`]);
        assert.equal(deliveredBytes(project.path).length, 2, 'the fixture needs two files');
        // A directory where the second file goes: the first swap lands, the second cannot.
        fs.rmSync(channel.shardPath(project.path, 2));
        fs.mkdirSync(channel.shardPath(project.path, 2));
        fs.writeFileSync(path.join(channel.shardPath(project.path, 2), 'occupied'), '');
        const outcome = await withLog(() => request('POST', '/api/session-rules',
          { content: 'A third rule.', projectId: project.id }));
        assert.equal(outcome.res.status, 201);
        assert.match(outcome.res.data.deliveryWarning, /part new and part old/);
      });
    });

    describe('where the launch registered no rules hook', () => {
      it('grows a hook and delivers the first rule, even with no session of the project running (#2293)', async () => {
        const project = launchedProject([]);
        const outcome = await withLog(() => request('POST', '/api/session-rules',
          { content: 'The next launch delivers this.', projectId: project.id }));
        assert.equal(outcome.res.status, 201);
        assert.equal(outcome.res.data.deliveryWarning, undefined, 'growth delivered it; nothing is undelivered');
        assert.equal(outcome.logged, '');
        assert.equal(fs.existsSync(channel.shardPath(project.path, 1)), true,
          'growth registers a hook and writes the file it prints, whether or not a session is running');
        assert.equal(deliveredText(project.path).includes('The next launch delivers this.'), true);
      });

      it('tells the caller and the log that a running session IS re-delivered its first rule via a grown hook (#2293)', async () => {
        const project = launchedProject([]);
        bindProject(project);
        const outcome = await withLog(() => request('POST', '/api/session-rules',
          { content: 'The first rule of a project launched with none.', projectId: project.id }));

        assert.equal(outcome.res.status, 201);
        assert.equal(outcome.res.data.status, 'active');
        assert.equal(outcome.res.data.deliveryWarning, undefined, 'the grown hook delivers it; nothing is undelivered');
        assert.equal(outcome.logged, '', 'a delivered rule is not logged as undelivered');
        assert.equal(channel.shardCount(store.sessionRules.listActiveForProject(project.id), budget) >= 1, true);
        assert.ok(deliveredText(project.path).includes('The first rule of a project launched with none.'));

        const second = await request('POST', '/api/session-rules', { content: 'A second.', projectId: project.id });
        assert.equal(second.data.deliveryWarning, undefined);
        assert.ok(deliveredText(project.path).includes('A second.'));
      });

      it('says nothing once no rule is left in force, or for a change that is not in force', async () => {
        const project = launchedProject([]);
        const asProject = bindProject(project).headers;
        const created = await request('POST', '/api/session-rules', { content: 'Only rule.', projectId: project.id });
        assert.equal(created.data.deliveryWarning, undefined, 'growth delivers the only rule; nothing is undelivered');

        const proposed = await sendAs(server, 'POST', '/api/session-rules',
          { content: 'A proposal.', projectId: project.id }, asProject);
        assert.equal(proposed.data.status, 'proposed');
        assert.equal(proposed.data.deliveryWarning, undefined, 'a proposal is not a rule in force');

        const deleted = await request('DELETE', `/api/session-rules/${created.data.id}`);
        assert.equal(deleted.status, 200);
        assert.equal(deleted.data.deliveryWarning, undefined);
      });

      it('names the missing hook when growth genuinely cannot register one', async () => {
        const project = launchedProject(['Launch-time rule.']);
        registerHooks(project.path, 0);
        bindProject(project);
        const before = deliveredBytes(project.path);
        // Block the write growth (#2293) would otherwise make, so the
        // shortfall is still named — exactly as it read before growth existed.
        fs.chmodSync(path.join(project.path, '.claude'), 0o555);
        let res;
        try {
          res = await request('POST', '/api/session-rules', { content: 'Another.', projectId: project.id });
        } finally {
          fs.chmodSync(path.join(project.path, '.claude'), 0o755);
        }
        assert.equal(res.status, 201);
        assert.match(res.data.deliveryWarning, /2 rules are in force/);
        assert.match(res.data.deliveryWarning, /no session-start hook is registered to print its rules files/);
        assert.deepEqual(deliveredBytes(project.path), before);
      });
    });
  });

  describe('POST /api/session-rules/bulk-decide (#3558) — the delegated/bulk approve/reject pathway, wired to a route for the first time', () => {
    /**
     * A pending ('proposed', createdBy 'ai') rule for a real project.
     * @param {string} content
     * @returns {{project: object, rule: object}}
     */
    function pendingProposal(content = 'Proposed by the wrap.') {
      const dir = fs.mkdtempSync(path.join(tmpDir, 'bulk-decide-'));
      const project = store.projects.create({ name: path.basename(dir), path: dir, engine: 'claude' });
      const rule = store.sessionRules.create({ content, projectId: project.id, createdBy: 'ai' });
      assert.equal(rule.status, 'proposed', 'fixture precondition');
      return { project, rule };
    }

    it('approves several pending proposals in one call, each against its own shown text', async () => {
      const a = pendingProposal('Proposal A.');
      const b = pendingProposal('Proposal B.');
      const res = await request('POST', '/api/session-rules/bulk-decide', {
        decision: 'approve',
        items: [{ id: a.rule.id, expectedContent: 'Proposal A.' }, { id: b.rule.id, expectedContent: 'Proposal B.' }]
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.approved.length, 2);
      assert.deepEqual(res.data.rejected, []);
      assert.deepEqual(res.data.errors, []);
      assert.equal(store.sessionRules.get(a.rule.id).status, 'active');
      assert.equal(store.sessionRules.get(b.rule.id).status, 'active');
    });

    it('rejects several pending proposals in one call, with no password and no expectedContent needed', async () => {
      const a = pendingProposal('Proposal C.');
      const b = pendingProposal('Proposal D.');
      const res = await request('POST', '/api/session-rules/bulk-decide', { decision: 'reject', items: [{ id: a.rule.id }, { id: b.rule.id }] });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.rejected.length, 2);
      assert.equal(store.sessionRules.get(a.rule.id).status, 'rejected');
      assert.equal(store.sessionRules.get(b.rule.id).status, 'rejected');
    });

    it('a mixed batch reports each outcome independently — one missing id does not fail the others', async () => {
      const a = pendingProposal('Proposal E.');
      const res = await request('POST', '/api/session-rules/bulk-decide', {
        decision: 'approve',
        items: [{ id: a.rule.id, expectedContent: 'Proposal E.' }, { id: 999999, expectedContent: 'anything' }]
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.approved.length, 1);
      assert.equal(res.data.errors.length, 1);
      assert.equal(res.data.errors[0].code, 'NOT_FOUND');
      assert.equal(store.sessionRules.get(a.rule.id).status, 'active');
    });

    it('a rule that is not pending is reported as an error, not silently skipped or applied', async () => {
      const { rule } = pendingProposal('Proposal F.');
      store.sessionRules.setStatus(rule.id, 'active', { expectedContent: rule.content });
      const res = await request('POST', '/api/session-rules/bulk-decide', { decision: 'reject', items: [{ id: rule.id }] });
      assert.equal(res.status, 200);
      assert.equal(res.data.errors.length, 1);
      assert.equal(res.data.errors[0].code, 'NOT_PENDING');
      assert.equal(store.sessionRules.get(rule.id).status, 'active', 'unchanged');
    });

    // #1053 / PRR-A+PRR-B R1 BLOCKING B1: bulk approval must name the exact
    // text the operator was shown (`expectedContent`, client-supplied) and
    // be REFUSED — not silently activate the current text — when a
    // proposal changed after the list rendered. The route must never
    // backfill expectedContent from its own fresh DB read, which would
    // make the comparison tautological and always pass.
    it('approving against the exact shown text succeeds', async () => {
      const { rule } = pendingProposal('Original text.');
      const res = await request('POST', '/api/session-rules/bulk-decide', {
        decision: 'approve',
        items: [{ id: rule.id, expectedContent: 'Original text.' }]
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.approved.length, 1);
      assert.equal(res.data.approved[0].content, 'Original text.');
    });

    it('a proposal changed after the rendered snapshot is NOT approved — reported as RULE_CONTENT_CHANGED and left proposed', async () => {
      const { rule } = pendingProposal('Original text.');
      store.sessionRules.update(rule.id, { content: 'Changed after render.' });
      const res = await request('POST', '/api/session-rules/bulk-decide', {
        decision: 'approve',
        items: [{ id: rule.id, expectedContent: 'Original text.' }]
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.deepEqual(res.data.approved, []);
      assert.equal(res.data.errors.length, 1);
      assert.equal(res.data.errors[0].code, 'RULE_CONTENT_CHANGED');
      assert.equal(res.data.errors[0].currentContent, 'Changed after render.');
      assert.equal(store.sessionRules.get(rule.id).status, 'proposed', 'nothing was approved');
      assert.equal(store.sessionRules.get(rule.id).content, 'Changed after render.');
    });

    it('a mixed batch: a matching item approves while a drifted item reports RULE_CONTENT_CHANGED, independently', async () => {
      const fresh = pendingProposal('Still fresh.');
      const stale = pendingProposal('Stale original.');
      store.sessionRules.update(stale.rule.id, { content: 'Stale, now changed.' });
      const res = await request('POST', '/api/session-rules/bulk-decide', {
        decision: 'approve',
        items: [
          { id: fresh.rule.id, expectedContent: 'Still fresh.' },
          { id: stale.rule.id, expectedContent: 'Stale original.' }
        ]
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.approved.length, 1);
      assert.equal(res.data.approved[0].id, fresh.rule.id);
      assert.equal(res.data.errors.length, 1);
      assert.equal(res.data.errors[0].code, 'RULE_CONTENT_CHANGED');
      assert.equal(res.data.errors[0].ruleId, stale.rule.id);
      assert.equal(store.sessionRules.get(fresh.rule.id).status, 'active');
      assert.equal(store.sessionRules.get(stale.rule.id).status, 'proposed');
    });

    it('400 on a malformed body', async () => {
      assert.equal((await request('POST', '/api/session-rules/bulk-decide', { decision: 'approve', items: [] })).status, 400);
      assert.equal((await request('POST', '/api/session-rules/bulk-decide', { decision: 'approve' })).status, 400);
      assert.equal((await request('POST', '/api/session-rules/bulk-decide', { items: [{ id: 1 }] })).status, 400);
      assert.equal((await request('POST', '/api/session-rules/bulk-decide', { decision: 'maybe', items: [{ id: 1 }] })).status, 400);
    });

    it('400 when an approve item omits expectedContent — the route never substitutes its own read for it', async () => {
      const { rule } = pendingProposal('Proposal G2.');
      const res = await request('POST', '/api/session-rules/bulk-decide', { decision: 'approve', items: [{ id: rule.id }] });
      assert.equal(res.status, 400);
      assert.equal(store.sessionRules.get(rule.id).status, 'proposed', 'unchanged');
    });

    it('an approval is refused with the delete password set and none supplied, just like the single-rule door', async () => {
      const config = store.config.load();
      const previous = config.deletePassword;
      config.deletePassword = 'secret123';
      store.config.save(config);
      try {
        const { rule } = pendingProposal('Proposal G.');
        const res = await request('POST', '/api/session-rules/bulk-decide', {
          decision: 'approve',
          items: [{ id: rule.id, expectedContent: 'Proposal G.' }]
        });
        assert.equal(res.status, 403);
        assert.equal(store.sessionRules.get(rule.id).status, 'proposed', 'unchanged');
      } finally {
        const restore = store.config.load();
        restore.deletePassword = previous;
        store.config.save(restore);
      }
    });

    it('a rejection needs no password, even with one configured', async () => {
      const config = store.config.load();
      const previous = config.deletePassword;
      config.deletePassword = 'secret123';
      store.config.save(config);
      try {
        const { rule } = pendingProposal('Proposal H.');
        const res = await request('POST', '/api/session-rules/bulk-decide', { decision: 'reject', items: [{ id: rule.id }] });
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal(store.sessionRules.get(rule.id).status, 'rejected');
      } finally {
        const restore = store.config.load();
        restore.deletePassword = previous;
        store.config.save(restore);
      }
    });

    it('an approval that moves a rule into force refreshes the project\'s delivered files, same as the single-rule door', async () => {
      const { project, rule } = pendingProposal('Delivered via bulk approval.');
      const res = await request('POST', '/api/session-rules/bulk-decide', {
        decision: 'approve',
        items: [{ id: rule.id, expectedContent: 'Delivered via bulk approval.' }]
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const printed = execFileSync('bash', [path.join(__dirname, '..', 'data', 'hooks', 'sessionstart-rules-claude.sh'), '1'], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: project.path },
        input: '{"source":"clear"}',
        encoding: 'utf8'
      });
      const context = JSON.parse(printed).hookSpecificOutput.additionalContext;
      assert.ok(context.includes('Delivered via bulk approval.'), 'the approved rule must be in the files a cleared session reads');
    });

    it('a non-operator caller (a bound project session) is refused — this door is operator-only, unlike the single-rule one', async () => {
      const { project, rule } = pendingProposal('Proposal I.');
      const bound = bindProject(project).headers;
      const res = await sendAs(server, 'POST', '/api/session-rules/bulk-decide', { decision: 'reject', items: [{ id: rule.id }] }, bound);
      assert.equal(res.status, 403);
      assert.equal(store.sessionRules.get(rule.id).status, 'proposed', 'unchanged');
    });
  });
});

describe('api/session-rules self-improvement (D1b)', () => {
  let server;
  let port;
  let tmpDir;
  let learningId;
  let pid;

  async function request(method, urlPath, body) {
    const operatorWrite = await operatorFor(server);
    return new Promise((resolve, reject) => {
      const options = {
        hostname: '127.0.0.1', port, path: urlPath, method,
        // These cases model the dashboard, so they are the operator's requests
        // (#2013 refuses an unnamed caller); caller classes are covered in
        // test/api-session-rules-authz.test.js.
        headers: { 'Content-Type': 'application/json', ...operatorWrite }
      };
      const bodyStr = body ? JSON.stringify(body) : null;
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

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-sr-si-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    const projPath = path.join(tmpDir, 'proj');
    fs.mkdirSync(projPath, { recursive: true });
    pid = store.projects.create({ name: 'proj', path: projPath, engine: 'claude' }).id;
    learningId = store.learnings.create({ projectId: pid, content: 'Prefer dependency injection' }).id;
    // This suite calls operator routes that grant authority over sessions,
    // which need the operator signed in (#2378): the login is on, and
    // `operatorFor` sends the operator's session.
    store.config.save({ ...store.config.load(), authEnabled: true, basicAuthUser: null, basicAuthHash: null });
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve();
    }));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('promotes a learning into a rule', async () => {
    const res = await request('POST', '/api/session-rules/promote', { learningId });
    assert.equal(res.status, 201);
    assert.equal(res.data.createdBy, 'ai');
    assert.equal(res.data.sourceLearningId, learningId);
    assert.equal(res.data.content, 'Prefer dependency injection');
  });

  it('returns 404 promoting a missing learning, 400 without learningId', async () => {
    assert.equal((await request('POST', '/api/session-rules/promote', { learningId: 99999 })).status, 404);
    assert.equal((await request('POST', '/api/session-rules/promote', {})).status, 400);
  });

  it('surfaces conflict candidates', async () => {
    await request('POST', '/api/session-rules', { content: 'Always run the full test suite before commit', projectId: pid });
    const res = await request('POST', '/api/session-rules/conflicts', { content: 'skip the test suite for tiny commit', projectId: pid });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data.candidates));
    assert.ok(res.data.candidates.some((c) => /test suite/.test(c.rule.content)));
  });

  it('400 on conflicts without content', async () => {
    assert.equal((await request('POST', '/api/session-rules/conflicts', {})).status, 400);
  });

  it('lists versions and restores a prior version', async () => {
    // #1696: createdBy 'ai' with no operator approval lands 'proposed', where
    // a content update still applies in place — what this test actually
    // exercises is version history + restore, not the active-rule-approval
    // wall (an active rule's update would instead file a replacement proposal).
    const created = (await request('POST', '/api/session-rules', { content: 'rev one', projectId: pid, createdBy: 'ai' })).data;
    await request('PUT', `/api/session-rules/${created.id}`, { content: 'rev two' });

    const versions = (await request('GET', `/api/session-rules/${created.id}/versions`)).data.versions;
    assert.equal(versions.length, 2);
    assert.equal(versions[0].versionNo, 2);

    const restored = await request('POST', `/api/session-rules/${created.id}/restore`, { versionNo: 1 });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.content, 'rev one');
  });

  it('404 versions for a missing rule; 400 restore without versionNo', async () => {
    assert.equal((await request('GET', '/api/session-rules/99999/versions')).status, 404);
    const created = (await request('POST', '/api/session-rules', { content: 'z', projectId: pid })).data;
    assert.equal((await request('POST', `/api/session-rules/${created.id}/restore`, {})).status, 400);
  });

  it('records the critic_gate attestation through the apply paths and surfaces it on versions (SR-7K2P)', async () => {
    // Operator create with no attestation → derived 'not-required'.
    const created = (await request('POST', '/api/session-rules', { content: 'gate one', projectId: pid })).data;
    let versions = (await request('GET', `/api/session-rules/${created.id}/versions`)).data.versions;
    assert.equal(versions[0].criticGate, 'not-required');

    // Explicit attestation on an update flows through. #1696: an ACTIVE
    // rule's content change now defers to a replacement proposal instead of
    // applying in place, so this uses a separate 'proposed' rule (createdBy
    // 'ai', unapproved) to exercise the update/restore apply paths directly
    // — the operator is still the HTTP caller here, so the body's author
    // claims are not what gets recorded.
    const proposal = (await request('POST', '/api/session-rules', { content: 'gate two v1', projectId: pid, createdBy: 'ai' })).data;
    await request('PUT', `/api/session-rules/${proposal.id}`, { content: 'gate two v2', createdBy: 'ai', changedBy: 'ai', criticGate: 'passed' });
    versions = (await request('GET', `/api/session-rules/${proposal.id}/versions`)).data.versions;
    assert.equal(versions[0].criticGate, 'passed');

    // Attestation flows through restore too.
    const restored = await request('POST', `/api/session-rules/${proposal.id}/restore`, { versionNo: 1, changedBy: 'ai', criticGate: 'passed' });
    assert.equal(restored.status, 200);
    versions = (await request('GET', `/api/session-rules/${proposal.id}/versions`)).data.versions;
    assert.equal(versions[0].criticGate, 'passed');
  });

  it('400s an out-of-enum criticGate on create, update, promote, and restore (SR-7K2P)', async () => {
    assert.equal((await request('POST', '/api/session-rules', { content: 'x', projectId: pid, criticGate: 'maybe' })).status, 400);
    assert.equal((await request('POST', '/api/session-rules/promote', { learningId, criticGate: 'maybe' })).status, 400);
    const created = (await request('POST', '/api/session-rules', { content: 'valid', projectId: pid })).data;
    assert.equal((await request('PUT', `/api/session-rules/${created.id}`, { content: 'y', criticGate: 'nope' })).status, 400);
    assert.equal((await request('POST', `/api/session-rules/${created.id}/restore`, { versionNo: 1, criticGate: 'nope' })).status, 400);
  });
});
