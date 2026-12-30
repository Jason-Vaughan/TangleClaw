'use strict';

/*
 * #1108, half one — one notice per reader per quiet period.
 *
 * Since #2389 (A1b) a notice goes only to the readers the delivery rule
 * selects: here every reader SUBSCRIBES to the group, and every notify follows
 * a real change to the file, because unchanged bytes are a duplicate and
 * notify nobody. The per-reader coalescing contract below is unchanged.
 *
 * `server.js` debounces the `fs.watch` broadcast per DOCUMENT at 500 ms, which
 * collapses one atomic save (write + rename) and nothing more. The thing that
 * actually writes these documents is an agent editing over minutes: across four
 * recorded incidents every intra-burst gap was 1.3-4.7 s, so each edit became
 * its own broadcast to every live participant. The debounce is keyed per doc and
 * the cost is per participant, so one editor's cadence is multiplied by the
 * number of live sessions.
 *
 * The fix coalesces per `(doc, reader)`: while a reader still holds an
 * un-handled notice for a doc, a second one carries nothing the first did not.
 *
 * The fixture models the round trip rather than asserting against a hand-made
 * inbox: `sendSystemMessage` appends to a fake per-workspace inbox in the shape
 * the Bridge actually hands back (`{ id, from, message }`), and `getMessages`
 * reads it. A test that pre-loaded an inbox by hand would pass against a
 * coalescing check keyed on anything at all, including the wrong thing.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const sharedDocRecord = require('../lib/shared-docs');
const medusa = require('../lib/medusa');
const master = require('../lib/master');
const { createServer } = require('../server');
const { operatorHeaders } = require('./_shared-docs-callers');

/**
 * POST to the test server as the operator's dashboard and resolve its parsed
 * response. The notify route answers only a caller that may write the
 * document's group; which caller asks does not change what is broadcast.
 * @param {http.Server} server - Listening server.
 * @param {string} urlPath - Path to request.
 * @returns {Promise<{status: number, body: object}>} The response.
 */
function post(server, urlPath) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { 'Content-Length': 0, ...operatorHeaders(server) } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(body); } catch { parsed = body; }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * PATCH to the test server as the operator's dashboard, carrying a JSON
 * body, and resolve its parsed response.
 * @param {http.Server} server - Listening server.
 * @param {string} urlPath - Path to request.
 * @param {object} body - JSON body.
 * @returns {Promise<{status: number, body: object}>} The response.
 */
