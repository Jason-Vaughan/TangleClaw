'use strict';

const { it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { useThrowawayStore } = require('./_engine-store');
const store = require('../lib/store');
const monitor = require('../lib/check-watch');
const watches = require('../lib/check-watch-store');
const policy = require('../lib/check-watch-policy');
const state = require('../lib/check-watch-state');
const exchanges = require('../lib/medusa-exchanges');
const wake = require('../lib/medusa-wake');
const launch = require('../lib/launch-sequence');
const fixtures = require('./_wake-fixtures').CODEX_FIXTURE_SETS[0].panes;
const workspaceId = 'planning-ws';
const nonce = '012345abcdef';
const nextNonce = 'abcd23456789';
let tmp, owner, session, channel, launchId, watch, clock, grant, entries;
const originalWake = { ...wake._internal };
const originalMonitor = { ...monitor._internal };
const originalPolicy = { ...policy._internal };

beforeEach(() => {
  tmp = useThrowawayStore('check-settlement');
  clock = Date.now();
  owner = store.projects.create({ name: 'planning', path: tmp.path + '/pm' });
  const sibling = store.projects.create({ name: 'code', path: tmp.path + '/code' });
  const group = store.projectGroups.create({ name: 'fleet' });
  for (const p of [owner, sibling]) store.projectGroups.addMember(group.id, p.id);
  grant = { ownerProjectId: owner.id, groupId: group.id, siblingProjectId: sibling.id, repo: 'fleet/code' };
  entries = [grant];
  launchId = launch.mintLaunchId();
  const snapshot = launch.buildSnapshot({ project: owner, launchId, engineProfile: store.engines.get('codex'),
    applicability: { applicable: false, reason: 'fixture' }, rendered: null, rules: [] });
  session = store.sessions.start({ projectId: owner.id, engineId: 'codex', tmuxSession: 'fixture', launchSequence: snapshot });
  channel = store.startupControlChannels.open({ sessionId: session.id, sequenceId: store.launchSequences.getBySession(session.id).id,
    engineId: 'codex', adapter: 'codex', adapterState: { threadId: 'original-thread' } });
  Object.assign(policy._internal, {
    listener: () => ({ state: 'listening', workspaceId, unread: 0 }),
    grants: () => entries,
    origin: async () => ({ exitCode: 0, stdout: 'git@github.com:Fleet/Code.git\n' })
  });
  watches._internal.now = () => new Date(clock).toISOString();
  const { target } = policy.registration(owner.id, launchId);
  assert.equal(target.threadId, 'original-thread');
  watch = watches.registerWatch({ projectId: owner.id, launchId, sessionId: session.id,
    repo: grant.repo, checkName: 'untrusted text', headSha: 'a'.repeat(40), prNumber: 1, dueAt: clock + 60000,
    binding: { version: 1, target, grant } }).watch;
  assert.ok(watch);
  wake._internal.now = () => clock;
});

afterEach(() => {
  wake.stop();
  Object.assign(wake._internal, originalWake);
  Object.assign(policy._internal, originalPolicy);
  Object.assign(monitor._internal, originalMonitor);
  watches._internal.now = () => new Date().toISOString();
  tmp.cleanup();
});

function conclude() {
  const result = watches.recordRead(watch.watchId, { status: 'concluded', conclusion: 'success',
    runId: '2', completedAt: new Date(clock).toISOString() });
  assert.equal(result.ok, true);
  watch = result.watch;
}

function anotherWatch(number, sibling = false) {
  const { target } = policy.registration(owner.id, launchId);
  const result = watches.registerWatch({ projectId: owner.id, launchId, sessionId: session.id,
    repo: sibling ? grant.repo : 'planning/home', checkName: 'CI', headSha: 'b'.repeat(40),
    prNumber: number, dueAt: clock + 60000, binding: { version: 1, target, grant: sibling ? grant : null } });
  assert.ok(result.ok, result.message);
  return result.watch;
}

function settle(kind = 'wake', to = workspaceId, hub = 'hub-' + kind) {
  if (kind === 'wake') conclude();
  else clock += 61000;
  const requestId = state.requestIdFor(watch.watchId, kind);
  const meta = exchanges.validateSendMeta({ requestId }, { kind: 'system' }, null);
  const { exchange_id: exchangeId } = exchanges.createSendIntent({ meta,
    sender: { sessionId: monitor.LISTENER_KEY, projectId: null, workspaceId: 'check-service' },
    recipient: { workspaceId: to, projectId: owner.id, sessionId: session.id } });
  exchanges.bindHubId(exchangeId, hub, { hubStatus: 'received' });
  assert.ok(watches.recordSent(watch.watchId, kind, { exchangeId, workspaceId: to }).ok);
  return { ...state.settlement(watch, clock), exchangeId, workspaceId, watch };
}

const claim = (item, token = nonce) => exchanges.claimCheckHost(item, session, workspaceId, token, clock);
const next = () => wake._internal.nextSettlement(session.id, launchId, workspaceId);
const ack = () => exchanges.recordAcknowledged(['hub-wake'], workspaceId, { kind: 'project', projectId: owner.id });

it('a closed project message survives compaction with a private, once-only host claim', () => {
  const item = settle();
  const id = item.exchangeId;
  const ordinary = store.medusaExchanges.get(id);
  assert.equal(claim(item), true);
  assert.equal(claim(item, nextNonce), false);
  assert.deepEqual(store.medusaExchanges.get(id), ordinary);
  assert.equal(exchanges.recordCheckHost(id, nonce, 'attempt'), true);
  assert.equal(exchanges.recordCheckHost(id, nextNonce, 'accepted'), false);
  assert.equal(exchanges.recordWakeForRecipient(workspaceId, 'wake_accepted', { attemptNonce: nonce }), 0);
  for (let i = 0; i < 12; i++) {
    exchanges.recordWakeForRecipient(workspaceId, 'wake_attempted', { detail: { nonce: 'ordinary-' + i } });
  }
  assert.equal(exchanges.recordCheckHost(id, nonce, 'accepted'), true);
  assert.equal(exchanges.recordCheckHost(id, nonce, 'accepted'), false);
  assert.equal(ack(), 1);
  const projection = exchanges.replay(id);
  assert.equal(projection.state, 'closed');
  for (let n = 0; n < 2; n++) {
    exchanges.pruneExchangeHistory(owner.id, id);
    assert.deepEqual(exchanges.replay(id), projection);
    const facts = store.medusaExchanges.facts(id);
    assert.equal(facts.filter((f) => f.proof === 'check-watch-host-v1').length, 4);
    assert.equal(JSON.parse(exchanges.wakeStanding(facts).attempt.detail_json).nonce, 'ordinary-11');
    assert.equal(exchanges.checkHostState(id, clock), 'accepted');
    assert.equal(claim(item, nextNonce), false);
    store.close();
    store.init();
  }
  assert.equal(next(), null);
  store.getDb().prepare("DELETE FROM medusa_exchange_facts WHERE exchange_id = ? AND code = 'claim'").run(id);
  assert.equal(exchanges.checkHostState(id, clock), 'unconfirmed');
  assert.equal(claim(item, nextNonce), false);
});

for (const stage of ['claim', 'attempt', 'accepted']) {
  it('never replays after losing all host wake facts following ' + stage, () => {
    const item = settle();
    ack();
    assert.ok(claim(item));
    if (stage !== 'claim') assert.ok(exchanges.recordCheckHost(item.exchangeId, nonce, 'attempt'));
    if (stage === 'accepted') assert.ok(exchanges.recordCheckHost(item.exchangeId, nonce, 'accepted'));
    store.getDb().prepare("DELETE FROM medusa_exchange_facts WHERE exchange_id = ? AND proof = 'check-watch-host-v1'").run(item.exchangeId);
    exchanges.pruneExchangeHistory(owner.id, item.exchangeId);
    store.close();
    store.init();
    assert.equal(exchanges.replay(item.exchangeId).state, 'closed');
    assert.equal(exchanges.checkHostState(item.exchangeId, clock), 'unconfirmed');
    assert.equal(claim(item, nextNonce), false);
    assert.equal(next(), null);
  });
}

it('requires positive independent permission even before the first attempt', () => {
  const item = settle();
  ack();
  store.getDb().prepare("DELETE FROM medusa_exchange_facts WHERE exchange_id = ? AND code = 'unused'").run(item.exchangeId);
  assert.equal(next(), null);
  assert.equal(claim(item), false);
});

it('a normal ACK allows the original host only, without reopening or changing timestamps', () => {
  const item = settle();
  ack();
  const before = exchanges.replay(item.exchangeId);
  assert.equal(next().exchangeId, item.exchangeId);
  assert.ok(claim(item));
  assert.deepEqual(exchanges.replay(item.exchangeId), before);
  store.close();
  store.init();
  assert.equal(claim(item, nextNonce), false);
  assert.equal(next(), null);
  assert.equal(exchanges.checkHostState(item.exchangeId, clock), 'unconfirmed');
});

it('pruned exchanges and unrelated or retargeted deliveries cannot create a host attempt', () => {
  const item = settle('wake', 'other-ws');
  assert.equal(claim(item), false);
  exchanges.closeAsSystemOwner(item.exchangeId, { kind: 'system', sessionKey: monitor.LISTENER_KEY });
  store.getDb().prepare('DELETE FROM medusa_exchange_facts WHERE exchange_id = ?').run(item.exchangeId);
  store.getDb().prepare('DELETE FROM medusa_exchanges WHERE exchange_id = ?').run(item.exchangeId);
  assert.equal(claim(item), false);
  assert.equal(next(), null);
});

it('a due alarm is unknown, a late result has its own claim, and stale alarms cannot run', () => {
  const alarm = settle('alarm');
  assert.equal(next().outcome, 'unknown');
  assert.ok(claim(alarm));
  const result = settle();
  assert.equal(claim(alarm, nextNonce), false);
  assert.equal(next().outcome, 'ready');
  assert.ok(claim(result, nextNonce));
});

it('suppresses cancelled alarms and replacement threads', () => {
  const item = settle('alarm');
  store.startupControlChannels.setAdapterState(channel.id, { threadId: 'other' });
  assert.equal(claim(item), false);
  store.startupControlChannels.setAdapterState(channel.id, { threadId: 'original-thread' });
  assert.ok(watches.cancelWatch(watch.watchId, { projectId: owner.id, launchId }).ok);
  assert.equal(claim(item), false);
});

it('rejects changed or missing grants and origin drift, including revocation during polling', async () => {
  assert.ok(await watches.authorizedWatch(watch.watchId));
  entries = [{ ...grant, groupId: 'unrelated' }];
  assert.equal(await watches.authorizedWatch(watch.watchId), null);
  entries = [grant];
  const origin = policy._internal.origin;
  policy._internal.origin = async () => ({ exitCode: 0, stdout: 'git@github.com:other/code.git' });
  assert.equal(await watches.authorizedWatch(watch.watchId), null);
  policy._internal.origin = origin;
  monitor._internal.medusa = () => ({ stopSession: () => {} });
  monitor._internal.activeSessions = () => [];
  monitor._internal.readCheck = async () => {
    entries = [];
    return { status: 'concluded', conclusion: 'success', runId: '2', completedAt: new Date(clock).toISOString() };
  };
  const out = await monitor.tick(clock);
  assert.equal(out.read, 1);
  const latest = watches.getWatch(watch.watchId);
  assert.equal(latest.result, null);
  assert.match(latest.lastRead.detail, /authorization unavailable/);
});

function codexPane() {
  const lines = fixtures.idle.lines;
  let pane = lines;
  let busy = true;
  const sent = [];
  Object.assign(wake._internal, {
    listLiveAll: () => [session], masterWakeRecord: () => null, getProject: () => owner,
    loadProjectConfig: () => ({ medusaWake: true }), wrapRunning: () => false, rotationOpen: () => false,
    launchSequence: (id) => ({ ...store.launchSequences.getBySession(id), applicability: 'applicable', readyAt: new Date(clock).toISOString() }),
    startupReadiness: () => ({ blocker: null }), controlBlocking: () => ({ blocked: false }),
    getStatus: policy._internal.listener, getMessages: () => [], answeredDecision: () => null,
    declaresObserver: () => true, observeActivity: async () => ({ channel: 'present', state: busy ? 'busy' : 'idle' }),
    capturePane: () => ({ lines: pane }), cursorInfo: () => null,
    readPaneAsync: async () => ({ cap: { lines: pane }, cursor: { x: 1, y: 2 } }),
    verifySubmission: async () => ({ outcome: 'unknown' }),
    injectCommand: (_project, line, options) => {
      const refusal = options.recheck({ cap: { lines: pane }, cursor: { x: 1, y: 2 } });
      if (refusal) return refusal;
      sent.push(line);
      return { ok: true };
    }
  });
  const verdicts = [];
  const ticks = async () => {
    for (let n = 0; n < 10; n++) {
      wake._internal.tick();
      await new Promise((resolve) => setImmediate(resolve));
      verdicts.push(wake.peerReachability(workspaceId).reason);
      clock += wake.ENGINE_SETTLING_MS;
    }
  };
  return { ticks, sent, verdicts, idle() { busy = false; pane = lines; }, draft() { busy = false; pane = fixtures.typing.lines; } };
}

it('skips a drifted origin and revisits it after restoration without duplicating either prompt', async () => {
  const first = settle();
  ack();
  watch = anotherWatch(2);
  const second = settle('wake', workspaceId, 'hub-second');
  exchanges.recordAcknowledged(['hub-second'], workspaceId, { kind: 'project', projectId: owner.id });
  const origin = policy._internal.origin;
  policy._internal.origin = async () => ({ exitCode: 0, stdout: 'git@github.com:elsewhere/code.git' });
  const ui = codexPane();
  ui.idle();
  await ui.ticks();
  await ui.ticks();
  assert.equal(watches.authorizationHold(first.watchId), 'host-nudge');
  assert.equal(exchanges.checkHostState(first.exchangeId, clock), 'pending');
  assert.equal(ui.sent.length, 1);
  assert.ok(ui.sent[0].includes(second.watchId));
  policy._internal.origin = origin;
  await ui.ticks();
  await ui.ticks();
  assert.equal(ui.sent.length, 2);
  assert.ok(ui.sent[1].includes(first.watchId));
  assert.equal(watches.authorizationHold(first.watchId), null);
});

it('no-unread Codex settles once when idle, never on a busy channel or over a draft', async () => {
  const item = settle();
  assert.equal(wake._internal.hostMail({ id: 'hub-wake' }, session, workspaceId), true);
  assert.equal(wake._internal.hostMail({ id: 'peer' }, session, workspaceId), false);
  ack();
  const { ticks, sent, verdicts, draft, idle } = codexPane();
  await ticks();
  draft();
  await ticks();
  assert.deepEqual(sent, []);
  idle();
  await ticks();
  assert.equal(sent.length, 1, JSON.stringify(verdicts));
  assert.ok(sent[0].startsWith('[TangleClaw Check] ready. tc check show ' + watch.watchId));
  assert.doesNotMatch(sent[0], /original-thread|untrusted|planning-ws/);
  assert.equal(exchanges.checkHostState(item.exchangeId, clock), 'unconfirmed');
  assert.equal(next(), null);
});

it('serializes competing claims, fails closed on a missing nonce reservation and never reconstructs it', async () => {
  const item = settle();
  ack();
  const results = await Promise.all([nonce, nextNonce].map(async (id) => {
    assert.ok(await watches.authorizedWatch(item.watchId));
    return claim(item, id);
  }));
  assert.equal(results.filter(Boolean).length, 1);
  store.getDb().prepare("DELETE FROM medusa_exchange_facts WHERE exchange_id = ? AND code = 'reserve'").run(item.exchangeId);
  assert.equal(exchanges.checkHostState(item.exchangeId, clock), 'unconfirmed');
  assert.equal(claim(item, 'aaaaaaaabbbb'), false);
});

it('retries only a proven pre-typing block, after backoff and another authorization check', () => {
  const item = settle();
  assert.equal(claim(item), true);
  assert.equal(exchanges.recordCheckHost(item.exchangeId, nonce, 'blocked'), true);
  assert.equal(claim(item, nextNonce), false);
  clock += 10 * 60000;
  entries = [];
  assert.equal(claim(item, nextNonce), false);
  entries = [grant];
  assert.equal(claim(item, nextNonce), true);
  assert.equal(exchanges.recordCheckHost(item.exchangeId, nonce, 'attempt'), false);
  assert.equal(exchanges.recordCheckHost(item.exchangeId, nextNonce, 'attempt'), true);
  store.close();
  store.init();
  assert.equal(exchanges.checkHostState(item.exchangeId, clock), 'unconfirmed');
  assert.equal(next(), null);
});

it('preserves project recovery after relaunch but cannot transfer a pending host prompt', () => {
  const item = settle();
  const before = exchanges.replay(item.exchangeId);
  store.sessions.kill(session.id, 'test: relaunch');
  const replacement = require('./_shared-docs-callers').bindProject(owner);
  assert.equal(claim(item), false);
  assert.equal(wake._internal.nextSettlement(replacement.sessionId, replacement.launchId, workspaceId), null);
  assert.deepEqual(exchanges.replay(item.exchangeId), before);
  assert.equal(watches.listWatches(owner.id)[0].result.conclusion, 'success');
});

it('revocation while the Hub checks an uncertain delivery suppresses the reconciliation resend', async () => {
  conclude();
  const requestId = state.requestIdFor(watch.watchId, 'wake');
  const meta = exchanges.validateSendMeta({ requestId }, { kind: 'system' }, null);
  const x = exchanges.createSendIntent({ meta,
    sender: { sessionId: monitor.LISTENER_KEY, projectId: null, workspaceId: 'check-service' },
    recipient: { workspaceId, projectId: owner.id, sessionId: session.id } });
  exchanges.markSendUnknown(x.exchange_id, 'bridge-unreachable');
  assert.ok(watches.recordSent(watch.watchId, 'wake', { exchangeId: x.exchange_id, workspaceId }).ok);
  let reads = 0;
  let sends = 0;
  const listening = { workspaceId, state: 'listening', listeningSince: new Date(clock).toISOString() };
  monitor._internal.medusa = () => ({
    getStatus: () => listening, startSession: () => listening, getMessages: () => [],
    getMessageReceipt: async () => { reads++; entries = []; return { found: false }; },
    sendMessage: async () => { sends++; }
  });
  const out = await monitor.tick(clock + 240000);
  assert.equal(out.errors, 0);
  assert.equal(reads, 1);
  assert.equal(watches.authorizationHold(watch.watchId), 'reconciliation');
  assert.equal(sends, 0);
  assert.equal(store.medusaExchanges.get(x.exchange_id).state, 'send_unknown');
  assert.equal(watches.getWatch(watch.watchId).result.conclusion, 'success');
});

it('advances past a full denied page and serves both a later result and an alarm', async () => {
  const denied = watch.watchId;
  conclude();
  for (let n = 2; n <= 30; n++) {
    watch = anotherWatch(n, true);
    conclude();
  }
  watch = anotherWatch(31);
  conclude();
  const result = state.requestIdFor(watch.watchId, 'wake');
  const alarm = state.requestIdFor(anotherWatch(32).watchId, 'alarm');
  entries = [];
  const sent = [];
  const listening = { workspaceId, state: 'listening', listeningSince: new Date(clock).toISOString() };
  monitor._internal.medusa = () => ({
    getStatus: () => listening, startSession: () => listening, getMessages: () => [], stopSession: () => {}
  });
  monitor._internal.readCheck = async () => ({ status: 'pending' });
  monitor._internal.sendTracked = async ({ body }) => {
    sent.push(body.requestId);
    const meta = exchanges.validateSendMeta({ requestId: body.requestId }, { kind: 'system' }, null);
    const x = exchanges.createSendIntent({ meta,
      sender: { sessionId: monitor.LISTENER_KEY, projectId: null, workspaceId: 'check-service' },
      recipient: { workspaceId, projectId: owner.id, sessionId: session.id } });
    exchanges.bindHubId(x.exchange_id, 'hub-' + sent.length, { hubStatus: 'received' });
    return { status: 200, body: {} };
  };
  for (let pass = 1; pass <= 3; pass++) {
    clock += 61000;
    assert.equal((await monitor.tick(clock)).errors, 0);
    assert.equal(watches.authorizationHold(denied), 'delivery');
  }
  assert.deepEqual(sent.sort(), [alarm, result].sort());
  assert.equal(watches.authorizationHold(watch.watchId), null);
  monitor.stop();
});
