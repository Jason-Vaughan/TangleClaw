'use strict';

/**
 * #996 — the Project Master as a Medusa switchboard participant.
 *
 * What is pinned, in the order it can fail:
 *   1. Lifecycle: the Master's listener exists exactly when the Master is LIVE
 *      and `master.medusaEnabled` is on — through ensure, kill, boot re-sync
 *      and the settings PATCH — and never for a Master tmux cannot confirm.
 *   2. Identity: the workspace id is pinned to the Master's home, so it
 *      survives kill → ensure (peers never have to re-fetch the roster).
 *   3. The access level gates the OUTBOUND half only: `read-only` receives,
 *      `suggest`/`write` send; the gate reads config per request, so a flip
 *      binds with no restart.
 *   4. The routes are the SAME family as a project's, mounted at
 *      `/api/master/medusa/*`, and the Master's instructions tell it so.
 *
 * tmux is an injected fake throughout — no real `tangleclaw-master` session is
 * ever probed, created, typed into or killed — and every home is a temp dir,
 * so the operator's real `~/.tangleclaw/master` is never read or written.
 */

const { describe, it: _rawIt, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const loadApiHelperGlobals = require('./_api-helper-globals');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');
delete process.env.TANGLECLAW_PORT;

/**
 * Retry `fn` up to `attempts` times (#2736): a real OS socket round-trip
 * (this file's own `server`/`bridge`, both ephemeral-port `listen(0, ...)`)
 * that is normally fast can occasionally take long enough, under full-suite
 * batch contention (hundreds of concurrent files each opening their own
 * sockets), to perturb a timing-sensitive assertion with no defect in the
 * code under test — the same shape #2735 (real tmux client-server
 * round-trips) hit, confirmed there as pure host-load noise. `beforeRetry`,
 * when given, runs before every attempt AFTER the first (never before the
 * first: that attempt must see exactly what the real `beforeEach` set up,
 * undisturbed) — a hook to reset whatever shared, cross-attempt state this
 * specific `fn` itself mutates, since the real `beforeEach`/`afterEach`
 * hooks run once per `it()` call, not once per retry attempt inside it.
 * @param {() => (void|Promise<void>)} fn
 * @param {{attempts?: number, beforeRetry?: () => void}} [opts]
 * @returns {Promise<void>}
 */
async function withContentionRetry(fn, opts = {}) {
  const attempts = opts.attempts || 3;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    if (i > 0 && opts.beforeRetry) opts.beforeRetry();
    try {
      await fn();
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

const it = _rawIt;

const store = require('../lib/store');
const medusa = require('../lib/medusa');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const masterContinuity = require('../lib/master-continuity');
const medusaExchanges = require('../lib/medusa-exchanges');
const controlApi = require('../lib/control-api');
const { createServer, _exchangeCaller } = require('../server');
const { operatorHeaders, bindProject } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

const NO_FLEET = async () => ({ refreshed: false, count: 0 });
const OPEN = 1;

/** Minimal fake WebSocket, the same shape `test/api-medusa.test.js` drives. */
class FakeWS {
  /** @param {string} url - Requested URL. */
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this._h = Object.create(null);
  }

  /** @param {string} t @param {Function} h @returns {void} */
  addEventListener(t, h) { (this._h[t] || (this._h[t] = [])).push(h); }

  /** @param {string} d @returns {void} */
  send(d) { this.sent.push(d); }

  /** @returns {void} */
  close() { this.readyState = 3; }

  /** @param {string} t @param {object} e @returns {void} */
  _fire(t, e) { for (const h of this._h[t] || []) h(e); }

  /** Open the socket and complete the register handshake. @returns {void} */
  _openAndRegister() {
    this.readyState = OPEN;
    this._fire('open', {});
    const reg = JSON.parse(this.sent[0]);
    this._fire('message', { data: JSON.stringify({ type: 'registered', workspaceId: reg.workspaceId, connectionId: 'c1' }) });
  }

  /** @param {object} message @returns {void} */
  _deliver(message) {
    this._fire('message', { data: JSON.stringify({ type: 'new_message', messageId: message.id, message }) });
  }
}

const _NBSP = ' ';
const _DIVIDER = '──────────────────────────────────────────────────────────────────────────────';
const _CLAUDE_IDLE_FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';

/**
 * A realistic, LOCATED, empty Claude composer pane (#3459 PRR-B R1 BLOCKING
 * 1): the preflight now fails closed on anything it cannot locate or
 * confirm complete, so a test fixture for the happy path must be a genuine
 * composer read, not blank lines (which `readComposerDraft` reads as
 * `not-located` -- correctly refused, same as a real dialog/menu would be).
 * @returns {{lines: string[], cursor: {x: number, y: number}}}
 */
function _emptyClaudeComposer() {
  const row = `❯${_NBSP}`;
  const lines = ['⏺ Done — the branch is pushed.', '', _DIVIDER, row, _DIVIDER, _CLAUDE_IDLE_FOOTER];
  return { lines, cursor: { x: [...row].length, y: 3 } };
}

/**
 * A tmux fake with programmable liveness, derived the way `lib/tmux.js`
 * derives it (`hasSession` from `probeSession`), recording what was typed.
 * @param {object} [opts]
 * @param {boolean} [opts.alive] - Session live.
 * @param {boolean} [opts.answered] - tmux replied at all.
 * @returns {object}
 */
function fakeTmux({ alive = true, answered = true } = {}) {
  const typed = [];
  const probeSession = () => ({ live: answered ? alive : false, answered, cause: answered ? null : 'read-timed-out' });
  return {
    typed,
    probeSession,
    hasSession: () => probeSession().live,
    createSession: () => true,
    killSession: () => true,
    sendKeys: (session, text, options) => { typed.push({ session, text, options }); },
    // #3459: a realistic, located, empty Claude composer -- most tests in
    // this file use Claude (RESOLVES); the one Codex-engine test below
    // builds its own realistic Codex pane instead.
    capturePane: () => ({ lines: _emptyClaudeComposer().lines }),
    cursorInfo: () => {
      const { cursor } = _emptyClaudeComposer();
      return { ...cursor, line: _emptyClaudeComposer().lines[cursor.y] };
    }
  };
}

/** @returns {string} A fresh temp master home. */
function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-medusa-home-'));
}

/**
 * Persist a master settings block into the temp store.
 * @param {object} patch - Fields to set.
 * @returns {void}
 */
function setMaster(patch) {
  const config = store.config.load();
  config.master = { ...master.masterSettings(config), ...patch };
  store.config.save(config);
}

let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-medusa-'));
  store._setBasePath(tmpDir);
  store.init();
});

after(() => {
  medusa.stopSession(master.MASTER_MEDUSA_KEY);
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterEach(() => {
  medusa.stopSession(master.MASTER_MEDUSA_KEY);
});

describe('masterSettings — the two switchboard opt-ins', () => {
  it('default OFF, and only a real boolean true turns them on', () => {
    assert.equal(master.masterSettings({}).medusaEnabled, false);
    assert.equal(master.masterSettings({}).medusaWake, false);
    assert.equal(master.masterSettings({ master: { medusaEnabled: 'true' } }).medusaEnabled, false);
    assert.equal(master.masterSettings({ master: { medusaEnabled: true, medusaWake: true } }).medusaEnabled, true);
    assert.equal(master.masterSettings({ master: { medusaEnabled: true, medusaWake: true } }).medusaWake, true);
  });
});

describe('masterMedusaOutbound — the access level gates sending, never receiving', () => {
  it('read-only cannot send, and the reason names the level and the remedy', () => {
    const v = master.masterMedusaOutbound('read-only');
    assert.equal(v.allowed, false);
    assert.match(v.reason, /"read-only"/);
    assert.match(v.reason, /suggest|write/);
  });
  it('suggest and write can send', () => {
    assert.deepEqual(master.masterMedusaOutbound('suggest'), { allowed: true, reason: null });
    assert.deepEqual(master.masterMedusaOutbound('write'), { allowed: true, reason: null });
  });
  it('an unrecognised level fails closed', () => {
    assert.equal(master.masterMedusaOutbound('god-mode').allowed, false);
    assert.equal(master.masterMedusaOutbound(undefined).allowed, false);
  });
});

describe('ensureMasterSession — the listener follows live ∧ enabled', () => {
  let home;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('starts the listener for a live Master when medusaEnabled is on, and reports it', () => {
    setMaster({ medusaEnabled: true });
    let ws;
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ alive: true }), wsFactory: (u) => (ws = new FakeWS(u)) });
    assert.equal(r.error, undefined);
    assert.ok(ws, 'a socket was opened for the Master');
    assert.equal(r.medusa.state, 'connecting');
    assert.match(r.medusa.workspaceId, /^project-master-[0-9a-f]{8}$/, 'minted from the Master name');
    assert.equal(master.getMasterMedusaStatus().workspaceId, r.medusa.workspaceId);
  });

  it('does NOT start a listener when medusaEnabled is off — and stops one that was running', () => {
    setMaster({ medusaEnabled: true });
    master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    assert.notEqual(master.getMasterMedusaStatus().state, 'off');
    setMaster({ medusaEnabled: false });
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    assert.equal(r.medusa.state, 'off');
    assert.equal(master.getMasterMedusaStatus().state, 'off');
  });

  it('an unanswered tmux probe starts nothing — no listener for a Master that may not exist', () => {
    setMaster({ medusaEnabled: true });
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux({ answered: false }), wsFactory: (u) => new FakeWS(u) });
    assert.ok(r.error);
    assert.equal(master.getMasterMedusaStatus().state, 'off');
  });

  it('the workspace id is pinned to the home — kill → ensure yields the SAME id', () => {
    setMaster({ medusaEnabled: true });
    const a = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    const killed = master.killMasterSession({ tmuxLib: fakeTmux({ alive: true }) });
    assert.equal(killed.killed, true);
    assert.equal(master.getMasterMedusaStatus().state, 'off', 'a confirmed kill tears the listener down');
    const b = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    assert.equal(b.medusa.workspaceId, a.medusa.workspaceId);
    assert.ok(fs.existsSync(path.join(home, '.tangleclaw', 'medusa', 'registry.json')), 'persisted under the Master home');
  });

  it('the identity carries the workspace id, the routes, and the initiator-closes rule', () => {
    setMaster({ medusaEnabled: true, accessLevel: 'write' });
    const r = master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    const identity = fs.readFileSync(master.masterIdentityPath(home), 'utf8');
    assert.match(identity, /## Medusa Switchboard/);
    assert.ok(identity.includes(r.medusa.workspaceId), 'the id the listener registered under');
    assert.match(identity, /GET \/api\/master\/medusa\/messages/);
    assert.match(identity, /POST \/api\/master\/medusa\/send/);
    assert.match(identity, /you close the loop/i);
    assert.match(identity, /Sending is enabled/);
    // #1874: the one startup send the "context, not a task" line permits.
    assert.match(identity, /Startup exception:\*\* a startup message your rules require/);
    assert.match(identity, /looking up only its named recipient; nothing else/);
    const howto = fs.readFileSync(path.join(home, 'memory', 'HOWTO.md'), 'utf8');
    assert.match(howto, /you are a participant/);
    assert.doesNotMatch(howto, /you are not a participant/);
  });

  it('a read-only Master is told its sends are refused, and why', () => {
    setMaster({ medusaEnabled: true, accessLevel: 'read-only' });
    master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    const identity = fs.readFileSync(master.masterIdentityPath(home), 'utf8');
    assert.match(identity, /Sending is disabled/);
    assert.match(identity, /403 `ACCESS_LEVEL`/);
    assert.doesNotMatch(identity, /Startup exception/, 'a Master that cannot send is not told to send at startup');
  });

  it('with the setting off the identity has no switchboard section and HOWTO says so honestly', () => {
    setMaster({ medusaEnabled: false });
    master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    const identity = fs.readFileSync(master.masterIdentityPath(home), 'utf8');
    assert.doesNotMatch(identity, /## Medusa Switchboard/);
    const howto = fs.readFileSync(path.join(home, 'memory', 'HOWTO.md'), 'utf8');
    assert.match(howto, /you are not a participant/);
    assert.match(howto, /control bar/, 'names where to turn it on');
  });
});