function patch(server, urlPath, body) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1', port, path: urlPath, method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...operatorHeaders(server) }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('a reader gets one shared-doc notice per quiet period (#1108)', () => {
  let tmpDir;
  let server;
  let readerA;
  let readerB;
  let owner;
  let group;
  let docId;
  let otherDocId;
  let inboxes;      // workspaceId -> [{ id, from, message }]
  let sent;
  let realSend;
  let realGetStatus;
  let realGetMessages;
  let realMarkHandled;
  let nextEnvelopeId;
  const docPaths = new Map();
  let edits = 0;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-doc-coalesce-'));
    store._setBasePath(tmpDir);
    store.init();

    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);

    /**
     * Create a project with a real directory.
     * @param {string} name - Project name.
     * @returns {object} The created project record.
     */
    const mkProject = (name) => {
      const dir = path.join(projectsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      return store.projects.create({ name, path: dir, engine: 'claude' });
    };

    readerA = mkProject('reader-a');
    readerB = mkProject('reader-b');
    owner = mkProject('doc-owner');

    group = store.projectGroups.create({ name: 'coalesce-group' });
    for (const p of [readerA, readerB, owner]) store.projectGroups.addMember(group.id, p.id);
    // The readers asked for every change; the owner did not, and is told of
    // nobody's unattested write.
    for (const p of [readerA, readerB]) {
      store.sharedDocNoticePrefs.set({ projectId: p.id, groupId: group.id, setting: 'subscribe' });
    }

    const docPath = path.join(owner.path, 'BOARD.md');
    fs.writeFileSync(docPath, '# board\n');
    docId = store.sharedDocs.create({ groupId: group.id, name: 'BOARD', filePath: docPath }).id;
    docPaths.set(docId, docPath);

    // A SECOND doc deliberately sharing nothing but its group. Coalescing must
    // be per `(doc, reader)`; a check that only asked "does this reader have any
    // un-handled system notice" would suppress this one and pass every other
    // test in this file.
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const otherPath = path.join(owner.path, 'NOTES.md');
    fs.writeFileSync(otherPath, '# notes\n');
    otherDocId = store.sharedDocs.create({ groupId: group.id, name: 'NOTES', filePath: otherPath }).id;
    docPaths.set(otherDocId, otherPath);

    // Each doc's first observation is `first-seen`, which tells no one; taken
    // here so every test starts from a recorded baseline.
    for (const id of [docId, otherDocId]) await post(server, `/api/shared-docs/${id}/notify`);

  });

  after(async () => {
    medusa.sendSystemMessage = realSend;
    medusa.getStatus = realGetStatus;
    medusa.getMessages = realGetMessages;
    medusa.markHandled = realMarkHandled;
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    for (const p of [readerA, readerB, owner]) {
      const active = store.sessions.getActive(p.id);
      if (active) store.sessions.kill(active.id, 'test reset');
      store.sessions.start({ projectId: p.id, engineId: 'claude', tmuxSession: `s-${p.name}` });
    }

    inboxes = new Map();
    sent = [];
    nextEnvelopeId = 1;
    realSend = realSend || medusa.sendSystemMessage;
    realGetStatus = realGetStatus || medusa.getStatus;
    realGetMessages = realGetMessages || medusa.getMessages;
    realMarkHandled = realMarkHandled || medusa.markHandled;

    // The Master defaults to `off` here: this file is about PER-READER
    // coalescing among project sessions, written before the Master could be
    // a recipient (#1084) — a blanket "everyone is listening" stub would
    // otherwise add it as an extra reader to every assertion below.
    medusa.getStatus = (sessionId) => (sessionId === master.MASTER_MEDUSA_KEY
      ? { state: 'off', workspaceId: null, unread: 0, lastError: null }
      : { state: 'listening', workspaceId: `ws-${sessionId}`, unread: 0, lastError: null });
    // The delivery the Bridge makes: the text is echoed verbatim into the
    // recipient's inbox under `from: 'system'`, and stays there until a consumer
    // reports it handled.
    medusa.sendSystemMessage = async ({ to, message }) => {
      sent.push({ to, message });
      if (!inboxes.has(to)) inboxes.set(to, []);
      inboxes.get(to).push({ id: `env-${nextEnvelopeId++}`, from: 'system', message });
      return { status: 'received', id: `env-${nextEnvelopeId}`, to };
    };
    medusa.getMessages = (sessionId) => (inboxes.get(`ws-${sessionId}`) || []).slice();
    // #3496: withdraws matching entries from the SAME `inboxes` map
    // `getMessages`/`sendSystemMessage` already share, by `id` — the real
    // listener matches by envelope id or body id either; this fake inbox has
    // only one id per entry, so matching on it alone is the faithful
    // equivalent for this harness.
    medusa.markHandled = (sessionId, ids) => {
      const ws = `ws-${sessionId}`;
      const wanted = new Set((ids || []).map(String));
      const kept = (inboxes.get(ws) || []).filter((e) => !wanted.has(String(e.id)));
      inboxes.set(ws, kept);
    };
  });

  /**
   * The workspace id the stub mints for a project's live session.
   * @param {object} project - Project record.
   * @returns {string} Its workspace id.
   */
  const wsFor = (project) => `ws-${store.sessions.getActive(project.id).id}`;

  /**
   * Make the Master appear listening for the rest of this test, on top of
   * the `beforeEach` default (`off`).
   * @returns {void}
   */
  const masterListens = () => {
    const base = medusa.getStatus;
    medusa.getStatus = (sessionId) => (sessionId === master.MASTER_MEDUSA_KEY
      ? { state: 'listening', workspaceId: 'ws-master', unread: 0, lastError: null }
      : base(sessionId));
  };

  /**
   * Set the Master's configured scope for this test.
   * @param {string|{type: string, groupId: string}} scope - Normalized scope value
   * @returns {void}
   */
  const setMasterScope = (scope) => {
    const config = store.config.load();
    // These cases exercise delivery after the Operator chose to receive updates.
    config.master = { ...(config.master || {}), scope, suppressNonActionableWakes: false };
    store.config.save(config);
  };

  /**
   * Set the Master's opt-out of routine shared_doc_updated broadcasts
   * through the real, supported PATCH route (#3496 PRR-B R1 BLOCKING 3,
   * Ruling A684-D-C2) -- not a direct store.config write -- so this file's
   * behavior test proves the FULL chain: the value the operator's own PATCH
   * actually saves is what notifyMaster reads at send time, not two
   * separately-tested halves that merely share a field name.
   * @param {boolean} suppress - The flag's new value
   * @returns {Promise<void>}
   */
  const setMasterSuppress = async (suppress) => {
    const res = await patch(server, '/api/config', { master: { suppressNonActionableWakes: suppress } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };

  /**
   * How many notices a project's inbox is holding un-handled.
   * @param {object} project - Project record.
   * @returns {number} Inbox depth.
   */
  const depth = (project) => (inboxes.get(wsFor(project)) || []).length;

  /**
   * Report every message currently in a project's inbox handled, the way a
   * consumer that reads its mail does.
   * @param {object} project - Project record.
   * @returns {void}
   */
  const handleAll = (project) => { inboxes.set(wsFor(project), []); };

  /**
   * Change a doc's bytes, then notify: a revision a subscriber is told of.
   * @param {string} id - Doc id
   * @returns {Promise<{status: number, body: object}>} The notify response.
   */
  const change = (id) => {
    fs.appendFileSync(docPaths.get(id), `edit ${++edits}\n`);
    return post(server, `/api/shared-docs/${id}/notify`);
  };

  it('five writes across a quiet period notify each reader once, not five times', async () => {
    for (let i = 0; i < 5; i++) await change(docId);

    assert.equal(depth(readerA), 1,
      'a reader still holding an un-handled notice for this doc learns nothing from a second');
    assert.equal(depth(readerB), 1,
      'and the cost is per participant — the multiplier is the whole defect');
    assert.equal(sent.length, 2,
      'exactly one send per reader left the process; the other eight never reached the Bridge');
    assert.deepEqual(store.sharedDocDeliveries.summary(store.sharedDocEvents.latest(docId).id), { coalesced: 2 },
      'and the record says why: the fifth revision was coalesced for both readers');
  });

  it('within the staleness window, an un-handled notice still coalesces exactly as before (#2350, #1108 regression guard)', async () => {
    // Default coalesceStaleMs (10 minutes) comfortably covers the gap between
    // two awaited writes in a test, so this is the #1108 contract, unchanged.
    const first = await change(docId);
    assert.equal(first.body.notifiedCount, 2);
    const second = await change(docId);
    assert.equal(second.body.notifiedCount, 0, 'still within the window: the un-handled notice already says it');
    assert.equal(second.body.coalescedCount, 2);
    assert.equal(depth(readerA), 1, 'no second notice landed — coalescing did its job');
  });

  it('a reader that never handles its mail is told again once its silence passes the staleness bound (#2350)', async () => {
    const original = sharedDocRecord.limits.coalesceStaleMs;
    sharedDocRecord.limits.coalesceStaleMs = 0;
    try {
      const first = await change(docId);
      assert.equal(first.body.notifiedCount, 2, 'the first write reaches both readers normally');
      const second = await change(docId);
      assert.equal(second.body.notifiedCount, 2,
        'with no staleness window, the still-un-handled first notice no longer coalesces the second');
      assert.equal(second.body.coalescedCount, 0);
      assert.equal(depth(readerA), 1,
        '#3496: the reader actually received a second, distinct notice (not a suppressed one), but the stale first was withdrawn rather than left stacked alongside it');
      assert.equal(sent.length, 4,
        'two real sends per reader: a reader that never drains its inbox must not go silent forever');
    } finally {
      sharedDocRecord.limits.coalesceStaleMs = original;
    }
  });

  it('unchanged bytes notified again are one recorded revision and notify nobody (#2389)', async () => {
    const first = await change(docId);
    assert.equal(first.body.notifiedCount, 2);
    const before = store.sharedDocEvents.latest(docId);
    handleAll(readerA);
    handleAll(readerB);
    for (let i = 0; i < 5; i++) {
      const res = await post(server, `/api/shared-docs/${docId}/notify`);
      assert.equal(res.body.duplicate, true);
      assert.equal(res.body.seq, before.seq);
      assert.equal(res.body.notifiedCount, 0, 'a notify of an unchanged file is not a nudge: direct mail is');
    }
    const after = store.sharedDocEvents.latest(docId);
    assert.equal(after.seq, before.seq, 'unchanged bytes are a duplicate observation, never a new revision');
    assert.equal(after.duplicateObservations - before.duplicateObservations, 5);
    assert.equal(sent.length, 2, 'one send per reader for the one change, and none for the duplicates');
  });

  it('each reader gets its own notice — coalescing is per reader, not global', async () => {
    await change(docId);

    assert.deepEqual(
      sent.map((m) => m.to).sort(),
      [wsFor(readerA), wsFor(readerB)].sort(),
      'suppressing by document alone would tell the first reader and silence the second'
    );
  });

  it('a reader that handles its mail is notified again — the quiet period ENDS', async () => {
    await change(docId);
    handleAll(readerA);
    await change(docId);

    assert.equal(depth(readerA), 1,
      'the reader consumed the first notice, so the next change is news again');
    assert.equal(sent.filter((m) => m.to === wsFor(readerA)).length, 2,
      'coalescing that never re-opens is not coalescing, it is silence');
    assert.equal(depth(readerB), 1,
      'and reader B, which handled nothing, is still coalesced');
  });

  it('a pending notice for one doc does not suppress a different doc', async () => {
    await change(docId);
    await change(otherDocId);

    assert.equal(depth(readerA), 2,
      'two documents changed; a reader holding news about one has heard nothing about the other');
    const docIds = (inboxes.get(wsFor(readerA)) || [])
      .map((m) => JSON.parse(m.message).docId);
    assert.deepEqual(docIds.sort(), [docId, otherDocId].sort());
  });

  it('the notice names the doc by id as well as by name', async () => {
    await change(docId);

    const payload = JSON.parse(sent[0].message);
    assert.equal(payload.event, 'shared_doc_updated');
    assert.equal(payload.doc, 'BOARD', 'the display name an agent reads must not change');
    assert.equal(payload.docId, docId,
      'two groups may each register a doc called BOARD; the name cannot tell them apart');
  });

  it('a peer message that happens to look like a notice does not suppress a real one', async () => {
    // TangleClaw fills `from` from the sending listener's own workspace id and
    // refuses a caller-supplied one, so no peer routed through TC can label
    // itself `system`. A check that keyed on the payload's `type: "system"`
    // instead would let any peer silence a reader's shared-doc notices.
    inboxes.set(wsFor(readerA), [{
      id: 'peer-1',
      from: 'ws-some-peer',
      message: JSON.stringify({ type: 'system', event: 'shared_doc_updated', doc: 'BOARD', docId })
    }]);

    await change(docId);

    assert.ok(sent.some((m) => m.to === wsFor(readerA)),
      'the peer\'s lookalike is not a broadcast this reader already has');
  });

  it('the route reports what was coalesced, so a zero notify is not read as a failure', async () => {
    const first = await change(docId);
    assert.equal(first.body.notifiedCount, 2);
    assert.equal(first.body.coalescedCount, 0);

    const second = await change(docId);
    assert.equal(second.body.notifiedCount, 0,
      'nobody needed telling');
    assert.equal(second.body.coalescedCount, 2,
      'and "everybody already knew" must not look identical to "the broadcast reached nobody"');
    assert.equal(second.body.success, true);
  });

  it('reports coalescedCount on the failure path too, where a missing field reads as an older TC', async () => {
    // The field exists to disambiguate a zero `notifiedCount`, so dropping it on
    // the exit where `notifiedCount` is *always* zero is the one place it must
    // not be missing. `JSON.stringify` deletes an `undefined` value outright, so
    // this is presence, not value.
    const broken = medusa.getStatus;
    medusa.getStatus = () => { throw new Error('status read exploded'); };
    try {
      const res = await change(docId);
      assert.equal(res.status, 200);
      assert.ok(Object.prototype.hasOwnProperty.call(res.body, 'coalescedCount'),
        'a client using key presence as capability detection reads a failure as an older TangleClaw');
      assert.equal(res.body.coalescedCount, 0);
      assert.equal(res.body.notifiedCount, 0);
      assert.ok(res.body.errors && res.body.errors.length > 0,
        'and the failure must still say it failed');
    } finally {
      medusa.getStatus = broken;
    }
  });

  it('reports coalescedCount for a doc with no group, the other early exit', async () => {
    // Reached through the store's own getter rather than by deleting a group:
    // deleting one cascades its documents, which would take the rest of this
    // fixture with it. The exit under test is `!doc.groupId`, so a doc that
    // answers with no group is the whole precondition.
    const realGet = store.sharedDocs.get;
    store.sharedDocs.get = (id) => ({ ...realGet.call(store.sharedDocs, id), groupId: null });
    try {
      const res = await change(docId);
      assert.equal(res.status, 200);
      assert.ok(Object.prototype.hasOwnProperty.call(res.body, 'coalescedCount'),
        'every exit carries the field, or the contract is a lie');
      assert.equal(res.body.coalescedCount, 0);
      assert.equal(res.body.notifiedCount, 0);
      assert.deepEqual(sent, [], 'a doc with no group reaches nobody, which is the point of the exit');
    } finally {
      store.sharedDocs.get = realGet;
    }
  });

  it('an un-handled notice with no docId suppresses nothing — it fails open', async () => {
    // A notice queued Hub-side before `docId` existed, redelivered after a
    // restart. Matching it by display name would reintroduce the collision the
    // id closes; the honest cost is one duplicate, which is what every
    // broadcast cost before this change.
    inboxes.set(wsFor(readerA), [{
      id: 'legacy-1',
      from: 'system',
      message: JSON.stringify({ type: 'system', event: 'shared_doc_updated', doc: 'BOARD' })
    }]);

    await change(docId);

    assert.ok(sent.some((m) => m.to === wsFor(readerA)),
      'an un-matchable notice must not be treated as a match');
  });

  it('a notice pending with no corresponding sent delivery row still ages off correctly (#2350)', async () => {
    // Simulates a notice an interrupted-delivery sweep left with no 'sent'
    // row at all (`recoverDeliveries` marks it `unknown`, never `sent`,
    // even when the message genuinely reached the Bridge) — the scenario
    // PRR-B's review named directly: staleness must read the message's own
    // `sentAt`, not a delivery record that can be missing or wrong.
    inboxes.set(wsFor(readerA), [{
      id: 'orphan-1',
      from: 'system',
      message: JSON.stringify({
        type: 'system', event: 'shared_doc_updated', doc: 'BOARD', docId,
        sentAt: new Date(Date.now() - sharedDocRecord.limits.coalesceStaleMs - 1000).toISOString()
      })
    }]);

    const res = await change(docId);

    assert.ok(sent.some((m) => m.to === wsFor(readerA)),
      'no shared_doc_deliveries row ever recorded this as sent, yet its own timestamp says it is stale enough to send again');
    assert.equal(res.body.notifiedCount, 2);
  });

  it('a third edit immediately after a re-send coalesces against the FRESH notice, not the stale one still sitting alongside it (#2655)', async () => {
    // Manufacture a notice already past the default staleness bound, the
    // same way the #2350 orphan-notice test above injects one directly
    // rather than waiting out the real window.
    inboxes.set(wsFor(readerA), [{
      id: 'stale-1',
      from: 'system',
      message: JSON.stringify({
        type: 'system', event: 'shared_doc_updated', doc: 'BOARD', docId,
        sentAt: new Date(Date.now() - sharedDocRecord.limits.coalesceStaleMs - 1000).toISOString()
      })
    }]);

    // Second edit: the stale notice no longer coalesces, so this reaches
    // readerA again — #3496: the stale notice is withdrawn before the fresh
    // one lands, so exactly one notice is pending, never two.
    await change(docId);
    assert.ok(sent.some((m) => m.to === wsFor(readerA)), 'the stale notice must not suppress this send');
    assert.equal(depth(readerA), 1, '#3496: the stale notice was withdrawn before the fresh resend, never left stacked alongside it');

    sent.length = 0;

    // Third edit, immediately after: must coalesce against the FRESH notice
    // (age ~0 ms), not a stale one. Taking the OLDEST pending notice's age
    // (the pre-fix `Math.max` behavior) would still read as stale here and
    // fire a THIRD notice — the exact unbounded-duplicate-notice defect
    // #2655 reports (54 duplicates on the Project Master, because the stale
    // notice never stops dominating the staleness check once it exists).
    await change(docId);
    assert.ok(!sent.some((m) => m.to === wsFor(readerA)),
      'a third notice must not fire: the second, fresh notice already told this reader');
    assert.equal(depth(readerA), 1, '#3496: still exactly one pending notice — the fresh resend, never a second stale one');
  });

  it('#3496 PRR-B R1 BLOCKING 2: a failed withdrawal withholds the fresh send too, never stacking alongside the un-withdrawn stale notice', async () => {
    inboxes.set(wsFor(readerA), [{
      id: 'stale-withdraw-fails',
      from: 'system',
      message: JSON.stringify({
        type: 'system', event: 'shared_doc_updated', doc: 'BOARD', docId,
        sentAt: new Date(Date.now() - sharedDocRecord.limits.coalesceStaleMs - 1000).toISOString()
      })
    }]);
    const realMarkHandled = medusa.markHandled;
    medusa.markHandled = () => { throw new Error('Hub ack failed'); };
    try {
      await change(docId);
    } finally {
      medusa.markHandled = realMarkHandled;
    }
    assert.ok(!sent.some((m) => m.to === wsFor(readerA)),
      'withdrawal failed, so the fresh notice must be withheld rather than stacked alongside the un-withdrawn stale one');
    assert.equal(depth(readerA), 1, 'still exactly the original stale notice -- never 0 (silently dropped) and never 2 (stacked)');
  });

  describe('#3496 PRR-B R1 BLOCKING 2: _withDeliveryLock serializes per (recipient, doc)', () => {
    // A real concurrent /notify race against this file's stubbed,
    // immediately-resolving medusa seams does not reliably interleave at
    // the point the lock guards (observe()'s own per-doc serializer plus a
    // same-microtask stub resolution leaves too narrow a window to EVER
    // observe a difference with the lock bypassed -- confirmed empirically
    // before writing these: an HTTP-level version of this test passed
    // identically with _withDeliveryLock's body replaced with a bare
    // `return fn();`, which would be a false-confidence test). Exercising
    // the lock directly, with a controllable artificial delay inside the
    // guarded function, is what actually proves serialization.

    /** @returns {{order: string[], release: (tag: string) => void}} A tracker plus a manual release. */
    function tracker() {
      const order = [];
      const pending = new Map();
      return {
        order,
        /** Resolve the named call's own promise, letting it proceed past its artificial wait. */
        release: (tag) => { const r = pending.get(tag); if (r) r(); },
        /** A guarded function that logs entry/exit and waits for an explicit release. */
        guarded: (tag) => async () => {
          order.push(`${tag}:enter`);
          await new Promise((resolve) => pending.set(tag, resolve));
          order.push(`${tag}:exit`);
          return tag;
        }
      };
    }

    it('a second call for the SAME key waits for the first to fully settle before it ever enters', async () => {
      const t = tracker();
      const first = sharedDocRecord._withDeliveryLock('reader-1:doc-A', t.guarded('A'));
      const second = sharedDocRecord._withDeliveryLock('reader-1:doc-A', t.guarded('B'));
      await new Promise((resolve) => setImmediate(resolve));
      // B must not have entered yet: A is still pending its own release.
      assert.deepEqual(t.order, ['A:enter']);
      t.release('A');
      await first;
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(t.order, ['A:enter', 'A:exit', 'B:enter']);
      t.release('B');
      assert.equal(await second, 'B');
    });

    it('two calls for DIFFERENT keys are never serialized against each other', async () => {
      const t = tracker();
      sharedDocRecord._withDeliveryLock('reader-1:doc-A', t.guarded('A'));
      sharedDocRecord._withDeliveryLock('reader-2:doc-A', t.guarded('B'));
      await new Promise((resolve) => setImmediate(resolve));
      // Both entered without waiting on each other -- different keys.
      assert.deepEqual(t.order.sort(), ['A:enter', 'B:enter']);
      t.release('A');
      t.release('B');
    });

    it('a rejected guarded call does not wedge the lock for the next caller on the same key', async () => {
      const first = sharedDocRecord._withDeliveryLock('reader-1:doc-B', async () => { throw new Error('boom'); });
      await assert.rejects(first, /boom/);
      const second = sharedDocRecord._withDeliveryLock('reader-1:doc-B', async () => 'after-failure');
      assert.equal(await second, 'after-failure');
    });
  });

  it('the Master coalesces an un-handled notice the same way a project session does (#1084)', async () => {
    masterListens();
    setMasterScope('all');
    await change(docId);
    assert.ok(sent.some((m) => m.to === 'ws-master'));
    sent.length = 0;
    await change(docId);

    assert.ok(!sent.some((m) => m.to === 'ws-master'),
      'the Master still holds the first notice un-handled; a second carries nothing new');
  });

  it('the Master is told again once its silence passes the staleness bound (#2350)', async () => {
    masterListens();
    setMasterScope('all');
    const original = sharedDocRecord.limits.coalesceStaleMs;
    sharedDocRecord.limits.coalesceStaleMs = 0;
    try {
      await change(docId);
      sent.length = 0;
      await change(docId);

      assert.ok(sent.some((m) => m.to === 'ws-master'),
        'with no staleness window, the Master\'s still-un-handled first notice no longer coalesces the second — ' +
        'a Master that never drains its inbox must not go silent forever either');
    } finally {
      sharedDocRecord.limits.coalesceStaleMs = original;
    }
  });

  it('#3496 PRR-B R1 BLOCKING 3: suppressNonActionableWakes stops the Master delivery itself, not merely a downstream wake nudge', async () => {
    masterListens();
    setMasterScope('all');
    await setMasterSuppress(true);
    try {
      await change(docId);
      assert.ok(!sent.some((m) => m.to === 'ws-master'),
        'opted in: the broadcast itself must not reach the Master\'s inbox, not just skip a later pane nudge about it');
    } finally {
      await setMasterSuppress(false);
    }
  });

  it('Admin-PM receives the broadcast when suppression is explicitly disabled', async () => {
    masterListens();
    setMasterScope('all');
    await change(docId);
    assert.ok(sent.some((m) => m.to === 'ws-master'));
  });
});
