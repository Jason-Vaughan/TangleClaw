'use strict';

/*
 * #3462: masterTransport upgraded from `receipts: 'none'` to `receipts:
 * 'negative'` (lib/wake-transports.js), with `_verifyWake`'s asynchronous
 * stranded-nonce detection now actually running for Master deliveries
 * (lib/medusa-wake.js) -- it already ran for a project session via
 * tmuxTransport, but was always a no-op for Master before this (`_verifyWake`
 * returns immediately when `transport.receipts === 'none'`).
 *
 * The underlying mechanics -- `isOwnNudge`, the stranded-nudge replace path,
 * the not-accepted-receipt resubmit, the empty-composer gate -- are already
 * proven end to end for a project session in
 * test/medusa-wake-stranded-nudge.test.js. This file proves only that the
 * SAME mechanics now also cover the Master's own pane, since
 * `lib/master.js#masterWakeRecord`'s session record carries the identical
 * `tmuxSession`/`engineId` shape a project session does, and neither
 * `_verifyWake` nor `_attemptResubmit` branch on `isMaster` anywhere.
 */

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { setLevel } = require('../lib/logger');
const { useThrowawayStore } = require('./_engine-store');

setLevel('error');

const _store = useThrowawayStore('master-wake-negative-receipts');
after(() => _store.cleanup());

const wake = require('../lib/medusa-wake');
const wakeTransports = require('../lib/wake-transports');

const MASTER_TMUX_SESSION = 'tangleclaw-master';
const MASTER_API_BASE = '/api/master/medusa';
const NBSP = ' ';
const DIVIDER = '──────────────────────────────────────────────────────────────────────────────';
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';

/**
 * The exact nudge text the wake monitor pastes into the Master's pane.
 * @param {number} [unread] - Unread count
 * @param {string} [nonce] - This attempt's nonce
 * @returns {string}
 */
function masterNudge(unread = 1, nonce = 'ffffffffffff') {
  const line = wake._nudgeLineFor(MASTER_API_BASE, unread);
  return wakeTransports.withNonce(line, nonce);
}

/**
 * The text as Claude Code renders it in its composer box — identical to
 * test/medusa-wake-stranded-nudge.test.js's own `renderComposer`, kept
 * local so this file has no cross-file coupling to that one's internals.
 * @param {string} text - The composer contents.
 * @param {number} [width] - Text columns per row.
 * @returns {{rows: string[], cursor: {x: number, y: number, line: string}}}
 */
function renderComposer(text, width = 76) {
  const chunks = [];
  for (let i = 0; i < text.length; i += width) chunks.push(text.slice(i, i + width));
  const rows = chunks.map((c, i) => (i === 0 ? `❯${NBSP}${c}` : `  ${c}`));
  const last = rows[rows.length - 1];
  return { rows, cursor: { x: [...last].length, y: 0, line: last } };
}

/**
 * A resting Claude pane whose composer holds `text` — the same shape
 * test/medusa-wake-stranded-nudge.test.js's own `paneHolding` builds.
 * @param {string} text - Composer contents
 * @returns {{lines: string[], cursor: {x: number, y: number}}}
 */
function paneHolding(text) {
  const { rows, cursor } = renderComposer(text);
  return { lines: ['⏺ Done — the branch is pushed.', '', DIVIDER, ...rows, DIVIDER, FOOTER], cursor };
}

/**
 * The Master-targeting stranded-nudge world: no ordinary project sessions at
 * all, `masterWakeRecord` answering with the real session shape
 * `lib/master.js#masterWakeRecord` returns.
 * @returns {object} The installed world, with `injected`/`recorded` sinks
 */
function installMasterWorld() {
  const { lines, cursor } = paneHolding(masterNudge(1, 'ffffffffffff'));
  const world = {
    status: { state: 'listening', workspaceId: 'master-ws', unread: 1, lastError: null },
    inbox: [{ id: 'm1', from: 'peer', message: 'hello' }],
    pane: lines,
    cursor,
    injected: [],
    recorded: []
  };
  wake._internal.recordDelivery = (entry) => { world.recorded.push(entry); };
  wake._internal.listLiveAll = () => [];
  wake._internal.masterWakeRecord = () => ({
    id: 'master', isMaster: true, name: 'Project Master', tmuxSession: MASTER_TMUX_SESSION,
    engineId: 'claude', sessionMode: 'tmux', status: 'active', medusaWake: true, apiBase: MASTER_API_BASE
  });
  wake._internal.wrapRunning = () => false;
  wake._internal.rotationOpen = () => false;
  wake._internal.getStatus = () => world.status;
  wake._internal.getMessages = () => world.inbox;
  wake._internal.capturePane = () => ({ lines: world.pane });
  wake._internal.cursorInfo = () => world.cursor;
  wake._internal.injectMaster = (line) => {
    world.injected.push({ line });
    return { ok: true, error: null };
  };
  return world;
}

describe('lib/wake-transports — masterTransport (#3462)', () => {
  it('upgraded from receipts:none to receipts:negative', () => {
    assert.equal(wakeTransports.masterTransport.receipts, 'negative');
  });

  it('verify() reads the Master\'s own tmux session and engine, same as tmuxTransport', async () => {
    const calls = [];
    const seams = { verifySubmission: async (tmuxName, engineId, nonce) => { calls.push({ tmuxName, engineId, nonce }); return { outcome: 'not-accepted', reason: 'test' }; } };
    const session = { tmuxSession: MASTER_TMUX_SESSION, engineId: 'claude' };
    const result = await wakeTransports.masterTransport.verify({ session, nonce: 'abc123' }, seams);
    assert.deepEqual(calls, [{ tmuxName: MASTER_TMUX_SESSION, engineId: 'claude', nonce: 'abc123' }]);
    assert.equal(result.outcome, 'not-accepted');
  });

  it('resubmit() presses Enter over the Master\'s own tmux session', () => {
    const sent = [];
    const seams = { sendRawKey: (session, key) => sent.push({ session, key }) };
    const session = { tmuxSession: MASTER_TMUX_SESSION, engineId: 'claude' };
    const result = wakeTransports.masterTransport.resubmit({ session, nonce: 'abc123' }, seams);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(sent, [{ session: MASTER_TMUX_SESSION, key: 'Enter' }]);
  });
});

