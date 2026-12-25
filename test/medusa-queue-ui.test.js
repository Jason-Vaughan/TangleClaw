'use strict';

// #3508: the Action Queue screen (`public/medusa-queue-ui.js`). Both halves run
// the page's own code against the real routes over a real store. The first runs
// it on the small test DOM, so what the screen says and sends is checked on
// every host. The second opens the dashboard in Chrome, for what only a browser
// can answer: layout, contrast, focus, and whether a reload keeps the work.

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { setLevel } = require('../lib/logger');

setLevel('error');
require('./_tmux-guard').installTmuxGuard();

const store = require('../lib/store');
const testReset = require('../lib/store/_test-reset');
const mx = require('../lib/medusa-exchanges');
const queue = require('../lib/medusa-queue');
const { createServer } = require('../server');
const browser = require('../scripts/qa-browser-helper');
const { makeDocument } = require('./_mini-dom');
const { bindProject, operatorHeaders, signInOperator } = require('./_shared-docs-callers');

const SCREEN = fs.readFileSync(path.join(__dirname, '..', 'public', 'medusa-queue-ui.js'), 'utf8');
const HOUR = 3600 * 1000;
const real = { inboxes: queue._internal.inboxes, exchangeNow: mx._internal.now };

let tmpDir = null;
let server = null;
let seq = 0;
/** Projects by short name: `pm` coordinates `lane` and `peer`; `far` is in another fleet. */
let p = {};
let inbox = [];

/** A store with two fleets, and the server over it. */
async function open(config = {}) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-queue-ui-'));
  testReset.fastInit(store, tmpDir);
  const projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir);
  store.config.save({ ...store.config.load(), setupComplete: true, projectsDir, ...config });
  inbox = [];
  queue._internal.inboxes = () => [inbox];
  p = {};
  for (const names of [['pm', 'lane', 'peer'], ['far']]) {
    const group = store.projectGroups.create({ name: `fleet-${names[0]}` });
    for (const name of names) {
      const dir = path.join(projectsDir, name);
      fs.mkdirSync(dir);
      p[name] = store.projects.create({ name, path: dir, engine: 'claude' });
      store.projectGroups.addMember(group.id, p[name].id);
    }
  }
  store.coordinatorRoles.grant({ roleId: 'role_queue_ui', projectId: p.pm.id, role: 'project-manager', note: null, now: new Date().toISOString() });
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

