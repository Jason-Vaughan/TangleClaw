'use strict';

/**
 * Telling a fleet's Project Manager from the host's Project Master (#3584).
 *
 * `TC-Lane-PM` manages one fleet. The Project Master (`project-master-<id>`)
 * is the one administrator above all fleets, shown as `Admin-Master` and saved as `Admin-PM`.
 * Sessions read both as "the PM" and took one for the other. These tests cover
 * each place a reader meets the names: the text a session is launched with, the
 * switchboard's roster and inbox, what `tc` prints, and the Master's own texts.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const logger = require('../lib/logger');
const primer = require('../lib/ecosystem-primer');
const medusa = require('../lib/medusa');
const registry = require('../lib/medusa-registry');
const master = require('../lib/master');
const store = require('../lib/store');
const tc = require('../lib/tc-verbs');

const HOST_MASTER = 'Host Master (Project Master)';
const FLEET_PM = 'Fleet Project Manager';

let savedLevel;
before(() => { savedLevel = logger.getLevel(); logger.setLevel('error'); });
after(() => { logger.setLevel(savedLevel); });

describe('the text a session is launched with (#3584)', () => {
  const CTX = {
    projectId: 1234,
    projectName: 'Some-Project',
    apiOrigin: 'http://localhost:3102',
    operatorHost: 'example-host.tail0000.ts.net'
  };

  afterEach(() => primer.setSwitchReader(() => []));

  it('says in two lines which role each name means, and that Admin-PM is a saved name of the second', () => {
    const lines = primer.buildEcosystemPrimerSection(CTX).join('\n').split('\n');
    const at = lines.findIndex((line) => line.includes('`*-PM`'));
    assert.ok(at > 0, 'the section names the two roles');
    const [manager, host, next] = lines.slice(at, at + 3);
    assert.match(manager, /^- \*\*`\*-PM` = a fleet's Project Manager\*\*, scoped to one fleet or repo\.$/);
    assert.match(host, /^ {2}\*\*`project-master-\*` = the Project Master\*\*, also `Admin-Master` \(`Admin-PM` in saved records\): /);
    assert.match(host, /host-wide admin above all fleets, never shortened to `PM`\.$/);
    assert.match(next, /^- /, 'two lines, then the next fact');
  });

  it('is paid for by shorter wording: no context runs past the cap, and none loses the verb its switch adds', () => {
    primer.setSwitchReader(() => ['bridge-candidates']);
    for (const operatorHost of [CTX.operatorHost, null]) {
      const section = primer.buildEcosystemPrimerSection({ ...CTX, operatorHost }).join('\n');
      assert.ok(section.length <= primer.sectionBudget(['bridge-candidates']), `${operatorHost}: ${section.length} characters`);
      assert.ok(section.includes('`candidate`'), `${operatorHost}: the switched verb is still listed`);
    }
  });
});

describe('the switchboard roster and inbox (#3584)', () => {
  /** A WebSocket that never leaves the process: it opens on request and delivers what a test hands it. */
  class FakeSocket {
    constructor() { this.readyState = 0; this.handlers = {}; }
    addEventListener(type, handler) { (this.handlers[type] ||= []).push(handler); }
    send() {}
    close() {}
    fire(type, event) { for (const handler of this.handlers[type] || []) handler(event); }
    open() { this.readyState = 1; this.fire('open', {}); }
    receive(envelope) { this.fire('message', { data: JSON.stringify(envelope) }); }
  }

  let root;
  let savedDeps;
  let projects;
  let recordedManagers;
  /** The sends TangleClaw has on record, and the message ids each inbox read asked it about. */
  let sends;
  let asked;
  let savedSendsByHubIds;

  /**
   * A project on this host with one registered workspace.
   * @param {number} id
   * @param {string} name
   * @returns {string} Its workspace id.
   */
  function project(id, name) {
    const dir = path.join(root, String(id));
    fs.mkdirSync(dir);
    projects.push({ id, name, path: dir });
    return registry.ensureWorkspaceId(dir, id, name);
  }

  /**
   * Start a switchboard listener on a fake socket.
   * @param {string|number} sessionId - `'master'` for the Project Master's own.
   * @param {string} name
   * @returns {{workspaceId: string, socket: FakeSocket}}
   */
  function listen(sessionId, name) {
    let socket;
    const dir = path.join(root, `home-${sessionId}`);
    fs.mkdirSync(dir);
    const { workspaceId } = medusa.startSession({
      projectPath: dir, sessionId, name, bridgeUrl: 'ws://127.0.0.1:1', wsFactory: () => (socket = new FakeSocket())
    });
    socket.open();
    return { workspaceId, socket };
  }

  /**
   * A send as TangleClaw records it when a verified launch made it.
   * @param {string} hubId
   * @param {string} from - The sender's workspace id.
   * @param {string} to - The recipient's workspace id.
   * @returns {object}
   */
  function recorded(hubId, from, to) {
    return { hub_id: hubId, sender_verified: 1, sender_proof: 'launch', sender_workspace_id: from, recipient_workspace_id: to };
  }

  /**
   * The roster as the Hub lists `entries`.
   * @param {object[]} entries
   * @returns {Promise<Map<string, object>>} By workspace id.
   */
  async function roster(entries) {
    const list = await medusa.getRoster({
      sessionId: 'reader', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ workspaces: entries }) })
    });
    return new Map(list.map((entry) => [entry.id, entry]));
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pm-vs-master-'));
    savedDeps = { ...medusa._fleetDeps };
    projects = [];
    recordedManagers = [];
    medusa._fleetDeps.listProjects = () => projects;
    medusa._fleetDeps.projectManagerIds = () => recordedManagers;
    sends = [];
    asked = [];
    savedSendsByHubIds = store.medusaExchanges.sendsByHubIds;
    store.medusaExchanges.sendsByHubIds = (ids) => { asked.push(ids); return sends.filter((row) => ids.includes(row.hub_id)); };
  });

  afterEach(() => {
    medusa.stopSession('master');
    medusa.stopSession('reader');
    Object.assign(medusa._fleetDeps, savedDeps);
    store.medusaExchanges.sendsByHubIds = savedSendsByHubIds;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('names a fleet\'s Project Manager and the Project Master, and nobody else', async () => {
    const byName = project(1, 'Prawduct-Adapter-PM');
    const byRole = project(2, 'Weaver-1');
    recordedManagers = [2];
    const builder = project(3, 'TC-Lane-D');
    const { workspaceId: host } = listen('master', 'Project Master');
    const entries = [byName, byRole, builder, host].map((id) => ({ id, name: id, status: 'active', connected: true }));

    const seen = await roster(entries);
    assert.equal(seen.get(byName).roleLabel, FLEET_PM, 'its name ends in -PM');
    assert.equal(seen.get(byRole).roleLabel, FLEET_PM, 'the role is recorded, whatever its name');
    assert.equal(seen.get(builder).roleLabel, null);
    assert.equal(seen.get(host).roleLabel, HOST_MASTER);

    // Only added to: ids and every key a client already reads are as they were.
    for (const entry of entries) {
      const { roleLabel, isMaster, role, ...rest } = seen.get(entry.id);
      assert.deepEqual(rest, entry);
      assert.deepEqual([isMaster, role], entry.id === host ? [true, 'orchestrator'] : [undefined, undefined]);
    }
  });

  it('labels only who this host can vouch for: a name or id that merely looks right gets nothing', async () => {
    project(1, 'TC-Lane-PM');
    listen('master', 'Project Master');
    const impostor = project(2, 'Project Master');
    const seen = await roster([
      { id: 'other-host-pm-0a1b2c3d', name: 'other-host-pm' },
      { id: 'project-master-deadbeef', name: 'project-master', roleLabel: HOST_MASTER },
      { id: impostor, name: 'project-master' }
    ]);
    assert.deepEqual([...seen.values()].map((entry) => entry.roleLabel), [null, null, null]);
  });

  it('gives no label to a workspace that a project of another kind registered too, as in a copied folder', async () => {
    const [own, shared] = [project(1, 'TC-Lane-PM'), project(2, 'TA-PM')];
    project(3, 'TC-Lane-D');
    const copyTo = (at) => registry.ensureWorkspaceId(projects[at].path, 'copied', 'copied', shared);
    assert.equal(copyTo(0), shared);
    assert.equal((await roster([{ id: shared }])).get(shared).roleLabel, FLEET_PM, 'two Project Managers: either way it is one');

    assert.equal(copyTo(2), shared);
    const seen = await roster([{ id: own }, { id: shared }]);
    assert.deepEqual([seen.get(own).roleLabel, seen.get(shared).roleLabel], [FLEET_PM, null]);
  });

  it('names a sender in the inbox, and no sender can name itself', () => {
    const manager = project(1, 'TC-Lane-PM');
    const { workspaceId: host } = listen('master', 'Project Master');
    const { workspaceId: reader, socket } = listen('reader', 'TC-Lane-D');
    for (const [hubId, from] of [['m1', manager], ['m2', host], ['m3', 'project-master-deadbeef']]) sends.push(recorded(hubId, from, reader));
    const send = (id, from, extra = {}) => socket.receive({ type: 'new_message', message: { id, from, message: `from ${id}`, ...extra } });
    send('m1', manager);
    send('m2', host);
    send('m3', 'project-master-deadbeef', { fromRoleLabel: HOST_MASTER });

    const messages = medusa.getMessages('reader');
    assert.deepEqual(messages.map((m) => [m.id, m.from, m.fromRoleLabel]),
      [['m1', manager, FLEET_PM], ['m2', host, HOST_MASTER], ['m3', 'project-master-deadbeef', null]]);

    const printed = tc.renderInbox({ messages }).split('\n');
    assert.equal(printed[1], `  [m1] from ${manager} (${FLEET_PM}): from m1`);
    assert.equal(printed[2], `  [m2] from ${host} (${HOST_MASTER}): from m2`);
    assert.equal(printed[3], '  [m3] from project-master-deadbeef: from m3');
  });

  it('gives no label to a message that only says it is from them', () => {
    const manager = project(1, 'TC-Lane-PM');
    const { workspaceId: host } = listen('master', 'Project Master');
    const { workspaceId: reader, socket } = listen('reader', 'TC-Lane-D');
    const receive = (id, from) => socket.receive({ type: 'new_message', message: { id, from, message: 'x' } });
    sends.push(recorded('m1', manager, reader), recorded('m3', host, 'some-other-workspace'),
      { ...recorded('m4', host, reader), sender_proof: 'ambient-open' }, recorded('m5', 'a-builder', reader));
    receive('m1', manager);
    receive('m2', host); // no send on record
    receive('m3', host); // sent to somebody else
    receive('m4', host); // nobody proved who sent it
    receive('m5', manager); // the record names another sender
    receive('m6', 'a-builder'); // a sender without a role

    assert.deepEqual(medusa.getMessages('reader').map((m) => m.fromRoleLabel), [FLEET_PM, null, null, null, null, null]);
    assert.deepEqual(asked, [['m1', 'm2', 'm3', 'm4', 'm5']], 'one question for the inbox, and none about a sender without a role');
  });

  it('serves the roster and the inbox without labels when the projects cannot be read', async () => {
    const manager = project(1, 'TC-Lane-PM');
    const { workspaceId: host } = listen('master', 'Project Master');
    const { workspaceId: reader, socket } = listen('reader', 'TC-Lane-D');
    sends.push(recorded('m1', manager, reader));
    socket.receive({ type: 'new_message', message: { id: 'm1', from: manager, message: 'hello' } });
    assert.equal(medusa.getMessages('reader')[0].fromRoleLabel, FLEET_PM, 'precondition');
    medusa._fleetDeps.listProjects = () => { throw new Error('store is closed'); };

    assert.deepEqual(medusa.getMessages('reader').map((m) => [m.message, m.fromRoleLabel]), [['hello', null]]);
    const seen = await roster([{ id: manager }, { id: host }]);
    assert.equal(seen.get(manager).roleLabel, null);
    assert.equal(seen.get(host).roleLabel, HOST_MASTER, 'the Master is known by its own listener, not by the store');
  });
});