describe('the wake monitor replaces a stranded Master nudge (#3462, parity with #1621)', () => {
  let saved;
  beforeEach(() => { wake.stop(); saved = { ...wake._internal }; });
  afterEach(() => { Object.assign(wake._internal, saved); wake.stop(); });

  it('injects a fresh nudge over the Master\'s own stranded one instead of refusing the pane', () => {
    const world = installMasterWorld();
    for (let i = 0; i < wake.IDLE_TICKS_REQUIRED; i++) wake._internal.tick();
    assert.equal(world.injected.length, 1, 'the stranded nudge no longer blocks the Master wake');
    const fresh = world.injected[0].line;
    assert.equal(wake.isOwnNudge(fresh), true, 'the replacement is itself a recognisable nudge');
    assert.doesNotMatch(fresh, /ffffffffffff/, 'with a new nonce, so its own receipt is distinguishable');
  });

  it('still refuses when the operator has typed into the Master pane alongside the stranded nudge', () => {
    const world = installMasterWorld();
    const { lines, cursor } = paneHolding(`${masterNudge(1, 'ffffffffffff')} hold on`);
    world.pane = lines;
    world.cursor = cursor;
    for (let i = 0; i < wake.IDLE_TICKS_REQUIRED + 1; i++) wake._internal.tick();
    assert.equal(world.injected.length, 0, 'operator text in the Master composer is never typed over');
  });

  it('an empty Master composer is nudged normally (control: no stranded text at all)', () => {
    const world = installMasterWorld();
    const row = `❯${NBSP}`;
    world.pane = ['⏺ Done — the branch is pushed.', '', DIVIDER, row, DIVIDER, FOOTER];
    world.cursor = { x: [...row].length, y: 0 };
    for (let i = 0; i < wake.IDLE_TICKS_REQUIRED; i++) wake._internal.tick();
    assert.equal(world.injected.length, 1);
  });
});

describe('a not-accepted receipt presses Enter again on the Master pane before the re-arm retypes it (#3462, parity with #1621)', () => {
  let saved;
  beforeEach(() => { wake.stop(); saved = { ...wake._internal }; });
  afterEach(() => { Object.assign(wake._internal, saved); wake.stop(); });

  const FIXED_NONCE = 'deadbeefcafe';

  /**
   * The Master world wired so its nudge's receipt comes back `not-accepted`.
   * @returns {object} The installed world, extended with `sentKeys`/`rearmed`
   */
  function installMasterUnacceptedWorld() {
    const world = installMasterWorld();
    wake._internal.newNonce = () => FIXED_NONCE;
    const { lines, cursor } = paneHolding(masterNudge(1, FIXED_NONCE));
    world.pane = lines;
    world.cursor = cursor;
    world.sentKeys = [];
    wake._internal.sendRawKey = (session, key) => { world.sentKeys.push({ session, key }); };
    wake._internal.pendingWakeCount = () => 1;
    wake._internal.verifySubmission = async () => ({ outcome: 'not-accepted', reason: 'test' });
    world.rearmed = [];
    wake._internal.rearmWorkspace = (workspaceId) => { world.rearmed.push(workspaceId); };
    return world;
  }

  it('presses Enter again over the Master\'s own stranded attempt, and the re-arm still runs as the backstop', async () => {
    const world = installMasterUnacceptedWorld();
    for (let i = 0; i < wake.IDLE_TICKS_REQUIRED; i++) wake._internal.tick();
    assert.equal(world.injected.length, 1, 'the nudge is delivered once');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(world.sentKeys, [{ session: MASTER_TMUX_SESSION, key: 'Enter' }]);
    assert.deepEqual(world.rearmed, [world.status.workspaceId], 'the re-arm is never skipped just because a resubmit ran');
  });

  it('an accepted receipt never presses Enter on the Master pane', async () => {
    const world = installMasterUnacceptedWorld();
    wake._internal.verifySubmission = async () => ({ outcome: 'accepted', reason: 'test' });
    for (let i = 0; i < wake.IDLE_TICKS_REQUIRED; i++) wake._internal.tick();
    assert.equal(world.injected.length, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(world.sentKeys, []);
  });

  it('two consecutive Master wakes: the second never concatenates onto the first\'s still-pending nudge', async () => {
    const world = installMasterUnacceptedWorld();
    // First wake: delivered, not yet accepted.
    for (let i = 0; i < wake.IDLE_TICKS_REQUIRED; i++) wake._internal.tick();
    assert.equal(world.injected.length, 1, 'first wake delivered');
    await new Promise((resolve) => setImmediate(resolve));
    // The composer still holds exactly this attempt's own nonce (the resubmit
    // path above already proves a fresh nonce replaces it when genuinely
    // stranded) — ticking again before anything changes must not inject a
    // SECOND nudge concatenated onto the first.
    for (let i = 0; i < 3; i++) wake._internal.tick();
    assert.equal(world.injected.length, 1, 'no second nudge is pasted while the first still occupies the composer unsubmitted');
  });
});