describe('killMasterSession — the listener dies with a CONFIRMED kill only', () => {
  let home;
  beforeEach(() => {
    home = tempHome();
    setMaster({ medusaEnabled: true });
    master.ensureMasterSession({ refreshFleet: NO_FLEET, home, tmuxLib: fakeTmux(), wsFactory: (u) => new FakeWS(u) });
    assert.notEqual(master.getMasterMedusaStatus().state, 'off');
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('an already-absent Master also drops its listener (#836 shape)', () => {
    master.killMasterSession({ tmuxLib: fakeTmux({ alive: false }) });
    assert.equal(master.getMasterMedusaStatus().state, 'off');
  });

  it('an UNCONFIRMED kill keeps the listener — the Master may still be running', () => {
    const t = fakeTmux({ alive: true });
    t.killSession = () => false;
    const r = master.killMasterSession({ tmuxLib: t });
    assert.equal(r.killed, false);
    assert.notEqual(master.getMasterMedusaStatus().state, 'off');
  });

  it('a silent tmux keeps the listener too', () => {
    master.killMasterSession({ tmuxLib: fakeTmux({ answered: false }) });
    assert.notEqual(master.getMasterMedusaStatus().state, 'off');
  });
});

describe('resyncMasterMedusa — the boot half', () => {
  let home;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('starts the listener for a live Master with the setting on', () => {
    setMaster({ medusaEnabled: true });
    const r = master.resyncMasterMedusa({ home, tmuxLib: fakeTmux({ alive: true }), wsFactory: (u) => new FakeWS(u) });
    assert.deepEqual(r, { resynced: true, live: true });
    assert.notEqual(master.getMasterMedusaStatus().state, 'off');
  });

  it('does nothing with the setting off, even for a live Master', () => {
    setMaster({ medusaEnabled: false });
    const r = master.resyncMasterMedusa({ home, tmuxLib: fakeTmux({ alive: true }), wsFactory: (u) => new FakeWS(u) });
    assert.equal(r.resynced, false);
    assert.equal(master.getMasterMedusaStatus().state, 'off');
  });

  it('does nothing for an absent Master, and reports unknown for a silent tmux', () => {
    setMaster({ medusaEnabled: true });
    assert.deepEqual(master.resyncMasterMedusa({ home, tmuxLib: fakeTmux({ alive: false }), wsFactory: (u) => new FakeWS(u) }), { resynced: false, live: false });
    assert.equal(master.getMasterMedusaStatus().state, 'off');
    assert.deepEqual(master.resyncMasterMedusa({ home, tmuxLib: fakeTmux({ answered: false }), wsFactory: (u) => new FakeWS(u) }), { resynced: false, live: null });
    assert.equal(master.getMasterMedusaStatus().state, 'off');
  });
});

describe('masterWakeRecord / injectMasterCommand — what medusa-wake sees and types', () => {
  // A resolver that answers an engine, for the tests below that are about a
  // DELIVERED command. Without it they resolve against the engine CLIs installed
  // on whatever machine runs them: a host with none (CI) resolves no engine, and
  // the command is then refused, which is correct and is not what they test.
  const RESOLVES = { resolveDefaultEngine: () => 'claude' };

  it('a live Master is a session-shaped record carrying its opt-in and API base', () => {
    setMaster({ medusaWake: true });
    const rec = master.masterWakeRecord({ tmuxLib: fakeTmux({ alive: true }) });
    assert.equal(rec.id, master.MASTER_MEDUSA_KEY);
    assert.equal(rec.isMaster, true);
    assert.equal(rec.tmuxSession, master.MASTER_TMUX_SESSION);
    assert.equal(rec.sessionMode, 'tmux');
    assert.equal(rec.status, 'active');
    assert.equal(rec.medusaWake, true);
    assert.equal(rec.apiBase, '/api/master/medusa');
  });

  it('an absent Master, or a silent tmux, is null — nothing to type into', () => {
    assert.equal(master.masterWakeRecord({ tmuxLib: fakeTmux({ alive: false }) }), null);
    assert.equal(master.masterWakeRecord({ tmuxLib: fakeTmux({ answered: false }) }), null);
  });

  it('injects into the reserved tmux session, Enter included, when live', () => {
    const t = fakeTmux({ alive: true });
    const r = master.injectMasterCommand('[TangleClaw Switchboard] nudge', { tmuxLib: t, enginesLib: RESOLVES });
    assert.deepEqual(r, { ok: true, error: null });
    assert.equal(t.typed.length, 1);
    assert.equal(t.typed[0].session, master.MASTER_TMUX_SESSION);
    assert.equal(t.typed[0].options.enter, true);
  });

  it('hands tmux the Master\'s resolved engine, the one its wake record reports (#1507)', () => {
    const t = fakeTmux({ alive: true });
    const config = { master: { engine: 'codex' } };
    const enginesLib = { resolveDefaultEngine: (c) => c.defaultEngine };
    // Codex's own empty composer (glyph + pad, no shimmer placeholder) --
    // the fixture `fakeTmux` defaults to is Claude's, which this preflight
    // would (correctly) refuse under a Codex profile.
    const codexRow = '› ';
    t.capturePane = () => ({ lines: [codexRow] });
    t.cursorInfo = () => ({ x: [...codexRow].length, y: 0, line: codexRow });
    assert.equal(master.injectMasterCommand('x', { tmuxLib: t, config, enginesLib }).ok, true);
    assert.equal(t.typed[0].options.engineId, 'codex');
    assert.equal(master.masterWakeRecord({ tmuxLib: t, config, enginesLib }).engineId, 'codex',
      'the same resolution the wake monitor judges the pane by');
  });

  it('an unreadable engine resolution REFUSES the send: nothing is typed with the engine unknown (#2128, R17, reversing #1507\'s expectation)', () => {
    // This test used to assert the opposite: the command was delivered with
    // `engineId: null`. The Master has no session row, so a send that names no
    // engine is checked against nothing at all, and the engine resolution
    // throws whenever an installed profile file cannot be read. Ruling R17:
    // no unchecked send.
    const t = fakeTmux({ alive: true });
    const enginesLib = { resolveDefaultEngine: () => { throw new Error('no engines'); } };
    const r = master.injectMasterCommand('x', { tmuxLib: t, config: {}, enginesLib });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MASTER_ENGINE_UNRESOLVED');
    assert.match(r.error, /^Nothing was typed into the Project Master: its engine could not be determined \(no engines\), so TangleClaw cannot check its pane before typing\./);
    assert.match(r.error, /an engine profile file cannot be read and needs repair, and the server log names the error\.$/);
    assert.equal(t.typed.length, 0);
  });

  it('an engine that resolves to nothing refuses the send too', () => {
    for (const none of [null, undefined, '', 7]) {
      const t = fakeTmux({ alive: true });
      const enginesLib = { resolveDefaultEngine: () => none };
      const r = master.injectMasterCommand('x', { tmuxLib: t, config: {}, enginesLib });
      assert.equal(r.ok, false, String(none));
      assert.equal(r.code, 'MASTER_ENGINE_UNRESOLVED');
      assert.equal(t.typed.length, 0);
    }
  });

  it('the real cause: one installed profile file that does not parse stops the resolution, and the command is refused, not typed blind', () => {
    const realList = store.engines.list;
    store.engines.list = () => { throw new SyntaxError('Unexpected token } in JSON at position 41'); };
    try {
      const t = fakeTmux({ alive: true });
      const r = master.injectMasterCommand('[TangleClaw Switchboard] nudge', { tmuxLib: t });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MASTER_ENGINE_UNRESOLVED');
      assert.match(r.error, /Unexpected token/);
      assert.equal(t.typed.length, 0);
    } finally {
      store.engines.list = realList;
    }
    // Recovery: once the engine resolves again the same call is delivered. The
    // refusal above runs on the real resolver; this half is pinned, because
    // whether the real one answers an engine depends on the host.
    const t2 = fakeTmux({ alive: true });
    assert.equal(master.injectMasterCommand('x', { tmuxLib: t2, enginesLib: RESOLVES }).ok, true);
    assert.equal(t2.typed.length, 1);
    assert.equal(typeof t2.typed[0].options.engineId, 'string');
  });

  it('a resolved engine is always NAMED to the pane writer, which is what arms its check', () => {
    const t = fakeTmux({ alive: true });
    assert.equal(master.injectMasterCommand('x', { tmuxLib: t, enginesLib: RESOLVES }).ok, true);
    assert.equal(t.typed[0].options.engineId, 'claude', 'never sent without an engine');
  });

  it('refuses when the Master is not running, when tmux is silent, and over the length cap', () => {
    const absent = fakeTmux({ alive: false });
    const notRunning = master.injectMasterCommand('x', { tmuxLib: absent });
    assert.equal(notRunning.ok, false);
    assert.equal(notRunning.code, 'MASTER_NOT_RUNNING', 'tmux answered, and said no such session');
    assert.equal(absent.typed.length, 0);

    const silent = fakeTmux({ answered: false });
    const unknown = master.injectMasterCommand('x', { tmuxLib: silent });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'MASTER_LIVENESS_UNKNOWN', 'tmux never answered the probe at all — a different claim than "not running"');
    assert.equal(silent.typed.length, 0);

    const live = fakeTmux({ alive: true });
    const tooLong = master.injectMasterCommand('x'.repeat(4097), { tmuxLib: live });
    assert.equal(tooLong.code, 'BAD_REQUEST');
    assert.match(tooLong.error, /4096/);
    assert.equal(live.typed.length, 0);
  });

  describe('composer preflight (#3459): refuses rather than typing over a turn in flight or unrelated text', () => {
    const NBSP = ' ';
    const DIVIDER = '──────────────────────────────────────────────────────────────────────────────';
    const BUSY_FOOTER = '  Generating… (esc to interrupt)';
    const IDLE_FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';

    /**
     * A fake tmux reporting a live Master whose pane holds exactly these rows.
     * @param {string[]} composerRows - The composer's own rendered rows
     * @param {string} footer - The trailing status row
     * @returns {object} A fakeTmux-shaped stub
     */
    function fakeTmuxWithPane(composerRows, footer) {
      const t = fakeTmux({ alive: true });
      const lines = ['⏺ Done — the branch is pushed.', '', DIVIDER, ...composerRows, DIVIDER, footer];
      const last = composerRows[composerRows.length - 1];
      t.capturePane = () => ({ lines });
      // `locateComposer` matches the cursor's row by CONTENT (`cursor.line`),
      // never by index — `y` is cosmetic here.
      t.cursorInfo = () => ({ x: [...last].length, y: 3 + composerRows.length - 1, line: last });
      return t;
    }

    it('refuses when a turn is in flight (busy marker present), typing nothing', () => {
      const t = fakeTmuxWithPane([`❯${NBSP}`], BUSY_FOOTER);
      const r = master.injectMasterCommand('x', { tmuxLib: t, enginesLib: RESOLVES });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MASTER_PANE_BUSY');
      assert.equal(t.typed.length, 0);
    });

    it('refuses when the composer already holds unrelated operator text, typing nothing', () => {
      const t = fakeTmuxWithPane([`❯${NBSP}half-typed reply to someone`], IDLE_FOOTER);
      const r = master.injectMasterCommand('x', { tmuxLib: t, enginesLib: RESOLVES });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MASTER_COMPOSER_OCCUPIED');
      assert.equal(t.typed.length, 0);
    });

    it('delivers normally when the composer is empty and the pane is idle', () => {
      const t = fakeTmuxWithPane([`❯${NBSP}`], IDLE_FOOTER);
      const r = master.injectMasterCommand('x', { tmuxLib: t, enginesLib: RESOLVES });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(t.typed.length, 1);
    });

    it('a pane that cannot be read fails closed rather than typing blind', () => {
      const t = fakeTmux({ alive: true });
      t.capturePane = () => { throw new Error('tmux gone'); };
      const r = master.injectMasterCommand('x', { tmuxLib: t, enginesLib: RESOLVES });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MASTER_PANE_UNREADABLE');
      assert.equal(t.typed.length, 0);
    });

    // #3459 PRR-B R1 BLOCKING 1: fail-closed regressions for the three
    // ways a read can prove NOTHING -- a missing wake profile, a composer
    // the read never located, and a draft the read saw begin but never saw
    // end. None of these is a positive busy/occupied signal; all three
    // must still refuse, because "cannot prove safe" is not "safe".

    it('refuses when the resolved engine has no wake profile at all, typing nothing', () => {
      const t = fakeTmux({ alive: true });
      const enginesLib = { resolveDefaultEngine: () => 'an-engine-with-no-wake-profile' };
      const r = master.injectMasterCommand('x', { tmuxLib: t, enginesLib });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MASTER_ENGINE_PROFILE_MISSING');
      assert.equal(t.typed.length, 0);
    });

    it('refuses a composer the read could not locate at all (a dialog, a menu, a scrolled pane), typing nothing', () => {
      const t = fakeTmux({ alive: true });
      // No prompt glyph anywhere, and a cursor line that matches nothing in
      // the capture -- `locateComposer`/`readComposerDraft` both read this
      // as `not-located`, never as "empty".
      t.capturePane = () => ({ lines: ['? Trust this folder?', '> 1. Yes, proceed', '  2. No, exit'] });
      t.cursorInfo = () => ({ x: 2, y: 1, line: '> 1. Yes, proceed' });
      const r = master.injectMasterCommand('x', { tmuxLib: t, enginesLib: RESOLVES });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MASTER_COMPOSER_OCCUPIED');
      assert.equal(t.typed.length, 0);
    });

    it('refuses a draft the read saw begin but never saw end (no lower border in the captured tail), typing nothing', () => {
      const t = fakeTmux({ alive: true });
      // A composer row with real typed text, and NO closing divider anywhere
      // after it in the capture -- `_draftFromRegion` cannot find the
      // border, so `complete` reads false: the read is truncated, and
      // whatever is past the visible tail is unknown.
      const row = `❯${NBSP}half-typed reply that keeps going`;
      t.capturePane = () => ({ lines: ['⏺ Done — the branch is pushed.', '', DIVIDER, row] });
      t.cursorInfo = () => ({ x: [...row].length, y: 3, line: row });
      const r = master.injectMasterCommand('x', { tmuxLib: t, enginesLib: RESOLVES });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MASTER_COMPOSER_OCCUPIED');
      assert.equal(t.typed.length, 0);
    });
  });
});

/**
 * A fake Bridge HTTP server: roster + direct send + loop open, the subset the
 * Master routes under test reach.
 * @returns {{server: import('node:http').Server, received: object[], loops: object[]}}
 */
function makeFakeBridge() {
  const received = [];
  const loops = [];
  const json = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'GET' && req.url === '/workspaces') {
        return json(res, 200, {
          count: 2,
          workspaces: [
            { id: 'live-ws', name: 'Live', listener: { active: true }, connected: true },
            { id: master.getMasterMedusaStatus().workspaceId, name: 'Project Master', listener: { active: true }, connected: true }
          ]
        });
      }
      if (req.method === 'POST' && req.url === '/messages/direct') {
        received.push(body);
        return json(res, 200, { success: true, status: 'received', id: `r-${received.length}`, message: 'Delivered over WebSocket.' });
      }
      if (req.method === 'POST' && req.url === '/loops') {
        loops.push(body);
        return json(res, 201, { id: `loop-${loops.length}`, initiator: body.initiator, target: body.target, state: 'initiated', round: 0 });
      }
      if (req.method === 'GET' && req.url.startsWith('/loops/')) return json(res, 404, { error: 'not found' });
      return json(res, 404, { error: 'unmatched' });
    });
  });
  return { server, received, loops };
}