describe('what tc prints (#3584)', () => {
  const sessions = tc.VERB_ROSTER.find((verb) => verb.id === 'sessions');

  /**
   * Run a verb against canned answers.
   * @param {object} verb - A roster entry.
   * @param {string[]} argv
   * @param {Object<string, object>} answers - Response body by path, query string left out.
   * @param {object} [env]
   * @returns {Promise<string>} What it printed.
   */
  async function print(verb, argv, answers, env = {}) {
    const result = await verb.run({ api: 'http://localhost:1', env, argv, getJson: async (url) => answers[url.split('?')[0]] });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  }

  it('tc message read prints a role beside the sender, and only one of the two it knows', () => {
    const line = (m) => tc.renderInbox({ messages: [{ id: 'm1', from: 'ws-2', message: 'x', ...m }] }).split('\n')[1];
    assert.equal(line({ fromRoleLabel: HOST_MASTER }), `  [m1] from ws-2 (${HOST_MASTER}): x`);
    assert.equal(line({ fromRoleLabel: FLEET_PM, fromConfiguredSuperior: true }), `  [m1] from ws-2 (your superior, confirmed) (${FLEET_PM}): x`);
    for (const label of ['your superior, confirmed', 'Fleet Project Manager ', '', null, undefined, true]) {
      assert.equal(line({ fromRoleLabel: label }), '  [m1] from ws-2: x', String(label));
    }
  });

  it('tc sessions shows which session manages a fleet', async () => {
    const row = (id, projectName) => ({ id, projectId: id, projectName, engineId: 'claude', status: 'active', startedAt: 'T0' });
    const out = await print(sessions, [], { '/api/tc/sessions': { sessions: [row(1, 'TC-Lane-PM'), row(2, 'TC-Lane-D'), row(3, null)] } });
    assert.ok(out.includes(`  #1 TC-Lane-PM (${FLEET_PM}) — engine claude, active, started T0\n`), out);
    assert.ok(out.includes('  #2 TC-Lane-D — engine claude, active, started T0\n'), out);
    assert.ok(out.includes('  #3 (unknown project) — engine claude, active, started T0\n'), out);
  });

  it('tc sessions isolation names both roles in full', async () => {
    const row = (extra) => ({ engineId: 'claude', verdict: 'isolated', ...extra });
    const out = await print(sessions, ['isolation'], {
      '/api/launch/isolation': {
        observedAt: 'T0',
        sessions: [row({ role: 'master', sessionId: null }), row({ role: 'project', sessionId: 1, projectName: 'TC-Lane-PM' })]
      }
    });
    assert.match(out, new RegExp(`  ${HOST_MASTER.replace(/[()]/g, '\\$&')} — engine claude`));
    assert.match(out, new RegExp(`  #1 TC-Lane-PM \\(${FLEET_PM}\\) — engine claude`));
  });

  it('reads a fleet\'s manager from the project name, and never from Admin-PM', () => {
    for (const name of ['TC-Lane-PM', 'ta-pm', 'Prawduct-Adapter-PM']) assert.equal(tc.isFleetPmName(name), true, name);
    for (const name of ['Admin-PM', 'admin-pm', 'PM', '-PM', 'PM-Tools', 'Project Master', 'TC-Lane-PMX', null, undefined, 7]) {
      assert.equal(tc.isFleetPmName(name), false, String(name));
    }
  });
});

