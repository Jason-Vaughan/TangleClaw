'use strict';

/*
 * The startup prompt service (#1825): validation, the redacted read, the
 * compare-and-set update with provenance, the fire scope rule (with an
 * external 404 for anything out of scope), idempotency by key, the single
 * active slot, the applied-once rule, and the typed `unsupported` answer that
 * is recorded and never falls back to typing into a pane.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const svc = require('../lib/startup-prompt');

const ACTIVE_STATES = ['pending', 'dispatching', 'indeterminate', 'accepted'];

/**
 * Fake lookups: projects 1 (target), 2 (a firer sharing group g1), 3 (a firer
 * in no shared group) and 4 (unlisted, in g1); session 10 in project 1 with
 * launch 100.
 * @param {object} [over] - Overrides.
 * @returns {object}
 */
function deps(over = {}) {
  const revisions = [{
    revision: 1, text: 'read your launch context: run tc start next', textDigest: 't1', policyDigest: 'p1',
    firerProjectIds: [2, 3], createdAt: 'now', createdByKind: 'seed', createdBy: null
  }];
  const fires = [];
  let inTx = 0;
  const d = {
    prompts: {
      transaction: (fn) => { inTx += 1; try { return fn(); } finally { inTx -= 1; } },
      current: () => revisions[revisions.length - 1],
      update: ({ text, firerProjectIds, expectedRevision, byKind, byName }) => {
        const cur = revisions[revisions.length - 1];
        if (cur.revision !== expectedRevision) return { ok: false, currentRevision: cur.revision };
        revisions.push({
          revision: cur.revision + 1, text, textDigest: `t${cur.revision + 1}`, policyDigest: `p${cur.revision + 1}`,
          firerProjectIds, createdAt: 'now', createdByKind: byKind, createdBy: byName
        });
        return { ok: true, prompt: revisions[revisions.length - 1] };
      },
      insertFire: (f) => {
        assert.ok(inTx > 0, 'a fire row is written inside the transaction');
        const row = { id: fires.length + 1, ...f };
        fires.push(row);
        return row;
      },
      getFireByKey: (k) => fires.find((f) => f.idempotencyKey === k) || null,
      getFireById: (id) => fires.find((f) => f.id === id) || null,
      updateFire: (id, patch) => {
        const f = fires.find((x) => x.id === id);
        if (!f) return { ok: false, reason: 'no such fire', fire: null };
        Object.assign(f, { outcome: patch.outcome, reasonCode: patch.reasonCode === undefined ? null : patch.reasonCode, reason: patch.reason || null });
        if (patch.engineThreadId) f.engineThreadId = patch.engineThreadId;
        if (patch.engineTurnId) f.engineTurnId = patch.engineTurnId;
        return { ok: true, fire: f };
      },
      activeFire: (seq) => fires.find((f) => f.sequenceId === seq && ACTIVE_STATES.includes(f.outcome)) || null,
      appliedFire: (seq, rev) => fires.find((f) => f.sequenceId === seq && f.promptRevision === rev && f.outcome === 'applied') || null
    },
    getProjectByName: (name) => ({ target: { id: 1 }, other: { id: 4 } })[name] || null,
    getProject: (id) => ([1, 2, 3, 4].includes(id) ? { id } : null),
    getSession: (id) => (id === 10 ? { id: 10, projectId: 1, engineId: 'codex', status: 'active' } : null),
    getLaunchBySession: (sid) => (sid === 10 ? { id: 100, sessionId: 10, launchId: 'bearer-L1', revision: 2, sourceManifest: { rules: [{ id: 7, source: 'project', revision: 3, contentHash: 'h7' }], handoffPublicationId: 'pub-1', handoffDigest: 'hd-1', renderContext: { projectName: 'target' } } } : null),
    listSteps: () => [{ id: 'identity', digest: 'd-i' }, { id: 'governance', digest: 'd-g' }, { id: 'state', digest: 'd-s' }, { id: 'task', digest: 'd-t' }],
    logActivity: () => {},
    acceptWaitMs: 50,
    getEngine: (id) => ({ id, capabilities: {} }),
    openChannel: () => null,
    groupsForProject: (pid) => ({ 1: [{ id: 'g1' }], 2: [{ id: 'g1' }], 3: [{ id: 'g9' }], 4: [{ id: 'g1' }] })[pid] || [],
    adapters: {},
    _fires: fires,
    _revisions: revisions,
    ...over
  };
  return d;
}

const OPERATOR = { kind: 'operator', projectId: null, groupIds: [] };
const FIRER_IN_GROUP = { kind: 'project', projectId: 2, groupIds: ['g1'] };
const FIRER_OUT_OF_GROUP = { kind: 'project', projectId: 3, groupIds: ['g9'] };
const UNLISTED_IN_GROUP = { kind: 'project', projectId: 4, groupIds: ['g1'] };

let keyN = 0;
/**
 * A fire request at session 10 / launch 100.
 * @param {object} caller - Resolved caller.
 * @param {object} [over] - Field overrides.
 * @returns {object}
 */
function req(caller, over = {}) {
  keyN += 1;
  return {
    projectName: 'target', sessionId: 10, sequenceId: 100, expectedRevision: 1,
    idempotencyKey: `key-${String(keyN).padStart(8, '0')}`,
    caller, clearance: caller.kind === 'operator' ? 'operator-verified' : 'project-binding',
    ...over
  };
}

describe('startup prompt service: validation', () => {
  it('accepts plain and multi-line text', async () => {
    assert.equal(svc.textProblem('run tc start next'), null);
    assert.equal(svc.textProblem('line one\nline two'), null);
  });

  it('counts the limit in UTF-8 bytes, not characters', async () => {
    assert.equal(svc.textProblem('a'.repeat(svc.MAX_PROMPT_BYTES)), null);
    assert.match(svc.textProblem('a'.repeat(svc.MAX_PROMPT_BYTES + 1)), /bytes/);
    // 2048 two-byte characters fit; one more does not.
    assert.equal(svc.textProblem('é'.repeat(svc.MAX_PROMPT_BYTES / 2)), null);
    assert.match(svc.textProblem('é'.repeat(svc.MAX_PROMPT_BYTES / 2 + 1)), /bytes/);
  });

  it('refuses empty text and every control character except LF', async () => {
    assert.match(svc.textProblem('   '), /empty/);
    assert.match(svc.textProblem(42), /string/);
    for (const c of ['\u001b', '\r', '\t', '\u0000', '\u007f', '\u0080', '\u009b', '\u009f']) {
      assert.match(svc.textProblem(`a${c}b`), /control/, JSON.stringify(c));
    }
    assert.equal(svc.textProblem('a b'), null, 'NBSP is not a control character');
  });

  it('refuses a malformed, repeated or unknown firer list', async () => {
    const d = deps();
    assert.equal(svc.firersProblem([2, 3], d), null);
    assert.match(svc.firersProblem('2', d), /array/);
    assert.match(svc.firersProblem([2, 2], d), /repeat/);
    assert.match(svc.firersProblem([2, '3'], d), /positive integer/);
    assert.match(svc.firersProblem([99], d), /do not exist: 99/);
    assert.match(svc.firersProblem(Array.from({ length: svc.MAX_FIRERS + 1 }, (_, i) => i + 1), d), /at most/);
  });
});

describe('startup prompt service: read', () => {
  it('the operator sees the whole firer list and who wrote the revision', async () => {
    const r = svc.read(OPERATOR, deps());
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.firerProjectIds, [2, 3]);
    assert.equal(r.body.updatedByKind, 'seed');
    assert.equal(r.body.textDigest, 't1');
    assert.equal(r.body.policyDigest, 'p1');
  });

  it('a project session sees the prompt and digests, but only whether it is listed itself', async () => {
    const listed = svc.read(FIRER_IN_GROUP, deps()).body;
    assert.equal(listed.callerListedAsFirer, true);
    assert.equal(listed.firerProjectIds, undefined, 'other projects\' authority is not disclosed');
    assert.equal(listed.text, 'read your launch context: run tc start next');
    assert.equal(svc.read(UNLISTED_IN_GROUP, deps()).body.callerListedAsFirer, false);
  });

  it('carries no launch-shaped field', async () => {
    for (const caller of [OPERATOR, FIRER_IN_GROUP]) {
      assert.ok(!Object.keys(svc.read(caller, deps()).body).some((k) => /launch/i.test(k)));
    }
  });
});

