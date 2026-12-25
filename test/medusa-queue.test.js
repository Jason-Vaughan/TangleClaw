'use strict';

// #3508: the durable Medusa action queue. The five acceptance scenarios of the
// issue come first, each driven through the real exchange ledger the way sends,
// arrivals, reads and acknowledgements really reach it; then who may see what,
// over HTTP; then the `tc actions` commands.

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const testReset = require('../lib/store/_test-reset');
const mx = require('../lib/medusa-exchanges');
const queue = require('../lib/medusa-queue');
const master = require('../lib/master');
const { runActions } = require('../lib/tc-verbs');
const { parseActionsArgs, ACTIONS_SUBVERBS } = require('../lib/medusa-queue-cli');
const { bindProject, sendAs, operatorHeaders, signInOperator, attemptUnidentified } = require('./_shared-docs-callers');

const START = Date.parse('2026-11-01T12:00:00.000Z');
const MASTER_LAUNCH_ID = 'queue-test-master-launch';
const real = { queue: { ...queue._internal }, exchangeNow: mx._internal.now };

let clock = START;
let tmpDir = null;
let seq = 0;
/** Projects by short name: `pm`, `lane` and `peer` share a fleet; `far` and `farther` share another. */
let p = {};
/** What each live inbox holds: the text the digest is taken from. */
let inbox = [];

/** Move the shared clock forward. */
function advance(ms) {
  clock += ms;
}

/** Point the queue and the ledger at the test's clock and inbox. */
function useFakes() {
  clock = START;
  inbox = [];
  mx._internal.now = () => new Date(clock);
  Object.assign(queue._internal, { now: () => new Date(clock), inboxes: () => [inbox], masterWorkspaceId: () => 'ws-master' });
}

/** Undo {@link useFakes}. */
function dropFakes() {
  mx._internal.now = real.exchangeNow;
  Object.assign(queue._internal, real.queue);
}

/** Create the two fleets in the open store. */
function seedProjects() {
  p = {};
  const fleets = { one: ['pm', 'lane', 'peer'], two: ['far', 'farther'] };
  for (const [fleet, names] of Object.entries(fleets)) {
    const group = store.projectGroups.create({ name: `fleet-${fleet}` });
    for (const name of names) {
      const dir = path.join(tmpDir, name);
      fs.mkdirSync(dir, { recursive: true });
      p[name] = store.projects.create({ name, path: dir, engine: 'claude' });
      store.projectGroups.addMember(group.id, p[name].id);
    }
  }
}

/**
 * Send a message through the exchange ledger, as `tc message send` does.
 * @param {string} from - Sending project's short name
 * @param {string} to - Receiving project's short name, or `master`
 * @param {string} text - The text, which only the recipient's inbox holds
 * @param {object} [body] - Send options
 * @returns {string} The Hub id
 */
function send(from, to, text, body = {}) {
  const sender = { projectId: p[from].id, sessionId: 1, workspaceId: `ws-${from}` };
  const recipient = to === 'master'
    ? { workspaceId: 'ws-master', projectId: null, sessionId: null }
    : { workspaceId: `ws-${to}`, projectId: p[to].id, sessionId: 2 };
  const meta = mx.validateSendMeta(body, { kind: 'project', projectId: sender.projectId }, sender.projectId);
  const x = mx.createSendIntent({ meta, sender, recipient });
  const hubId = `hub-${++seq}`;
  mx.bindHubId(x.exchange_id, hubId, { hubStatus: 'received' });
  inbox.push({ id: hubId, from: sender.workspaceId, message: text });
  advance(1000);
  return hubId;
}

/** The recipient fetches and handles its mail, as `tc message read` and `ack` do. */
function readAndAck(name, hubIds) {
  const caller = { kind: 'project', projectId: p[name].id };
  mx.recordRead(hubIds, `ws-${name}`, caller);
  mx.recordAcknowledged(hubIds, `ws-${name}`, caller);
  inbox = inbox.filter((m) => !hubIds.includes(m.id));
}

/** The viewer for a project, or for the operator or the Master. */
function as(name) {
  return queue.resolveViewer(name === 'operator' || name === 'master' ? { kind: name } : { kind: 'project', projectId: p[name].id, sessionId: 7 });
}

/** A viewer's messages after a sweep. */
function messagesFor(name, filters = {}) {
  queue.sweep();
  return queue.listMessages(as(name), filters).messages;
}

/** Turn messages into an item as a viewer. */
function raise(name, hubIds, extra = {}) {
  queue.sweep();
  return queue.createItem(as(name), { messageIds: hubIds, summary: 'Do the thing', ...extra });
}

/** Give a project an active coordinator role. */
function coordinate(name, role = 'project-manager') {
  store.coordinatorRoles.grant({ roleId: `role_queue_${name}`, projectId: p[name].id, role, note: null, now: new Date(clock).toISOString() });
}