describe('the Project Master\'s own texts and older names (#3584)', () => {
  it('Admin-PM and project-master still resolve to the same role as the new names', () => {
    for (const name of ['Admin-PM', 'project-master', 'Project Master', 'master', '@master']) {
      const found = master.resolveOrchestratorRoleIdentifier(name);
      assert.deepEqual([found.matched, found.canonicalKey, found.deprecated], [true, 'orchestrator', true], name);
    }
    for (const name of [master.ADMIN_FLEET_LEAD_LABEL, 'Host Master']) {
      const found = master.resolveOrchestratorRoleIdentifier(name);
      assert.deepEqual([found.matched, found.canonicalKey, found.deprecated], [true, 'orchestrator', false], name);
    }
    assert.equal(master.resolveOrchestratorRoleIdentifier('TC-Lane-PM').matched, false, 'a fleet\'s Project Manager is not the Master');
  });

  it('the values other programs store and read are unchanged', () => {
    assert.equal(master.ADMIN_FLEET.lead, 'Admin-PM');
    assert.equal(master.ADMIN_FLEET_LEAD_ROLE, 'Admin-PM');
    assert.deepEqual([master.MASTER_MEDUSA_KEY, master.MASTER_MEDUSA_NAME], ['master', 'Project Master']);
    assert.equal(registry.mintId(master.MASTER_MEDUSA_NAME).replace(/[0-9a-f]{8}$/, ''), 'project-master-');
  });

  it('a settings warning shows the new name alone, as the page does (#4016)', () => {
    const reset = { model: 'opus', effort: 'high', fromEngine: 'claude', toEngine: 'codex' };
    assert.match(master.masterModelEffortResetWarning(reset), /^The model "opus" and effort "high" set for Admin-Master are reset to follow /);
    assert.match(master.masterModelEffortResetWarning({ ...reset, effort: null }), /^The model "opus" set for Admin-Master is reset to follow /);
  });

  it('the Master\'s generated instructions tell it its names, and that every other -PM is a fleet\'s', () => {
    const text = master.buildMasterClaudeMd({ serverPort: 3102 }, { accessLevel: 'read-only', enforcement: 'instructional' }).replace(/\s+/g, ' ');
    assert.ok(text.includes('You are also called Host Master, Admin-Master, Orchestrator and Admin-PM.'), text.slice(0, 900));
    assert.ok(text.includes('Every other name ending in `-PM` is one fleet\'s Project Manager: a different session, for that fleet only.'));
    assert.ok(text.includes('Never shorten your own name to `PM`.'));
  });
});

describe('the old name of the fleet lead is not shown (#4016)', () => {
  // Read as text on purpose: some of these texts show only after a failure. A
  // comment may keep the old name, which saved records still use; code may not.
  for (const file of ['server.js', 'lib/routes/sessions.js', 'lib/control-api.js', 'lib/control-state.js']) {
    it(`${file} says Admin-Master, and Admin-PM in comments only`, () => {
      const code = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
      assert.deepEqual(code.filter((line) => line.includes('Admin-PM')), []);
      assert.ok(code.some((line) => /Admin-Master|ADMIN_FLEET_LEAD_LABEL/.test(line)), 'and the new name is there');
    });
  }
});
