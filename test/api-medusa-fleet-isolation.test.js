'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
const medusa = require('../lib/medusa');
const sessions = require('../lib/sessions');
const logger = require('../lib/logger');
const { FakeWS, installBridgeProbeReset } = require('./helpers/medusa-test-harness');

installBridgeProbeReset();


describe('lib/medusa — fleet isolation (#3077, Ruling A738)', () => {
  // Projects 7 and 8 share project group 1. 11 and 12 share only a tag
  // ('Fleet-B' / ' fleet-b '). 9 and 10 have no group and no tag: the default
  // pool. 'ws-remote' belongs to no local project.
  const medusaSend = require('../lib/medusa-send');
  const realFleetDeps = { ...medusa._fleetDeps };
  const GROUPS = { 7: [{ id: 1 }], 8: [{ id: 1 }] };
  const TAGS = { 11: ['Fleet-B'], 12: [' fleet-b '] };
  const IDS = [7, 8, 9, 10, 11, 12];
  const ROSTER = [...IDS.map((id) => ({ id: `ws-${id}` })), { id: 'ws-remote' }];
  let seq = 0;

  beforeEach(() => {
    Object.assign(medusa._fleetDeps, {
      groupsForProject: (pid) => GROUPS[pid] || [],
      tagsForProject: (pid) => TAGS[pid] || [],
      listProjects: () => IDS.map((id) => ({ id, path: `/p${id}` })),
      workspaceIdsFor: (p) => ({ s: `ws-${p.slice(2)}` })
    });
  });

  afterEach(() => {
    Object.assign(medusa._fleetDeps, realFleetDeps);
  });

  /**
   * A fetch stub answering the roster read and recording every send.
   * @param {object[]} calls - Receives `{to, message}` per send.
   * @returns {typeof fetch}
   */
  function fleetFetch(calls) {
    return async (url, opts) => {
      if (url.endsWith('/workspaces')) return { ok: true, status: 200, json: async () => ({ workspaces: ROSTER }) };
      const body = JSON.parse(opts.body);
      calls.push(body);
      return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: `m-${body.to}` }) };
    };
  }

  /**
   * A broadcast from a coordinator project, under a sender id no other test shares.
   * @param {number} projectId
   * @param {object} [extra] - More `broadcastAll` params.
   * @param {object[]} [calls]
   * @returns {Promise<object>}
   */
  function fromProject(projectId, extra = {}, calls = []) {
    return medusa.broadcastAll({
      callerKind: 'coordinator', senderId: `sender-${projectId}-${++seq}`, senderProjectId: projectId,
      message: 'heads up', fetchImpl: fleetFetch(calls), ...extra
    });
  }

  it('a fleet set is the project\'s group ids and its tags, trimmed and lowercased', () => {
    assert.deepEqual([...medusa.fleetSet(7)], ['group:1']);
    assert.deepEqual([...medusa.fleetSet(12)], ['tag:fleet-b']);
    assert.deepEqual([...medusa.fleetSet(9)], []);
  });

  it('sameFleet: a shared group or tag, or two empty sets; never grouped with ungrouped', () => {
    assert.equal(medusa.sameFleet(7, 8), true, 'a shared group');
    assert.equal(medusa.sameFleet(11, 12), true, 'a shared tag');
    assert.equal(medusa.sameFleet(9, 10), true, 'the default pool');
    assert.equal(medusa.sameFleet(7, 7), true, 'itself');
    assert.equal(medusa.sameFleet(7, 11), false, 'two different fleets');
    assert.equal(medusa.sameFleet(7, 9), false, 'a grouped project never leaks to an ungrouped one');
    assert.equal(medusa.sameFleet(9, 11), false, 'nor an ungrouped one into a tagged fleet');
  });

  it('a project in several groups is in each group\'s fleet', () => {
    GROUPS[13] = [{ id: 1 }, { id: 2 }];
    GROUPS[14] = [{ id: 2 }];
    try {
      assert.equal(medusa.sameFleet(13, 7), true);
      assert.equal(medusa.sameFleet(13, 14), true);
      assert.equal(medusa.sameFleet(7, 14), false);
    } finally {
      delete GROUPS[13];
      delete GROUPS[14];
    }
  });

  it('an unmapped workspace is reachable from the default pool only', () => {
    assert.equal(medusa.fleetMembership(7)('ws-remote'), false, 'a grouped project never reaches it implicitly');
    assert.equal(medusa.fleetMembership(11)('ws-remote'), false, 'nor a tagged one');
    assert.equal(medusa.fleetMembership(9)('ws-remote'), true, 'an ungrouped one keeps reaching it');
    assert.equal(medusa.fleetMembership(9)(''), false);
  });

  it('names the Master\'s and the operator bridge\'s own listener keys as system participants', () => {
    // Pinned against the modules that own the keys: a renamed key would
    // otherwise leave that participant outside every fleet.
    assert.deepEqual([...medusa.SYSTEM_LISTENER_KEYS].sort(),
      [require('../lib/bridge-gateway').GATEWAY_KEY, require('../lib/master').MASTER_MEDUSA_KEY].sort());
  });

  it('reads registered system ids from the targets the Master and the bridge start their listeners from', () => {
    assert.deepEqual(realFleetDeps.systemTargets(),
      [require('../lib/master').masterMedusaTarget(), require('../lib/bridge-gateway').gatewayTarget()]);
    assert.deepEqual(realFleetDeps.systemTargets().map((t) => t.sessionId).sort(), [...medusa.SYSTEM_LISTENER_KEYS].sort());
  });

  for (const key of ['operator-bridge', 'master']) {
    it(`a live "${key}" listener is in every fleet`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-system-'));
      const status = medusa.startSession({ projectPath: dir, sessionId: key, name: key, wsFactory: (u) => new FakeWS(u) });
      try {
        assert.ok(status.workspaceId);
        for (const pid of [7, 9, 11]) assert.equal(medusa.fleetMembership(pid)(status.workspaceId), true);
      } finally {
        medusa.stopSession(key);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  describe('registry cache and unreadable registries (#3084)', () => {
    const registryMod = require('../lib/medusa-registry');
    let dirs;
    let reads;

    beforeEach(() => {
      // Three real projects on disk, each with a real registry: 7 and 8 share
      // group 1 (from the outer stub), 9 is ungrouped.
      dirs = { 7: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3084-7-')), 8: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3084-8-')),
        9: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3084-9-')) };
      for (const id of [7, 8, 9]) registryMod.ensureWorkspaceId(dirs[id], `s${id}`, `p${id}`, `real-ws-${id}`);
      reads = [];
      Object.assign(medusa._fleetDeps, {
        listProjects: () => [7, 8, 9].map((id) => ({ id, name: `p${id}`, path: dirs[id] })),
        workspaceIdsFor: (projectPath) => { reads.push(projectPath); return registryMod.readWorkspaceIds(projectPath); }
      });
    });

    afterEach(() => {
      for (const d of Object.values(dirs)) fs.rmSync(d, { recursive: true, force: true });
    });

    it('reads each registry once, then serves it from the cache while it is unchanged', () => {
      assert.equal(medusa.fleetMembership(7)('real-ws-8'), true);
      const first = reads.length;
      assert.equal(first, 3, 'every registry read once');
      assert.equal(medusa.fleetMembership(7)('real-ws-8'), true);
      assert.equal(medusa.fleetMembership(9)('real-ws-7'), false);
      assert.equal(reads.length, first, 'no registry re-read while unchanged');
    });

    it('re-reads a registry that changed, and only that one', () => {
      medusa.fleetMembership(7)('real-ws-8');
      reads.length = 0;
      registryMod.ensureWorkspaceId(dirs[8], 's8b', 'p8', 'real-ws-8b-with-a-longer-id');
      assert.equal(medusa.fleetMembership(7)('real-ws-8b-with-a-longer-id'), true);
      assert.deepEqual(reads, [dirs[8]]);
    });

    it('drops a project\'s cached ids when this module forgets one of its sessions, even if the file looks unchanged', () => {
      medusa._fleetDeps.statRegistry = () => ({ mtimeMs: 1, size: 1 });
      medusa.fleetMembership(7)('real-ws-8');
      reads.length = 0;
      medusa.forgetSession({ projectPath: dirs[8], sessionId: 's8' });
      assert.equal(medusa.fleetMembership(7)('real-ws-8'), false, 'the forgotten workspace is gone, not served stale');
      assert.deepEqual(reads, [dirs[8]]);
    });

    it('drops a project\'s cached ids when this module starts a session there, even if the file looks unchanged', () => {
      medusa._fleetDeps.statRegistry = () => ({ mtimeMs: 1, size: 1 });
      medusa.fleetMembership(7)('real-ws-8');
      const status = medusa.startSession({ projectPath: dirs[8], sessionId: 's8-new', name: 'p8', workspaceId: 'real-ws-8-new', wsFactory: (u) => new FakeWS(u) });
      try {
        assert.equal(status.workspaceId, 'real-ws-8-new');
        assert.equal(medusa.fleetMembership(7)('real-ws-8-new'), true, 'the new workspace is placed at once, not hidden behind a stale cache');
      } finally {
        medusa.stopSession('s8-new');
      }
    });

    for (const [where, code] of [['stat', 'EPERM'], ['read', 'EACCES']]) {
      it(`reports a registry that cannot be ${where === 'stat' ? 'stat-ed' : 'read'} (${code}) as unreadable, never as empty`, () => {
        const realStat = medusa._fleetDeps.statRegistry;
        const realRead = medusa._fleetDeps.canReadRegistry;
        const fail = (file) => { if (file.startsWith(dirs[8])) throw Object.assign(new Error(code), { code }); };
        if (where === 'stat') medusa._fleetDeps.statRegistry = (file) => { fail(file); return realStat(file); };
        else medusa._fleetDeps.canReadRegistry = (file) => { fail(file); return realRead(file); };
        const inFleet = medusa.fleetMembership(7);
        assert.equal(inFleet('real-ws-8'), false, 'fails closed');
        assert.deepEqual(inFleet.unreadableRegistries.map((u) => ({ ...u })), [{ projectId: 8, project: 'p8', code }]);
        assert.ok(!reads.includes(dirs[8]), 'the unreadable registry is not read as empty');
        assert.equal(inFleet('real-ws-7'), true, 'readable registries still answer');
      });
    }

    it('names the unreadable registry on a refused cross-fleet SEND (A772)', async () => {
      const medusaSendMod = require('../lib/medusa-send');
      const realStat = medusa._fleetDeps.statRegistry;
      medusa._fleetDeps.statRegistry = (file) => {
        if (file.startsWith(dirs[8])) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return realStat(file);
      };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3084-send-'));
      store._setBasePath(tmp);
      store.init();
      const realSend = medusa.sendMessage;
      let hub = 0;
      medusa.sendMessage = async () => { hub++; return { status: 'received', id: 'x' }; };
      try {
        const r = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 7, caller: { kind: 'project', projectId: 7 }, body: { to: 'real-ws-8', message: 'hi' } });
        assert.equal(r.status, 403);
        assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(r.body.details.reason, 'REGISTRY_UNREADABLE');
        assert.deepEqual(r.body.details.unreadableRegistries.map((u) => ({ ...u })), [{ projectId: 8, project: 'p8', code: 'EPERM' }]);
        assert.match(r.body.error, /could not be read/);
        assert.equal(hub, 0, 'still refused before the Hub');
        medusa._fleetDeps.statRegistry = realStat;
        const plain = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 7, caller: { kind: 'project', projectId: 7 }, body: { to: 'real-ws-9', message: 'hi' } });
        assert.equal(plain.body.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(plain.body.details, undefined, 'no diagnostic when every registry was read');
      } finally {
        medusa.sendMessage = realSend;
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('never names ANOTHER fleet\'s unreadable registry to a refused caller (TC-Lane-C O-Gate H1, #3077)', async () => {
      // Project 9 is ungrouped, so it is in another fleet from 7. Its
      // unreadable registry can neither hide 7's recipients nor be shown to 7.
      const realStat = medusa._fleetDeps.statRegistry;
      medusa._fleetDeps.statRegistry = (file) => {
        if (file.startsWith(dirs[9])) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return realStat(file);
      };
      const inFleet = medusa.fleetMembership(7);
      assert.equal(inFleet('real-ws-9'), false);
      assert.deepEqual(inFleet.unreadableRegistries, [], 'no other-fleet project is reported');

      const medusaSendMod = require('../lib/medusa-send');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3084-leak-'));
      store._setBasePath(tmp);
      store.init();
      const realSend = medusa.sendMessage;
      medusa.sendMessage = async () => ({ status: 'received', id: 'x' });
      try {
        const r = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 7, caller: { kind: 'project', projectId: 7 }, body: { to: 'real-ws-9', message: 'hi' } });
        assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(r.body.details, undefined);
        assert.ok(!JSON.stringify(r.body).includes('p9'), 'the other fleet\'s project name never reaches the caller');
        await assert.rejects(medusa.broadcastAll({
          callerKind: 'coordinator', senderId: `b-leak-${Date.now()}`, senderProjectId: 7, message: 'm',
          targets: ['real-ws-9'], fetchImpl: async () => ({ ok: true, json: async () => ({ workspaces: [] }) })
        }), (err) => {
          assert.equal(err.code, 'CROSS_FLEET_FORBIDDEN');
          assert.equal(err.details, undefined);
          return true;
        });
      } finally {
        medusa.sendMessage = realSend;
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('an UNGROUPED sender is not told about a grouped project\'s unreadable registry either (O-Gate H1, both directions)', async () => {
      // Project 8 is grouped; 9 is ungrouped, so 8 is in another fleet from 9.
      const realStat = medusa._fleetDeps.statRegistry;
      medusa._fleetDeps.statRegistry = (file) => {
        if (file.startsWith(dirs[8])) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return realStat(file);
      };
      const inFleet = medusa.fleetMembership(9);
      assert.deepEqual(inFleet.unreadableRegistries, [], 'a grouped project is never named to an ungrouped caller');
      const medusaSendMod = require('../lib/medusa-send');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3084-leak-ungrouped-'));
      store._setBasePath(tmp);
      store.init();
      const realSend = medusa.sendMessage;
      medusa.sendMessage = async () => ({ status: 'received', id: 'x' });
      try {
        const r = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 9, caller: { kind: 'project', projectId: 9 }, body: { to: 'real-ws-7', message: 'hi' } });
        assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(r.body.details, undefined);
        assert.ok(!JSON.stringify(r.body).includes('p8'));
      } finally {
        medusa.sendMessage = realSend;
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    describe('an ungrouped caller while a registry outside its fleet is unreadable (#3099)', () => {
      let realStat;
      beforeEach(() => {
        // Project 8 is grouped and 9 ungrouped, so 8's registry is outside 9's fleet.
        realStat = medusa._fleetDeps.statRegistry;
        medusa._fleetDeps.statRegistry = (file) => {
          if (file.startsWith(dirs[8])) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          return realStat(file);
        };
      });
      afterEach(() => {
        medusa._fleetDeps.statRegistry = realStat;
      });

      it('refuses the hidden workspace and a remote peer alike, and reaches both again once the registry reads', () => {
        const inFleet = medusa.fleetMembership(9);
        assert.equal(inFleet('real-ws-8'), false, 'a grouped project\'s workspace hidden by its unreadable registry is refused');
        const lines = [];
        logger.setLevel('info');
        logger.setConsoleStream({ write: (line) => lines.push(line) });
        try {
          assert.equal(inFleet('ws-remote'), false, 'a remote peer is refused too while the uncertainty lasts');
        } finally {
          logger.setConsoleStream(null);
          logger.setLevel('error');
        }
        assert.ok(lines.some((l) => l.includes('unreadable') && l.includes('p8 (EPERM)')), 'the server log names the full unreadable list');
        assert.equal(inFleet.unmappedRefusedForUnreadableRegistry, true);
        assert.deepEqual(inFleet.unreadableRegistries, [], 'still never names the other fleet\'s registry');
        assert.equal(inFleet('real-ws-9'), true, 'its own fleet is unaffected');

        medusa._fleetDeps.statRegistry = realStat;
        const recovered = medusa.fleetMembership(9);
        assert.equal(recovered('ws-remote'), true, 'the remote peer is reachable again');
        assert.equal(recovered('real-ws-8'), false, 'and the grouped workspace, now placed, is refused by its fleet');
        assert.equal(recovered.unmappedRefusedForUnreadableRegistry, false);
      });

      it('changes nothing for a grouped caller, and nothing when the unreadable registry is in the caller\'s own fleet', () => {
        assert.equal(medusa.fleetMembership(7)('ws-remote'), false);
        assert.equal(medusa.fleetMembership(7).unmappedRefusedForUnreadableRegistry, false);
        medusa._fleetDeps.statRegistry = (file) => {
          if (file.startsWith(dirs[9])) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          return realStat(file);
        };
        const ungroupedPeer = medusa.fleetMembership(9);
        assert.equal(ungroupedPeer('ws-remote'), true, 'its own unreadable registry is no other fleet\'s, so unmapped peers stay reachable');
        assert.equal(ungroupedPeer.unmappedRefusedForUnreadableRegistry, false);
      });

      it('refuses the send before the Hub and still lets allowCrossFleet: true through', async () => {
        const medusaSendMod = require('../lib/medusa-send');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3099-send-'));
        store._setBasePath(tmp);
        store.init();
        const realSend = medusa.sendMessage;
        let hub = 0;
        medusa.sendMessage = async ({ beforeHub }) => { hub++; beforeHub({ from: 'sender-ws' }); return { status: 'received', id: `hub-${hub}` }; };
        try {
          const r = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 9, caller: { kind: 'project', projectId: 9 }, body: { to: 'real-ws-8', message: 'hi' } });
          assert.equal(r.status, 403);
          assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN');
          assert.match(r.body.error, /allowCrossFleet: true/);
          assert.ok(!JSON.stringify(r.body).includes('p8'), 'the other fleet\'s project is never named');
          assert.equal(hub, 0, 'refused before the Hub');
          const forced = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 9, caller: { kind: 'project', projectId: 9 }, body: { to: 'real-ws-8', message: 'hi', allowCrossFleet: true } });
          assert.notEqual(forced.status, 403);
          assert.equal(hub, 1, 'allowCrossFleet still sends');
        } finally {
          medusa.sendMessage = realSend;
          store.close();
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });

      it('says why on a send refusal, with its own reason code, without naming the other fleet\'s registry (#3103)', async () => {
        const medusaSendMod = require('../lib/medusa-send');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3103-send-'));
        store._setBasePath(tmp);
        store.init();
        const realSend = medusa.sendMessage;
        let hub = 0;
        medusa.sendMessage = async ({ beforeHub }) => { hub++; beforeHub({ from: 'sender-ws' }); return { status: 'received', id: `hub-${hub}` }; };
        try {
          // 'ws-remote' belongs to no local project, so it is unmapped — the
          // same case #3099 already covers for broadcasts, previously missing
          // from the send refusal's own wording and reason code.
          const r = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 9, caller: { kind: 'project', projectId: 9 }, body: { to: 'ws-remote', message: 'hi' } });
          assert.equal(r.status, 403);
          assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN');
          assert.deepEqual(r.body.details, { reason: 'REGISTRY_UNREADABLE_OUTSIDE_FLEET' });
          assert.match(r.body.error, /registry outside your fleet could not be read/);
          assert.match(r.body.error, /allowCrossFleet: true/);
          assert.ok(!JSON.stringify(r.body).includes('p8'), 'the other fleet\'s project is never named');
          assert.equal(hub, 0, 'refused before the Hub');
          store.config.set('medusaCrossFleetPolicy', 'blocked');
          const blocked = await medusaSendMod.sendTracked({
            sessionId: 1, senderProjectId: 9, caller: { kind: 'project', projectId: 9 },
            body: { to: 'ws-remote', message: 'hi', allowCrossFleet: true }
          });
          assert.deepEqual(blocked.body.details, {
            reason: 'REGISTRY_UNREADABLE_OUTSIDE_FLEET', policyReason: 'CROSS_FLEET_BLOCKED'
          });
          assert.doesNotMatch(JSON.stringify(blocked.body), /p8|allowCrossFleet/);
          assert.equal(hub, 0);
          store.config.set('medusaCrossFleetPolicy', 'opt-in');
          const forced = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 9, caller: { kind: 'project', projectId: 9 }, body: { to: 'ws-remote', message: 'hi', allowCrossFleet: true } });
          assert.notEqual(forced.status, 403);
          assert.equal(hub, 1, 'allowCrossFleet still sends');
        } finally {
          medusa.sendMessage = realSend;
          store.close();
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });

      it('says why on a broadcast refusal, without naming the other fleet\'s registry', async () => {
        await assert.rejects(medusa.broadcastAll({
          callerKind: 'coordinator', senderId: `b-3099-${Date.now()}`, senderProjectId: 9, message: 'm',
          targets: ['ws-remote'], fetchImpl: async () => ({ ok: true, json: async () => ({ workspaces: [] }) })
        }), (err) => {
          assert.equal(err.code, 'CROSS_FLEET_FORBIDDEN');
          assert.deepEqual(err.details, { reason: 'REGISTRY_UNREADABLE_OUTSIDE_FLEET' });
          assert.match(err.message, /registry outside your fleet could not be read/);
          assert.match(err.message, /remote peer included/);
          assert.ok(!err.message.includes('p8'));
          return true;
        });
      });

      it('still lets the Master and the Operator through', async () => {
        const medusaSendMod = require('../lib/medusa-send');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3099-exempt-'));
        store._setBasePath(tmp);
        store.init();
        const realSend = medusa.sendMessage;
        let hub = 0;
        medusa.sendMessage = async ({ beforeHub }) => { hub++; beforeHub({ from: 'sender-ws' }); return { status: 'received', id: `hub-${hub}` }; };
        try {
          for (const kind of ['operator', 'master']) {
            const r = await medusaSendMod.sendTracked({ sessionId: 1, senderProjectId: 9, caller: { kind }, body: { to: 'ws-remote', message: 'hi' } });
            assert.notEqual(r.status, 403, `${kind} is exempt`);
          }
          assert.equal(hub, 2);
        } finally {
          medusa.sendMessage = realSend;
          store.close();
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });
    });

    it('names the unreadable registry on a broadcast\'s cross-fleet refusal', async () => {
      const realStat = medusa._fleetDeps.statRegistry;
      medusa._fleetDeps.statRegistry = (file) => {
        if (file.startsWith(dirs[8])) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return realStat(file);
      };
      await assert.rejects(medusa.broadcastAll({
        callerKind: 'coordinator', senderId: `b-3084-${Date.now()}`, senderProjectId: 7, message: 'm',
        targets: ['real-ws-8'], fetchImpl: async () => ({ ok: true, json: async () => ({ workspaces: [] }) })
      }), (err) => {
        assert.equal(err.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(err.details.reason, 'REGISTRY_UNREADABLE');
        assert.deepEqual(err.details.unreadableRegistries.map((u) => u.project), ['p8']);
        return true;
      });
    });
  });

  it('filterRosterToFleet keeps the fleet and the Master', () => {
    const roster = [...ROSTER, { id: 'master-ws', isMaster: true }];
    assert.deepEqual(medusa.filterRosterToFleet(roster, 7).map((w) => w.id), ['ws-7', 'ws-8', 'master-ws']);
    assert.deepEqual(medusa.filterRosterToFleet(roster, 9).map((w) => w.id), ['ws-9', 'ws-10', 'ws-remote', 'master-ws']);
  });

  it('a coordinator project broadcasts to its own fleet by default', async () => {
    const calls = [];
    const r = await fromProject(7, {}, calls);
    assert.equal(r.scope, 'fleet');
    assert.deepEqual(r.sentTo, ['ws-7', 'ws-8']);
    assert.ok(calls.every((c) => c.message === '[BROADCAST scope=fleet] heads up'));
    assert.deepEqual((await fromProject(11)).sentTo, ['ws-11', 'ws-12'], 'a tag fleet');
    assert.deepEqual((await fromProject(9)).sentTo, ['ws-9', 'ws-10', 'ws-remote'], 'the default pool');
  });

  it('refuses scope "all" from a project without a confirmation, before the roster or the cooldown', async () => {
    const calls = [];
    const senderId = `sender-7-${++seq}`;
    await assert.rejects(fromProject(7, { senderId, scope: 'all' }, calls),
      (err) => { assert.equal(err.code, 'BROADCAST_ALL_REQUIRES_EMERGENCY'); assert.equal(err.httpStatus, 403); return true; });
    assert.equal(calls.length, 0);
    const next = await fromProject(7, { senderId, message: 'a different one' });
    assert.equal(next.coalesced, false, 'the refusal did not cool the sender down');
  });

  for (const confirm of ['emergency', 'confirmAllFleets']) {
    it(`reaches every fleet with scope "all" and ${confirm}: true`, async () => {
      const calls = [];
      const r = await fromProject(7, { scope: 'all', [confirm]: true }, calls);
      assert.equal(r.scope, 'all');
      assert.deepEqual(r.sentTo, ROSTER.map((w) => w.id));
      assert.ok(calls.every((c) => c.message === '[BROADCAST scope=all] heads up'));
    });
  }

  it('the Master (exempt), the Operator, and a caller naming no project reach every fleet by default', async () => {
    const master = await medusa.broadcastAll({ callerKind: 'coordinator', exempt: true, senderProjectId: 7, senderId: `m-${++seq}`, message: 'm', fetchImpl: fleetFetch([]) });
    assert.equal(master.scope, 'all');
    assert.equal(master.sentTo.length, ROSTER.length);
    const operator = await medusa.broadcastAll({ callerKind: 'operator', senderId: `o-${++seq}`, message: 'o', fetchImpl: fleetFetch([]) });
    assert.equal(operator.scope, 'all');
    assert.equal(operator.sentTo.length, ROSTER.length);
    const unnamed = await medusa.broadcastAll({ callerKind: 'coordinator', senderId: `u-${++seq}`, message: 'u', fetchImpl: fleetFetch([]) });
    assert.equal(unnamed.scope, 'all', 'no project, no fleet to stay inside (A738 edge 6)');
  });

  it('targets narrows a fleet broadcast, and a target outside the fleet is refused 403 CROSS_FLEET_FORBIDDEN', async () => {
    const one = await fromProject(7, { targets: ['ws-8'] });
    assert.deepEqual(one.sentTo, ['ws-8']);
    const calls = [];
    await assert.rejects(fromProject(7, { targets: ['ws-8', 'ws-9'] }, calls),
      (err) => { assert.equal(err.code, 'CROSS_FLEET_FORBIDDEN'); assert.equal(err.httpStatus, 403); assert.match(err.message, /ws-9/); return true; });
    assert.equal(calls.length, 0);
  });

  it('refuses a malformed scope or targets, and a fleet broadcast with no sending project', async () => {
    await assert.rejects(fromProject(7, { scope: 'galaxy' }), (err) => err.code === 'BAD_SCOPE');
    await assert.rejects(fromProject(7, { targets: [] }), (err) => err.code === 'BAD_TARGETS');
    await assert.rejects(fromProject(7, { targets: ['ws-8', 3] }), (err) => err.code === 'BAD_TARGETS');
    await assert.rejects(fromProject(7, { senderProjectId: null, scope: 'fleet' }), (err) => err.code === 'BAD_SCOPE');
  });

  it('never coalesces a fleet broadcast with an every-fleet one of the same words', async () => {
    const senderId = `sender-7-${++seq}`;
    await fromProject(7, { senderId });
    await assert.rejects(fromProject(7, { senderId, scope: 'all', emergency: true }),
      (err) => err.code === 'BROADCAST_RATE_LIMITED');
  });

  describe('sendTracked refuses a cross-fleet send before the Hub (#3077)', () => {
    let realSendMessage;
    let hubCalls;
    let tempDir;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-fleet-send-'));
      store._setBasePath(tempDir);
      store.init();
      realSendMessage = medusa.sendMessage;
      hubCalls = 0;
      medusa.sendMessage = async () => { hubCalls++; throw Object.assign(new Error('stop here'), { hubOutcome: 'refused', httpStatus: 502 }); };
    });

    afterEach(() => {
      medusa.sendMessage = realSendMessage;
      store.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    /**
     * @param {number} from - The sending project.
     * @param {object} body
     * @param {object} [caller]
     * @returns {Promise<{status: number, body: object}>}
     */
    function send(from, body, caller = { kind: 'project', projectId: from }) {
      return medusaSend.sendTracked({ sessionId: 1, senderProjectId: from, caller, body: { message: 'hi', ...body } });
    }

    for (const [from, to] of [[7, 'ws-9'], [7, 'ws-11'], [7, 'ws-remote'], [9, 'ws-7'], [11, 'ws-remote']]) {
      it(`refuses project ${from} -> ${to} with 403 CROSS_FLEET_FORBIDDEN and never reaches the Hub`, async () => {
        const r = await send(from, { to });
        assert.equal(r.status, 403);
        assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(hubCalls, 0);
      });
    }

    for (const [from, to] of [[7, 'ws-8'], [11, 'ws-12'], [9, 'ws-10'], [9, 'ws-remote']]) {
      it(`lets project ${from} -> ${to} through to the Hub`, async () => {
        await send(from, { to });
        assert.equal(hubCalls, 1);
      });
    }

    it('judges a LIVE local recipient by its session\'s project, following a rotated handle (#2726)', async () => {
      // Neither handle is in any registry, so only the live-participant path
      // can place them: project 9's session under a rotated suffix, and
      // project 8's under its current one.
      const realListLiveAll = store.sessions.listLiveAll;
      const realGetStatus = medusa.getStatus;
      const live = { 91: 'tilt-v2-83811af0', 81: 'mate-live-0000aaaa' };
      store.sessions.listLiveAll = () => [{ id: 91, projectId: 9 }, { id: 81, projectId: 8 }];
      medusa.getStatus = (sid) => ({ workspaceId: live[String(sid)] || null });
      try {
        const refused = await send(7, { to: 'tilt-v2-ad17fc67' });
        assert.equal(refused.body.code, 'CROSS_FLEET_FORBIDDEN', 'a rotated handle of another fleet\'s live session');
        assert.equal(hubCalls, 0);
        await send(7, { to: 'mate-live-0000aaaa' });
        assert.equal(hubCalls, 1, 'a live session of the sender\'s own fleet');
        store.config.set('medusaCrossFleetPolicy', 'blocked');
        const blocked = await send(7, { to: 'tilt-v2-ad17fc67', allowCrossFleet: true });
        assert.equal(blocked.body.details.policyReason, 'CROSS_FLEET_BLOCKED');
        await send(7, { to: 'mate-live-0000bbbb', allowCrossFleet: true });
        assert.equal(hubCalls, 2);
      } finally {
        store.sessions.listLiveAll = realListLiveAll;
        medusa.getStatus = realGetStatus;
      }
    });

    it('honours legacy config and disables only the override on a bad read', async () => {
      const file = path.join(tempDir, 'config.json');
      fs.writeFileSync(file, '{}');
      await send(7, { to: 'ws-9', allowCrossFleet: true });
      assert.equal(hubCalls, 1);
      for (const contents of [null, '{', '[]', 'null', ...[true, null, 'other', {}].map(
        (medusaCrossFleetPolicy) => JSON.stringify({ medusaCrossFleetPolicy }))]) {
        if (contents === null) fs.unlinkSync(file);
        else fs.writeFileSync(file, contents);
        const callsBefore = hubCalls;
        const refused = await send(7, { to: 'ws-9', allowCrossFleet: true });
        assert.equal(refused.status, 403);
        assert.equal(refused.body.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(refused.body.details.policyReason, 'CROSS_FLEET_POLICY_UNAVAILABLE');
        assert.doesNotMatch(refused.body.error, /allowCrossFleet|--cross-fleet/);
        assert.equal(hubCalls, callsBefore);
        await send(7, { to: 'ws-8', allowCrossFleet: true });
        assert.equal(hubCalls, callsBefore + 1);
      }
    });

    it('blocked preserves ordinary offline membership, ungrouped peers and system senders', async () => {
      store.config.set('medusaCrossFleetPolicy', 'blocked');
      for (const [from, to] of [[7, 'ws-8'], [11, 'ws-12'], [9, 'ws-10'], [9, 'ws-remote']]) {
        await send(from, { to, allowCrossFleet: true });
      }
      await send(null, { to: 'ws-9' }, { kind: 'system' });
      assert.equal(hubCalls, 5);
      for (const to of ['ws-9', 'ws-remote']) {
        const refused = await send(7, { to, allowCrossFleet: true });
        assert.equal(refused.body.details.policyReason, 'CROSS_FLEET_BLOCKED');
      }
      assert.equal(hubCalls, 5);
    });

    it('lets allowCrossFleet: true through, and only the literal true', async () => {
      await send(7, { to: 'ws-9', allowCrossFleet: true });
      assert.equal(hubCalls, 1);
      const r = await send(7, { to: 'ws-9', allowCrossFleet: 'true' });
      assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN');
    });

    it('lets allowCrossFleet: true through in the reverse direction too: ungrouped to grouped (A743 f)', async () => {
      const refused = await send(9, { to: 'ws-7' });
      assert.equal(refused.body.code, 'CROSS_FLEET_FORBIDDEN');
      await send(9, { to: 'ws-7', allowCrossFleet: true });
      assert.equal(hubCalls, 1);
    });

    for (const key of ['master', 'operator-bridge']) {
      it(`lets a grouped and a tagged project send to the live "${key}" listener (A743 f)`, async () => {
        store.config.set('medusaCrossFleetPolicy', 'blocked');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-system-send-'));
        const status = medusa.startSession({ projectPath: dir, sessionId: key, name: key, wsFactory: (u) => new FakeWS(u) });
        try {
          assert.ok(status.workspaceId);
          for (const from of [7, 11]) {
            const r = await send(from, { to: status.workspaceId });
            assert.notEqual(r.body.code, 'CROSS_FLEET_FORBIDDEN', `project ${from} -> ${key}`);
          }
          assert.equal(hubCalls, 2, 'both sends reached the Hub');
        } finally {
          medusa.stopSession(key);
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    }

    it('lets a grouped and a tagged project reach a STOPPED operator bridge by its registered id (PRR-B R1)', async () => {
      // The listener is off; only the registry, where lib/bridge-gateway.js
      // starts it from, knows the id. Mail to it must queue, not be refused.
      const registryMod = require('../lib/medusa-registry');
      const target = require('../lib/bridge-gateway').gatewayTarget();
      const id = registryMod.ensureWorkspaceId(target.projectPath, target.sessionId, target.name);
      assert.equal(medusa.getStatus('operator-bridge').workspaceId || null, null, 'precondition: not listening');
      for (const from of [7, 11]) {
        const r = await send(from, { to: id });
        assert.notEqual(r.body.code, 'CROSS_FLEET_FORBIDDEN', `project ${from}`);
      }
      assert.equal(hubCalls, 2);
    });

    it('lets a grouped project reach a STOPPED Master by its registered id, and only a system key counts', async () => {
      const registryMod = require('../lib/medusa-registry');
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-master-home-'));
      const masterId = registryMod.ensureWorkspaceId(home, 'master', 'Project Master');
      const impostorId = registryMod.ensureWorkspaceId(home, 'impostor', 'Impostor');
      medusa._fleetDeps.systemTargets = () => [{ projectPath: home, sessionId: 'master', name: 'Project Master' },
        { projectPath: home, sessionId: 'impostor', name: 'Impostor' }];
      try {
        await send(7, { to: masterId });
        assert.equal(hubCalls, 1);
        const r = await send(7, { to: impostorId });
        assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN', 'a registered id under a non-system key is not a system participant');
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it('remembers where a system listener started, after it stops, until it is forgotten (Arc on PRR-B R1, source 2)', async () => {
      // A Master started from a non-default home; the canonical directories
      // are stubbed empty, so only the path startSession remembered can find it.
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-master-moved-'));
      medusa._fleetDeps.systemTargets = () => [];
      const status = medusa.startSession({ projectPath: home, sessionId: 'master', name: 'Project Master', wsFactory: (u) => new FakeWS(u) });
      try {
        medusa.stopSession('master');
        assert.equal(medusa.getStatus('master').workspaceId || null, null, 'precondition: stopped');
        await send(7, { to: status.workspaceId });
        assert.equal(hubCalls, 1, 'a stopped Master is still reachable');
        medusa.forgetSession({ projectPath: home, sessionId: 'master' });
        const r = await send(7, { to: status.workspaceId });
        assert.equal(r.body.code, 'CROSS_FLEET_FORBIDDEN', 'a forgotten one is not');
        // The remembered path went with it: a later registration there, with
        // no listener started, is not a system participant.
        const later = require('../lib/medusa-registry').ensureWorkspaceId(home, 'master', 'Project Master');
        const r2 = await send(7, { to: later });
        assert.equal(r2.body.code, 'CROSS_FLEET_FORBIDDEN', 'forgetSession drops the remembered path');
      } finally {
        medusa.stopSession('master');
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    for (const kind of ['operator', 'operator-ui', 'master']) {
      it(`exempts a "${kind}" caller`, async () => {
        store.config.set('medusaCrossFleetPolicy', 'blocked');
        await send(7, { to: 'ws-remote' }, { kind });
        assert.equal(hubCalls, 1);
      });
    }
  });
});


describe('lib/medusa-send: a stale handle to a LOCAL peer resolves up front (#2726)', () => {
  const medusaSend = require('../lib/medusa-send');
  const exchanges = require('../lib/medusa-exchanges');
  let tempDir;
  let realSendMessage;
  let realGetStatus;
  let realListLiveAll;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-send-local-'));
    store._setBasePath(tempDir);
    store.init();
    realSendMessage = medusa.sendMessage;
    realGetStatus = medusa.getStatus;
    realListLiveAll = store.sessions.listLiveAll;
  });

  afterEach(() => {
    medusa.sendMessage = realSendMessage;
    medusa.getStatus = realGetStatus;
    store.sessions.listLiveAll = realListLiveAll;
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    exchanges._setRetention();
  });

  it('is recorded tracked, with the live session\'s own identity, when `to` is a rotated handle of a local peer', async () => {
    // Session 99 is live and currently answers to the NEW suffix; the caller
    // still names the OLD one -- the same shape as #1023, but a target this
    // host itself supervises rather than a remote peer the Bridge resolves.
    store.sessions.listLiveAll = () => [{ id: 99, projectId: 42 }];
    medusa.getStatus = (sessionId) => (String(sessionId) === '99'
      ? { workspaceId: 'tilt-v2-83811af0' }
      : { workspaceId: null });
    medusa.sendMessage = async ({ beforeHub }) => {
      beforeHub({ from: 'sender-ws' });
      return { status: 'received', id: 'hub-local-1', to: 'tilt-v2-ad17fc67' };
    };

    const result = await medusaSend.sendTracked({
      sessionId: 1,
      senderProjectId: 10,
      caller: { kind: 'project', projectId: 10 },
      body: { to: 'tilt-v2-ad17fc67', message: 'still here?' }
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.exchange.tracking, 'tracked');
    assert.equal(result.body.exchange.recipient.projectId, 42);
  });

  it('a `blocking` send to that same rotated local handle is accepted rather than refused as unsupervised', async () => {
    store.sessions.listLiveAll = () => [{ id: 99, projectId: 42 }];
    medusa.getStatus = (sessionId) => (String(sessionId) === '99'
      ? { workspaceId: 'tilt-v2-83811af0' }
      : { workspaceId: null });
    medusa.sendMessage = async ({ beforeHub }) => {
      beforeHub({ from: 'sender-ws' });
      return { status: 'received', id: 'hub-local-2', to: 'tilt-v2-ad17fc67' };
    };

    const result = await medusaSend.sendTracked({
      sessionId: 1,
      senderProjectId: 10,
      caller: { kind: 'project', projectId: 10 },
      body: { to: 'tilt-v2-ad17fc67', message: 'urgent', priority: 'blocking' }
    });

    assert.equal(result.status, 200, 'not refused with 422 WATCHDOG_UNAVAILABLE_REMOTE');
    assert.equal(result.body.exchange.tracking, 'tracked');
  });

  it('stays untracked when no live local session shares the handle\'s slug', async () => {
    store.sessions.listLiveAll = () => [];
    medusa.getStatus = () => ({ workspaceId: null });
    medusa.sendMessage = async ({ beforeHub }) => {
      beforeHub({ from: 'sender-ws' });
      return { status: 'queued', id: 'hub-remote-1', to: 'genuinely-remote-ws' };
    };

    const result = await medusaSend.sendTracked({
      sessionId: 1,
      senderProjectId: 10,
      caller: { kind: 'project', projectId: 10 },
      body: { to: 'genuinely-remote-ws', message: 'hi' }
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.exchange.tracking, 'untracked');
  });

  it('becomes tracked via the HUB\'s own retarget, when beforeHub could not resolve it up front but the Hub\'s answer names a local peer', async () => {
    // Session 77 answers to 'local-peer-ws'. 'stale-unrelated-ws' is not that
    // id and shares no TangleClaw id slug with it, so beforeHub's up-front
    // fallback (exercised by the earlier tests in this block) cannot resolve
    // it -- this isolates sendTracked's OTHER wiring: passing the Hub's own
    // answer (result.to) through medusaWake.localParticipant into bindHubId's
    // deliveredRecipient, exactly as a genuine #1023-shaped Hub retarget would.
    store.sessions.listLiveAll = () => [{ id: 77, projectId: 55 }];
    medusa.getStatus = (sessionId) => (String(sessionId) === '77'
      ? { workspaceId: 'local-peer-ws' }
      : { workspaceId: null });
    medusa.sendMessage = async ({ beforeHub }) => {
      beforeHub({ from: 'sender-ws' });
      return { status: 'received', id: 'hub-retarget-1', to: 'local-peer-ws' };
    };

    const result = await medusaSend.sendTracked({
      sessionId: 1,
      senderProjectId: 10,
      caller: { kind: 'project', projectId: 10 },
      body: { to: 'stale-unrelated-ws', message: 'hi' }
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.exchange.tracking, 'tracked');
    assert.equal(result.body.exchange.recipient.projectId, 55);
  });
});