describe('the action queue itself (#3508)', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-queue-'));
    testReset.fastInit(store, tmpDir);
    useFakes();
    seedProjects();
    queue.sweep();
  });

  afterEach(() => {
    queue.stop();
    store.close();
    dropFakes();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('scenario 1: messages to a busy agent', () => {
    it('takes every one in exactly once, however many times the sweep runs', () => {
      const ids = [send('pm', 'lane', 'first'), send('peer', 'lane', 'second'), send('pm', 'lane', 'third')];
      for (let i = 0; i < 3; i += 1) queue.sweep();
      const got = queue.listMessages(as('lane')).messages;
      assert.deepEqual(got.map((m) => m.hubId), ids, 'all three, oldest first, no repeats');
      assert.ok(got.every((m) => m.disposition === 'untriaged' && m.delivery.readAt === null));
      assert.equal(queue.summarize(as('lane')).messages.unread, 3);
    });

    it('is one message when the arrival is recorded before the sender learns the Hub id', () => {
      const meta = mx.validateSendMeta({}, { kind: 'project', projectId: p.pm.id }, p.pm.id);
      const x = mx.createSendIntent({
        meta, sender: { projectId: p.pm.id, sessionId: 1, workspaceId: 'ws-pm' }, recipient: { workspaceId: 'ws-lane', projectId: p.lane.id, sessionId: 2 }
      });
      mx.recordArrival({ hubId: 'hub-race', recipientWorkspaceId: 'ws-lane', recipientProjectId: p.lane.id, recipientSessionId: 2, senderWorkspaceId: 'ws-pm' });
      // The sweep lands between the two, and somebody even triages the arrival.
      const item = raise('lane', ['hub-race']).item;
      mx.bindHubId(x.exchange_id, 'hub-race', { hubStatus: 'received' });
      const got = messagesFor('lane');
      assert.equal(got.length, 1);
      assert.equal(got[0].exchangeId, x.exchange_id, 'the send is the message');
      assert.equal(got[0].disposition, 'linked', 'and the triage done on the arrival is kept');
      queue.sweep();
      assert.equal(queue.listMessages(as('operator')).total, 1, 'the folded arrival is not taken in again');
      const after = queue.getItem(as('lane'), item.itemId);
      assert.deepEqual(after.sources.map((m) => m.messageId), [got[0].messageId]);
    });

    it('takes in a message whose sweep only ran after it was read and acknowledged', () => {
      const id = send('pm', 'lane', 'fyi');
      readAndAck('lane', [id]);
      const [m] = messagesFor('lane');
      assert.equal(m.hubId, id);
      assert.equal(m.disposition, 'untriaged', 'an acknowledgement decides nothing about the work');
      assert.ok(m.delivery.acknowledgedAt && m.delivery.endedAt);
      const { messages } = queue.summarize(as('lane'));
      assert.deepEqual([messages.untriaged, messages.untriagedOpen, messages.unread], [1, 0, 0]);
    });

    it('never writes to the exchange ledger or the inbox', () => {
      const id = send('pm', 'lane', 'do this', { replyRequired: true });
      const before = JSON.stringify(store.medusaExchanges.getByHubId(id, 'send'));
      raise('lane', [id]);
      assert.equal(JSON.stringify(store.medusaExchanges.getByHubId(id, 'send')), before);
      assert.deepEqual(inbox.map((m) => m.id), [id]);
    });

    it('leaves out conversations that ended before the queue first ran, and takes in the open ones', () => {
      const db = store.getDb();
      const done = send('pm', 'lane', 'old and finished');
      readAndAck('lane', [done]);
      const open = send('pm', 'lane', 'old and open', { replyRequired: true });
      db.exec('DELETE FROM medusa_queue_meta');
      advance(60000);
      assert.deepEqual(messagesFor('lane').map((m) => m.hubId), [open]);
    });

    it('flags a repeated notice and still keeps it as a message of its own', () => {
      const a = send('pm', 'lane', 'CI is red on  main');
      const b = send('pm', 'lane', 'CI is red on main\n');
      const c = send('pm', 'lane', 'CI is red on release');
      const d = send('peer', 'lane', 'CI is red on main');
      const got = Object.fromEntries(messagesFor('lane').map((m) => [m.hubId, m]));
      assert.equal(got[b].duplicate.of, got[a].messageId);
      assert.deepEqual([a, c, d].map((id) => got[id].duplicate), Array(3).fill({ checked: true, of: null }),
        'different words, or another sender, are a request of their own');
      assert.equal(queue.listMessages(as('lane')).total, 4);
      assert.equal(queue.summarize(as('lane')).messages.possibleDuplicates, 1);
    });

    it('does not call an identical notice a repeat a day later, and says when it could not check', () => {
      send('pm', 'lane', 'daily report please');
      queue.sweep();
      advance(25 * 3600 * 1000);
      send('pm', 'lane', 'daily report please');
      const unseen = send('pm', 'lane', 'read before any sweep');
      inbox = inbox.filter((m) => m.id !== unseen);
      const got = messagesFor('lane');
      assert.equal(got[1].duplicate.of, null);
      assert.deepEqual(got[2].duplicate, { checked: false, of: null });
    });

    it('keeps no message text anywhere in the store', () => {
      const secret = 'zebra-quartz-lantern';
      raise('lane', [send('pm', 'lane', `please rotate ${secret}`)]);
      const db = store.getDb();
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'medusa_queue%'").all();
      assert.ok(tables.length >= 6);
      for (const { name } of tables) assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all()).includes(secret), name);
    });
  });

  describe('scenario 2: two alerts, one piece of work', () => {
    it('puts both messages on one item, and acknowledging them does not finish it', () => {
      const [a, b] = [send('pm', 'lane', 'disk full'), send('peer', 'lane', 'builds failing')];
      const { item, sources } = raise('lane', [a, b], { summary: 'Free disk space', ownerProjectId: p.lane.id, priority: 'high', dueAt: '2026-11-02' });
      assert.deepEqual(sources.map((m) => m.hubId), [a, b]);
      assert.deepEqual([item.status, item.owner.name, item.dueAt], ['new', 'lane', '2026-11-02T00:00:00.000Z']);

      readAndAck('lane', [a, b]);
      queue.sweep();
      const later = queue.getItem(as('lane'), item.itemId);
      assert.equal(later.item.status, 'new', 'acknowledged is not done');
      assert.equal(later.item.revision, item.revision);
      assert.ok(later.sources.every((m) => m.delivery.acknowledgedAt));
    });

    it('finishing the work does not acknowledge the message', () => {
      const id = send('pm', 'lane', 'please do', { replyRequired: true });
      const { item } = raise('lane', [id]);
      const done = queue.updateItem(as('lane'), item.itemId, { revision: item.revision, status: 'done' });
      assert.ok(done.item.closedAt);
      const [m] = messagesFor('lane');
      assert.deepEqual([m.delivery.readAt, m.delivery.acknowledgedAt, m.delivery.endedAt], [null, null, null]);
      assert.equal(store.medusaExchanges.getByHubId(id, 'send').state, 'stored');
    });

    it('merges two items raised separately, keeping every source and both histories', () => {
      const one = raise('lane', [send('pm', 'lane', 'disk full')], { summary: 'Disk' }).item;
      const two = raise('lane', [send('peer', 'lane', 'builds failing')], { summary: 'Builds' }).item;
      const kept = queue.mergeItems(as('lane'), one.itemId, { revision: 1, fromItemId: two.itemId, fromRevision: 1, note: 'same cause' });
      assert.equal(kept.sources.length, 2);
      assert.equal(kept.events.at(-1).kind, 'merged_from');
      const gone = queue.getItem(as('lane'), two.itemId);
      assert.deepEqual([gone.item.status, gone.item.mergedInto, gone.sources.length], ['superseded', one.itemId, 0]);
      assert.deepEqual(gone.events.map((e) => e.kind), ['created', 'source_added', 'status', 'merged_into']);
      assert.throws(() => queue.updateItem(as('lane'), two.itemId, { revision: gone.item.revision, status: 'new' }), { code: 'QUEUE_ITEM_MERGED' });
    });

    it('refuses a second item for the same message, unless it really asks for two things', () => {
      const id = send('pm', 'lane', 'do A and B');
      const { item } = raise('lane', [id]);
      assert.throws(() => raise('lane', [id]), (err) => err.code === 'QUEUE_ALREADY_LINKED' && err.details.itemId === item.itemId && err.message.includes(item.itemId));
      assert.equal(raise('lane', [id], { split: true, summary: 'B' }).sources.length, 1);
    });

    it('adds a later alert to an item, and takes off one linked by mistake', () => {
      const [a, b] = [send('pm', 'lane', 'one'), send('pm', 'lane', 'two')];
      const { item } = raise('lane', [a]);
      const added = queue.changeSources(as('lane'), item.itemId, { revision: 1, messageIds: [b] });
      assert.equal(added.sources.length, 2);
      const removed = queue.changeSources(as('lane'), item.itemId, { revision: 2, removeMessageIds: [b] });
      assert.deepEqual(removed.sources.map((m) => m.hubId), [a]);
      assert.equal(messagesFor('lane').find((m) => m.hubId === b).disposition, 'untriaged');
      assert.throws(() => queue.changeSources(as('lane'), item.itemId, { revision: 3, removeMessageIds: [a] }), { code: 'QUEUE_LAST_SOURCE' });
      assert.equal(queue.getItem(as('lane'), item.itemId).sources.length, 1, 'the refused change left nothing behind');
    });

    it('dismisses a message without touching its delivery, and takes that back', () => {
      const id = send('pm', 'lane', 'fyi only');
      queue.sweep();
      const [m] = queue.setDisposition(as('lane'), { messageIds: [id], disposition: 'no_action', note: 'read it' }).messages;
      assert.deepEqual([m.disposition, m.delivery.acknowledgedAt], ['no_action', null]);
      assert.equal(queue.summarize(as('lane')).messages.untriaged, 0);
      queue.setDisposition(as('lane'), { messageIds: [id], disposition: 'untriaged' });
      assert.equal(queue.summarize(as('lane')).messages.untriaged, 1);
      raise('lane', [id]);
      assert.throws(() => queue.setDisposition(as('lane'), { messageIds: [id], disposition: 'no_action' }), { code: 'QUEUE_ALREADY_LINKED' });
    });
  });

  describe('scenario 3: reassigning work', () => {
    it('records who changed what, from what, to what, and shows it in the new owner\'s queue', () => {
      coordinate('pm');
      const { item } = raise('lane', [send('pm', 'lane', 'please')], { ownerProjectId: p.lane.id });
      advance(5000);
      const { events } = queue.updateItem(as('pm'), item.itemId, { revision: 1, ownerProjectId: p.peer.id, status: 'in_progress', note: 'lane is full' });
      const changed = events.slice(-2);
      assert.deepEqual(changed.map((e) => [e.kind, e.from.name ?? e.from, e.to.name ?? e.to, e.note]),
        [['assigned', 'lane', 'peer', 'lane is full'], ['status', 'new', 'in_progress', 'lane is full']]);
      assert.deepEqual([changed[0].by.name, changed[0].by.sessionId, changed[0].at], ['pm', 7, new Date(clock).toISOString()]);
      assert.equal(queue.projectQueue(as('peer'), p.peer.id).items.length, 1);
      assert.equal(queue.projectQueue(as('lane'), p.lane.id).items.length, 0);
    });

    it('refuses a change made from an old reading, and changes nothing', () => {
      const { item } = raise('lane', [send('pm', 'lane', 'please')]);
      queue.updateItem(as('lane'), item.itemId, { revision: 1, priority: 'urgent' });
      assert.throws(() => queue.updateItem(as('lane'), item.itemId, { revision: 1, priority: 'low' }), { code: 'QUEUE_REVISION_CONFLICT', status: 409 });
      assert.throws(() => queue.updateItem(as('lane'), item.itemId, { priority: 'low' }), { code: 'BAD_REQUEST' });
      assert.equal(queue.getItem(as('lane'), item.itemId).item.priority, 'urgent');
    });

    it('will not let the history be edited or removed', () => {
      raise('lane', [send('pm', 'lane', 'please')]);
      const db = store.getDb();
      assert.throws(() => db.exec("UPDATE medusa_queue_events SET kind = 'x'"), /append-only/);
      assert.throws(() => db.exec('DELETE FROM medusa_queue_events'), /append-only/);
    });

    it('says what a blocked item waits for, counts it against its owner, and forgets the reason once it moves', () => {
      const { item } = raise('lane', [send('pm', 'lane', 'please')], { ownerProjectId: p.lane.id });
      assert.throws(() => queue.updateItem(as('lane'), item.itemId, { revision: 1, status: 'blocked' }), /blockedReason is required/);
      queue.updateItem(as('lane'), item.itemId, { revision: 1, status: 'blocked', blockedReason: 'waiting on CI' });
      assert.deepEqual(queue.summarize(as('operator')).items.blockedOwners, [{ projectId: p.lane.id, name: 'lane', count: 1 }]);
      const moved = queue.updateItem(as('lane'), item.itemId, { revision: 2, status: 'in_progress' });
      assert.equal(moved.item.blockedReason, null);
    });

    it('reopens finished work and drops its closing time', () => {
      const { item } = raise('lane', [send('pm', 'lane', 'please')]);
      queue.updateItem(as('lane'), item.itemId, { revision: 1, status: 'done' });
      assert.equal(queue.updateItem(as('lane'), item.itemId, { revision: 2, status: 'triaged' }).item.closedAt, null);
    });

    it('refuses values it does not know, before anything is written', () => {
      const id = send('pm', 'lane', 'please');
      for (const bad of [{ summary: '  ' }, { summary: 'x'.repeat(501) }, { priority: 'asap' }, { dueAt: '2026-02-30' }, { dueAt: 'soon' },
        { dueAt: '2026-11-02T10:00' }, { ownerProjectId: 99999 }, { ownerProjectId: 'lane' }, { messageIds: [] }, { messageIds: 'x' }]) {
        assert.throws(() => raise('lane', [id], bad), { status: 400 }, JSON.stringify(bad).slice(0, 60));
      }
      assert.equal(queue.listItems(as('operator')).total, 0);
    });
  });

  describe('scenario 4: another fleet', () => {
    it('shows a recipient fleet its own work, and an uninvolved fleet nothing at all', () => {
      const { item } = raise('lane', [send('pm', 'lane', 'please')]);
      assert.equal(queue.listItems(as('peer')).items[0].summary, 'Do the thing', 'same fleet reads routine status');
      assert.equal(queue.listItems(as('far')).total, 0);
      assert.equal(queue.listMessages(as('far')).total, 0);
      assert.throws(() => queue.getItem(as('far'), item.itemId), { status: 404 });
      assert.throws(() => queue.getItem(as('far'), 'qi_never'), { status: 404 });
      assert.throws(() => queue.projectQueue(as('far'), p.lane.id), { status: 404 });
    });

    it('gives a sender in another fleet the status of the work it caused, and none of what was written about it', () => {
      const id = send('far', 'lane', 'please help');
      const { item } = raise('lane', [id, send('pm', 'lane', 'unrelated detail')], {
        summary: 'Private plan', ownerProjectId: p.peer.id, nextAction: 'Private step', dueAt: '2026-10-01'
      });
      queue.updateItem(as('lane'), item.itemId, { revision: 1, priority: 'high', status: 'blocked', blockedReason: 'Private cause', note: 'Private note' });

      const seen = queue.getItem(as('far'), item.itemId);
      assert.deepEqual([seen.item.redacted, seen.item.status, seen.item.access.level], [true, 'blocked', 'redacted']);
      assert.deepEqual(seen.sources.map((m) => m.hubId), [id], 'its own message only');
      assert.deepEqual([seen.hiddenSources, seen.events], [null, []]);
      const said = JSON.stringify([seen, queue.listItems(as('far'))]);
      for (const word of ['Private', 'peer', 'pm', '"owner"', 'revision']) assert.ok(!said.includes(word), word);

      const fellow = queue.listItems(as('farther'));
      assert.equal(fellow.total, 0, 'its fleet mates were party to nothing');
    });

    it('does not let a filter or a count reveal what the redaction withheld', () => {
      raise('lane', [send('far', 'lane', 'help')], { ownerProjectId: p.peer.id, dueAt: '2026-10-01' });
      assert.equal(queue.listItems(as('far'), {}).total, 1);
      for (const f of [{ owner: p.peer.id }, { owner: 'none' }, { source: p.far.id }, { overdue: true }]) {
        assert.equal(queue.listItems(as('far'), f).total, 0, JSON.stringify(f));
      }
      assert.equal(queue.summarize(as('far')).items.open, 0);
      send('far', 'lane', 'and another thing');
      queue.sweep();
      assert.equal(queue.listMessages(as('far'), { disposition: 'untriaged' }).total, 1);
      assert.equal(queue.summarize(as('far')).messages.untriaged, 0, 'its own mail out is listed, and is not its queue');
    });

    it('withholds the other side of mail that crossed a fleet from everyone but the two parties', () => {
      const id = send('far', 'lane', 'hello');
      queue.sweep();
      const senderSeenBy = (name) => queue.listMessages(as(name)).messages.find((m) => m.hubId === id).sender;
      assert.deepEqual(senderSeenBy('peer'), { kind: 'project', redacted: true });
      for (const name of ['lane', 'far', 'operator']) assert.equal(senderSeenBy(name).name, 'far', name);
      assert.equal(queue.listMessages(as('peer'), { sender: p.far.id }).total, 0, 'and asking for that sender does not confirm it');
    });

    it('refuses to change what it may only read', () => {
      const id = send('pm', 'lane', 'please');
      const { item } = raise('lane', [id]);
      assert.throws(() => queue.updateItem(as('peer'), item.itemId, { revision: 1, status: 'done' }), { code: 'QUEUE_READ_ONLY', status: 403 });
      const other = send('far', 'lane', 'please');
      queue.sweep();
      assert.throws(() => raise('peer', [other]), { code: 'QUEUE_READ_ONLY' });
      assert.throws(() => raise('far', [other]), { code: 'QUEUE_READ_ONLY' }, 'a sender does not triage the recipient\'s mail');
      assert.throws(() => raise('farther', [other]), { status: 404 });
      const readOnlyMaster = queue.resolveViewer({ kind: 'master', readOnly: true });
      assert.throws(() => queue.updateItem(readOnlyMaster, item.itemId, { revision: 1, status: 'done' }), { code: 'QUEUE_READ_ONLY' });
    });

    it('keeps work inside the fleet unless the operator moves it', () => {
      const { item } = raise('lane', [send('pm', 'lane', 'please')], { ownerProjectId: p.lane.id });
      assert.throws(() => queue.updateItem(as('lane'), item.itemId, { revision: 1, ownerProjectId: p.far.id }), { code: 'QUEUE_OWNER_UNKNOWN' });
      queue.updateItem(as('operator'), item.itemId, { revision: 1, ownerProjectId: p.far.id });
      assert.equal(queue.getItem(as('far'), item.itemId).item.access.reason, 'own-project');
      assert.equal(queue.getItem(as('lane'), item.itemId).item.redacted, true, 'it left the first fleet, details and all');
      assert.throws(() => queue.updateItem(as('far'), item.itemId, { revision: 2, ownerProjectId: null }), { code: 'QUEUE_OUT_OF_REACH' });
    });

    it('names no other fleet\'s project in the history of work the operator moved here', () => {
      const [a, b] = [send('pm', 'lane', 'one'), send('pm', 'lane', 'two')];
      const kept = raise('lane', [a]).item;
      const gone = raise('lane', [b]).item;
      queue.mergeItems(as('lane'), kept.itemId, { revision: 1, fromItemId: gone.itemId, fromRevision: 1 });
      queue.updateItem(as('operator'), kept.itemId, { revision: 2, ownerProjectId: p.lane.id });
      queue.updateItem(as('operator'), kept.itemId, { revision: 3, ownerProjectId: p.farther.id });
      const { events } = queue.getItem(as('far'), kept.itemId);
      const moved = events.at(-1);
      assert.deepEqual([moved.from, moved.to.name], [{ redacted: true }, 'farther']);
      assert.deepEqual(events[0].by, { kind: 'project', redacted: true });
      assert.equal(queue.getItem(as('lane'), gone.itemId).item.mergedInto, kept.itemId, 'still party to it');
      assert.equal(queue.getItem(as('peer'), gone.itemId).item.mergedInto, null, 'it went where this project cannot look');
    });

    it('lets a coordinator manage its own fleet and no other', () => {
      coordinate('pm', 'architect');
      const here = send('peer', 'lane', 'a');
      const there = send('farther', 'far', 'b');
      assert.equal(raise('pm', [here]).item.access.reason, 'fleet-role:architect');
      assert.throws(() => raise('pm', [there]), { status: 404 });
    });

    it('opens one named queue by grant, and closes it again', () => {
      const id = send('farther', 'far', 'please');
      queue.sweep();
      const readable = queue.grantAccess(as('operator'), { granteeProjectId: p.pm.id, targetProjectId: p.far.id, level: 'read' });
      assert.equal(queue.listMessages(as('pm')).messages[0].access.reason, 'grant');
      assert.throws(() => raise('pm', [id]), { code: 'QUEUE_READ_ONLY' });
      queue.grantAccess(as('operator'), { granteeProjectId: p.pm.id, targetProjectId: p.far.id, level: 'manage' });
      assert.throws(() => queue.revokeAccess(as('operator'), readable.grantId), { status: 404 }, 'the new grant replaced the old one');
      const { item } = raise('pm', [id]);
      const [live] = queue.listGrants();
      queue.revokeAccess(as('operator'), live.grantId);
      assert.equal(queue.listMessages(as('pm')).total, 0);
      assert.equal(queue.getItem(as('pm'), item.itemId).item.redacted, true, 'it still knows the item it raised, and no more');
      for (const who of ['pm', 'master']) {
        assert.throws(() => queue.grantAccess(as(who), { granteeProjectId: p.pm.id, targetProjectId: p.far.id, level: 'read' }), { code: 'OPERATOR_ONLY' });
      }
    });

    it('shows the access matrix, each row worked out as that project\'s own requests are', () => {
      coordinate('pm');
      const { rows } = queue.accessMatrix(as('operator'));
      const can = (name) => Object.fromEntries(rows.find((r) => r.project.name === name).can.map((c) => [c.queue.name, `${c.level}:${c.reason}`]));
      assert.deepEqual(can('pm'), { pm: 'manage:own-project', lane: 'manage:fleet-role:project-manager', peer: 'manage:fleet-role:project-manager' });
      assert.deepEqual(can('far'), { far: 'manage:own-project', farther: 'read:same-fleet' });
      assert.deepEqual(queue.accessMatrix(as('far')).rows.map((r) => r.project.name), ['far']);
    });

    it('keeps mail to the Master for the Master, the operator and its sender', () => {
      const id = send('lane', 'master', 'please decide');
      queue.sweep();
      const [m] = queue.listMessages(as('master')).messages;
      assert.deepEqual([m.hubId, m.recipient.kind], [id, 'master']);
      assert.equal(queue.listMessages(as('lane')).messages[0].access.reason, 'sender');
      assert.equal(queue.listMessages(as('peer')).total, 0);
    });
  });

  describe('scenario 5: a restart', () => {
    it('keeps items, links, triage, history and grants, and takes in what arrived while it was down', () => {
      const { item } = raise('lane', [send('pm', 'lane', 'please')], { ownerProjectId: p.peer.id });
      const dismissed = send('pm', 'lane', 'fyi');
      queue.sweep();
      queue.setDisposition(as('lane'), { messageIds: [dismissed], disposition: 'no_action' });
      queue.grantAccess(as('operator'), { granteeProjectId: p.far.id, targetProjectId: p.lane.id, level: 'read' });
      const before = JSON.stringify([queue.getItem(as('operator'), item.itemId), queue.listMessages(as('operator')), queue.listGrants()]);
      const late = send('peer', 'lane', 'sent while the queue was stopped');

      store.close();
      store._setBasePath(tmpDir);
      store.init();
      inbox = [];
      assert.equal(queue.listMessages(as('operator')).total, 2, 'nothing lost, nothing taken in twice');
      queue.sweep();
      assert.deepEqual(queue.listMessages(as('operator')).messages.map((m) => m.hubId).at(-1), late);
      const [itemThen, messagesThen, grantsThen] = JSON.parse(before);
      assert.deepEqual(queue.listGrants(), grantsThen);
      assert.deepEqual(queue.getItem(as('operator'), item.itemId).events, itemThen.events);
      assert.deepEqual(queue.listMessages(as('operator')).messages.slice(0, 2).map((m) => m.disposition), messagesThen.messages.map((m) => m.disposition));
    });

    it('keeps the last known delivery facts after the ledger prunes the exchange', () => {
      const id = send('pm', 'lane', 'please');
      const { item } = raise('lane', [id]);
      readAndAck('lane', [id]);
      queue.sweep();
      const x = store.medusaExchanges.getByHubId(id, 'send');
      store.getDb().prepare('DELETE FROM medusa_exchange_facts WHERE exchange_id = ?').run(x.exchange_id);
      store.getDb().prepare('DELETE FROM medusa_exchanges WHERE exchange_id = ?').run(x.exchange_id);
      advance(400 * 86400000);
      queue.sweep();
      const [m] = queue.getItem(as('lane'), item.itemId).sources;
      assert.equal(m.delivery.state, 'closed');
      assert.ok(m.delivery.acknowledgedAt, 'a linked message is kept however old it gets');
    });

    it('lets go of finished, unlinked mail in time, and never of mail still open', () => {
      const [ended, dismissed, open] = [send('pm', 'lane', 'a'), send('pm', 'lane', 'b'), send('pm', 'lane', 'c', { replyRequired: true })];
      queue.sweep();
      queue.setDisposition(as('lane'), { messageIds: [dismissed], disposition: 'no_action' });
      readAndAck('lane', [ended, dismissed]);
      queue.sweep();
      const db = store.getDb();
      for (const id of [ended, dismissed]) {
        const x = store.medusaExchanges.getByHubId(id, 'send').exchange_id;
        db.prepare('DELETE FROM medusa_exchange_facts WHERE exchange_id = ?').run(x);
        db.prepare('DELETE FROM medusa_exchanges WHERE exchange_id = ?').run(x);
      }
      advance(queue.RETENTION.noActionMs + 60000);
      assert.deepEqual(messagesFor('lane').map((m) => m.hubId), [ended, open]);
      advance(queue.RETENTION.untriagedMs);
      assert.deepEqual(messagesFor('lane').map((m) => m.hubId), [open]);
    });
  });

  it('sweeps in the background, and a failed sweep does not stop the next', async () => {
    let calls = 0;
    // The queue's own timer never keeps the process alive, so this one does.
    const hold = setInterval(() => {}, 1000);
    const second = new Promise((resolve) => {
      queue._internal.now = () => {
        calls += 1;
        if (calls === 1) throw new Error('first sweep fails');
        resolve();
        return new Date(clock);
      };
    });
    send('pm', 'lane', 'hello');
    queue.start(5);
    assert.equal(calls, 1, 'it sweeps at once');
    await second;
    clearInterval(hold);
    queue.stop();
    assert.equal(queue.listMessages(as('lane')).total, 1);
  });

  it('takes messages in even when the inboxes cannot be read, and says they went unchecked', () => {
    queue._internal.inboxes = () => { throw new Error('no listeners'); };
    send('pm', 'lane', 'hello');
    assert.deepEqual(messagesFor('lane').map((m) => m.duplicate), [{ checked: false, of: null }]);
  });

  it('filters by owner, status, age and source', () => {
    const old = raise('lane', [send('pm', 'lane', 'a')], { ownerProjectId: p.lane.id }).item;
    advance(3 * 3600 * 1000);
    const id = send('peer', 'lane', 'b');
    const fresh = raise('lane', [id], { priority: 'urgent' }).item;
    queue.updateItem(as('lane'), old.itemId, { revision: 1, status: 'done' });
    const found = (f) => queue.listItems(as('operator'), f).items.map((i) => i.itemId);
    assert.deepEqual(found({}), [fresh.itemId, old.itemId], 'open work first');
    assert.deepEqual(found({ owner: p.lane.id }), [old.itemId]);
    assert.deepEqual(found({ owner: 'none' }), [fresh.itemId]);
    assert.deepEqual(found({ status: 'open' }), [fresh.itemId]);
    assert.deepEqual(found({ status: 'done' }), [old.itemId]);
    assert.deepEqual(found({ minAgeSeconds: 7200 }), [old.itemId]);
    assert.deepEqual(found({ source: id }), [fresh.itemId]);
    assert.deepEqual(found({ source: p.pm.id }), [old.itemId]);
    const page = queue.listItems(as('operator'), { limit: 1, offset: 1 });
    assert.deepEqual([page.items.length, page.total], [1, 2]);
  });
});