describe('startup prompt service: update', () => {
  const PROOF = { clearance: 'operator-verified', actor: 'rosie' };

  it('writes the full state as a new revision with the proof\'s provenance', async () => {
    const d = deps();
    const r = svc.update({ text: 'new', firerProjectIds: [2], expectedRevision: 1 }, PROOF, d);
    assert.equal(r.status, 200);
    assert.equal(r.body.revision, 2);
    assert.equal(r.body.updatedByKind, 'operator-verified');
    assert.equal(r.body.updatedBy, 'rosie');
    assert.deepEqual(r.body.firerProjectIds, [2]);
  });

  it('requires the firer list: a save states the whole prompt', async () => {
    const r = svc.update({ text: 'new', expectedRevision: 1 }, PROOF, deps());
    assert.equal(r.status, 400);
    assert.match(r.body.error, /firerProjectIds is required/);
  });

  it('refuses a stale revision with 409 and the current revision', async () => {
    const d = deps();
    svc.update({ text: 'new', firerProjectIds: [], expectedRevision: 1 }, PROOF, d);
    const r = svc.update({ text: 'lost', firerProjectIds: [], expectedRevision: 1 }, PROOF, d);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'STALE_STARTUP_PROMPT');
    assert.equal(r.body.currentRevision, 2);
  });

  it('refuses invalid input with 400 before writing', async () => {
    const d = deps();
    assert.equal(svc.update({ text: 'x', firerProjectIds: [] }, PROOF, d).body.code, 'STARTUP_PROMPT_INVALID');
    assert.equal(svc.update({ text: '', firerProjectIds: [], expectedRevision: 1 }, PROOF, d).status, 400);
    assert.equal(svc.update({ text: 'ok', firerProjectIds: [99], expectedRevision: 1 }, PROOF, d).status, 400);
    assert.equal(svc.update(null, PROOF, d).status, 400);
    assert.equal(d.prompts.current().revision, 1, 'nothing was written');
  });
});

describe('startup prompt service: who may fire', () => {
  const prompt = { firerProjectIds: [2, 3] };

  it('the operator may fire anywhere', async () => {
    assert.equal(svc.canFire(OPERATOR, 1, prompt, deps()), true);
  });

  it('a listed firer may fire only into a project it shares a group with', async () => {
    assert.equal(svc.canFire(FIRER_IN_GROUP, 1, prompt, deps()), true);
    assert.equal(svc.canFire(FIRER_OUT_OF_GROUP, 1, prompt, deps()), false);
  });

  it('sharing a group is not enough without being listed', async () => {
    assert.equal(svc.canFire(UNLISTED_IN_GROUP, 1, prompt, deps()), false);
  });

  it('master, unbound, invalid and missing callers may not fire', async () => {
    for (const kind of ['master', 'unbound', 'invalid']) {
      assert.equal(svc.canFire({ kind, projectId: 2, groupIds: ['g1'] }, 1, prompt, deps()), false, kind);
    }
    assert.equal(svc.canFire(null, 1, prompt, deps()), false);
  });

  it('the launch caller may fire only at itself: the exact session, in its own project, whatever the firer list says (F3)', () => {
    const self = svc.launchCaller({ sessionId: 10, projectId: 1 });
    assert.equal(self.kind, svc.LAUNCH_CALLER_KIND);
    assert.equal(svc.canFire(self, 1, { firerProjectIds: [] }, deps(), { sessionId: 10 }), true, 'no place on the list is needed');
    assert.equal(svc.canFire(self, 1, prompt, deps(), { sessionId: 11 }), false, 'another session');
    assert.equal(svc.canFire(self, 2, prompt, deps(), { sessionId: 10 }), false, 'another project');
    assert.equal(svc.canFire(self, 1, prompt, deps()), false, 'no target to prove against');
    assert.equal(svc.canFire({ kind: 'launch', projectId: 1, groupIds: [] }, 1, prompt, deps(), { sessionId: 10 }), false, 'a claim with no session');
  });

  it('no HTTP-derived access object can be the launch caller', () => {
    const { KINDS } = require('../lib/shared-docs-access');
    assert.ok(!Object.values(KINDS).includes(svc.LAUNCH_CALLER_KIND), `resolveAccess kinds: ${Object.values(KINDS).join(', ')}`);
  });
});