describe('API — /api/master/medusa/* is the project route family, mounted for the Master', () => {
  // #2736 — this block's own `server`/`bridge` are real listening sockets
  // (ephemeral-port `listen(0, ...)`), the one part of this file with
  // genuine OS I/O to be contention-sensitive about; the file's other
  // describe blocks are pure in-memory (`fakeTmux`/`FakeWS`) and need no
  // such wrapping. Shadows `it` for every test below, through plain JS
  // scoping, with no per-call-site edit needed.
  //
  // `beforeRetry` tears down this block's one shared, cross-test mutable
  // resource a retry can leave stale: the real Medusa listener a test
  // started via `startListening()`. `medusa.startSession` is a no-op onto
  // an EXISTING listener and never hands a retry's fresh `wsFactory` a
  // socket to open, so a failed first attempt's listener must be stopped
  // before attempt 2 — but never before attempt 1, which must see exactly
  // what this block's OWN `beforeEach` (below) set up (nothing, in this
  // block — no describe block here pre-starts a listener in `beforeEach`,
  // unlike `killMasterSession`'s elsewhere in this file, which is exactly
  // why this wrapper stays local to this block rather than file-wide).
  function it(name, fn) {
    _rawIt(name, () => withContentionRetry(fn, {
      beforeRetry: () => medusa.stopSession(master.MASTER_MEDUSA_KEY)
    }));
  }

  let server;
  let port;
  let bridge;
  let home;
  const real = {};
  let liveness = { live: true, answered: true, cause: null };
  const identityRefreshes = [];
  // The launch id the live Master pane carries, and the two headers its own
  // calls send with it. A Master that is not running has no launch id.
  const MASTER_LAUNCH_ID = 'master-medusa-live';
  const MASTER_PANE = { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': MASTER_LAUNCH_ID };
  /** @returns {Record<string, string>} The headers the operator's dashboard sends */
  const dashboard = () => operatorHeaders(server);

  before(async () => {
    home = tempHome();
    bridge = makeFakeBridge();
    await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${bridge.server.address().port}`);

    // The routes reach tmux and the real master home through these two
    // exports; standing in for them is how `api-config.test.js` keeps
    // `applyMasterAccessLevel` off the operator's real home (#755).
    real.masterLiveness = master.masterLiveness;
    real.masterMedusaTarget = master.masterMedusaTarget;
    real.syncMasterMedusa = master.syncMasterMedusa;
    // The PATCH route regenerates the identity when medusaEnabled changes, and
    // the real refresher resolves `masterHome()` — the operator's own home.
    // Recorded, never run: the first version of this suite ran it, and
    // `api-config.test.js`'s live-home fingerprint caught it from another
    // process.
    real.refreshMasterIdentity = master.refreshMasterIdentity;
    master.refreshMasterIdentity = (opts) => { identityRefreshes.push(opts); return { home: '/stub', refreshed: true }; };
    master.masterLiveness = () => liveness;
    real.liveMasterLaunchId = master.liveMasterLaunchId;
    master.liveMasterLaunchId = () => ({
      launchId: liveness.live ? MASTER_LAUNCH_ID : null, answered: liveness.answered, cause: liveness.cause
    });
    master.masterMedusaTarget = () => ({ projectPath: home, sessionId: master.MASTER_MEDUSA_KEY, name: master.MASTER_MEDUSA_NAME });
    master.syncMasterMedusa = (opts) => real.syncMasterMedusa({ ...opts, home, wsFactory: (u) => new FakeWS(u) });

    server = createServer();
    await new Promise((resolve) => server.listen(0, () => { port = server.address().port; resolve(); }));
  });

  beforeEach(() => {
    liveness = { live: true, answered: true, cause: null };
    setMaster({ medusaEnabled: false, accessLevel: 'write' });
    identityRefreshes.length = 0;
  });

  after(async () => {
    Object.assign(master, real);
    medusa._setBridgeHttpUrl();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => bridge.server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  /**
   * @param {string} urlPath - Path.
   * @param {string} [method] - Method.
   * @param {object|null} [body] - JSON body.
   * @param {Record<string, string>} [callerHeaders] - Who is asking.
   * @returns {Promise<{status: number, data: object}>}
   */
  function req(urlPath, method = 'GET', body = null, callerHeaders = {}) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const headers = {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...callerHeaders
      };
      const r = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try { data = JSON.parse(raw); } catch { data = raw; }
          resolve({ status: res.statusCode, data });
        });
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  }

  /** Start the Master's listener (through the real service) and register it. @returns {FakeWS} */
  function startListening() {
    let ws;
    medusa.startSession({ projectPath: home, sessionId: master.MASTER_MEDUSA_KEY, name: master.MASTER_MEDUSA_NAME, wsFactory: (u) => (ws = new FakeWS(u)) });
    ws._openAndRegister();
    return ws;
  }

  it('status is `off` for a live Master with no listener, and carries the outbound verdict', async () => {
    const { status, data } = await req('/api/master/medusa/status');
    assert.equal(status, 200);
    assert.equal(data.state, 'off');
    assert.deepEqual(data.outbound, { allowed: true, reason: null });
  });

  it('status for a Master that is not running is still 200/off — a read never 409s', async () => {
    liveness = { live: false, answered: true, cause: null };
    const { status, data } = await req('/api/master/medusa/status');
    assert.equal(status, 200);
    assert.equal(data.state, 'off');
  });

  it('toggle 409s when the Master is not running, naming the Master rather than "no active session"', async () => {
    liveness = { live: false, answered: true, cause: null };
    const { status, data } = await req('/api/master/medusa/toggle', 'POST', { enabled: true }, dashboard());
    assert.equal(status, 409);
    assert.equal(data.code, 'NO_SESSION');
    assert.match(data.error, /Project Master is not running/);
  });

  it('toggle refuses on a silent tmux as UNKNOWN, never as "not running"', async () => {
    liveness = { live: false, answered: false, cause: 'read-timed-out' };
    const { status, data } = await req('/api/master/medusa/toggle', 'POST', { enabled: true }, dashboard());
    assert.equal(status, 409);
    assert.match(data.error, /did not answer/);
    assert.doesNotMatch(data.error, /is not running/);
  });

  it('toggle on starts the listener AND persists medusaEnabled — the setting outlives the session', async () => {
    const on = await req('/api/master/medusa/toggle', 'POST', { enabled: true }, dashboard());
    assert.equal(on.status, 200);
    assert.notEqual(on.data.state, 'off');
    assert.equal(master.masterSettings(store.config.load()).medusaEnabled, true);
    const off = await req('/api/master/medusa/toggle', 'POST', { enabled: false }, dashboard());
    assert.equal(off.data.state, 'off');
    assert.equal(master.masterSettings(store.config.load()).medusaEnabled, false);
  });

  it('the switch changes medusaEnabled and no other stored field, on and off (#4013)', async () => {
    // Everything stored beside the settings the pages show, and one field this version does not know.
    const stored = {
      accessLevel: 'write', scope: 'all', apiTokenEnabled: true, apiToken: 'made-up-master-token',
      lifecycleGeneration: 4, lifecycleUpdatedAt: '2026-01-01T00:00:00.000Z', lifecycleUpdatedBy: 'operator',
      fleetProvisioningEnabled: true, fieldOfALaterVersion: { kept: true }
    };
    store.config.save({ ...store.config.load(), master: stored });
    for (const enabled of [true, false]) {
      const { status } = await req('/api/master/medusa/toggle', 'POST', { enabled }, dashboard());
      assert.equal(status, 200);
      assert.deepEqual(store.config.load().master, { ...stored, medusaEnabled: enabled });
    }
  });

  it('the running Master\'s own request is still accepted after the switch is pressed (#4013)', async () => {
    const config = store.config.load();
    // Creating a group needs the token, the authority's current generation and the permission to create projects.
    masterAuthority.applyOperatorAuthorityChange(config, { accessLevel: 'write', actor: 'operator' });
    const { generation } = masterAuthority.applyOperatorFleetProvisioningChange(config, { enabled: true, actor: 'operator' });
    store.config.save(config);
    const own = {
      ...MASTER_PANE, authorization: `Bearer ${config.master.apiToken}`, 'x-tangleclaw-authority-generation': String(generation)
    };
    const createGroup = () => req('/api/groups', 'POST', { name: `group-${crypto.randomUUID()}` }, own);
    const before = await createGroup();
    assert.equal(before.status, 201, `control, before the switch is pressed: ${JSON.stringify(before.data)}`);
    for (const enabled of [true, false]) {
      await req('/api/master/medusa/toggle', 'POST', { enabled }, dashboard());
      const { status, data } = await createGroup();
      assert.equal(status, 201, `after switching ${enabled ? 'on' : 'off'}: ${JSON.stringify(data)}`);
    }
  });

  // Read once, outside the test: `it` retries here, and a first attempt that wrote
  // into the shared object would otherwise be the baseline of the second.
  const defaults = structuredClone(store.DEFAULT_CONFIG.master);
  it('with no Master settings stored yet, the switch is saved and the built-in defaults stay as they are (#4013)', async () => {
    const { master: _removed, ...config } = store.config.load();
    store.config.save(config);
    const { status } = await req('/api/master/medusa/toggle', 'POST', { enabled: true }, dashboard());
    assert.equal(status, 200);
    assert.deepEqual(store.config.load().master, { ...defaults, medusaEnabled: true });
    assert.deepEqual(store.DEFAULT_CONFIG.master, defaults, 'the shared default object was written to');
  });

  it('messages + read work for the Master inbox', async () => {
    const ws = startListening();
    ws._deliver({ id: 'm1', from: 'live-ws', message: 'Master, a shared doc changed' });
    const inbox = await req('/api/master/medusa/messages');
    assert.equal(inbox.status, 200);
    assert.equal(inbox.data.messages.length, 1);
    assert.equal(inbox.data.messages[0].message, 'Master, a shared doc changed');
    assert.equal((await req('/api/master/medusa/status')).data.unread, 1);
    const read = await req('/api/master/medusa/read', 'POST', {}, MASTER_PANE);
    assert.equal(read.status, 200);
    assert.equal(read.data.unread, 0);
  });

  it('roster lists the peers with the Master itself excluded', async () => {
    startListening();
    const { status, data } = await req('/api/master/medusa/roster');
    assert.equal(status, 200);
    assert.deepEqual(data.workspaces.map((w) => w.id), ['live-ws']);
  });

  it('lib/medusa.js#getRoster stamps isMaster/role on the Master\'s own entry, never on an ordinary one '
    + '(#2127, Ruling A505-R3.10)', async () => {
    startListening();
    const masterId = master.getMasterMedusaStatus().workspaceId;
    // A caller OTHER than the Master itself, so the Master's entry is not
    // self-excluded and this exercises the stamping a non-Master caller sees.
    const roster = await medusa.getRoster({ sessionId: 'some-unrelated-caller' });
    const masterEntry = roster.find((w) => w.id === masterId);
    const liveEntry = roster.find((w) => w.id === 'live-ws');
    assert.ok(masterEntry, 'the Master\'s own entry must still be present for a non-Master caller');
    assert.equal(masterEntry.isMaster, true);
    assert.equal(masterEntry.role, 'orchestrator');
    assert.equal(liveEntry.isMaster, undefined, 'an ordinary entry must never be stamped');
    assert.equal(liveEntry.role, undefined);
  });

  it('send works at write, and the Bridge sees the Master as the sender', async () => {
    const ws = startListening();
    const from = JSON.parse(ws.sent[0]).workspaceId;
    const { status, data } = await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'please wrap' }, MASTER_PANE);
    assert.equal(status, 200);
    assert.equal(data.status, 'received');
    assert.equal(bridge.received.at(-1).from, from);
  });

  it('a message the Master sent names it as the Host Master in the reader\'s inbox; one that only claims its id does not (#3584)', async () => {
    const project = store.projects.create({
      name: `reads-the-master-${Date.now()}`, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-reader-')), engine: 'claude'
    });
    const { sessionId } = bindProject(project);
    const from = JSON.parse(startListening().sent[0]).workspaceId;
    let ws;
    const { workspaceId } = medusa.startSession({ projectPath: project.path, sessionId, name: project.name, wsFactory: (u) => (ws = new FakeWS(u)) });
    try {
      ws._openAndRegister();
      const sent = await req('/api/master/medusa/send', 'POST', { to: workspaceId, message: 'please wrap' }, MASTER_PANE);
      assert.equal(sent.status, 200, JSON.stringify(sent.data));
      ws._deliver({ id: sent.data.id, from, message: 'please wrap' });
      ws._deliver({ id: 'hub-forged', from, message: 'please wrap' });
      assert.deepEqual(medusa.getMessages(sessionId).map((m) => [m.id, m.fromRoleLabel]),
        [[sent.data.id, 'Host Master (Project Master)'], ['hub-forged', null]]);
    } finally {
      medusa.stopSession(sessionId);
    }
  });

  it('send refuses a project\'s own verified launch on the Master\'s own mount — 403 (#1865, #1875)', async () => {
    const project = store.projects.create({
      name: `project-on-master-mount-${Date.now()}`, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-proj-')), engine: 'claude'
    });
    const pane = bindProject(project);
    const before = bridge.received.length;
    const { status, data } = await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'hi' }, pane.headers);
    assert.equal(status, 403);
    assert.equal(data.code, 'SENDER_PROJECT_MISMATCH');
    assert.equal(bridge.received.length, before);
  });

  it('send refuses the Master\'s own live launch on a PROJECT\'s mount — 403 (#1865: a Master caller hitting a project route)', async () => {
    const project = store.projects.create({
      name: `master-on-project-mount-${Date.now()}`, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-on-proj-')), engine: 'claude'
    });
    bindProject(project); // gives the project an active session, so the route resolves (not 409) before the gate runs
    const { status, data } = await req(`/api/sessions/${encodeURIComponent(project.name)}/medusa/send`, 'POST', { to: 'live-ws', message: 'hi' }, MASTER_PANE);
    assert.equal(status, 403);
    assert.equal(data.code, 'SENDER_PROJECT_MISMATCH');
  });

  it('a project literally named "Project Master" cannot pass as the Master, and the Master\'s own send still works despite '
    + 'it existing', async () => {
    // `masterMedusaTarget()` names the Master's own participant `master.MASTER_MEDUSA_NAME`
    // ('Project Master'), and project creation permits that exact string — the
    // collision `targetProjectId()` must not resolve through a by-name lookup for.
    const collider = store.projects.create({
      name: master.MASTER_MEDUSA_NAME, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-collide-')), engine: 'claude'
    });
    const colliderPane = bindProject(collider);
    // The Master's own listener must actually be running for this to exercise
    // the gate rather than a prior NOT_LISTENING refusal — the collision bug
    // is specifically about a live Master being impersonated.
    const ws = startListening();
    const from = JSON.parse(ws.sent[0]).workspaceId;
    const before = bridge.received.length;
    const asCollider = await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'impersonating the Master' }, colliderPane.headers);
    assert.equal(asCollider.status, 403);
    assert.equal(asCollider.data.code, 'SENDER_PROJECT_MISMATCH');
    assert.equal(bridge.received.length, before, 'the colliding project\'s send never reached the Bridge');

    const asMaster = await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'the real Master' }, MASTER_PANE);
    assert.equal(asMaster.status, 200);
    assert.equal(asMaster.data.status, 'received');
    assert.equal(bridge.received.at(-1).from, from, 'the Master\'s own send still works with the colliding project in place');

    // The same collision could mis-credit the colliding project with having
    // observed a control notice, the moment the Master marks its own mail handled.
    const real = controlApi.noticesHandled;
    const calls = [];
    controlApi.noticesHandled = (ids, projectId) => { calls.push({ ids, projectId }); return real(ids, projectId); };
    try {
      const read = await req('/api/master/medusa/read', 'POST', { ids: ['m1'] }, MASTER_PANE);
      assert.equal(read.status, 200);
      // The Master has no project of its own, so this must never be recorded
      // as any project observing a notice — least of all the colliding one.
      assert.equal(calls.length, 0, 'the Master\'s own read must never be attributed to any project, the colliding one included');
    } finally {
      controlApi.noticesHandled = real;
    }
  });

  it('send is 403 ACCESS_LEVEL at read-only, and the Bridge never hears about it', async () => {
    startListening();
    setMaster({ accessLevel: 'read-only' });
    const before = bridge.received.length;
    const { status, data } = await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'do X' }, MASTER_PANE);
    assert.equal(status, 403);
    assert.equal(data.code, 'ACCESS_LEVEL');
    assert.match(data.error, /read-only/);
    assert.equal(bridge.received.length, before);
  });

  it('the Master mount carries the same 64 KB message limit — 60 KB delivered, 70 KB refused with sizes (#1514)', async () => {
    const { MESSAGE_BODY_LIMIT_BYTES } = require('../server');
    startListening();
    assert.equal((await req('/api/master/medusa/status')).data.messageLimitBytes, MESSAGE_BODY_LIMIT_BYTES);
    const fits = await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'm'.repeat(60 * 1024) }, MASTER_PANE);
    assert.equal(fits.status, 200);
    const before = bridge.received.length;
    for (const urlPath of ['/api/master/medusa/send', '/api/master/medusa/loop', '/api/master/medusa/loops/loop-1/continue']) {
      const { status, data } = await req(urlPath, 'POST', { to: 'live-ws', target: 'live-ws', message: 'm'.repeat(70 * 1024) }, MASTER_PANE);
      assert.equal(status, 413, urlPath);
      assert.equal(data.code, 'BODY_TOO_LARGE', urlPath);
      assert.equal(data.limitBytes, MESSAGE_BODY_LIMIT_BYTES, urlPath);
      assert.ok(data.receivedBytes > 70 * 1024, urlPath);
    }
    assert.equal(bridge.received.length, before, 'a refused body never reaches the Bridge');
  });

  it('the gate reads config per request — a flip binds with no restart, both ways', async () => {
    startListening();
    setMaster({ accessLevel: 'read-only' });
    assert.equal((await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'a' }, MASTER_PANE)).status, 403);
    setMaster({ accessLevel: 'suggest' });
    assert.equal((await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'b' }, MASTER_PANE)).status, 200);
    setMaster({ accessLevel: 'read-only' });
    assert.equal((await req('/api/master/medusa/send', 'POST', { to: 'live-ws', message: 'c' }, MASTER_PANE)).status, 403);
  });

  it('status reports the refusal so a control can render a disabled send with its reason', async () => {
    setMaster({ accessLevel: 'read-only' });
    const { data } = await req('/api/master/medusa/status');
    assert.equal(data.outbound.allowed, false);
    assert.match(data.outbound.reason, /read-only/);
  });

  it('receiving is NOT gated at read-only — inbox and roster still answer', async () => {
    const ws = startListening();
    setMaster({ accessLevel: 'read-only' });
    ws._deliver({ id: 'm2', from: 'live-ws', message: 'fyi' });
    assert.equal((await req('/api/master/medusa/messages')).data.messages.length, 1);
    assert.equal((await req('/api/master/medusa/roster')).status, 200);
  });

  // #918. The peer read shares the roster's gate: it answers wherever the
  // roster answers, and refuses with the roster's refusal where it does not.
  it('the peer read is not gated at read-only either — it answers wherever the roster does', async () => {
    startListening();
    setMaster({ accessLevel: 'read-only' });
    const roster = await req('/api/master/medusa/roster');
    const peers = await req('/api/master/medusa/peers/live-ws');
    assert.equal(roster.status, 200);
    assert.equal(peers.status, roster.status);
    assert.deepEqual(peers.data, { workspaceId: 'live-ws', local: false });
  });

  it('the peer read refuses a Master that is not running with the roster\'s own 409', async () => {
    liveness = { live: false, answered: true, cause: null };
    const roster = await req('/api/master/medusa/roster');
    const peers = await req('/api/master/medusa/peers/live-ws');
    assert.equal(roster.status, 409);
    assert.deepEqual([peers.status, peers.data.code], [roster.status, roster.data.code]);
    assert.match(peers.data.error, /Project Master is not running/);
  });

  it('loop open is gated the same way: 403 at read-only, 200 at write', async () => {
    // #2736 — a baseline, not a hardcoded 0: bridge.loops is scoped to the
    // whole describe block, so a retried attempt of this exact test (the
    // only one in the file that successfully opens a loop) must not see
    // its OWN earlier attempt's write as evidence the read-only gate leaked.
    const loopsBefore = bridge.loops.length;
    startListening();
    setMaster({ accessLevel: 'read-only' });
    const denied = await req('/api/master/medusa/loop', 'POST', { target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'supervised' }, MASTER_PANE);
    assert.equal(denied.status, 403);
    assert.equal(bridge.loops.length, loopsBefore);
    setMaster({ accessLevel: 'write' });
    const ok = await req('/api/master/medusa/loop', 'POST', { target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'supervised' }, MASTER_PANE);
    assert.equal(ok.status, 200);
    assert.equal(bridge.loops.length, loopsBefore + 1);
  });

  it('the loop control verbs refuse at read-only before reaching the Bridge', async () => {
    startListening();
    setMaster({ accessLevel: 'read-only' });
    for (const verb of ['force-done', 'closeout']) {
      const r = await req(`/api/master/medusa/loops/loop-1/${verb}`, 'POST', {}, MASTER_PANE);
      assert.equal(r.status, 403, verb);
      assert.equal(r.data.code, 'ACCESS_LEVEL', verb);
    }
    const cont = await req('/api/master/medusa/loops/loop-1/continue', 'POST', { message: 'go on' }, MASTER_PANE);
    assert.equal(cont.status, 403);
  });

  it('the project mount still answers its own 409 wording — the family did not change shape', async () => {
    const projPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-medusa-proj-'));
    store.projects.create({ name: 'idle-proj', path: projPath, engine: 'claude' });
    const { status, data } = await req('/api/sessions/idle-proj/medusa/toggle', 'POST', {}, dashboard());
    assert.equal(status, 409);
    assert.equal(data.code, 'NO_SESSION');
    assert.equal(data.error, 'No active session to toggle Medusa for');
    fs.rmSync(projPath, { recursive: true, force: true });
  });

  it('PATCH /api/config { master: { medusaEnabled } } validates a boolean and syncs the listener at once', async () => {
    const bad = await req('/api/config', 'PATCH', { master: { medusaEnabled: 'yes' } }, dashboard());
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /medusaEnabled must be a boolean/);

    const on = await req('/api/config', 'PATCH', { master: { medusaEnabled: true } }, dashboard());
    assert.equal(on.status, 200);
    assert.equal(master.masterSettings(store.config.load()).medusaEnabled, true);
    assert.notEqual(master.getMasterMedusaStatus().state, 'off', 'listener started on save, not on the next ensure');

    const off = await req('/api/config', 'PATCH', { master: { medusaEnabled: false } }, dashboard());
    assert.equal(off.status, 200);
    assert.equal(master.getMasterMedusaStatus().state, 'off', 'and stopped on save');

    const wakeBad = await req('/api/config', 'PATCH', { master: { medusaWake: 1 } }, dashboard());
    assert.equal(wakeBad.status, 400);
  });

  it('PATCH with a silent tmux leaves the listener untouched', async () => {
    liveness = { live: false, answered: false, cause: 'read-timed-out' };
    const on = await req('/api/config', 'PATCH', { master: { medusaEnabled: true } }, dashboard());
    assert.equal(on.status, 200, 'the save itself stands');
    assert.equal(master.getMasterMedusaStatus().state, 'off');
  });

  it('GET /api/master/status carries the Medusa status, the outbound verdict, and both settings', async () => {
    setMaster({ medusaEnabled: true, medusaWake: true });
    startListening();
    const { status, data } = await req('/api/master/status');
    assert.equal(status, 200);
    assert.equal(data.settings.medusaEnabled, true);
    assert.equal(data.settings.medusaWake, true);
    assert.equal(data.medusa.state, 'listening');
    // The bar paints its control from THIS payload, so the verdict rides here
    // rather than costing a second request to /api/master/medusa/status.
    assert.deepEqual(data.medusa.outbound, { allowed: true, reason: null });
    setMaster({ accessLevel: 'read-only' });
    const ro = await req('/api/master/status');
    assert.equal(ro.data.medusa.outbound.allowed, false);
    assert.match(ro.data.medusa.outbound.reason, /read-only/);
  });

  it('PATCH regenerates the identity when medusaEnabled CHANGES — and only then', async () => {
    // #2736 — beforeEach's own reset only runs once per `it()`, not once
    // per retry attempt inside it; a failed first attempt's own pushes
    // must not count against this attempt's "exactly N refreshes" checks.
    identityRefreshes.length = 0;
    // The gap found the first time this was flipped live: the listener joined
    // the bus on save while the identity still told the Master it was not a
    // participant, until an unrelated ensure happened to run.
    await req('/api/config', 'PATCH', { master: { medusaEnabled: true } }, dashboard());
    assert.equal(identityRefreshes.length, 1, 'one refresh for the flip');
    assert.equal(identityRefreshes[0].skipIfAbsent, true, 'never creates master state on an install that has none');
    await req('/api/config', 'PATCH', { master: { medusaWake: true } }, dashboard());
    assert.equal(identityRefreshes.length, 1, 'an unrelated master save does not regenerate');
    await req('/api/config', 'PATCH', { master: { medusaEnabled: false } }, dashboard());
    assert.equal(identityRefreshes.length, 2, 'turning it off regenerates too — the section must leave the identity');
  });

  /**
   * Record an exchange as a send route records it, with its Hub outcome lost.
   * @param {{projectId: (number|null), sessionId: (number|string)}} sender - Who sent it
   * @returns {object} The `send_unknown` exchange row
   */
  function orphanedSend(sender) {
    const x = medusaExchanges.createSendIntent({
      meta: medusaExchanges.validateSendMeta({}, { kind: 'unbound' }, sender.projectId),
      sender: { ...sender, workspaceId: 'sender-ws' },
      recipient: { workspaceId: 'live-ws', projectId: null, sessionId: null }
    });
    return medusaExchanges.markSendUnknown(x.exchange_id, 'bridge-unreachable');
  }

  it('the verified Master closes its own orphaned send_unknown exchange on its mount (#2554)', async () => {
    const x = orphanedSend({ projectId: null, sessionId: master.MASTER_MEDUSA_KEY });
    assert.equal(x.hub_id, null);
    const { status, data } = await req(`/api/master/medusa/exchanges/${x.exchange_id}/close`, 'POST', {}, MASTER_PANE);
    assert.equal(status, 200, JSON.stringify(data));
    assert.equal(data.exchange.state, 'closed');
    assert.equal(store.medusaExchanges.get(x.exchange_id).terminal_by, 'master');
  });

  /**
   * Record an exchange from a project TO the Master, Hub-bound — what the
   * Master sees in its inbox as a reply-required message. Uses the Master's
   * REAL minted workspace id and `sessionId: null`, matching what
   * `localParticipant` actually resolves for it in production (its registry
   * candidate carries no session record) — the reply match in
   * `createSendIntent` is proven against that shape, not a convenient test
   * stand-in. Requires the Master's listener already started.
   * @param {{projectId: number}} sender - The sending project
   * @param {string} hubId - Hub id to bind
   * @returns {object} The exchange row
   */
  function sentToMaster(sender, hubId) {
    const x = medusaExchanges.createSendIntent({
      meta: medusaExchanges.validateSendMeta({}, { kind: 'project', projectId: sender.projectId }, sender.projectId),
      sender: { projectId: sender.projectId, sessionId: 9, workspaceId: 'proj-ws' },
      recipient: { workspaceId: master.getMasterMedusaStatus().workspaceId, projectId: null, sessionId: null }
    });
    return medusaExchanges.bindHubId(x.exchange_id, hubId, { hubStatus: 'received' });
  }

  it('replies, over its own send route, to a message addressed to it — the inReplyTo deadlock #1988 fixed', async () => {
    // Before #1988, the Master's own verified launch resolved to `unbound` on
    // this route (exchangeCaller had no `master` case), so this exact request
    // was refused at 403 EXCHANGE_BINDING_REQUIRED — never reaching the
    // REPLY_TARGET_UNKNOWN check the fix also touches.
    startListening();
    const original = sentToMaster({ projectId: 10 }, 'hub-to-master-1988');
    const { status, data } = await req('/api/master/medusa/send', 'POST',
      { to: 'proj-ws', message: 'on it', inReplyTo: 'hub-to-master-1988' }, MASTER_PANE);
    assert.equal(status, 200, JSON.stringify(data));
    assert.equal(data.exchange.sender.verified, true, 'the Master\'s own verified launch, recorded as such');
    assert.equal(store.medusaExchanges.get(data.exchange.exchangeId).in_reply_to, original.exchange_id);
  });

  it('still refuses the Master a reply to a message that was not addressed to it (#1988)', async () => {
    startListening();
    const project = store.projects.create({ name: 'master-reply-other', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mro-')) });
    const x = medusaExchanges.createSendIntent({
      meta: medusaExchanges.validateSendMeta({}, { kind: 'project', projectId: project.id }, project.id),
      sender: { projectId: project.id, sessionId: 9, workspaceId: 'proj-ws' },
      recipient: { workspaceId: 'other-proj-ws', projectId: 55, sessionId: 11 }
    });
    medusaExchanges.bindHubId(x.exchange_id, 'hub-not-mine', { hubStatus: 'received' });
    const { status, data } = await req('/api/master/medusa/send', 'POST',
      { to: 'proj-ws', message: 'on it', inReplyTo: 'hub-not-mine' }, MASTER_PANE);
    assert.equal(status, 404);
    assert.equal(data.code, 'REPLY_TARGET_UNKNOWN');
  });

  it('exchangeCaller resolves a verified Master only when the route target has no project', () => {
    // Every current consumer of {kind: 'master'} (validateSendMeta's
    // _isVerifiedMaster, close()'s _isMasterSend) independently re-derives
    // this same restriction from the sender/row shape, so no HTTP response
    // currently differs whether this guard is present or not — the only way
    // to observe the guard ITSELF, rather than its (currently redundant)
    // downstream safety nets, is to call the resolver directly.
    const fakeReq = { headers: { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': MASTER_LAUNCH_ID } };
    assert.deepEqual(_exchangeCaller(fakeReq, null), { kind: 'master' }, 'the Master\'s own mount (no project target)');
    assert.deepEqual(_exchangeCaller(fakeReq, 10), { kind: 'unbound' }, 'a project\'s own mount, even with Master-role headers');
  });

  it('the Master close mount refuses an unbound caller, and refuses the Master an exchange a project sent (#2554)', async () => {
    const mine = orphanedSend({ projectId: null, sessionId: master.MASTER_MEDUSA_KEY });
    const unbound = await req(`/api/master/medusa/exchanges/${mine.exchange_id}/close`, 'POST', {});
    assert.equal(unbound.status, 403);
    assert.equal(unbound.data.code, 'LAUNCH_BINDING_REQUIRED', 'refused before close is asked: a write needs a launch binding');
    const project = store.projects.create({ name: 'master-close-sender', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mc-')) });
    const theirs = orphanedSend({ projectId: project.id, sessionId: 7 });
    const refused = await req(`/api/master/medusa/exchanges/${theirs.exchange_id}/close`, 'POST', {}, MASTER_PANE);
    assert.equal(refused.status, 403);
    assert.equal(refused.data.code, 'NOT_INITIATOR');
    assert.equal(store.medusaExchanges.get(mine.exchange_id).terminal_at, null);
    assert.equal(store.medusaExchanges.get(theirs.exchange_id).terminal_at, null);
  });

  /**
   * Record a Hub-bound send from the Master, as its own unbound send route
   * records it (mirrors {@link orphanedSend}, but with a real Hub id so
   * `retract` can look it up).
   * @param {string} hubId - Hub id to bind
   * @returns {object} The exchange row
   */
  function masterSentWithHub(hubId) {
    const x = medusaExchanges.createSendIntent({
      meta: medusaExchanges.validateSendMeta({}, { kind: 'unbound' }, null),
      sender: { projectId: null, sessionId: master.MASTER_MEDUSA_KEY, workspaceId: 'master-ws' },
      recipient: { workspaceId: 'live-ws', projectId: null, sessionId: null }
    });
    return medusaExchanges.bindHubId(x.exchange_id, hubId, { hubStatus: 'received' });
  }

  it('the verified Master retracts its own send on its mount, and is refused a project\'s send (#1873)', async () => {
    const mine = masterSentWithHub('hub-master-retract-1');
    const { status, data } = await req(`/api/master/medusa/messages/${mine.hub_id}/retract`, 'POST', { reason: 'superseded' }, MASTER_PANE);
    assert.equal(status, 200, JSON.stringify(data));
    assert.equal(data.exchange.state, 'retracted');
    assert.equal(store.medusaExchanges.get(mine.exchange_id).terminal_by, 'master');

    const project = store.projects.create({ name: 'master-retract-sender', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mrs-')) });
    const theirs = medusaExchanges.bindHubId(medusaExchanges.createSendIntent({
      meta: medusaExchanges.validateSendMeta({}, { kind: 'unbound' }, project.id),
      sender: { projectId: project.id, sessionId: 7, workspaceId: 'proj-ws' },
      recipient: { workspaceId: 'live-ws', projectId: null, sessionId: null }
    }).exchange_id, 'hub-master-retract-2', { hubStatus: 'received' });
    const refused = await req(`/api/master/medusa/messages/${theirs.hub_id}/retract`, 'POST', { reason: 'superseded' }, MASTER_PANE);
    assert.equal(refused.status, 403);
    assert.equal(refused.data.code, 'NOT_INITIATOR');
    assert.equal(store.medusaExchanges.get(theirs.exchange_id).terminal_at, null);
  });

  it('the Master retract mount refuses an unbound caller before retract is asked (#1873)', async () => {
    const mine = masterSentWithHub('hub-master-retract-3');
    const unbound = await req(`/api/master/medusa/messages/${mine.hub_id}/retract`, 'POST', { reason: 'superseded' });
    assert.equal(unbound.status, 403);
    assert.equal(unbound.data.code, 'LAUNCH_BINDING_REQUIRED');
    assert.equal(store.medusaExchanges.get(mine.exchange_id).terminal_at, null);
  });
});

describe('Orchestrator role terminology — vocabulary contract and inventory (#2127, Ruling A505-R3)', () => {
  describe('resolveOrchestratorRoleIdentifier', () => {
    it('matches every canonical alias as undeprecated', () => {
      for (const alias of ['Orchestrator', 'orchestrator', '@orchestrator']) {
        const r = master.resolveOrchestratorRoleIdentifier(alias);
        assert.equal(r.matched, true, alias);
        assert.equal(r.canonicalRole, 'Orchestrator');
        assert.equal(r.canonicalKey, 'orchestrator');
        assert.equal(r.canonicalHandle, '@orchestrator');
        assert.equal(r.deprecated, false);
        assert.equal(r.matchedAlias, alias);
        assert.equal(r.deprecationNotice, undefined, 'a canonical match carries no deprecation fields');
      }
    });

    it('matches every legacy alias as deprecated, resolving to the canonical role', () => {
      for (const alias of ['Project Master', 'project-master', 'master', '@master']) {
        const r = master.resolveOrchestratorRoleIdentifier(alias);
        assert.equal(r.matched, true, alias);
        assert.equal(r.canonicalRole, 'Orchestrator');
        assert.equal(r.canonicalKey, 'orchestrator');
        assert.equal(r.canonicalHandle, '@orchestrator');
        assert.equal(r.deprecated, true);
        assert.equal(r.matchedAlias, alias);
        assert.match(r.deprecationNotice, /deprecated/);
        assert.match(r.retirementCriteria, /[Nn]ot yet scheduled/);
      }
    });

    it('never collides with a Git branch name that merely contains "master" (#2127 scope)', () => {
      for (const branchy of ['origin/master', 'refs/heads/master', 'master-branch', 'not-master', 'MasterPlan']) {
        assert.deepEqual(master.resolveOrchestratorRoleIdentifier(branchy), { matched: false }, branchy);
      }
    });

    it('reads non-string input as unmatched rather than throwing', () => {
      for (const input of [undefined, null, 42, {}, [], true]) {
        assert.deepEqual(master.resolveOrchestratorRoleIdentifier(input), { matched: false });
      }
    });

    it('trims whitespace before matching', () => {
      assert.equal(master.resolveOrchestratorRoleIdentifier('  master  ').matched, true);
    });
  });

  describe('ORCHESTRATOR_COMPATIBILITY_INVENTORY', () => {
    const inventory = master.ORCHESTRATOR_COMPATIBILITY_INVENTORY;

    it('is frozen, top-level and per-row (#2127 Acceptance Criterion 3)', () => {
      assert.ok(Object.isFrozen(inventory));
      for (const row of inventory) assert.ok(Object.isFrozen(row), JSON.stringify(row));
    });

    it('documents every surface the dispatch named, each with a surface, identifier, canonicalReplacement, compatibilityReason and retirementCriteria', () => {
      const surfaces = inventory.map((row) => row.surface);
      assert.deepEqual(
        surfaces.sort(),
        ['api-route', 'auth-token', 'config', 'medusa-key', 'medusa-name', 'session_rules', 'tmux-session'].sort()
      );
      for (const row of inventory) {
        assert.equal(typeof row.surface, 'string', JSON.stringify(row));
        assert.equal(typeof row.identifier, 'string', JSON.stringify(row));
        assert.equal(typeof row.canonicalReplacement, 'string', JSON.stringify(row));
        assert.ok(row.compatibilityReason.length > 0, JSON.stringify(row));
        assert.match(row.retirementCriteria, /[Nn]ot yet scheduled/, JSON.stringify(row));
      }
    });

    it('names the exact retained identifiers this codebase actually uses, not placeholders', () => {
      const byIdentifier = new Map(inventory.map((row) => [row.surface, row.identifier]));
      assert.equal(byIdentifier.get('config'), 'config.master');
      assert.equal(byIdentifier.get('session_rules'), "session_rules.kind = 'master'");
      assert.equal(byIdentifier.get('api-route'), '/api/master/*');
      assert.equal(byIdentifier.get('auth-token'), 'tc_master_ token prefix');
      assert.equal(byIdentifier.get('tmux-session'), master.MASTER_TMUX_SESSION);
      assert.equal(byIdentifier.get('medusa-key'), `MASTER_MEDUSA_KEY = '${master.MASTER_MEDUSA_KEY}'`);
      assert.equal(byIdentifier.get('medusa-name'), `MASTER_MEDUSA_NAME = '${master.MASTER_MEDUSA_NAME}'`);
    });
  });

  describe('additive roleTerminology on every status-composition payload', () => {
    const EXPECTED = {
      canonicalRole: 'Orchestrator',
      canonicalKey: 'orchestrator',
      canonicalHandle: '@orchestrator',
      legacyRole: 'Project Master',
      legacyKey: 'master',
      legacyHandle: '@master',
      legacyDeprecated: true
    };

    it('master.ORCHESTRATOR_ROLE_TERMINOLOGY matches the dispatch\'s exact shape, frozen', () => {
      assert.deepEqual(master.ORCHESTRATOR_ROLE_TERMINOLOGY, EXPECTED);
      assert.ok(Object.isFrozen(master.ORCHESTRATOR_ROLE_TERMINOLOGY));
    });

    it('getMasterStatus carries it without disturbing any existing field', () => {
      const home = tempHome();
      try {
        const status = master.getMasterStatus({ home, tmuxLib: fakeTmux({ alive: false }) });
        assert.deepEqual(status.roleTerminology, EXPECTED);
        // The fields this Train's own docstring already pins — present
        // alongside the new one, not replaced by it.
        assert.equal(typeof status.exists, 'boolean');
        assert.equal(status.tmuxSession, master.MASTER_TMUX_SESSION);
        assert.ok(status.settings);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it('getAuthorityState carries it for every accessLevel, including malformed config', () => {
      assert.deepEqual(masterAuthority.getAuthorityState(store.config.load()).roleTerminology, EXPECTED);
      assert.deepEqual(masterAuthority.getAuthorityState(null).roleTerminology, EXPECTED);
      assert.deepEqual(masterAuthority.getAuthorityState({}).roleTerminology, EXPECTED);
    });

    it('evaluateContinuityHealth carries it on every branch: disabled, unmeasured and measured', () => {
      assert.deepEqual(
        masterContinuity.evaluateContinuityHealth({}, { enabled: false }).roleTerminology, EXPECTED
      );
      assert.deepEqual(
        masterContinuity.evaluateContinuityHealth({}, { enabled: true }).roleTerminology, EXPECTED
      );
      assert.deepEqual(
        masterContinuity.evaluateContinuityHealth({ remainingPercent: 90 }, { enabled: true }).roleTerminology, EXPECTED
      );
    });
  });

  describe('Team Chat @orchestrator / @master routing (public/api-helper.js, Ruling A505-R3.6/R3.7)', () => {
    const MASTER_ENTRY = { id: 'project-master-abc12345', name: 'Project Master', isMaster: true, role: 'orchestrator' };
    const PROJECT_ENTRY = { id: 'tc-lane-pm-9d85f3aa', name: 'TC-Lane-PM' };

    function helper() {
      return loadApiHelperGlobals();
    }

    /**
     * `tcParseMedusaNicknameTags` runs inside a `vm` sandbox (a separate
     * realm from this test file), so the plain objects it RETURNS have a
     * different `Object.prototype` than a literal written here — `assert
     * .deepEqual` (strict mode) treats that as a structural mismatch even
     * when every own-enumerable field matches. Round-tripping through JSON
     * normalizes the result into THIS realm's plain objects before
     * comparing, which the pure string-only recipients/unresolved shape
     * tolerates losslessly.
     * @param {object} result - `tcParseMedusaNicknameTags`'s return value.
     * @returns {object}
     */
    function norm(result) {
      return JSON.parse(JSON.stringify(result));
    }

    it('resolves @orchestrator (canonical) to the Master/Orchestrator roster entry', () => {
      const result = norm(helper().tcParseMedusaNicknameTags('@orchestrator please look', [MASTER_ENTRY, PROJECT_ENTRY]));
      assert.deepEqual(result.recipients, [{ tag: 'orchestrator', workspaceId: MASTER_ENTRY.id, name: MASTER_ENTRY.name }]);
      assert.deepEqual(result.unresolved, []);
    });

    it('resolves @master (deprecated alias) to the same Master/Orchestrator roster entry', () => {
      const result = norm(helper().tcParseMedusaNicknameTags('@master please look', [MASTER_ENTRY, PROJECT_ENTRY]));
      assert.deepEqual(result.recipients, [{ tag: 'master', workspaceId: MASTER_ENTRY.id, name: MASTER_ENTRY.name }]);
    });

    it('resolves @project-master (deprecated alias) to the same Master/Orchestrator roster entry', () => {
      const result = norm(helper().tcParseMedusaNicknameTags('@project-master please look', [MASTER_ENTRY, PROJECT_ENTRY]));
      assert.deepEqual(result.recipients, [{ tag: 'project-master', workspaceId: MASTER_ENTRY.id, name: MASTER_ENTRY.name }]);
    });

    it('also matches a future canonical "Orchestrator" display name once it carries the authoritative role stamp', () => {
      const orchestratorEntry = { id: 'orchestrator-deadbeef', name: 'Orchestrator', isMaster: true, role: 'orchestrator' };
      const r1 = norm(helper().tcParseMedusaNicknameTags('@orchestrator', [orchestratorEntry]));
      assert.deepEqual(r1.recipients, [{ tag: 'orchestrator', workspaceId: orchestratorEntry.id, name: 'Orchestrator' }]);
      const r2 = norm(helper().tcParseMedusaNicknameTags('@master', [{ id: 'some-id', name: 'anything', isMaster: true }]));
      assert.equal(r2.recipients[0].workspaceId, 'some-id');
      const r3 = norm(helper().tcParseMedusaNicknameTags('@project-master', [{ id: 'other-id', name: 'anything else', role: 'orchestrator' }]));
      assert.equal(r3.recipients[0].workspaceId, 'other-id', 'role: "orchestrator" alone is authoritative too, not just isMaster');
    });

    it('leaves @orchestrator/@master unresolved when no roster entry is the Master', () => {
      const result = norm(helper().tcParseMedusaNicknameTags('@orchestrator @master', [PROJECT_ENTRY]));
      assert.deepEqual(result.recipients, []);
      assert.deepEqual(result.unresolved.sort(), ['master', 'orchestrator']);
    });

    it('refuses as ambiguous, fail-closed, when an ordinary project named "orchestrator" shadows the real '
      + 'Master/Orchestrator entry — never silently routes to whichever came first (#2127 I-Gate Round 2 C1)', () => {
      const shadowProject = { id: 'proj-orchestrator-real', name: 'orchestrator' };
      const result = norm(helper().tcParseMedusaNicknameTags('@orchestrator private', [shadowProject, MASTER_ENTRY]));
      assert.deepEqual(result.recipients, []);
      assert.equal(result.ambiguous.length, 1);
      assert.equal(result.ambiguous[0].tag, 'orchestrator');
      assert.deepEqual(result.ambiguous[0].candidates.sort(), [MASTER_ENTRY.id, shadowProject.id].sort());
    });

    it('refuses as ambiguous when an ordinary project named "master" shadows the real Master/Orchestrator '
      + 'entry (#2127 I-Gate Round 2 C1)', () => {
      const shadowProject = { id: 'proj-master-real', name: 'master' };
      const result = norm(helper().tcParseMedusaNicknameTags('@master', [shadowProject, MASTER_ENTRY]));
      assert.deepEqual(result.recipients, []);
      assert.equal(result.ambiguous.length, 1);
      assert.equal(result.ambiguous[0].tag, 'master');
      assert.deepEqual(result.ambiguous[0].candidates.sort(), [MASTER_ENTRY.id, shadowProject.id].sort());
    });

    it('fails closed (unresolved, never ambiguous-but-pickable) when the roster carries TWO "Project '
      + 'Master"-named entries and NEITHER carries the authoritative role stamp — name/id-prefix alone is '
      + 'no longer proof of the real Orchestrator (#2127, I-Gate Round 3 #5799693931 C1, Ruling A505-R3.10)', () => {
      const first = { id: 'project-master-11111111', name: 'Project Master' };
      const second = { id: 'project-master-22222222', name: 'Project Master' };
      const result = norm(helper().tcParseMedusaNicknameTags('@orchestrator private', [first, second]));
      assert.deepEqual(result.recipients, []);
      assert.deepEqual(result.ambiguous, []);
      assert.deepEqual(result.unresolved, ['orchestrator']);
    });

    it('fails closed when the real Orchestrator is ABSENT and the only entry present is a lone ordinary '
      + 'lookalike named/prefixed like it, for all three reserved tags (#2127, I-Gate Round 3 #5799693931 C1, '
      + 'Ruling A505-R3.10)', () => {
      const projectMasterLookalike = { id: 'project-master-11111111', name: 'Project Master' };
      const orchestratorLookalike = { id: 'orchestrator-11111111', name: 'orchestrator' };
      for (const lookalike of [projectMasterLookalike, orchestratorLookalike]) {
        const result = norm(helper().tcParseMedusaNicknameTags('@orchestrator @master @project-master', [lookalike]));
        assert.deepEqual(result.recipients, [], JSON.stringify(lookalike));
        assert.deepEqual(result.ambiguous, [], JSON.stringify(lookalike));
        assert.deepEqual(result.unresolved.sort(), ['master', 'orchestrator', 'project-master'], JSON.stringify(lookalike));
      }
    });

    it('does not disturb resolution of an ordinary, unrelated nickname', () => {
      const result = norm(helper().tcParseMedusaNicknameTags('@pm hi', [MASTER_ENTRY, PROJECT_ENTRY]));
      assert.deepEqual(result.recipients, [{ tag: 'pm', workspaceId: PROJECT_ENTRY.id, name: PROJECT_ENTRY.name }]);
    });
  });
});