describe('the action queue over HTTP (#3508)', () => {
  const { installTmuxGuard, removeTmuxGuard } = require('./_tmux-guard');
  let server;
  let headers;
  let masterAccess = 'read-only';
  const realMaster = { live: master.liveMasterLaunchId, settings: master.masterSettings };
  const Q = '/api/medusa/queue';

  before(async () => {
    installTmuxGuard();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-queue-http-'));
    store._setBasePath(tmpDir);
    store.init();
    useFakes();
    seedProjects();
    queue.sweep();
    master.liveMasterLaunchId = () => ({ launchId: MASTER_LAUNCH_ID, answered: true, cause: null });
    master.masterSettings = (c) => ({ ...realMaster.settings(c), accessLevel: masterAccess });
    server = require('../server').createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    headers = Object.fromEntries(Object.entries(p).map(([name, project]) => [name, bindProject(project).headers]));
    headers.operator = operatorHeaders(server);
    headers.master = { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': MASTER_LAUNCH_ID };
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    Object.assign(master, { liveMasterLaunchId: realMaster.live, masterSettings: realMaster.settings });
    store.close();
    dropFakes();
    removeTmuxGuard();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** One request as a named caller. */
  const call = (who, method, url, body) => sendAs(server, method, `${Q}${url}`, body, headers[who] || {});

  it('runs the whole life of a request: taken in, raised, reassigned, finished', async () => {
    const id = send('pm', 'lane', 'please build it');
    const mine = await call('lane', 'GET', `/projects/${p.lane.id}`);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.data.untriaged.map((m) => m.hubId), [id]);

    const made = await call('lane', 'POST', '/items', { messageIds: [id], summary: 'Build it', ownerProjectId: p.lane.id });
    assert.equal(made.status, 201);
    const url = `/items/${made.data.item.itemId}`;
    const moved = await call('lane', 'POST', url, { revision: 1, ownerProjectId: p.peer.id });
    assert.equal(moved.data.item.owner.name, 'peer');
    const done = await call('peer', 'POST', url, { revision: 2, status: 'done' });
    assert.deepEqual([done.status, done.data.item.status, done.data.events.at(-1).by.name], [200, 'done', 'peer']);

    const all = await call('operator', 'GET', '?status=done');
    assert.deepEqual([all.data.scope, all.data.total, all.data.items[0].summary], ['all', 1, 'Build it']);
    assert.equal((await call('lane', 'GET', '')).data.scope, 'reach');
  });

  it('answers another fleet with nothing, or with a redacted row where it is a party', async () => {
    const id = send('far', 'lane', 'cross-fleet ask');
    const made = await call('lane', 'POST', '/items', { messageIds: [id], summary: 'Private words' });
    const url = `/items/${made.data.item.itemId}`;
    const party = await call('far', 'GET', url);
    assert.deepEqual([party.status, party.data.item.redacted], [200, true]);
    assert.ok(!JSON.stringify(party.data).includes('Private'));
    for (const [method, path_, body] of [['GET', url], ['GET', `/projects/${p.lane.id}`], ['POST', url, { revision: 1, status: 'done' }],
      ['POST', `${url}/sources`, { revision: 1, messageIds: [id] }], ['POST', '/messages/disposition', { messageIds: [id], disposition: 'no_action' }]]) {
      const res = await call('farther', method, path_, body);
      assert.deepEqual([res.status, res.data.code], [404, 'NOT_FOUND'], `${method} ${path_}`);
    }
  });

  it('refuses every route to a caller nobody can name', async () => {
    const routes = require('../server')._routePatterns().filter((r) => r.pattern.startsWith(Q));
    assert.equal(routes.length, 13);
    for (const r of routes) {
      const url = r.pattern.replace(/:[A-Za-z]+/g, '1');
      const res = await sendAs(server, r.method, url, r.method === 'POST' ? {} : undefined);
      assert.deepEqual([res.status, res.data.code], [403, 'LAUNCH_BINDING_REQUIRED'], `${r.method} ${url}`);
      const stale = await sendAs(server, r.method, url, r.method === 'POST' ? {} : undefined, { ...headers.lane, 'x-tangleclaw-launch-id': 'stale' });
      assert.equal(stale.status, 403, `${r.method} ${url} with a stale launch`);
    }
  });

  it('holds the Master to its access level', async () => {
    const id = send('pm', 'lane', 'for the Master to sort');
    assert.equal((await call('master', 'GET', '/messages?disposition=untriaged')).status, 200);
    const body = { messageIds: [id], summary: 'Sorted' };
    assert.equal((await call('master', 'POST', '/items', body)).data.code, 'QUEUE_READ_ONLY');
    masterAccess = 'suggest';
    try {
      assert.equal((await call('master', 'POST', '/items', body)).status, 201);
    } finally {
      masterAccess = 'read-only';
    }
  });

  it('lets only a signed-in operator change who may see a queue', async () => {
    const body = { granteeProjectId: p.pm.id, targetProjectId: p.far.id, level: 'read' };
    for (const who of ['operator', 'master', 'pm']) assert.equal((await call(who, 'POST', '/grants', body)).status, 403, who);
    assert.equal((await call('pm', 'GET', '/grants')).status, 403);
    assert.deepEqual((await call('operator', 'GET', '/grants')).data.grants, []);
  });

  it('refuses a filter or value it does not have rather than widening the list', async () => {
    for (const q of ['?ownr=1', '?owner=lane', '?status=closed', '?limit=0', '?overdue=yes', '/messages?disposition=x', '/messages?owner=1']) {
      const res = await call('operator', 'GET', q);
      assert.deepEqual([res.status, res.data.code], [400, 'BAD_REQUEST'], q);
    }
    assert.equal((await call('operator', 'GET', '/messages?unread=true&open=true&limit=5')).status, 200);
  });

  it('serves the access matrix: a project its own row, the operator every row', async () => {
    assert.equal((await call('far', 'GET', '/access')).data.rows.length, 1);
    assert.equal((await call('operator', 'GET', '/access')).data.rows.length, 5);
  });

  it('grants and revokes for a signed-in operator', async () => {
    store.config.save({ ...store.config.load(), authEnabled: true });
    const session = await signInOperator(server);
    const body = { granteeProjectId: p.pm.id, targetProjectId: p.far.id, level: 'read' };
    const { browser, machine } = await attemptUnidentified(server, 'POST', `${Q}/grants`, body);
    assert.ok(browser.status >= 401 && machine.status >= 401);
    const made = await sendAs(server, 'POST', `${Q}/grants`, body, session);
    assert.deepEqual([made.status, made.data.grant?.level], [201, 'read']);
    assert.equal((await call('pm', 'GET', `/projects/${p.far.id}`)).data.access.reason, 'grant');
    assert.equal((await sendAs(server, 'DELETE', `${Q}/grants/${made.data.grant.grantId}`, undefined, session)).status, 200);
    assert.equal((await call('pm', 'GET', `/projects/${p.far.id}`)).status, 404);
  });
});

describe('tc actions (#3508)', () => {
  /** Run `tc actions` against canned answers, recording the calls. */
  async function tc(argv, answers = {}) {
    const calls = [];
    const answer = (method) => async (url, body) => {
      calls.push([method, url, body]);
      const key = Object.keys(answers).find((k) => url.startsWith(k));
      if (!key) throw new Error(`unexpected ${method} ${url}`);
      return answers[key];
    };
    const res = await runActions({ argv, env: { TANGLECLAW_PROJECT_ID: '7' }, getJson: answer('GET'), postJson: answer('POST') });
    return { ...res, calls };
  }
  const item = { itemId: 'qi_1', status: 'new', priority: 'high', ageSeconds: 7200, redacted: false, summary: 'Fix\u001b[31m it', owner: null, revision: 4 };
  const detail = { item, sources: [], hiddenSources: 0, events: [] };

  it('is in the roster with a manifest record for every subverb, and does not load the store', () => {
    const { VERB_ROSTER } = require('../lib/tc-verbs');
    assert.equal(VERB_ROSTER.find((v) => v.id === 'actions').primed, false);
    const { subverbManifestParity } = require('../lib/operating-primer');
    assert.equal(subverbManifestParity().subverbMismatches.actions, undefined);
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'medusa-queue-cli.js'), 'utf8');
    assert.ok(!/require\(/.test(source.replace(/\/\*[\s\S]*?\*\//g, '')), 'it stays free of the store');
  });

  it('refuses a bad command line before it calls anything', async () => {
    const bad = [[], ['bogus'], ['show'], ['show', 'a', 'b'], ['mine', 'x'], ['create', 'm1'], ['create', '--summary', 'x'], ['update', 'qi_1'],
      ['update', 'qi_1', '--note', 'x'], ['list', '--owner', 'lane'], ['list', '--older-than', '0'], ['list', '--summary', 'x'], ['merge', 'a'], ['list', '--owner']];
    for (const argv of bad) {
      const res = await tc(argv);
      assert.equal(res.code, 1, argv.join(' '));
      assert.match(res.stderr, /usage: tc actions/);
      assert.equal(res.calls.length, 0);
    }
  });

  it('sends a change with the revision it just read', async () => {
    const res = await tc(['update', 'qi_1', '--status', 'blocked', '--blocked-reason', 'CI', '--owner', 'none', '--due', 'none'], { '/api/medusa/queue/items/qi_1': detail });
    assert.deepEqual(res.calls[1], ['POST', '/api/medusa/queue/items/qi_1',
      { revision: 4, status: 'blocked', blockedReason: 'CI', ownerProjectId: null, dueAt: null }]);
    assert.ok(!res.stdout.includes('\u001b'), 'text another session wrote cannot drive the terminal');
  });

  it('merges with both revisions, and takes ids and flags in any order', async () => {
    const res = await tc(['merge', 'qi_1', '--note', 'same', 'qi_2'], { '/api/medusa/queue/items/': detail });
    assert.deepEqual(res.calls.at(-1)[2], { revision: 4, fromItemId: 'qi_2', fromRevision: 4, note: 'same' });
    assert.deepEqual(parseActionsArgs('create', ['m1', '--summary', 's', 'm2', '--split']), { ids: ['m1', 'm2'], flags: { summary: 's', split: true } });
  });

  it('turns list flags into filters, and shows redacted work as withheld', async () => {
    const zero = { items: { open: 1, oldestOpenAgeSeconds: 60, unassigned: 1, overdue: 0, byStatus: { blocked: 0 }, blockedOwners: [] },
      messages: { untriaged: 0, untriagedOpen: 0, unread: 0, possibleDuplicates: 0, oldestUntriagedAgeSeconds: null } };
    const res = await tc(['list', '--owner', 'none', '--older-than', '1.5', '--overdue'], {
      '/api/medusa/queue': { summary: zero, items: [{ ...item, redacted: true, summary: 'Work in another fleet: new' }], total: 3 }
    });
    assert.equal(res.calls[0][1], '/api/medusa/queue?owner=none&minAgeSeconds=5400&overdue=true');
    assert.match(res.stdout, /Work in another fleet: new \(details withheld\)\n1 of 3 shown/);
  });

  it('says that dismissing a message does not acknowledge it', async () => {
    const res = await tc(['dismiss', 'm1'], { '/api/medusa/queue/messages/disposition': { messages: [] } });
    assert.deepEqual(res.calls[0][2], { messageIds: ['m1'], disposition: 'no_action' });
    assert.match(res.stdout, /does not acknowledge/);
  });

  it('names every subverb in its usage', async () => {
    const { stderr } = await tc([]);
    for (const sub of ACTIONS_SUBVERBS) assert.match(stderr, new RegExp(`\\b${sub}\\b`));
  });
});