describe('startup prompt service: fire', () => {
  let d;
  beforeEach(() => { d = deps(); });

  it('an engine with no adapter gets a typed unsupported refusal, recorded with its evidence', async () => {
    const r = await svc.fire(req(OPERATOR), d);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'STARTUP_CONTROL_UNSUPPORTED');
    assert.equal(r.body.engine, 'codex');
    assert.equal(r.body.reasonCode, 'engine_declares_none');
    const f = d._fires[0];
    assert.equal(d._fires.length, 1);
    assert.equal(f.outcome, 'unsupported');
    assert.equal(f.callerKind, 'operator');
    assert.equal(f.callerClearance, 'operator-verified');
    assert.equal(f.promptRevision, 1);
    assert.equal(f.promptTextDigest, 't1');
    assert.equal(f.policyDigest, 'p1');
    assert.equal(f.projectId, 1);
  });

  it('an unreadable engine profile is a recorded unsupported, not an error', async () => {
    const broken = deps({ getEngine: () => { throw new Error('bad json'); } });
    const r = await svc.fire(req(OPERATOR), broken);
    assert.equal(r.status, 409);
    assert.equal(r.body.reasonCode, 'engine_profile_unreadable');
    assert.equal(broken._fires[0].outcome, 'unsupported');
  });

  it('a repeat of the same key returns the first record and records nothing new', async () => {
    const request = req(OPERATOR);
    const first = await svc.fire(request, d);
    const again = await svc.fire({ ...request }, d);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.fire.id, first.body.fire.id);
    assert.equal(d._fires.length, 1);
  });

  it('a new key after an unsupported outcome is a new attempt: unsupported is not a permanent key', async () => {
    await svc.fire(req(OPERATOR), d);
    await svc.fire(req(OPERATOR), d);
    assert.equal(d._fires.length, 2);
  });

  it('a key reused for a different target is refused', async () => {
    const request = req(OPERATOR);
    await svc.fire(request, d);
    d.getSession = (id) => ([10, 11].includes(id) ? { id, projectId: 1, engineId: 'codex', status: 'active' } : null);
    d.getLaunchBySession = (sid) => ({ id: sid * 10, sessionId: sid });
    const r = await svc.fire({ ...request, sessionId: 11, sequenceId: 110 }, d);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'IDEMPOTENCY_KEY_REUSED');
  });

  it('records the agent caller, its project and its binding clearance', async () => {
    await svc.fire(req(FIRER_IN_GROUP), d);
    assert.equal(d._fires[0].callerKind, 'project');
    assert.equal(d._fires[0].callerProjectId, 2);
    assert.equal(d._fires[0].callerClearance, 'project-binding');
  });

  it('the launch caller\'s attempt is recorded as launch / launch-automatic, attributed to the target project (F3)', async () => {
    const self = svc.launchCaller({ sessionId: 10, projectId: 1 });
    const r = await svc.fire(req(self, { clearance: 'whatever-the-caller-said' }), d);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'STARTUP_CONTROL_UNSUPPORTED', 'no adapter in this fixture: the unsupported row is the F4 record');
    assert.equal(d._fires.length, 1);
    assert.equal(d._fires[0].callerKind, 'launch');
    assert.equal(d._fires[0].callerClearance, 'launch-automatic', 'the clearance is the service\'s, never the caller\'s word');
    assert.equal(d._fires[0].callerProjectId, 1);
    assert.equal(d._fires[0].outcome, 'unsupported');
  });

  it('a launch caller naming another session or project is denied exactly like an unlisted firer', async () => {
    const other = svc.launchCaller({ sessionId: 11, projectId: 1 });
    const r = await svc.fire(req(other), d);
    assert.equal(r.status, 404);
    assert.equal(d._fires[0].outcome, 'denied');
    assert.equal(d._fires[0].callerKind, 'launch');
    const wrongProject = svc.launchCaller({ sessionId: 10, projectId: 4 });
    assert.equal((await svc.fire(req(wrongProject), d)).status, 404);
  });

  it('a pane gate that did not pass settles the durable intent blocked as pane_not_ready and never reaches the adapter (F1)', async () => {
    let adapterCalls = 0;
    const adapter = { installedVersion: () => '1.0.0', fire: () => { adapterCalls += 1; throw new Error('must not be reached'); } };
    d = deps({ adapters: { fake: adapter }, getEngine: (id) => ({ id, capabilities: { startupControl: { adapter: 'fake', channel: 'c', readiness: 'r', receipt: 'x', blockers: 'b', verifiedVersions: ['1.0.0'], evidence: { adapter: { verifiedOn: null, source: 's' }, channel: { verifiedOn: null, source: 's' }, readiness: { verifiedOn: null, source: 's' }, receipt: { verifiedOn: null, source: 's' }, blockers: { verifiedOn: null, source: 's' }, verifiedVersions: { verifiedOn: null, source: 's' } } } } }) });
    const self = svc.launchCaller({ sessionId: 10, projectId: 1 });
    const r = await svc.fire(req(self, { paneGate: { ready: false, reason: 'the at-rest marker never appeared' } }), d);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'STARTUP_FIRE_BLOCKED');
    assert.equal(r.body.reasonCode, 'pane_not_ready');
    assert.equal(adapterCalls, 0, 'adapter.fire is unreachable without a positive gate');
    assert.equal(d._fires.length, 1, 'the intent row is the audited attempt');
    assert.equal(d._fires[0].outcome, 'blocked');
    assert.equal(d._fires[0].reasonCode, 'pane_not_ready');
    assert.match(d._fires[0].reason, /the at-rest marker never appeared/);
    assert.ok(d._fires[0].payloadDigest, 'the intent was bound to the launch payload before it was settled');
    // The slot is free again: a human may Fire once the pane is up.
    assert.equal(d.prompts.activeFire(100), null);
  });

  it('a session that runs an admitted version is fired at after another was installed, and the other way round is refused (#4274)', async () => {
    let fired = 0;
    const evidence = { verifiedOn: null, source: 's' };
    const block = { adapter: 'fake', channel: 'c', readiness: 'r', receipt: 'x', blockers: 'b', verifiedVersions: ['1.0.0'] };
    block.evidence = Object.fromEntries(Object.keys(block).map((k) => [k, evidence]));
    /** A service whose session runs one version on a host that has another. */
    const world = (running, installed) => deps({
      getEngine: (id) => ({ id, capabilities: { startupControl: block } }),
      openChannel: (id) => (id === 10 ? { engineId: 'codex', adapter: 'fake', running } : null),
      adapters: { fake: {
        installedVersion: () => installed,
        recordedVersion: (channel) => channel.running,
        fire: (input) => {
          fired += 1;
          const row = input.onUpdate({ outcome: 'blocked', reasonCode: 'pane_not_ready', reason: 'reached the adapter' });
          return { accepted: Promise.resolve(row), settled: Promise.resolve(row) };
        }
      } }
    });
    const allowed = world('1.0.0', '2.0.0');
    await svc.fire(req(OPERATOR), allowed);
    assert.deepEqual([fired, allowed._fires[0].reason], [1, 'reached the adapter']);
    const refused = world('2.0.0', '1.0.0');
    await svc.fire(req(OPERATOR), refused);
    assert.deepEqual([fired, refused._fires[0].outcome, refused._fires[0].reasonCode], [1, 'unsupported', 'version_unverified']);
  });

  it('a positive pane gate reaches the adapter, and a gate result from anyone but the launch caller is ignored', async () => {
    let adapterCalls = 0;
    const adapter = {
      installedVersion: () => '1.0.0',
      fire: (input) => {
        adapterCalls += 1;
        input.onUpdate({ outcome: 'dispatching', reason: null, engineThreadId: 't' });
        const row = input.onUpdate({ outcome: 'accepted', reasonCode: null, reason: null });
        return { accepted: Promise.resolve(row), settled: Promise.resolve(row) };
      }
    };
    const block = { adapter: 'fake', channel: 'c', readiness: 'r', receipt: 'x', blockers: 'b', verifiedVersions: ['1.0.0'], evidence: Object.fromEntries(['adapter', 'channel', 'readiness', 'receipt', 'blockers', 'verifiedVersions'].map((k) => [k, { verifiedOn: null, source: 's' }])) };
    d = deps({ adapters: { fake: adapter }, getEngine: (id) => ({ id, capabilities: { startupControl: block } }) });
    const self = svc.launchCaller({ sessionId: 10, projectId: 1 });
    const ok = await svc.fire(req(self, { paneGate: { ready: true, reason: 'ready' } }), d);
    assert.equal(ok.status, 200);
    assert.equal(adapterCalls, 1);
    d = deps({ adapters: { fake: adapter }, getEngine: (id) => ({ id, capabilities: { startupControl: block } }) });
    const op = await svc.fire(req(OPERATOR, { paneGate: { ready: false, reason: 'spoofed' } }), d);
    assert.equal(op.status, 200, 'the operator\'s fire has no pane gate; the field is the launch caller\'s alone');
    assert.equal(adapterCalls, 2);

    // A person's fire goes out after a turn that was stopped in the pane, with the recovery's own row on top (#4317).
    d = deps({ adapters: { fake: adapter }, getEngine: (id) => ({ id, capabilities: { startupControl: block } }) });
    d._fires.push(
      { id: 90, idempotencyKey: 'launch-100-r1', sequenceId: 100, promptRevision: 1, outcome: 'interrupted', reasonCode: 'turn_interrupted', sessionId: 10 },
      { id: 91, idempotencyKey: 'launch-100-waiting-1-0a-end', sequenceId: 100, promptRevision: 1, outcome: 'blocked', reasonCode: 'turn_interrupted', sessionId: 10 }
    );
    assert.equal((await svc.fire(req(OPERATOR), d)).status, 200);
    assert.equal(adapterCalls, 3);
  });

  describe('what the adapter is given for a folder with no trust entry (#2186)', () => {
    const EVIDENCE = Object.fromEntries(['adapter', 'channel', 'readiness', 'receipt', 'blockers', 'verifiedVersions', 'remoteTrustPrompt'].map((k) => [k, { verifiedOn: null, source: 's' }]));
    const blockWith = (absentOn) => ({ adapter: 'fake', channel: 'c', readiness: 'r', receipt: 'x', blockers: 'b', verifiedVersions: ['1.0.0'], remoteTrustPrompt: { absentOn }, evidence: EVIDENCE });

    /**
     * A world whose adapter records what it was handed and settles at once.
     * @param {object} block - The startupControl block.
     * @param {object} [session] - The session record.
     * @param {object} [over] - Dependency overrides.
     * @returns {{d: object, inputs: object[], targets: object[]}}
     */
    const world = (block, session = { id: 10, projectId: 1, engineId: 'codex', status: 'active', tmuxSession: 'tc-target' }, over = {}) => {
      const inputs = [];
      const targets = [];
      const adapter = {
        installedVersion: () => '1.0.0',
        fire: (input) => {
          inputs.push(input);
          const row = input.onUpdate({ outcome: 'blocked', reasonCode: 'engine_not_ready', reason: 'r' });
          return { accepted: Promise.resolve(row), settled: Promise.resolve(row) };
        }
      };
      const d2 = deps({
        adapters: { fake: adapter },
        getEngine: (id) => ({ id, name: 'Fake', capabilities: { startupControl: block } }),
        getSession: (id) => (id === 10 ? session : null),
        wakeProfile: (id) => ({ engine: id, promptRe: /x/ }),
        paneWitness: async (target) => { targets.push(target); return { shown: true }; },
        ...over
      });
      return { d: d2, inputs, targets };
    };

    it('the operator\'s fire and the automatic fire are handed the same thing: the measured versions and a witness for this session\'s pane', async () => {
      for (const caller of [OPERATOR, svc.launchCaller({ sessionId: 10, projectId: 1 })]) {
        const w = world(blockWith(['1.0.0']));
        await svc.fire(req(caller, caller.kind === 'operator' ? {} : { paneGate: { ready: true, reason: 'ready' } }), w.d);
        assert.equal(w.inputs.length, 1, caller.kind);
        const given = w.inputs[0].trustException;
        assert.deepEqual(given.absentOn, ['1.0.0'], caller.kind);
        assert.equal(typeof given.witness, 'function', caller.kind);
        assert.deepEqual(await given.witness({ headerRe: /h/, startingRe: /s/ }), { shown: true });
        assert.equal(w.targets.length, 1);
        assert.equal(w.targets[0].tmuxName, 'tc-target');
        assert.equal(w.targets[0].engineProfile.name, 'Fake');
        assert.deepEqual(w.targets[0].wakeProfile.engine, 'codex');
        assert.deepEqual(String(w.targets[0].headerRe), '/h/', 'the adapter\'s own header patterns reach the witness');
      }
    });

    it('the pane id the adapter names (the one its channel recorded at launch) reaches the witness', async () => {
      const w = world(blockWith(['1.0.0']));
      await svc.fire(req(OPERATOR), w.d);
      await w.inputs[0].trustException.witness({ paneId: '%7', paneServer: '4242.1790431343', headerRe: /h/ });
      assert.equal(w.targets[0].paneId, '%7');
      assert.equal(w.targets[0].paneServer, '4242.1790431343', 'with the tmux server that issued it');
      assert.equal(w.targets[0].tmuxName, 'tc-target', 'and the session is still the fire service\'s to name');
    });

    it('the adapter cannot redirect the witness to another pane or profile', async () => {
      const w = world(blockWith(['1.0.0']));
      await svc.fire(req(OPERATOR), w.d);
      await w.inputs[0].trustException.witness({ tmuxName: 'tc-someone-else', engineProfile: { name: 'Other' }, wakeProfile: { engine: 'other' }, headerRe: /h/ });
      assert.equal(w.targets[0].tmuxName, 'tc-target');
      assert.equal(w.targets[0].engineProfile.name, 'Fake');
      assert.equal(w.targets[0].wakeProfile.engine, 'codex');
    });

    it('an engine that records no measured version hands over an empty list: the block stays in force', async () => {
      // The second block declares no such fact at all, as every engine but Codex does.
      const undeclared = blockWith([]);
      delete undeclared.remoteTrustPrompt;
      undeclared.evidence = Object.fromEntries(Object.entries(EVIDENCE).filter(([k]) => k !== 'remoteTrustPrompt'));
      for (const block of [blockWith([]), undeclared]) {
        const w = world(block);
        await svc.fire(req(OPERATOR), w.d);
        assert.deepEqual(w.inputs[0].trustException.absentOn, []);
      }
    });

    it('the adapter gets a copy of the list, so it cannot widen the profile\'s', async () => {
      const block = blockWith(['1.0.0']);
      const w = world(block);
      await svc.fire(req(OPERATOR), w.d);
      w.inputs[0].trustException.absentOn.push('9.9.9');
      assert.deepEqual(block.remoteTrustPrompt.absentOn, ['1.0.0']);
    });

    it('a session with no pane gets no witness, and the pane is never read', async () => {
      const w = world(blockWith(['1.0.0']), { id: 10, projectId: 1, engineId: 'codex', status: 'active' });
      await svc.fire(req(OPERATOR), w.d);
      assert.equal(w.inputs[0].trustException.witness, undefined);
      assert.deepEqual(w.targets, []);
    });
  });

  it('an out-of-scope target answers exactly like a missing one, and the denial is recorded', async () => {
    const denied = await svc.fire(req(UNLISTED_IN_GROUP), d);
    const missing = await svc.fire(req(UNLISTED_IN_GROUP, { sessionId: 12 }), d);
    assert.equal(denied.status, 404);
    assert.equal(denied.body.code, 'SESSION_NOT_FOUND');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, denied.body.code);
    assert.equal(d._fires.length, 1, 'only the real target\'s denial is recorded');
    assert.equal(d._fires[0].outcome, 'denied');
    assert.equal(d._fires[0].reasonCode, 'fire_scope_denied');
    assert.equal((await svc.fire(req(FIRER_OUT_OF_GROUP), d)).status, 404);
  });

  it('refuses an unknown project or a session that is not active in it', async () => {
    assert.equal((await svc.fire(req(OPERATOR, { projectName: 'nope' }), d)).body.code, 'SESSION_NOT_FOUND');
    assert.equal((await svc.fire(req(OPERATOR, { sessionId: 11 }), d)).body.code, 'SESSION_NOT_FOUND');
    assert.equal((await svc.fire(req(OPERATOR, { projectName: 'other' }), d)).body.code, 'SESSION_NOT_FOUND');
    const ended = deps({ getSession: () => ({ id: 10, projectId: 1, engineId: 'codex', status: 'ended' }) });
    assert.equal((await svc.fire(req(OPERATOR), ended)).body.code, 'SESSION_NOT_FOUND');
  });

  it('refuses a launch that is not the session\'s current one', async () => {
    const r = await svc.fire(req(OPERATOR, { sequenceId: 99 }), d);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'LAUNCH_NOT_CURRENT');
    assert.equal(d._fires.length, 0);
  });

  it('refuses a stale prompt revision', async () => {
    const r = await svc.fire(req(OPERATOR, { expectedRevision: 2 }), d);
    assert.equal(r.body.code, 'STALE_STARTUP_PROMPT');
    assert.equal(r.body.currentRevision, 1);
  });

  it('never injects an applied revision into the same launch again', async () => {
    d._fires.push({ id: 90, idempotencyKey: 'x', sequenceId: 100, promptRevision: 1, outcome: 'applied', sessionId: 10 });
    const r = await svc.fire(req(OPERATOR), d);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'STARTUP_PROMPT_ALREADY_APPLIED');
  });

  it('refuses while another fire is active on the launch, for every active state', async () => {
    for (const outcome of ACTIVE_STATES) {
      const dd = deps();
      dd._fires.push({ id: 91, idempotencyKey: 'y', sequenceId: 100, promptRevision: 1, outcome, sessionId: 10 });
      const r = await svc.fire(req(OPERATOR), dd);
      assert.equal(r.body.code, 'STARTUP_FIRE_IN_FLIGHT', outcome);
    }
  });

  it('refuses a malformed idempotency key or non-integer targets', async () => {
    assert.equal((await svc.fire(req(OPERATOR, { idempotencyKey: 'short' }), d)).status, 400);
    assert.equal((await svc.fire(req(OPERATOR, { idempotencyKey: 'has space in it' }), d)).status, 400);
    assert.equal((await svc.fire(req(OPERATOR, { idempotencyKey: undefined }), d)).status, 400);
    assert.equal((await svc.fire(req(OPERATOR, { sessionId: '10' }), d)).status, 400);
  });

  it('a registered adapter that cannot dispatch is refused with 501, and nothing is recorded or touched', async () => {
    const block = { adapter: 'fake', channel: 'c', readiness: 'r', receipt: 'x', blockers: 'b', verifiedVersions: ['1'] };
    block.evidence = Object.fromEntries(Object.keys(block).map((k) => [k, { verifiedOn: null, source: 's' }]));
    const supported = deps({
      getEngine: (id) => ({ id, capabilities: { startupControl: block } }),
      adapters: { fake: { installedVersion: () => '1' } }
    });
    const r = await svc.fire(req(OPERATOR), supported);
    assert.equal(r.status, 501);
    assert.equal(r.body.code, 'STARTUP_CONTROL_DISPATCH_UNAVAILABLE');
    assert.equal(supported._fires.length, 0);
  });

  /**
   * A supported engine whose adapter is a scripted fake.
   * @param {(input: object) => {accepted: Promise, settled: Promise}} fireImpl - The fake fire.
   * @returns {object} deps
   */
  function supportedDeps(fireImpl) {
    const block = { adapter: 'fake', channel: 'c', readiness: 'r', receipt: 'x', blockers: 'b', verifiedVersions: ['1'] };
    block.evidence = Object.fromEntries(Object.keys(block).map((k) => [k, { verifiedOn: null, source: 's' }]));
    return deps({
      getEngine: (id) => ({ id, capabilities: { startupControl: block } }),
      adapters: { fake: { installedVersion: () => '1', fire: fireImpl } }
    });
  }

  it('a dispatching adapter gets a durable pending intent first, the launch-bound payload, and the route answers the row as the adapter left it', async () => {
    let seen = null;
    const d = supportedDeps((input) => {
      seen = input;
      assert.equal(d._fires[0].outcome, 'pending', 'the intent row exists before the adapter runs');
      const row = input.onUpdate({ outcome: 'dispatching', engineThreadId: 'T' });
      assert.equal(row.outcome, 'dispatching');
      const accepted = Promise.resolve(input.onUpdate({ outcome: 'accepted', engineTurnId: 'U' }));
      return { accepted, settled: accepted.then(() => new Promise((resolve) => setTimeout(() => resolve(input.onUpdate({ outcome: 'applied' })), 20))) };
    });
    const r = await svc.fire(req(OPERATOR), d);
    assert.equal(r.status, 200);
    assert.equal(r.body.fire.outcome, 'accepted', 'answered at acceptance, before the watch settles');
    assert.equal(seen.sequenceId, 100);
    assert.equal(seen.promptText, 'read your launch context: run tc start next');
    assert.equal(seen.promptTextDigest, 't1');
    assert.match(seen.payloadDigest, /^[0-9a-f]{64}$/);
    const row = d._fires[0];
    assert.equal(row.payloadDigest, seen.payloadDigest);
    assert.ok(!JSON.stringify(row.payload).includes('bearer-L1'), 'the launch bearer is hashed in, never stored');
    assert.equal(row.payload.roleAssignmentSource, 'project-binding+session-rules+handoff');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(d._fires[0].outcome, 'applied', 'the watch settled in the background');
  });

  it('a pre-send blocker answers 409 STARTUP_FIRE_BLOCKED and frees the launch for another fire', async () => {
    const d = supportedDeps((input) => {
      const row = input.onUpdate({ outcome: 'blocked', reasonCode: 'trust_required', reason: 'not trusted' });
      return { accepted: Promise.resolve(row), settled: Promise.resolve(row) };
    });
    const first = await svc.fire(req(OPERATOR), d);
    assert.equal(first.status, 409);
    assert.equal(first.body.code, 'STARTUP_FIRE_BLOCKED');
    assert.equal(first.body.reasonCode, 'trust_required');
    const second = await svc.fire(req(OPERATOR), d);
    assert.equal(second.status, 409, 'a new fire is decided afresh');
    assert.equal(second.body.code, 'STARTUP_FIRE_BLOCKED');
    assert.equal(d._fires.length, 2, 'blocked released the slot, so the second attempt was recorded');
  });

  it('an adapter that throws before sending fails the fire as channel_lost, with the intent recorded', async () => {
    const d = supportedDeps(() => { throw new Error('boom'); });
    const r = await svc.fire(req(OPERATOR), d);
    assert.equal(r.status, 200);
    assert.equal(r.body.fire.outcome, 'failed');
    assert.equal(r.body.fire.reasonCode, 'channel_lost');
  });

  it('an indeterminate fire is reconciled on the version its session runs, whatever is installed now (#4274)', async () => {
    let reconciled = 0;
    const d = supportedDeps(() => { throw new Error('should not fire'); });
    Object.assign(d.adapters.fake, {
      installedVersion: () => '9.9.9', recordedVersion: () => '1',
      reconcile: () => { reconciled += 1; return Promise.resolve(); }
    });
    d.openChannel = () => ({ engineId: 'codex', adapter: 'fake' });
    d._fires.push({ id: 1, idempotencyKey: 'old-key-00000001', projectId: 1, sessionId: 10, sequenceId: 100, promptRevision: 1, outcome: 'indeterminate', reasonCode: 'send_unconfirmed', engineThreadId: 'T', payloadDigest: 'x'.repeat(64) });
    await svc.fire(req(OPERATOR), d);
    assert.equal(reconciled, 1);
  });

  it('an indeterminate fire is reconciled before a new fire is decided, and stays in the way until it settles', async () => {
    let reconciled = 0;
    const d = supportedDeps(() => { throw new Error('should not fire'); });
    d.adapters.fake.reconcile = ({ fire, onUpdate }) => { reconciled += 1; return Promise.resolve(onUpdate({ outcome: 'failed', reasonCode: 'send_unconfirmed', reason: 'absent' })); };
    d._fires.push({ id: 1, idempotencyKey: 'old-key-00000001', projectId: 1, sessionId: 10, sequenceId: 100, promptRevision: 1, outcome: 'indeterminate', reasonCode: 'send_unconfirmed', engineThreadId: 'T', payloadDigest: 'x'.repeat(64) });
    d.adapters.fake.fire = (input) => { const row = input.onUpdate({ outcome: 'blocked', reasonCode: 'engine_not_ready', reason: 'r' }); return { accepted: Promise.resolve(row), settled: Promise.resolve(row) }; };
    const r = await svc.fire(req(OPERATOR), d);
    assert.equal(reconciled, 1);
    assert.equal(d._fires[0].outcome, 'failed', 'the old fire was settled from the record');
    assert.equal(r.body.code, 'STARTUP_FIRE_BLOCKED', 'and the new fire was then decided');
  });
});