/** Undo {@link open}. */
async function close() {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  Object.assign(queue._internal, { inboxes: real.inboxes });
  mx._internal.now = real.exchangeNow;
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

/** Send a message through the exchange ledger, `hoursAgo` hours ago, and return its Hub id. */
function send(from, to, { text = `text ${seq}`, hoursAgo = 1, ...body } = {}) {
  mx._internal.now = () => new Date(Date.now() - hoursAgo * HOUR);
  const sender = { projectId: p[from].id, sessionId: 1, workspaceId: `ws-${from}` };
  const meta = mx.validateSendMeta(body, { kind: 'project', projectId: sender.projectId }, sender.projectId);
  const x = mx.createSendIntent({ meta, sender, recipient: { workspaceId: `ws-${to}`, projectId: p[to].id, sessionId: 2 } });
  const hubId = `hub-${++seq}`;
  mx.bindHubId(x.exchange_id, hubId, { hubStatus: 'received' });
  mx._internal.now = real.exchangeNow;
  inbox.push({ id: hubId, from: sender.workspaceId, message: text });
  return hubId;
}

/** Raise a work item as the operator. */
function raise(hubIds, fields = {}) {
  queue.sweep();
  return queue.createItem(queue.resolveViewer({ kind: 'operator' }), { messageIds: hubIds, summary: 'Do the thing', ...fields }).item;
}

/** Change a work item as the operator. */
function update(item, fields) {
  return queue.updateItem(queue.resolveViewer({ kind: 'operator' }), item.itemId, { revision: item.revision, ...fields }).item;
}

/**
 * The screen on the test DOM, its requests sent by one caller.
 * @param {Record<string, string>} headers - Who is looking
 * @returns {Promise<object>} The open screen and ways to use it
 */
async function openScreen(headers) {
  const { doc } = makeDocument(['groupsToggle']);
  const make = doc.createElement;
  /** What the screen uses beyond the shared test DOM. */
  const extend = (el) => Object.assign(el, {
    scrollTop: 0,
    insertAdjacentElement: (_where, other) => el.parentNode.appendChild(other),
    contains: (other) => other === el || el.childNodes.some((c) => c.contains && c.contains(other)),
    setSelectionRange() {}
  });
  doc.createElement = (tag) => extend(make(tag));
  doc.head = doc.createElement('head');
  for (const el of doc.body.childNodes) extend(el);
  const find = (test, root = doc.body) => {
    for (const el of root.childNodes) {
      if (test(el)) return el;
      const deeper = find(test, el);
      if (deeper) return deeper;
    }
    return null;
  };
  doc.getElementById = (id) => find((el) => el.id === id);

  const { port } = server.address();
  const page = { doc, sent: [], offline: false, ticks: [] };
  let pending = 0;
  const window = {
    document: doc,
    setInterval: (fn) => page.ticks.push(fn),
    clearInterval: () => {},
    tcFetch: async (url, opts = {}) => {
      if (opts.method) page.sent.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
      if (page.offline) throw new TypeError('Failed to fetch');
      if (page.hold && url.includes(page.hold.url)) await page.hold.until;
      pending += 1;
      try {
        return await fetch(`http://127.0.0.1:${port}${url}`, { ...opts, headers: { ...headers, ...opts.headers } });
      } finally {
        pending -= 1;
      }
    }
  };
  window.window = window;
  vm.runInNewContext(SCREEN, window);

  /** Wait until the screen has stopped asking. */
  page.settle = async () => {
    for (let quiet = 0; quiet < 3; quiet = pending ? 0 : quiet + 1) await new Promise((r) => setTimeout(r, 5));
  };
  page.key = (key) => {
    const el = find((e) => typeof e.getAttribute === 'function' && e.getAttribute('data-key') === key);
    assert.ok(el, `the screen has a control "${key}"`);
    return el;
  };
  page.has = (key) => find((e) => typeof e.getAttribute === 'function' && e.getAttribute('data-key') === key) !== null;
  page.click = async (key) => {
    const el = page.key(key);
    assert.equal(el.disabled, false, `"${key}" can be pressed`);
    el.dispatch('click');
    await page.settle();
  };
  page.set = async (key, value) => {
    const el = page.key(key);
    assert.equal(el.disabled, false, `"${key}" can be changed`);
    if (el.type === 'checkbox') el.checked = value;
    else el.value = value;
    el.dispatch(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input');
    await page.settle();
  };
  page.tick = (hubId) => page.set(`pick-${messageId(hubId)}`, true);
  page.region = (label) => find((e) => typeof e.getAttribute === 'function' && e.getAttribute('aria-label') === label).text;
  page.list = () => page.region('List');
  page.detail = () => page.region('Details');
  page.notice = () => find((e) => e.classList && e.classList.contains('mq-notice')).text;
  page.summary = () => find((e) => e.classList && e.classList.contains('mq-summary')).childNodes.map((t) => t.childNodes.map((c) => c.text).join('|'));

  doc.getElementById('medusaQueueToggle').dispatch('click');
  await page.settle();
  return page;
}

/** The queue's id for a message, by its Hub id. */
function messageId(hubId) {
  queue.sweep();
  return queue.listMessages(queue.resolveViewer({ kind: 'operator' }), { limit: 200 }).messages.find((m) => m.hubId === hubId).messageId;
}

describe('the Action Queue screen (#3508)', () => {
  beforeEach(() => open());
  afterEach(close);

  /** The screen as the operator of an install with no login. */
  const operator = () => openScreen(operatorHeaders(server));

  it('counts what is open, blocked and waiting, and names who is blocked', async () => {
    const [one, two] = [send('pm', 'lane', { hoursAgo: 50 }), send('pm', 'peer')];
    send('peer', 'pm', { hoursAgo: 72 });
    update(raise([one], { ownerProjectId: p.lane.id }), { status: 'blocked', blockedReason: 'the pool is down' });
    raise([two], { dueAt: '2020-01-01' });
    const page = await operator();
    assert.deepEqual(page.summary(), [
      '2|open work items|Oldest less than a minute', '1|blocked|lane (1)', '1|overdue|', '1|without an owner|',
      '1|messages not triaged|1 still open, oldest 3 days', '3|messages not read|'
    ].map((t) => t.replace(/\|$/, '')));
    assert.match(page.list(), /BlockedDo the thingWaiting for: the pool is downOwner: lane/);
  });

  it('filters work by status, owner, who asked and age', async () => {
    raise([send('pm', 'lane')], { summary: 'for lane', ownerProjectId: p.lane.id });
    raise([send('peer', 'pm')], { summary: 'from peer' });
    update(raise([send('pm', 'peer')], { summary: 'finished', ownerProjectId: p.peer.id }), { status: 'done' });
    const page = await operator();
    const shown = () => ['for lane', 'from peer', 'finished'].filter((s) => page.list().includes(s));
    assert.deepEqual(shown(), ['for lane', 'from peer'], 'it opens on unfinished work');
    await page.set('filter-status', 'done');
    assert.deepEqual(shown(), ['finished']);
    await page.set('filter-status', '');
    await page.set('filter-owner', String(p.lane.id));
    assert.deepEqual(shown(), ['for lane']);
    await page.set('filter-owner', 'none');
    assert.deepEqual(shown(), ['from peer']);
    await page.set('filter-owner', '');
    await page.set('filter-source', String(p.peer.id));
    assert.deepEqual(shown(), ['from peer']);
    await page.set('filter-minAgeSeconds', '3600');
    assert.deepEqual(shown(), []);
    assert.match(page.list(), /No work items match these filters/);
  });

  it('says what happened to a message apart from what was decided about it', async () => {
    const [read, linked] = [send('pm', 'lane', { replyRequired: true }), send('pm', 'lane', { replyRequired: true })];
    const caller = { kind: 'project', projectId: p.lane.id };
    mx.recordRead([read, linked], 'ws-lane', caller);
    mx.recordAcknowledged([linked], 'ws-lane', caller);
    raise([linked]);
    const page = await operator();
    await page.click('tab-mail');
    assert.match(page.list(), /pm → laneDelivery: Read, not acknowledgedWork: Not triaged/);
    await page.set('filter-disposition', 'linked');
    assert.match(page.list(), /Delivery: AcknowledgedWork: Has a work item/);
    await page.click(`work-${messageId(linked)}`);
    assert.equal(page.key('field-status').value, 'new', 'acknowledging the message did not move the work');
  });

  it('turns two alerts into one work item, and keeps both behind it', async () => {
    const alerts = [send('peer', 'lane', { text: 'same' }), send('peer', 'lane', { text: 'same' })];
    const page = await operator();
    await page.click('tab-mail');
    assert.match(page.list(), /Repeats an earlier message/);
    for (const a of alerts) await page.tick(a);
    await page.click('Make work item');
    assert.equal(page.key('field-owner').value, String(p.lane.id), 'the one they were sent to is offered as the owner');
    await page.click('Raise work item');
    assert.match(page.notice(), /summary/, 'the server says what is missing');
    await page.set('field-summary', 'Look at the alert');
    await page.click('Raise work item');
    assert.equal(page.notice(), 'Work item raised.');
    assert.equal(page.detail().split('peer → lane').length - 1, 2);
    assert.match(page.detail(), /Raised: NewOperator.*Owner: lane/);
    const { items, total } = queue.listItems(queue.resolveViewer({ kind: 'operator' }), {});
    assert.deepEqual([total, items[0].sourceCount], [1, 2]);

    await page.click(`off-${messageId(alerts[1])}`);
    assert.equal(page.detail().split('peer → lane').length - 1, 1);
    assert.match(page.detail(), /Message taken off/);
  });

  it('adds a message to work that is already open, and merges two items into one', async () => {
    const kept = raise([send('pm', 'lane')], { summary: 'keep' });
    raise([send('peer', 'lane')], { summary: 'double' });
    const late = send('peer', 'lane');
    const page = await operator();
    await page.click('tab-mail');
    await page.tick(late);
    await page.click('Make work item');
    await page.set('raise-target', kept.itemId);
    await page.click('Add to that item');
    assert.equal(page.notice(), 'Added to that work item.');
    const other = queue.listItems(queue.resolveViewer({ kind: 'operator' }), {}).items.find((i) => i.summary === 'double');
    await page.set('merge-from', other.itemId);
    await page.click('Merge');
    assert.match(page.notice(), /^Merged/);
    assert.match(page.detail(), /Another item was merged into this one/);
    assert.equal(page.detail().includes(other.itemId), false, 'no raw id reaches the reader');
    await page.set('filter-status', 'superseded');
    await page.click(other.itemId);
    assert.match(page.detail(), /This item was merged into another one/);
    assert.equal(page.has('Save'), false);
  });

  it('marks messages as needing nothing, says which choices are out of sight, and takes it back', async () => {
    const [one, two] = [send('pm', 'lane'), send('pm', 'peer')];
    const page = await operator();
    await page.click('tab-mail');
    await page.tick(one);
    await page.tick(two);
    await page.set('filter-recipient', String(p.peer.id));
    assert.match(page.list(), /2 chosen, 1 of them not in this list/);
    await page.click('No action needed');
    await page.set('filter-recipient', '');
    assert.match(page.list(), /No messages match/);
    await page.set('filter-disposition', 'no_action');
    await page.tick(one);
    await page.click('Back to not triaged');
    assert.equal(page.list().includes('pm → lane'), false);
  });

  it('reassigns and moves work, with who, when and why in its history', async () => {
    const item = raise([send('pm', 'lane')], { ownerProjectId: p.lane.id });
    const page = await operator();
    await page.click(item.itemId);
    await page.click('Save');
    assert.match(page.notice(), /Nothing has changed yet/);
    assert.equal(page.sent.length, 0);
    await page.set('field-status', 'blocked');
    await page.click('Save');
    assert.match(page.notice(), /say what it waits for/);
    await page.set('field-blockedReason', 'waiting for the key');
    await page.set('field-owner', String(p.peer.id));
    await page.set('field-note', 'lane is away');
    await page.click('Save');
    assert.equal(page.notice(), 'Saved.');
    assert.match(page.detail(), /Owner: lane → peer“lane is away”Operator/);
    assert.match(page.detail(), /Status: New → Blocked/);
    assert.deepEqual(page.sent.at(-1).body, {
      revision: item.revision, status: 'blocked', blockedReason: 'waiting for the key', ownerProjectId: p.peer.id, note: 'lane is away'
    }, 'only what changed is sent');
  });

  it('does not save over a change made meanwhile, and keeps what was typed', async () => {
    const item = raise([send('pm', 'lane')]);
    const page = await operator();
    await page.click(item.itemId);
    await page.set('field-nextAction', 'mine');
    update(item, { nextAction: 'theirs' });
    await page.click('Save');
    assert.equal(queue.getItem(queue.resolveViewer({ kind: 'operator' }), item.itemId).item.nextAction, 'theirs');
    assert.match(page.detail(), /Someone changed this item while you were editing/);
    assert.equal(page.key('field-nextAction').value, 'mine');
    await page.click('Drop my edits and load theirs');
    assert.equal(page.key('field-nextAction').value, 'theirs');
  });

  it('shows one agent\'s queue, what it may see and why, and leads to its messages', async () => {
    send('peer', 'lane');
    send('pm', 'peer');
    raise([send('pm', 'lane')], { summary: 'lane work', ownerProjectId: p.lane.id });
    const page = await operator();
    await page.click('tab-agents');
    await page.set('agent-search', 'LAN');
    assert.equal(page.has(`agent-${p.pm.id}`), false);
    await page.click(`agent-${p.lane.id}`);
    assert.match(page.detail(), /Open work it owns \(1\).*lane work/);
    assert.match(page.detail(), /nobody has triaged \(1\)/);
    assert.match(page.detail(), /Queues it can see or change.*laneSee and changeIts own queue.*peerSee onlySame fleet/);
    assert.match(page.detail(), /Who else.*pmSee and changeIt coordinates this fleet \(project manager\).*OperatorSee and change/);
    await page.click('Triage them');
    assert.match(page.list(), /peer → lane/);
    assert.equal(page.list().includes('pm → peer'), false);
  });

  it('locks who-may-see-what until the operator signs in, then grants and takes back', async () => {
    let page = await operator();
    await page.click('tab-agents');
    await page.click(`agent-${p.pm.id}`);
    assert.match(page.detail(), /turn on TangleClaw's login and sign in/);
    assert.deepEqual(['grant-target', 'grant-level', 'Give access'].map((k) => page.key(k).disabled), [true, true, true]);

    store.config.save({ ...store.config.load(), authEnabled: true });
    page = await openScreen(await signInOperator(server));
    await page.click('tab-agents');
    await page.click(`agent-${p.pm.id}`);
    await page.set('grant-target', String(p.far.id));
    await page.click('Give access');
    assert.match(page.detail(), /farSee onlyThe operator granted it/);
    const [grant] = queue.listGrants();
    assert.deepEqual([grant.grantee.projectId, grant.target.projectId, grant.level], [p.pm.id, p.far.id, 'read']);
    await page.click(`revoke-${grant.grantId}`);
    assert.equal(page.detail().includes('The operator granted it'), false);
    assert.deepEqual(queue.listGrants(), []);
  });

  it('shows another fleet\'s work only as far as the server lets it', async () => {
    const item = raise([send('far', 'pm')], { summary: 'secret plan', nextAction: 'secret step', ownerProjectId: p.pm.id });
    const page = await openScreen(bindProject(p.far).headers);
    assert.match(page.list(), /Details withheldWork in another fleet: new/);
    await page.click(item.itemId);
    assert.match(page.detail(), /This work is in another fleet/);
    assert.equal(page.has('Save'), false);
    assert.equal(/secret/.test(page.list() + page.detail()), false);
  });

  it('lets a project look at its fleet\'s work without offering to change it', async () => {
    const item = raise([send('pm', 'peer')], { ownerProjectId: p.peer.id });
    const page = await openScreen(bindProject(p.lane).headers);
    await page.click(item.itemId);
    assert.match(page.detail(), /You can read this item but not change it. Same fleet/);
    assert.equal(page.key('field-status').disabled, true);
    assert.equal(page.has('Save'), false);
  });

  it('says when TangleClaw does not answer, keeps what it had, and recovers', async () => {
    const item = raise([send('pm', 'lane')]);
    const page = await operator();
    await page.click(item.itemId);
    await page.set('field-priority', 'high');
    page.offline = true;
    await page.click('Save');
    assert.match(page.notice(), /did not answer/);
    assert.match(page.list(), /Do the thing/);
    assert.equal(page.key('field-priority').value, 'high');
    page.offline = false;
    await page.click('Save');
    assert.equal(page.notice(), 'Saved.');
  });

  it('refreshes on its own, except while a form is being filled in', async () => {
    const item = raise([send('pm', 'lane')]);
    const page = await operator();
    update(item, { summary: 'renamed' });
    page.ticks[0]();
    await page.settle();
    assert.match(page.list(), /renamed/);
    page.key('filter-owner').focus();
    raise([send('pm', 'peer')], { summary: 'later' });
    page.ticks[0]();
    await page.settle();
    assert.equal(page.list().includes('later'), false);
  });

  it('draws the latest question\'s answer, even when an earlier one arrives after it', async () => {
    raise([send('pm', 'lane')], { summary: 'for lane', ownerProjectId: p.lane.id });
    raise([send('pm', 'peer')], { summary: 'for peer', ownerProjectId: p.peer.id });
    const page = await operator();
    let release;
    page.hold = { url: `owner=${p.lane.id}`, until: new Promise((resolve) => { release = resolve; }) };
    const owner = page.key('filter-owner');
    owner.value = String(p.lane.id);
    owner.dispatch('change');
    await page.set('filter-owner', String(p.peer.id));
    release();
    await page.settle();
    assert.equal(page.list().includes('for lane'), false);
    assert.match(page.list(), /for peer/);
  });

  it('sends one change for a double press', async () => {
    const item = raise([send('pm', 'lane')]);
    const page = await operator();
    await page.click(item.itemId);
    await page.set('field-status', 'done');
    const save = page.key('Save');
    save.dispatch('click');
    save.dispatch('click');
    await page.settle();
    assert.equal(page.sent.length, 1);
    assert.equal(page.notice(), 'Saved.');
  });

  it('sets a due time in the reader\'s zone, and clears it', async () => {
    const item = raise([send('pm', 'lane')]);
    const page = await operator();
    await page.click(item.itemId);
    await page.set('field-dueAt', '2030-05-06T07:08');
    await page.click('Save');
    assert.equal(page.sent.at(-1).body.dueAt, new Date(2030, 4, 6, 7, 8).toISOString());
    assert.equal(page.key('field-dueAt').value, '2030-05-06T07:08');
    await page.set('field-dueAt', '');
    await page.click('Save');
    assert.equal(page.sent.at(-1).body.dueAt, null);
  });

  it('raises a second item from a message that asked for two things, only when told so', async () => {
    const hubId = send('pm', 'lane');
    raise([hubId], { summary: 'first thing' });
    const page = await operator();
    await page.click('tab-mail');
    await page.set('filter-disposition', 'linked');
    await page.tick(hubId);
    await page.click('Make work item');
    await page.set('field-summary', 'second thing');
    await page.click('Raise work item');
    assert.match(page.notice(), /already/);
    await page.set('split', true);
    await page.click('Raise work item');
    assert.equal(page.notice(), 'Work item raised.');
  });

  it('says when a conversation ended without the message being acknowledged', async () => {
    const hubId = send('pm', 'lane', { replyRequired: true });
    queue.sweep();
    const [{ exchangeId }] = queue.listMessages(queue.resolveViewer({ kind: 'operator' })).messages;
    mx.close(exchangeId, { kind: 'project', projectId: p.pm.id });
    const page = await operator();
    await page.click('tab-mail');
    assert.ok(page.has(`pick-${messageId(hubId)}`));
    assert.match(page.list(), /Delivery: Not read, conversation ended/);
    assert.equal(page.list().includes('Needs a reply'), false);
  });

  it('pages through a long list, and starts over when the filter changes', async () => {
    for (let i = 0; i < 51; i++) send('pm', 'lane');
    const page = await operator();
    await page.click('tab-mail');
    assert.match(page.list(), /1 to 50 of 51/);
    await page.click('More rows');
    assert.match(page.list(), /51 to 51 of 51/);
    await page.set('filter-recipient', String(p.lane.id));
    assert.match(page.list(), /1 to 50 of 51/);
    await page.click('More rows');
    await page.click('Earlier rows');
    assert.match(page.list(), /1 to 50 of 51/);
  });

  it('adds itself once, and only where the dashboard has a place for it', () => {
    const { doc } = makeDocument([]);
    const window = { document: doc };
    window.window = window;
    vm.runInNewContext(SCREEN, window);
    assert.equal(window.tcMedusaQueue.mount(), false);
  });
});

/** Why this host cannot run the browser half, or false. */
const noChrome = (() => {
  try {
    browser.resolveChromeBinary();
    return false;
  } catch (err) {
    return err.message;
  }
})();

describe('the Action Queue screen in Chrome (#3508)', { skip: noChrome }, () => {
  let chrome = null;
  let conn = null;
  let stateBefore;
  /** Alerts nobody has triaged, and the seeded item. */
  let alerts = [];
  const HOSTILE = '<img src=x onerror="console.error(\'markup ran\')"> averyveryverylongunbrokenwordthatcannotwrapanywhereonaphone';

  /** Run code in the page and return its answer. */
  async function run(body) {
    const r = await conn.send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  /** Load the dashboard and open the screen. */
  async function load() {
    const loaded = conn.waitForEvent('Page.loadEventFired', 20000);
    await conn.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await loaded;
    await run(`await until(() => document.getElementById('medusaQueueToggle'));
      document.getElementById('medusaQueueToggle').focus();
      tcMedusaQueue.open(); await until(() => document.querySelector('.mq-row'));`);
  }

  /** Press a control by its `data-key`, then wait for the page to say so. */
  const press = (key, thenShows) => run(`(await until(() => byKey(${JSON.stringify(key)}))).click();
    await until(() => document.querySelector('#medusaQueueDialog').innerText.includes(${JSON.stringify(thenShows)}));`);

  /** Press a real key. */
  async function type(key, { shift = false } = {}) {
    for (const event of ['rawKeyDown', 'keyUp']) {
      await conn.send('Input.dispatchKeyEvent', { type: event, key, code: key, windowsVirtualKeyCode: { Tab: 9, Escape: 27 }[key], modifiers: shift ? 8 : 0 });
    }
  }

  before(async () => {
    await open({ authEnabled: true });
    stateBefore = process.env.QA_BROWSER_HELPER_STATE;
    process.env.QA_BROWSER_HELPER_STATE = path.join(tmpDir, 'browser-state.json');
    const session = await signInOperator(server);
    // A test's HOME has no login keychain, and Chrome's network waits on one for ever.
    chrome = await browser.launchChrome({}, { spawnImpl: (bin, args, opts) => spawn(bin, [...args, '--use-mock-keychain'], opts) });
    const target = await browser.openTarget(chrome.port, 'about:blank');
    ({ conn } = await browser.connectForAction(target.targetId));
    for (const cookie of session.Cookie.split('; ')) {
      const [name, ...value] = cookie.split('=');
      await conn.send('Network.setCookie', { name, value: value.join('='), url: `http://127.0.0.1:${server.address().port}/` });
    }
    await conn.send('Page.enable');
    await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.problems = [];
      const said = console.error;
      console.error = (...a) => { problems.push(a.map(String).join(' ')); said(...a); };
      addEventListener('error', (e) => problems.push(e.message || 'failed to load ' + e.target.src), true);
      addEventListener('unhandledrejection', (e) => problems.push(String(e.reason)));
      window.byKey = (k) => document.querySelector('#medusaQueueDialog [data-key="' + CSS.escape(k) + '"]');
      window.until = async (test) => {
        for (let i = 0; i < 500; i++) { const got = test(); if (got) return got; await new Promise((r) => setTimeout(r, 20)); }
        throw new Error('never happened: ' + test);
      };` });

    alerts = [send('peer', 'lane', { text: 'same', replyRequired: true, priority: 'blocking' }), send('peer', 'lane', { text: 'same', replyRequired: true })];
    update(raise([send('pm', 'lane', { replyRequired: true })], { summary: HOSTILE, ownerProjectId: p.lane.id, priority: 'urgent', dueAt: '2020-01-01', nextAction: 'ask' }),
      { status: 'blocked', blockedReason: 'the pool is down' });
    raise([send('pm', 'peer')], { summary: 'another', priority: 'high' });
  });

  after(async () => {
    if (conn) conn.close();
    if (chrome) await browser.shutdownInstance(chrome.port);
    if (stateBefore === undefined) delete process.env.QA_BROWSER_HELPER_STATE;
    else process.env.QA_BROWSER_HELPER_STATE = stateBefore;
    await close();
  });

  /** Everything wrong with the layout and colours now on screen. */
  const FAULTS = `
    const root = document.getElementById('medusaQueueDialog');
    const rgba = (c) => { const [r, g, b, a = 1] = c.match(/[\\d.]+/g).map(Number); return [r, g, b, a]; };
    const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
    const light = (c) => c.slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ground = (el) => { const c = rgba(getComputedStyle(el).backgroundColor); return c[3] === 1 || el === root ? c : over(c, ground(el.parentElement)); };
    const faults = [];
    if (root.scrollWidth > innerWidth) faults.push('the page scrolls sideways');
    for (const el of root.querySelectorAll('*')) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      const name = el.tagName + ' "' + (el.getAttribute('data-key') || el.textContent).slice(0, 40) + '"';
      if (box.right > innerWidth + 0.5 || box.left < -0.5) faults.push(name + ' is cut off');
      const target = el.type === 'checkbox' ? el.closest('label').getBoundingClientRect() : box;
      if (el.matches('button, select, input, textarea') && target.height < 44) faults.push(name + ' is only ' + target.height + 'px tall');
      const says = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      if (!says || el.closest(':disabled') || el.tagName === 'OPTION') continue;
      const [a, b] = [light(rgba(getComputedStyle(el).color)), light(ground(el))].sort((x, y) => y - x);
      const contrast = (a + 0.05) / (b + 0.05);
      if (contrast < 4.5) faults.push(name + ' has contrast ' + contrast.toFixed(2));
    }
    return faults;`;

  for (const width of [320, 375, 1280]) {
    it(`fits and reads at ${width}px in all three themes`, async () => {
      await conn.send('Emulation.setDeviceMetricsOverride', { width, height: 812, deviceScaleFactor: 1, mobile: width < 600 });
      await load();
      const check = async (view) => {
        for (const theme of ['dark', 'light', 'high-contrast']) {
          const faults = await run(`document.documentElement.dataset.theme = '${theme}'; ${FAULTS}`);
          assert.deepEqual(faults, [], `${view}, ${theme}`);
        }
      };
      await check('work');
      if (width < 600) {
        await press('filters', 'Overdue only');
        await check('work with its filters');
      }
      await run(`document.querySelector('.mq-row').click(); await until(() => byKey('Save'));`);
      await check('a work item');
      await press('tab-mail', 'peer → lane');
      await run(`for (const box of [0, 1]) { document.querySelectorAll('.mq-tick input')[box].click(); }`);
      await check('messages');
      await press('Make work item', 'Raise work item');
      await check('raising work');
      await press('tab-agents', 'Queues it can change');
      await press(`agent-${p.pm.id}`, 'Its own queue');
      await check('an agent');
      assert.deepEqual(await run('return problems;'), []);
    });
  }

  it('shows what an agent wrote as text, never as markup', async () => {
    await load();
    const seen = await run(`return [document.querySelector('.mq-row .mq-title').textContent, document.querySelectorAll('#medusaQueueDialog img').length, problems];`);
    assert.deepEqual(seen, [HOSTILE, 0, []]);
  });

  it('keeps the keyboard inside, keeps its place across a refresh, and gives focus back', async () => {
    await load();
    const at = () => run('const a = document.activeElement; return a.getAttribute("data-key") || a.id || a.textContent;');
    assert.equal(await at(), 'Close');
    await type('Tab', { shift: true });
    assert.equal(await run(`return document.getElementById('medusaQueueDialog').contains(document.activeElement) && document.activeElement.textContent !== 'Close';`), true);
    await type('Tab');
    assert.equal(await at(), 'Close');

    await run(`document.querySelector('.mq-row').click(); const f = await until(() => byKey('field-nextAction')); f.focus(); f.setSelectionRange(1, 2);
      await tcMedusaQueue.load();`);
    assert.deepEqual(await run('const a = document.activeElement; return [a.getAttribute("data-key"), a.selectionStart, a.selectionEnd];'), ['field-nextAction', 1, 2]);

    await type('Escape');
    assert.deepEqual(await run(`return [document.getElementById('medusaQueueDialog').hidden, document.activeElement.id];`), [true, 'medusaQueueToggle']);
  });

  it('takes two alerts to one finished work item, which a reload still shows', async () => {
    await load();
    await press('tab-mail', 'peer → lane');
    await run(`for (const id of ${JSON.stringify(alerts.map(messageId))}) byKey('pick-' + id).click();`);
    await press('Make work item', 'Raise work item');
    await run(`const f = byKey('field-summary'); f.value = 'Look at the alert'; f.dispatchEvent(new Event('input'));`);
    await press('Raise work item', 'Work item raised.');
    await run(`const f = byKey('field-status'); f.value = 'done'; f.dispatchEvent(new Event('change'));`);
    await press('Save', 'Status: New → Done');
    await load();
    await run(`const f = byKey('filter-status'); f.value = 'done'; f.dispatchEvent(new Event('change'));
      await until(() => document.querySelector('.mq-row .mq-title').textContent === 'Look at the alert');`);
    await press('tab-mail', 'Not triaged');
    await run(`const f = byKey('filter-disposition'); f.value = 'linked'; f.dispatchEvent(new Event('change'));`);
    await run(`await until(() => document.querySelector('#medusaQueueDialog').innerText.includes('Delivery: Not read\\nWork: Has a work item'));`);
    assert.deepEqual(await run('return problems;'), []);
  });
});