describe('startup prompt service: the launch-start payload (E8)', () => {
  const crypto = require('node:crypto');
  const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
  const launch = { id: 100, launchId: 'bearer-L1', revision: 2, sourceManifest: { rules: [{ id: 9, source: 'project', revision: 1, contentHash: 'h9' }, { id: 7, source: 'project', revision: 3, contentHash: 'h7' }], handoffPublicationId: 'pub-1', handoffDigest: 'hd-1', renderContext: { projectName: 'target' } } };
  const prompt = { revision: 4, textDigest: 'td', policyDigest: 'pd' };
  const d = { listSteps: () => [{ id: 'identity', digest: 'd-i' }, { id: 'governance', digest: 'd-g' }, { id: 'state', digest: 'd-s' }, { id: 'task', digest: 'd-t' }] };

  it('hashes domain-separated, versioned canonical objects from the frozen snapshot, and never stores the bearer', () => {
    const { stored, digest } = svc.buildLaunchPayload({ launch, session: { id: 10 }, project: { id: 1 }, prompt }, d);
    assert.equal(stored.primingPactDigest, sha(svc.canonicalJson({ kind: 'startup-priming-pact', version: 1, launchRevision: 2, steps: { identity: 'd-i', governance: 'd-g', state: 'd-s', task: 'd-t' } })));
    assert.deepEqual(stored.roleAssignment, {
      kind: 'startup-role-assignment', version: 1, projectId: 1, projectName: 'target', roleKind: 'project-bound',
      ruleFingerprints: [{ id: 7, source: 'project', revision: 3, contentHash: 'h7' }, { id: 9, source: 'project', revision: 1, contentHash: 'h9' }],
      handoffPublicationId: 'pub-1', handoffDigest: 'hd-1'
    });
    assert.equal(stored.roleAssignmentRevision, sha(svc.canonicalJson(stored.roleAssignment)));
    assert.equal(stored.roleAssignmentSource, 'project-binding+session-rules+handoff');
    assert.equal(stored.canonVersion, svc.PAYLOAD_CANON_VERSION);
    assert.equal(stored.launchId, undefined);
    assert.ok(!JSON.stringify(stored).includes('bearer-L1'));
    const full = { ...stored, launchId: 'bearer-L1' };
    delete full.roleAssignment;
    assert.equal(digest, sha(svc.canonicalJson(full)), 'the digest covers the payload WITH the bearer');
    const again = svc.buildLaunchPayload({ launch, session: { id: 10 }, project: { id: 1 }, prompt }, d);
    assert.equal(again.digest, digest, 'deterministic');
    const other = svc.buildLaunchPayload({ launch: { ...launch, launchId: 'bearer-L2' }, session: { id: 10 }, project: { id: 1 }, prompt }, d);
    assert.notEqual(other.digest, digest, 'a different launch is a different digest');
  });

  it('reads nothing live: missing steps and an absent manifest hash as explicit nulls', () => {
    const { stored } = svc.buildLaunchPayload({ launch: { id: 1, launchId: 'x', revision: 1, sourceManifest: null }, session: { id: 10 }, project: { id: 1 }, prompt }, { listSteps: () => { throw new Error('unreadable'); } });
    assert.deepEqual(stored.stepDigests, { identity: null, governance: null, state: null, task: null });
    assert.deepEqual(stored.roleAssignment.ruleFingerprints, []);
    assert.equal(stored.roleAssignment.handoffPublicationId, null);
    assert.equal(stored.roleAssignment.projectName, null);
  });

  it('canonical JSON sorts keys at every depth', () => {
    assert.equal(svc.canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
  });
});

describe('startup prompt service: the launch gate, its sentence and the automatic fire (#2059)', () => {
  const BLOCK = { adapter: 'fake', channel: 'c', readiness: 'r', receipt: 'x', blockers: 'b', verifiedVersions: ['1.0.0'], evidence: Object.fromEntries(['adapter', 'channel', 'readiness', 'receipt', 'blockers', 'verifiedVersions'].map((k) => [k, { verifiedOn: null, source: 's' }])) };
  const SESSION = { id: 10, projectId: 1, engineId: 'codex', status: 'active', tmuxSession: 'tc-target' };
  const self = svc.launchCaller({ sessionId: 10, projectId: 1 });

  /**
   * A world whose adapter records what it was handed, for a fire and for a launch gate.
   * @param {object} [over] - Dependency overrides.
   * @param {object} [adapterOver] - Adapter overrides.
   * @returns {{d: object, fires: object[], gates: object[], witnessed: object[]}}
   */
  const world = (over = {}, adapterOver = {}) => {
    const fires = [];
    const gates = [];
    const witnessed = [];
    const adapter = {
      installedVersion: () => '1.0.0',
      fire: (input) => {
        fires.push(input);
        const row = input.onUpdate({ outcome: 'blocked', reasonCode: 'engine_not_ready', reason: 'r' });
        return { accepted: Promise.resolve(row), settled: Promise.resolve(row) };
      },
      awaitLaunchReady: async (input, adapterDeps) => { gates.push({ input, adapterDeps }); return { ready: true }; },
      ...adapterOver
    };
    const d = deps({
      adapters: { fake: adapter },
      getEngine: (id) => ({ id, name: 'Fake', capabilities: { startupControl: BLOCK } }),
      getSession: (id) => (id === 10 ? SESSION : null),
      wakeProfile: (id) => ({ engine: id, promptRe: /x/ }),
      paneWitness: async (target, seams) => { witnessed.push({ target, seams, reads: 2 }); return { shown: true }; },
      paneWitnessOnce: async (target, seams) => { witnessed.push({ target, seams, reads: 1 }); return { shown: true }; },
      ...over
    });
    return { d, fires, gates, witnessed };
  };

  /**
   * Fire as the launch with a gate result, and return the stored reason.
   * @param {object} paneGate - The bootstrap's gate result.
   * @returns {Promise<{r: object, row: object, w: object}>}
   */
  const settle = async (paneGate) => {
    const w = world();
    const r = await svc.fire(req(self, { paneGate }), w.d);
    return { r, row: w.d._fires[0], w };
  };

  describe('the pane_not_ready sentence for a gate the adapter proved', () => {
    it('a pane SEEN not ready: the last observation, then what the operator does', async () => {
      const { r, row, w } = await settle({ ready: false, proof: 'adapter', unavailable: false, reason: 'the pane was not seen at an empty composer: the composer holds typed text', remedy: 'Press Fire startup prompt once the pane shows an empty composer.' });
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'STARTUP_FIRE_BLOCKED');
      assert.equal(row.outcome, 'blocked');
      assert.equal(row.reasonCode, 'pane_not_ready');
      assert.equal(row.reason, 'the pane was not seen ready within the launch window, so nothing was sent: the pane was not seen at an empty composer: the composer holds typed text. Press Fire startup prompt once the pane shows an empty composer.');
      assert.equal(w.fires.length, 0, 'the adapter is never asked to send');
      assert.equal(w.d._fires.length, 1, 'exactly one row');
      assert.equal(w.d.prompts.activeFire(100), null, 'and the slot is free for a Fire by hand');
    });

    it('a proof that could not be made says it was UNAVAILABLE, and never that the pane was seen', async () => {
      for (const reason of ['the pane could not be read', 'the app-server did not answer', 'the engine adapter did not answer the launch-readiness read in time']) {
        const { row } = await settle({ ready: false, proof: 'adapter', unavailable: true, reason });
        assert.equal(row.reasonCode, 'pane_not_ready');
        assert.equal(row.reason, `the proof that the pane was ready was unavailable, so nothing was sent: ${reason}. Press Fire startup prompt once the pane shows an empty composer.`);
        assert.ok(!/was not seen ready|did not become ready/.test(row.reason), reason);
      }
    });

    it('the adapter\'s own remedy is used when it gives one, and a whole sentence replaces both lead-ins', async () => {
      let { row } = await settle({ ready: false, proof: 'adapter', unavailable: true, reason: 'the session\'s pane is not the pane this launch created', remedy: 'This does not clear by itself: relaunch the session.' });
      assert.ok(row.reason.endsWith('the session\'s pane is not the pane this launch created. This does not clear by itself: relaunch the session.'));
      ({ row } = await settle({ ready: false, proof: 'adapter', unavailable: false, reason: 'x', whole: 'The engine profile in force declares no starting pattern. Restore it, then Fire again.' }));
      assert.equal(row.reason, 'The engine profile in force declares no starting pattern. Restore it, then Fire again.');
    });

    it('a long observation is shortened in the middle: the stored reason fits and keeps the sentence the operator acts on', async () => {
      const { row } = await settle({ ready: false, proof: 'adapter', unavailable: false, reason: 'seen '.repeat(200) });
      assert.equal(row.reason.length, 500);
      assert.ok(row.reason.includes('…'));
      assert.ok(row.reason.endsWith('Press Fire startup prompt once the pane shows an empty composer.'));
    });

    it('the marker gate\'s result keeps its sentence, word for word', async () => {
      const { row } = await settle({ ready: false, reason: 'the at-rest marker never appeared' });
      assert.equal(row.reason, 'the pane did not become ready within the launch window, so nothing was sent: the at-rest marker never appeared');
    });
  });

  describe('the adapter is told, outright, that a fire is the launch\'s automatic one', () => {
    it('the launch caller\'s fire carries automatic: true and the witness; an operator\'s and a project firer\'s carry neither', async () => {
      let w = world();
      await svc.fire(req(self, { paneGate: { ready: true, reason: 'ready', proof: 'adapter' } }), w.d);
      assert.equal(w.fires[0].automatic, true);
      assert.equal(typeof w.fires[0].paneWitness, 'function');
      assert.equal(w.fires[0].paneWitness, w.fires[0].trustException.witness, 'the same witness the allowance is given');
      for (const caller of [OPERATOR, FIRER_IN_GROUP]) {
        w = world();
        await svc.fire(req(caller), w.d);
        assert.equal(w.fires.length, 1, caller.kind);
        assert.equal('automatic' in w.fires[0], false, caller.kind);
        assert.equal('paneWitness' in w.fires[0], false, caller.kind);
      }
    });

    it('a request cannot claim it: the flag comes from the caller kind the service resolved, not from the input', async () => {
      const w = world();
      await svc.fire(req(OPERATOR, { automatic: true, paneWitness: async () => ({ shown: true }) }), w.d);
      assert.equal('automatic' in w.fires[0], false);
    });
  });

  describe('the pane witness the service builds', () => {
    it('asks for one read only when the adapter says single, and never passes that word on to the witness', async () => {
      const w = world();
      await svc.fire(req(OPERATOR), w.d);
      const witness = w.fires[0].trustException.witness;
      await witness({ headerRe: /h/ });
      await witness({ headerRe: /h/, single: true });
      await witness({ headerRe: /h/, single: 'yes' });
      assert.deepEqual(w.witnessed.map((x) => x.reads), [2, 1, 2]);
      for (const x of w.witnessed) assert.equal('single' in x.target, false);
      assert.equal(w.witnessed[1].target.tmuxName, 'tc-target');
    });

    it('marks a pane it could not PIN or READ as unavailable, and leaves a pane it read and refused alone', async () => {
      const boom = new Error('no server running');
      /**
       * A witness that uses the seams it is handed, as the real one does.
       * @param {string} step - Which tmux call it makes.
       * @returns {Function}
       */
      const using = (step) => async (target, seams) => {
        try {
          if (step === 'pin') seams.pin(target.tmuxName);
          if (step === 'read') seams.read(target.tmuxName, '%7', 'srv');
        } catch {
          return { shown: false, dialog: null, why: 'the pane could not be read' };
        }
        return { shown: false, dialog: null, why: 'the composer holds typed text' };
      };
      const cases = [
        ['pin', { panePin: () => { throw boom; }, paneRead: () => ({}) }, true],
        ['read', { panePin: () => '%7', paneRead: () => { throw boom; } }, true],
        ['read', { panePin: () => '%7', paneRead: () => ({}) }, false]
      ];
      for (const [step, tmux, unavailable] of cases) {
        for (const single of [false, true]) {
          const w = world({ ...tmux, paneWitness: using(step), paneWitnessOnce: using(step) });
          await svc.fire(req(OPERATOR), w.d);
          const seen = await w.fires[0].trustException.witness({ single });
          assert.equal(seen.unavailable === true, unavailable, `${step} ${single}`);
          assert.equal(seen.shown, false);
        }
      }
    });

    it('a shown pane is never marked, and a deployment with no one-read witness says the pane could not be consulted', async () => {
      let w = world({ panePin: () => '%7', paneRead: () => ({}) });
      await svc.fire(req(OPERATOR), w.d);
      assert.deepEqual(await w.fires[0].trustException.witness({ single: true }), { shown: true });
      w = world({ paneWitnessOnce: undefined });
      await svc.fire(req(OPERATOR), w.d);
      assert.deepEqual(await w.fires[0].trustException.witness({ single: true }), { shown: false, dialog: null, why: 'this session\'s pane could not be consulted', unavailable: true });
    });

    it('the real witnesses are wired: two reads for the gate, one for the last look, over tmux\'s own pin and read', () => {
      for (const name of ['paneWitness', 'paneWitnessOnce', 'panePin', 'paneRead']) assert.equal(typeof svc.DEFAULT_DEPS[name], 'function', name);
    });
  });

  describe('the whole chain: the bootstrap, this service, the facade and an adapter, with only the adapter stubbed', () => {
    const launchBootstrap = require('../lib/launch-bootstrap');
    const paneWitness = require('../lib/pane-witness');
    const REAL = { ...launchBootstrap._internal };

    /**
     * Real pane witnesses over deterministic tmux seams, plus an adapter that
     * asks them both at the launch gate and immediately before its fire.
     * @param {string} pinnedPane - The sole pane the authorized server reports.
     * @returns {{w: object, pins: object[], reads: object[], observations: object[]}}
     */
    const paneWorld = (pinnedPane) => {
      const pins = [];
      const reads = [];
      const observations = [];
      const target = { paneId: '%7', paneServer: 'tcc-authorized', headerRe: null, startingRe: null };
      const realWitness = (single) => async (asked, seams) => {
        const common = { ...seams, composerEmpty: () => true };
        return single
          ? paneWitness.composerShownOnce(asked, common)
          : paneWitness.composerShown(asked, { ...common, sleep: async () => {}, gapMs: 0 });
      };
      const panePin = (name, server) => {
        pins.push({ name, server });
        // A same-named attach proxy exists on the default server. Only the
        // launch-created pane lives on the TCC-authorized server.
        return server === 'tcc-authorized' ? pinnedPane : '%99';
      };
      const paneRead = (name, paneId, server) => {
        reads.push({ name, paneId, server });
        return { paneId, height: 1, x: 1, y: 0, rows: ['x'] };
      };
      const adapter = {
        awaitLaunchReady: async (input) => {
          const seen = await input.witness(target);
          observations.push(seen);
          return seen.shown === true
            ? { ready: true }
            : { ready: false, unavailable: seen.lasting === true, observation: seen.why, remedy: seen.lasting === true ? 'This does not clear by itself: relaunch the session.' : 'Relaunch the session.' };
        },
        fire: (input) => {
          const settled = input.paneWitness({ ...target, single: true }).then((seen) => {
            observations.push(seen);
            return input.onUpdate({ outcome: 'blocked', reasonCode: 'engine_not_ready', reason: 'test adapter stopped after the last-look witness' });
          });
          return { accepted: settled, settled };
        }
      };
      const w = world({ panePin, paneRead, paneWitness: realWitness(false), paneWitnessOnce: realWitness(true) }, adapter);
      return { w, pins, reads, observations };
    };

    /**
     * Bootstrap session 10 as a native launch through the real modules.
     * @param {object} w - From `world`.
     * @returns {Promise<{outcome: string, markerAsks: number}>}
     */
    const bootstrapThrough = async (w) => {
      let markerAsks = 0;
      launchBootstrap.reset();
      Object.assign(launchBootstrap._internal, {
        getSequence: () => ({ id: 100, sessionId: 10 }),
        currentPrompt: () => w.d.prompts.current(),
        launchGate: (launch) => svc.launchGate(launch, w.d),
        awaitPaneReady: async () => { markerAsks += 1; return { gated: true, ready: true }; },
        fire: (input) => svc.fire(input, w.d),
        logActivity: () => {}
      });
      try {
        const outcome = await launchBootstrap.bootstrap({ sessionId: 10, projectId: 1, projectName: 'target', tmuxName: 'tc-target', engineId: 'codex', hasSequence: true, startupDelivery: 'native' });
        return { outcome, markerAsks };
      } finally {
        Object.assign(launchBootstrap._internal, REAL);
        launchBootstrap.reset();
      }
    };

    it('an adapter that proves the pane ready gets the one automatic fire, told it is automatic, and the marker gate is never asked', async () => {
      const w = world();
      const { outcome, markerAsks } = await bootstrapThrough(w);
      assert.equal(outcome, 'not-sent', 'this adapter\'s fire answers blocked: the point is that it was reached');
      assert.equal(markerAsks, 0);
      assert.equal(w.gates.length, 1);
      assert.equal(w.fires.length, 1);
      assert.equal(w.fires[0].automatic, true);
      assert.equal(w.d._fires.length, 1);
    });

    it('forwards the launch server through delegated fire witnesses, ignoring a same-named default-server attach proxy', async () => {
      const { w, pins, reads, observations } = paneWorld('%7');
      const { outcome, markerAsks } = await bootstrapThrough(w);
      assert.equal(outcome, 'not-sent');
      assert.equal(markerAsks, 0);
      assert.equal(w.d._fires.length, 1, 'startup_prompt.fire was reached exactly once');
      assert.deepEqual(observations, [{ shown: true }, { shown: true }], 'the gate and the last look both witness the launch pane');
      assert.ok(pins.length >= 2);
      assert.ok(pins.every((pin) => pin.name === 'tc-target' && pin.server === 'tcc-authorized'));
      assert.ok(reads.length >= 3);
      assert.ok(reads.every((read) => read.server === 'tcc-authorized' && read.paneId === '%7'));
    });

    it('refuses a different sole pane on the authorized server as lasting and never reaches the delegated send', async () => {
      const { w, pins, reads, observations } = paneWorld('%8');
      const { outcome, markerAsks } = await bootstrapThrough(w);
      assert.equal(outcome, 'not-sent');
      assert.equal(markerAsks, 0);
      assert.deepEqual(observations, [{ shown: false, dialog: null, why: 'the session\'s pane is not the pane this launch created', lasting: true }]);
      assert.deepEqual(pins, [{ name: 'tc-target', server: 'tcc-authorized' }]);
      assert.deepEqual(reads, [], 'a stale pane is refused before any frame is read');
      assert.equal(w.d._fires.length, 1);
      assert.equal(w.d._fires[0].reasonCode, 'pane_not_ready');
      assert.equal(w.fires.length, 0, 'the adapter fire was never entered');
    });

    it('a pane the adapter could not read ends as ONE blocked row saying the proof was unavailable, with the marker gate never asked and the adapter never asked to send', async () => {
      const w = world({}, { awaitLaunchReady: async () => ({ ready: false, unavailable: true, observation: 'the pane could not be read', remedy: 'Press Fire startup prompt once the pane shows an empty composer.' }) });
      const { outcome, markerAsks } = await bootstrapThrough(w);
      assert.equal(outcome, 'not-sent');
      assert.equal(markerAsks, 0);
      assert.equal(w.fires.length, 0);
      assert.equal(w.d._fires.length, 1);
      assert.equal(w.d._fires[0].reasonCode, 'pane_not_ready');
      assert.equal(w.d._fires[0].reason, 'the proof that the pane was ready was unavailable, so nothing was sent: the pane could not be read. Press Fire startup prompt once the pane shows an empty composer.');
    });

    it('an adapter that throws is the same: unknown, unavailable, one blocked row, no marker', async () => {
      const w = world({}, { awaitLaunchReady: async () => { throw new Error('socket /private/secret gone'); } });
      const { outcome, markerAsks } = await bootstrapThrough(w);
      assert.equal(outcome, 'not-sent');
      assert.equal(markerAsks, 0);
      assert.equal(w.d._fires.length, 1);
      assert.match(w.d._fires[0].reason, /^the proof that the pane was ready was unavailable, so nothing was sent: the engine adapter failed while reading launch readiness\. /);
      assert.ok(!w.d._fires[0].reason.includes('/private/secret'));
    });

    it('an adapter with no such read: the marker gate is asked, and its pass reaches the adapter\'s fire', async () => {
      const w = world({}, { awaitLaunchReady: undefined });
      const { markerAsks } = await bootstrapThrough(w);
      assert.equal(markerAsks, 1);
      assert.equal(w.fires.length, 1);
    });

    it('a guarded dialog blocks the first attempt, then one bounded retry auto-fires after it clears (#3765)', async () => {
      const scheduled = [];
      let sends = 0;
      const codexProfile = require('../data/engines/codex.json');
      const wake = codexProfile.capabilities.wake;
      const wakeProfile = {
        promptRe: new RegExp(wake.promptPattern),
        busyMarker: wake.busyMarker,
        decorativeRe: new RegExp(wake.decorativePattern)
      };
      const statusRe = require('../lib/startup-control-codex')._internal._statusRowPattern('gpt-5.6-sol', codexProfile.capabilities.wake.restRows['0.178.0']);
      const shape = {
        paneId: '%7', paneServer: 'tcc-authorized', engineProfile: codexProfile, wakeProfile,
        headerRe: new RegExp(codexProfile.capabilities.wake.headerPattern),
        startingRe: new RegExp(codexProfile.capabilities.wake.startingPattern),
        borderRe: /^─+$/, statusRe,
        footerRe: /^  ← for agents · \? for shortcuts$/
      };
      const composer = '\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m';
      const frame = (rows) => ({ height: rows.length, x: 2, y: 0, rows });
      const observations = [];
      let visible = frame([
        composer,
        'GPT-5.6 Sol retires on December 23, 2026.',
        'Switch to GPT-6.2 Sol to continue working in Codex.',
        '› 1. Try new model',
        '  2. Use existing model'
      ]);
      const realWitness = async (target) => {
        const seen = await paneWitness.composerShownOnce({ ...target, engineProfile: codexProfile, wakeProfile }, {
          pin: () => '%7',
          read: () => ({ paneId: '%7', ...visible, rows: [...visible.rows] }),
          composerEmpty: () => true
        });
        observations.push(seen);
        return seen;
      };
      const witnessedProfile = {
        ...codexProfile,
        capabilities: { ...codexProfile.capabilities, startupControl: BLOCK }
      };
      const w = world({
        paneWitness: realWitness,
        paneWitnessOnce: realWitness,
        wakeProfile: () => wakeProfile,
        getEngine: () => witnessedProfile
      }, {
        awaitLaunchReady: async (input) => {
          const seen = await input.witness(shape);
          return seen.shown === true ? { ready: true } : {
            ready: false,
            unavailable: false,
            observation: `Codex was showing its model-migration prompt in the pane (read from the pane): ${seen.why}`,
            remedy: 'Choose the model in Codex\'s pane; TangleClaw does not answer it.'
          };
        },
        fire: (input) => {
          w.fires.push(input);
          const settled = input.paneWitness({ ...shape, single: true }).then((seen) => {
            if (seen.shown === true) sends += 1;
            return input.onUpdate(seen.shown === true
              ? { outcome: 'applied' }
              : { outcome: 'blocked', reasonCode: 'pane_not_ready', reason: seen.why });
          });
          return { accepted: settled, settled };
        }
      });
      launchBootstrap.reset();
      Object.assign(launchBootstrap._internal, {
        getSequence: () => ({ id: 100, sessionId: 10, cursor: 0 }),
        currentPrompt: () => w.d.prompts.current(),
        launchGate: (launch) => svc.launchGate(launch, w.d),
        fire: (input) => svc.fire(input, w.d),
        firesForSession: () => w.d._fires,
        activeFire: (sequenceId) => w.d.prompts.activeFire(sequenceId),
        controlCheck: () => null,
        now: () => 1000,
        setTimeout: (fn) => { scheduled.push(fn); return { unref() {} }; },
        logActivity: () => {}
      });
      try {
        const outcome = await launchBootstrap.bootstrap({
          sessionId: 10, projectId: 1, projectName: 'target', tmuxName: 'tc-target',
          engineId: 'codex', hasSequence: true, startupDelivery: 'native'
        });
        assert.equal(outcome, 'retry-scheduled');
        assert.equal(w.fires.length, 0, 'the visible dialog is never answered or sent through');
        assert.equal(w.d._fires.length, 1);
        assert.equal(w.d._fires[0].reasonCode, 'pane_not_ready');
        assert.equal(scheduled.length, 1, 'one bounded retry is armed');

        const retryTick = scheduled.shift();
        await retryTick();
        assert.equal(sends, 0, 'a retry while the migration dialog remains visible still sends nothing');
        assert.equal(w.fires.length, 1, 'the retry reaches the adapter only for its mandatory send-time last look');
        assert.equal(scheduled.length, 1, 'the bounded retry remains armed after the visible dialog');

        visible = frame([
          composer,
          '────────────────────────────────────────────────────────',
          '  GPT-5.6-Sol medium · Ready · never · Context 100% left · weekly 86% left',
          '  ← for agents · ? for shortcuts'
        ]);
        await scheduled.shift()();
        assert.equal(sends, 1, `the exact measured at-rest frame passes the send-time last look: ${JSON.stringify(observations.at(-1))}`);
        assert.equal(await launchBootstrap._retryState.get(100).done, 'succeeded');
        assert.equal(sends, 1, 'the clean composer is auto-fired exactly once');
        assert.equal(w.fires.length, 2, 'one refused last-look plus the one successful attempt');
        assert.equal(w.d._fires.filter((row) => row.outcome === 'applied').length, 1);
        assert.equal(scheduled.length, 0, 'success schedules no further attempt');

        await retryTick();
        assert.equal(sends, 1, 'a stale later tick cannot duplicate the successful fire');
        assert.equal(launchBootstrap.retryKickoff(10), 'already-fired');
        assert.equal(sends, 1, 'an explicit later retry request cannot duplicate it either');
      } finally {
        Object.assign(launchBootstrap._internal, REAL);
        launchBootstrap.reset();
      }
    });
  });

  it('a gate that names its own blocker has that reason code on the row, and nothing is sent (#4317)', async () => {
    const { r, row, w } = await settle({ ready: false, proof: 'adapter', reasonCode: 'trust_required', whole: 'The folder is not trusted.' });
    assert.deepEqual([r.status, row.outcome, row.reasonCode, row.reason, w.fires.length], [409, 'blocked', 'trust_required', 'The folder is not trusted.', 0]);
  });

  describe('sendBlocker: what would refuse a fire, asked without one (#4317)', () => {
    const LAUNCH = { sessionId: 10, sequenceId: 100 };

    it('hands the adapter what a fire hands it, and gives its blocker on; no row is written and nothing is sent', async () => {
      const asked = [];
      let found = { reasonCode: 'auth_required', reason: 'Codex is signed out', extra: 1 };
      const w = world({ adapterDeps: { pollMs: 1 } }, { sendBlocker: async (...args) => { asked.push(args); return found; } });
      assert.deepEqual(await svc.sendBlocker(LAUNCH, w.d), { reasonCode: 'auth_required', reason: 'Codex is signed out' });
      found = null;
      assert.equal(await svc.sendBlocker(LAUNCH, w.d), null);
      const [input, adapterDeps] = asked[0];
      assert.equal(input.session, SESSION);
      assert.equal(input.sequenceId, 100);
      assert.equal(typeof input.trustException.witness, 'function');
      assert.ok(Array.isArray(input.trustException.absentOn));
      assert.deepEqual(adapterDeps, { pollMs: 1 });
      assert.deepEqual([w.fires.length, w.d._fires.length], [0, 0]);
    });

    it('an adapter without the read, a session that is gone and a read that fails block nothing: the fire checks for itself', async () => {
      const boom = () => { throw new Error('gone'); };
      for (const w of [world(), world({ getSession: () => null }, { sendBlocker: boom }), world({ getSession: boom }), world({}, { sendBlocker: boom }), world({}, { sendBlocker: async () => ({}) })]) {
        assert.equal(await svc.sendBlocker(LAUNCH, w.d), null);
      }
    });
  });

  describe('launchGate: the bootstrap\'s question, put to the engine\'s adapter', () => {
    it('hands the adapter the session, its project, the launch and a witness for this session\'s pane', async () => {
      const w = world({ launchWindowMs: 25, adapterDeps: { pollMs: 1 } });
      assert.deepEqual(await svc.launchGate({ sessionId: 10, sequenceId: 100, engineId: 'codex' }, w.d), { answer: 'ready' });
      const { input, adapterDeps } = w.gates[0];
      assert.equal(input.session, SESSION);
      assert.deepEqual(input.project, { id: 1 });
      assert.equal(input.sequenceId, 100);
      assert.equal(input.windowMs, 25);
      assert.deepEqual(adapterDeps, { pollMs: 1 });
      await input.witness({ paneId: '%7' });
      assert.equal(w.witnessed[0].target.tmuxName, 'tc-target');
      assert.equal(w.witnessed[0].target.paneId, '%7');
    });

    it('an engine whose adapter has no such read is unsupported; a session that is gone is unknown, not unsupported', async () => {
      let w = world({}, { awaitLaunchReady: undefined });
      assert.deepEqual(await svc.launchGate({ sessionId: 10, sequenceId: 100, engineId: 'codex' }, w.d), { answer: 'unsupported' });
      w = world();
      assert.equal((await svc.launchGate({ sessionId: 99, sequenceId: 100, engineId: 'codex' }, w.d)).answer, 'unknown');
      w = world({ getSession: () => { throw new Error('db locked'); } });
      assert.equal((await svc.launchGate({ sessionId: 10, sequenceId: 100, engineId: 'codex' }, w.d)).answer, 'unknown');
      assert.equal(w.gates.length, 0);
    });

    it('with no window configured the adapter is still given one: the facade\'s 90 seconds', async () => {
      const w = world();
      await svc.launchGate({ sessionId: 10, sequenceId: 100, engineId: 'codex' }, w.d);
      assert.equal(w.gates[0].input.windowMs, 90000);
    });

    it('a session with no pane is asked with no witness, which the adapter must refuse on', async () => {
      const w = world({ getSession: () => ({ ...SESSION, tmuxSession: null }) });
      await svc.launchGate({ sessionId: 10, sequenceId: 100, engineId: 'codex' }, w.d);
      assert.equal(w.gates[0].input.witness, undefined);
    });
  });
});
