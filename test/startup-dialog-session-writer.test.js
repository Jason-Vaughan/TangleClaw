'use strict';

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const startupDialog = require('../lib/startup-dialog');
const store = require('../lib/store');
const tmux = require('../lib/tmux');
const sessions = require('../lib/sessions');
const launchKickoff = require('../lib/launch-kickoff');
const launchBootstrap = require('../lib/launch-bootstrap');
const fixtures = require('./_startup-dialog-fixtures');

require('./_tmux-guard').installTmuxGuard();

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();

const { CLAUDE, ESC, styled, TRUST_DIALOG, at, cursorOf, served, QUOTING_SESSION, DIALOGS, WAKE, REAL_SEAMS } = fixtures;

describe('startup dialogs — only the composer at rest is a prompt: session & pane writer (#2128, A160)', () => {

/**
 * What counts as the engine's prompt (the A160 hold on #2183).
 *
 * The first cut of this module read ANY row led by the prompt glyph as the
 * composer. A selector draws its selected option with that glyph, so
 * "❯ 2. Yes, I accept" read as a prompt, a send was allowed, and a stored
 * blocker was cleared on it.
 *
 * Frames marked REAL were captured from Claude Code 2.1.283 on 2026-10-07 in an
 * empty repository with no turn taken: rows, the styled cursor row and the
 * cursor column as tmux reported them. Four selectors were captured that way (the
 * `/model` menu, the onboarding theme picker, the login-method selector, and the
 * folder trust dialog). This file's own fixture for the Bypass Permissions
 * confirmation was not built from a live pane in this session (this host has
 * it switched off, and a private config home stops at a login first); its
 * text is confirmed against the installed Claude Code 2.1.283 binary's own
 * bundled source (BypassPermissionsModeDialog, byte offset 208119158), and
 * separately corroborated by a live 110x40 pane capture made in a different
 * session — see data/engines/claude.json's bypass_permissions_confirm
 * evidence block for both sources.
 */
describe('only the composer at rest is a prompt (#2128, A160)', () => {
  const medusaWake = require('../lib/medusa-wake');
  const BORDER = '─'.repeat(100);
  const FOOTER = ['  repo (main) | Opus 5.5', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
  const HEAD = ['', ' ▐▛███▛█   Claude Code v2.1.283', '▝▜██████▀  Opus 5.5 · Claude Max', ' ▝▝   ▝▝   /…/scratchpad/spike2128/repo', ''];

  // REAL: the fresh composer. Border, the row, border; cursor shown at column 2.
  const FRESH_ROW = '❯ Try "how does <filepath> work?"';
  const FRESH_CURSOR = Object.freeze({ visible: true, x: 2, y: 36, line: `${ESC}[39m❯ ${ESC}[2mTry "how does <filepath> work?"${ESC}[0m` });
  const FRESH = at(Object.freeze([...HEAD, BORDER, FRESH_ROW, BORDER, ...FOOTER]), FRESH_CURSOR);

  // REAL: `/model` typed and not submitted. Cursor shown after the text.
  const DRAFT_CURSOR = Object.freeze({ visible: true, x: 8, y: 36, line: `${ESC}[39m❯ ${ESC}[38;5;153m/model${ESC}[39m` });
  const DRAFT = at(Object.freeze([...HEAD, BORDER, '❯ /model', BORDER, ...FOOTER]), DRAFT_CURSOR);

  // REAL: the `/model` selector. The cursor is hidden and parked ON the selected row's glyph.
  const MENU_HEAD = ['▔'.repeat(100), '   Select model', '   Switch between Claude models. Your pick becomes the default for new sessions.', ''];
  const MENU_FOOT = ['     4.  Haiku 4.5              Fastest for quick answers', '', '   Enter to set as default · s to use this session only · Esc to cancel'];
  const MODEL_MENU = at(Object.freeze([
    ...HEAD, ...MENU_HEAD,
    '     1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks',
    '   ❯ 2.  Opus 5.5 ✔             For complex work and everyday tasks',
    '     3.  Fable 5.1              For your toughest challenges',
    ...MENU_FOOT
  ]), Object.freeze({
    visible: false, x: 3, y: 26,
    line: `   ${ESC}[38;5;153m❯${ESC}[39m ${ESC}[38;5;246m2.  ${ESC}[38;5;114mOpus 5.5${ESC}[39m ${ESC}[38;5;114m✔${ESC}[39m             ${ESC}[38;5;246mFor complex work and everyday tasks${ESC}[39m`
  }));
  const MODEL_MENU_DOWN = at(Object.freeze([
    ...HEAD, ...MENU_HEAD,
    '     1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks',
    '     2.  Opus 5.5 ✔             For complex work and everyday tasks',
    '   ❯ 3.  Fable 5.1              For your toughest challenges',
    ...MENU_FOOT
  ]), Object.freeze({
    visible: false, x: 3, y: 27,
    line: `   ${ESC}[38;5;153m❯${ESC}[39m ${ESC}[38;5;246m3.  ${ESC}[38;5;153mFable 5.1${ESC}[39m              ${ESC}[38;5;246mFor your toughest challenges${ESC}[39m`
  }));

  // REAL: after Esc. The submitted `/model` is a transcript row under the same glyph; the composer is bare.
  const AFTER_MENU = at(Object.freeze([
    ...HEAD, '❯ /model', '  ⎿  Kept model as Opus 5.5', '', BORDER, '❯ ', BORDER, ...FOOTER
  ]), Object.freeze({ x: 2, y: 36, line: `${ESC}[39m❯ ` }));

  // REAL: the folder trust dialog's cursor, hidden and parked on the selected row's glyph.
  const TRUST_CURSOR = Object.freeze({ visible: false, x: 1, y: 14, line: ` ${ESC}[38;5;153m❯${ESC}[39m ${ESC}[38;5;153mNo,${ESC}[39m ${ESC}[38;5;153mexit${ESC}[39m` });

  // Confirmed two ways (see data/engines/claude.json's bypass_permissions_confirm
  // evidence): the installed Claude Code 2.1.283 binary's bundled source, and a
  // live 110x40 pane capture made separately — both agree the options are
  // UNNUMBERED (hideIndexes: true), unlike the numbered selectors elsewhere in
  // this file. It carries ONE of the trust dialog's two markers.
  const BYPASS_HEAD = [BORDER, ' WARNING: Claude Code running in Bypass Permissions mode', '', ' In Bypass Permissions mode, Claude Code will not ask for your approval before running', ' potentially dangerous commands.', ''];
  const BYPASS_FOOT = ['', ' Enter to confirm · Esc to cancel'];
  const BYPASS_1 = Object.freeze([...BYPASS_HEAD, ' ❯ No, exit', '   Yes, I accept', ...BYPASS_FOOT]);
  const BYPASS_2 = Object.freeze([...BYPASS_HEAD, '   No, exit', ' ❯ Yes, I accept', ...BYPASS_FOOT]);

  // REAL: first-run onboarding in an empty config home (no account): the theme picker and the
  // login-method selector. Both numbered, neither carrying declared text; cursor hidden on the glyph.
  const THEME_PICKER = at(Object.freeze([
    'Welcome to Claude Code v2.1.283', '', " Let's get started.", '', ' Choose the text style that looks best with your terminal', ' To change this later, run /theme', '',
    '   1. Auto (match terminal)', ' ❯ 2. Dark mode ✔', '   3. Light mode', '   4. Dark mode (colorblind-friendly)', '',
    ` ${'╌'.repeat(99)}`, '  1  function greet() {', '  3  }', ` ${'╌'.repeat(99)}`, '  Syntax theme: Monokai Extended (ctrl+t to disable)'
  ]), Object.freeze({
    visible: false, x: 1, y: 23,
    line: ` ${ESC}[38;5;153m❯${ESC}[39m ${ESC}[38;5;246m2.${ESC}[39m ${ESC}[38;5;114mDark${ESC}[39m ${ESC}[38;5;114mmode${ESC}[39m ${ESC}[38;5;114m✔${ESC}[39m`
  }));
  const LOGIN_METHOD = at(Object.freeze([
    'Welcome to Claude Code v2.1.283', '', ' Claude Code can be used with your Claude subscription or billed based on API usage.', '', ' Select login method:', '',
    ' ❯ 1. Claude account with subscription · Pro, Max, Team, or Enterprise', '   2. Anthropic Console account · API usage billing',
    '   3. 3rd-party platform · Amazon Bedrock, Microsoft Foundry, or Vertex AI'
  ]), Object.freeze({
    visible: false, x: 1, y: 22,
    line: ` ${ESC}[38;5;153m❯${ESC}[39m ${ESC}[38;5;246m1.${ESC}[39m ${ESC}[38;5;153mClaude account with subscription · ${ESC}[38;5;246mPro, Max, Team, or Enterprise${ESC}[39m`
  }));

  // A selector with no declared text at all.
  const MENU_1 = Object.freeze([' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel']);
  const MENU_2 = Object.freeze([' Do you want to proceed?', '   1. Yes', ' ❯ 2. No', '', ' Esc to cancel']);

  /** Every cursor a selector row could plausibly be read with: none, on the glyph, just past it, at the row's end. */
  const cursorsOn = (row) => [null, { x: row.indexOf('❯'), y: 9, line: row }, { x: row.indexOf('❯') + 2, y: 9, line: row }, { x: row.length, y: 9, line: row }];

  const classify = (lines, cursor = cursorOf(lines)) => startupDialog.classify(lines, DIALOGS, WAKE, cursor).state;
  const boot = (lines, cursor = cursorOf(lines)) => startupDialog.assessBoot(lines, DIALOGS, WAKE, cursor).state;

  // Bypass confirmation is NOT in this table (#2205): now that it is declared
  // as its own dialog (both its markers fully present in BYPASS_1/BYPASS_2),
  // it is a recognised DIALOG, not merely "unrecognised, never a prompt" —
  // a stronger, different category this loop's shared assertions do not fit.
  // Its own recognised-dialog behaviour is asserted separately, below.
  const NOT_A_PROMPT = Object.freeze({
    'a selector with no declared text, option 1 selected': MENU_1,
    'a selector with no declared text, option 2 selected': MENU_2,
    'the real /model selector': MODEL_MENU,
    'the real /model selector, next option selected': MODEL_MENU_DOWN,
    'the real onboarding theme picker': THEME_PICKER,
    'the real login-method selector': LOGIN_METHOD,
    'a composer holding typed text': DRAFT
  });

  afterEach(() => { Object.assign(startupDialog._internal, REAL_SEAMS); });


  describe('through the session and the pane writer', () => {
    const real = {
      hasSession: tmux.hasSession, capturePane: tmux.capturePane, sendKeys: tmux.sendKeys, sendRawKey: tmux.sendRawKey,
      probeSession: tmux.probeSession, kickoff: launchKickoff.kickoff, bootstrap: launchBootstrap.bootstrap, watch: startupDialog.watch
    };
    const BLOCKER = Object.freeze({ code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude' });
    const WITH_PREKEY = Object.freeze({ ...CLAUDE, launch: { ...CLAUDE.launch, startupDelay: 1, preKeys: ['Enter'], preKeyDelay: 1 } });
    let base;
    let project;
    let typed;
    let pane;
    let counter = 0;
    let launchFinished;

    before(() => {
      base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-startup-dialog-a160-'));
      store._setBasePath(base);
      store.init();
      startupDialog.reset();
    });

    after(() => {
      try { store.close(); } catch { /* already closed */ }
      fs.rmSync(base, { recursive: true, force: true });
      startupDialog.reset();
    });

    beforeEach(() => {
      counter += 1;
      project = store.projects.create({ name: `a160-proj-${counter}`, path: path.join(base, `a160-proj-${counter}`), engine: 'claude' });
      typed = [];
      pane = FRESH;
      tmux.hasSession = () => true;
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.capturePane = () => served(pane);
      tmux.sendKeys = (session, text) => { typed.push({ text }); };
      tmux.sendRawKey = (session, key) => { typed.push({ key }); };
      startupDialog._internal.settleSync = () => {};
      launchFinished = null;
      launchBootstrap.bootstrap = () => { if (launchFinished) launchFinished(); return Promise.resolve({ code: 'legacy-recorded' }); };
    });

    afterEach(() => {
      tmux.hasSession = real.hasSession;
      tmux.capturePane = real.capturePane;
      tmux.sendKeys = real.sendKeys;
      tmux.sendRawKey = real.sendRawKey;
      tmux.probeSession = real.probeSession;
      launchKickoff.kickoff = real.kickoff;
      launchBootstrap.bootstrap = real.bootstrap;
      startupDialog.watch = real.watch;
      Object.assign(startupDialog._internal, REAL_SEAMS);
      const active = store.sessions.getActive(project.id);
      if (active) store.sessions.markCrashed(active.id, 'test cleanup');
    });

    const start = () => store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: `a160-${counter}` });
    const turns = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };

    /**
     * Launch after a boot watch that recognised nothing, with the kickoff's own
     * send made as the real kickoff makes it, and wait for every send to have
     * been made or withheld.
     * @param {object} s - The session row
     * @param {object} [profile] - The engine profile to launch with
     * @returns {Promise<{kicks: object[], rows: object[]}>} What the kickoff's send answered, and the delivery rows written
     */
    const launchedAfterTimeout = async (s, profile = WITH_PREKEY) => {
      const kicks = [];
      const rows = [];
      startupDialog.watch = async () => ({ outcome: 'timeout', meaning: startupDialog.OUTCOME_MEANINGS.timeout, dialog: null, waitedMs: 45000 });
      launchKickoff.kickoff = async (args) => {
        const sent = await launchKickoff._internal.inject(args.projectName, 'Run `tc start next`', { sessionId: args.sessionId, launchSend: true });
        kicks.push(sent);
        return sent.ok ? 'sent' : 'inject-failed';
      };
      const realRecord = store.sessionRuleDeliveries.record;
      store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
      try {
        const done = new Promise((resolve) => { launchFinished = resolve; });
        sessions._deferEngineInit(
          s.tmuxSession, project.name, 'claude', profile, 'the prime', null, false,
          { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
          { sessionId: s.id, projectId: project.id, hasSequence: true }
        );
        await done;
        await new Promise((resolve) => setTimeout(resolve, WITH_PREKEY.launch.startupDelay + 2));
        await turns();
      } finally {
        store.sessionRuleDeliveries.record = realRecord;
      }
      return { kicks, rows };
    };

    it('text nobody typed at the prompt: no pre-key, whose Enter would submit it, but the prime, whose paste clears it (#4159)', async () => {
      const s = start();
      const line = '❯\u00a0[?1;2c';
      pane = at([...FRESH.slice(0, FRESH.indexOf(FRESH_ROW)), line, ...FRESH.slice(FRESH.indexOf(FRESH_ROW) + 1)], { visible: true, x: line.length, y: 36, line });
      const { kicks, rows } = await launchedAfterTimeout(s);
      assert.deepEqual(typed.filter((t) => t.key || t.text === 'the prime'), [{ text: 'the prime' }]);
      assert.notEqual(rows[0].outcome, 'skipped');
      assert.deepEqual(kicks.map((k) => k.ok), [true], 'and the kickoff after it');
    });

    describe('with the guarded dialogs a profile declares for its blind keys (#2177): two guards, one launch', () => {
      // Each guard reads its own declaration. A launch that this module watched
      // makes its pre-key and prime sends in the same place the other guard
      // checks them, so both must still refuse there, and neither must stop a
      // send the other allows.
      const BOTH = Object.freeze({
        ...WITH_PREKEY,
        launch: { ...WITH_PREKEY.launch, guardedDialogs: [{ id: 'update', match: 'Update available', humanAction: 'Skip it with Escape.' }] }
      });
      const UPDATE_PROMPT = Object.freeze(['  Update available · 1 → 2', '  1. Update now', '  enter continue · esc skip']);
      const sent = () => typed.filter((t) => t.key || t.text === 'the prime');

      it('a guarded dialog on screen, which this module does not know: the pre-key and the prime are still withheld, by the other guard', async () => {
        const s = start();
        pane = UPDATE_PROMPT;
        assert.equal(startupDialog.classify(UPDATE_PROMPT, DIALOGS, WAKE, null).state, 'unknown', 'precondition: nothing here for this module to refuse');
        const { rows } = await launchedAfterTimeout(s, BOTH);
        assert.deepEqual(sent(), [], 'no pre-key and no prime');
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, /is showing its update prompt, which TangleClaw does not answer/);
        assert.match(rows[0].skipReason, /Skip it with Escape\./);
      });

      it('the folder trust dialog on screen: withheld by this module, named, and recorded', async () => {
        const s = start();
        pane = TRUST_DIALOG;
        const { rows } = await launchedAfterTimeout(s, BOTH);
        assert.deepEqual(sent(), []);
        assert.match(rows[0].skipReason, /^trust_required: nothing was typed when the prime was due/);
        assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      });

      it('a selector neither declaration names: withheld as not at the prompt', async () => {
        const s = start();
        pane = MENU_2;
        const { rows } = await launchedAfterTimeout(s, BOTH);
        assert.deepEqual(sent(), []);
        assert.match(rows[0].skipReason, /^pane_not_at_prompt: /);
      });

      it('a bare composer: both guards pass, and the pre-key and the prime are typed', async () => {
        const s = start();
        pane = AFTER_MENU;
        await launchedAfterTimeout(s, BOTH);
        assert.deepEqual(sent().map((t) => t.key || t.text), ['Enter', 'the prime']);
      });

      it('KNOWN LIMIT (#2221): on a profile declaring both kinds, a fresh composer showing its suggestion has its prime refused by the other guard as unrecognised', async () => {
        // This module reads the suggestion row as the composer (cursor shown,
        // boxed, empty). The #2177 guard knows only the bare pattern, so a pane
        // it never observed ready is "unrecognised" to it. No shipped profile
        // declares both; this pins the limit so a change to either side shows.
        const s = start();
        pane = FRESH;
        assert.equal(startupDialog.check(s.tmuxSession, BOTH).clear, true, 'precondition: clear to this module');
        const { rows } = await launchedAfterTimeout(s, BOTH);
        assert.ok(!typed.some((t) => t.text === 'the prime'), 'the prime was not pasted');
        // The pre-key IS sent: the #2177 guard withholds a key only from a declared
        // prompt or an unreadable pane, never from a screen it does not recognise.
        assert.deepEqual(typed.filter((t) => t.key).map((t) => t.key), ['Enter'], 'the pre-key is still sent');
        assert.match(rows[0].skipReason, /was never observed ready and shows neither its composer nor a guarded dialog/);
        for (const file of ['claude.json', 'codex.json']) {
          const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', file), 'utf8'));
          const both = !!(shipped.capabilities && shipped.capabilities.startupDialogs && shipped.capabilities.startupDialogs.length)
            && !!(shipped.launch && shipped.launch.guardedDialogs && shipped.launch.guardedDialogs.length);
          assert.equal(both, false, `${file} must not declare both kinds while this limit stands`);
        }
      });

      it('a profile whose guarded dialog cannot be read gets no pre-key and no prime, even over a bare composer', async () => {
        const s = start();
        pane = AFTER_MENU;
        const broken = { ...BOTH, launch: { ...BOTH.launch, guardedDialogs: [{ id: 'update' }] } };
        const { rows } = await launchedAfterTimeout(s, broken);
        assert.deepEqual(sent(), []);
        assert.match(rows[0].skipReason, /declares a guarded dialog TangleClaw could not read/);
      });
    });

    for (const [name, lines] of Object.entries(NOT_A_PROMPT)) {
      it(`launch, no blocker stored, ${name}: no pre-key, no prime and no kickoff is typed`, async () => {
        const s = start();
        pane = lines;
        const { kicks, rows } = await launchedAfterTimeout(s);
        assert.deepEqual(typed, [], 'nothing reached the pane');
        assert.equal(kicks.length, 1, 'the kickoff was reached');
        assert.equal(kicks[0].ok, false, 'and its send was refused');
        const code = (lines === BYPASS_1 || lines === BYPASS_2) ? 'trust_required' : startupDialog.NOT_AT_PROMPT;
        assert.equal(kicks[0].startupDialog.code, code);
        assert.equal(rows.length, 1, 'the prime that was owed is on the ledger');
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, new RegExp(`^${code}: nothing was typed when the prime was due`));
        assert.equal(store.sessions.get(s.id).launchBlocker, null, 'no dialog was recognised, so none is recorded');
      });

      it(`a stored blocker, ${name}: every sender is refused and the blocker is NOT cleared`, () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        pane = lines;
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required', 'a status read leaves it');
        const sent = sessions.injectCommand(project.name, 'ls');
        assert.equal(sent.ok, false);
        assert.equal(sent.startupDialog.code, 'trust_required');
        assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'trust_required', 'the pane writer refuses too');
        assert.equal(sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, { sessionId: s.id }).code, 'trust_required', 'and so does a launch send');
        assert.deepEqual(typed, []);
        assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required', 'still recorded after all four looks');
      });
    }

    describe('a startup-dialog declaration that cannot be read fails closed (#2224)', () => {
      // A mistyped entry was written to name a dialog nothing can recognise
      // now. Reading the list as shorter, or as empty, would launch unwatched
      // into that dialog. Only a literal [] says "this program shows none".
      const SOUND = CLAUDE.capabilities.startupDialogs[0];
      const withDialogs = (value, extra = {}) => ({ ...WITH_PREKEY, ...extra, capabilities: { ...WITH_PREKEY.capabilities, startupDialogs: value } });
      const CASES = {
        'every entry unreadable': withDialogs([{ code: 'trust_required', label: 'l', meaning: 'm', markers: [] }]),
        'one sound entry and one unreadable': withDialogs([SOUND, { code: 'Bad Code', label: 'l', meaning: 'm', markers: ['x'] }]),
        'a value that is not a list': withDialogs('trust'),
        'null where a list belongs': withDialogs(null),
        'an object where a list belongs': withDialogs({ code: 'trust_required' })
      };

      afterEach(() => { startupDialog.reset(); });

      for (const [name, profile] of Object.entries(CASES)) {
        it(`${name}: no pre-key, no prime and no kickoff, over a pane at its bare prompt, and the ledger names the profile and the entry`, async () => {
          const s = start();
          pane = AFTER_MENU;
          assert.ok(startupDialog.unreadable(profile).length >= 1);
          const rows = [];
          const kicked = [];
          const realRecord = store.sessionRuleDeliveries.record;
          store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
          launchKickoff.kickoff = (args) => { kicked.push(args); return Promise.resolve('sent'); };
          try {
            // The REAL watch: it must answer before reading the pane at all.
            const done = new Promise((resolve) => { launchFinished = resolve; });
            sessions._deferEngineInit(
              s.tmuxSession, project.name, 'claude', profile, 'the prime', null, false,
              { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
              { sessionId: s.id, projectId: project.id, hasSequence: true }
            );
            await done;
            await new Promise((resolve) => setTimeout(resolve, 5));
            await turns();
          } finally {
            store.sessionRuleDeliveries.record = realRecord;
          }
          assert.deepEqual(typed, [], 'nothing was typed');
          assert.deepEqual(kicked, [], 'and the kickoff was not asked to');
          assert.equal(rows.length, 1);
          assert.equal(rows[0].outcome, 'skipped');
          assert.match(rows[0].skipReason, /^startup_dialogs_unreadable: engine profile "claude" declares startup dialogs TangleClaw could not read/);
          assert.match(rows[0].skipReason, name === 'every entry unreadable' ? /entry 1: / : (name.startsWith('one sound') ? /entry 2: / : /its declaration: /));
          assert.match(rows[0].skipReason, /set "startupDialogs": \[\] to declare none/);
        });

        it(`${name}: a launch send asked on its own is refused too, and a later injection is judged by what could be read`, () => {
          const s = start();
          pane = AFTER_MENU;
          const launch = sessions._startupDialogAtSend(s.tmuxSession, profile, 'claude', project.name, { sessionId: s.id });
          assert.equal(launch.code, startupDialog.DECLARATION_UNREADABLE);
          assert.equal(launch.label, null);
          const seen = startupDialog.check(s.tmuxSession, profile);
          assert.ok(seen.unreadable);
          const later = startupDialog.withholdFor(seen, null);
          if (name !== 'every entry unreadable') {
            // A sound entry of its own, or (for a value that is not a list) its
            // program's dialogs, which the installed profiles supply here.
            assert.equal(seen.unresolved, null);
            assert.equal(seen.declared, true);
            assert.equal(later, null, 'the pane was read against a known dialog: a later injection into a bare composer is an ordinary send');
          } else {
            // Nothing of the declaration could be read, so there is nothing to
            // read the pane against: every sender is refused, not only the launch.
            assert.equal(seen.unresolvedCause, 'declaration');
            assert.equal(later.code, startupDialog.DECLARATION_UNREADABLE);
            assert.match(startupDialog.refusalText(later), /Correct the declaration in the engine profile, or set "startupDialogs": \[\] to declare none/);
          }
        });
      }

      it('the sound entry of a mixed list still catches its dialog for every sender', () => {
        const s = start();
        pane = TRUST_DIALOG;
        const seen = startupDialog.check(s.tmuxSession, CASES['one sound entry and one unreadable']);
        assert.equal(seen.dialog.code, 'trust_required');
        assert.equal(startupDialog.withholdFor(seen, null).code, 'trust_required');
      });

      it('only a literal [] opts a profile out: it is not watched, and it types', async () => {
        const s = start();
        pane = AFTER_MENU;
        const optedOut = withDialogs([]);
        assert.deepEqual(startupDialog.unreadable(optedOut), []);
        let watched = 0;
        startupDialog.watch = async () => { watched += 1; return { outcome: 'clear', dialog: null, waitedMs: 0 }; };
        launchKickoff.kickoff = () => Promise.resolve('sent');
        const done = new Promise((resolve) => { launchFinished = resolve; });
        sessions._deferEngineInit(s.tmuxSession, project.name, 'claude', optedOut, 'the prime', null, false, null, null, { sessionId: s.id, projectId: project.id, hasSequence: true });
        await done;
        await new Promise((resolve) => setTimeout(resolve, 5));
        await turns();
        assert.equal(watched, 0);
        assert.ok(typed.some((t) => t.text === 'the prime'));
      });

      it('a profile with no list of its own inherits the refusal from the profile that declares for its command, and a profile for another command does not', async () => {
        const source = { ...CASES['one sound entry and one unreadable'], id: 'claude', command: 'claude' };
        const variant = { id: 'claude-sonnet-reviewer', command: 'claude', capabilities: { supportsPrimePrompt: true } };
        const other = { id: 'aider', command: 'aider', capabilities: {} };
        startupDialog.reset();
        startupDialog._internal.engineProfiles = () => [other, variant, source];
        assert.equal(startupDialog.unreadable(variant).length, 1);
        assert.equal(startupDialog.unreadable(variant)[0].profile, 'claude', 'it names the profile that holds the bad entry');
        assert.equal((await startupDialog.watch({ tmuxName: 't', engineProfile: variant })).outcome, 'unreadable');
        assert.deepEqual(startupDialog.unreadable(other), []);
        assert.deepEqual(startupDialog.unreadable({ id: 'x', command: 'claude-next', capabilities: {} }), [], 'an unknown command has nothing declared for it');
        assert.equal((await startupDialog.watch({ tmuxName: 't', engineProfile: other })).outcome, 'undeclared');
        // A profile that says [] for itself is not touched by its program's bad entry.
        assert.deepEqual(startupDialog.unreadable({ ...variant, capabilities: { startupDialogs: [] } }), []);
      });

      it('a launch on a profile with no list of its own, whose program\'s declaration is unreadable, types nothing', async () => {
        const source = { ...CASES['one sound entry and one unreadable'], id: 'claude', command: 'claude' };
        const variant = { ...WITH_PREKEY, id: 'claude-sonnet-reviewer', command: 'claude', capabilities: { ...WITH_PREKEY.capabilities } };
        delete variant.capabilities.startupDialogs;
        startupDialog.reset();
        startupDialog._internal.engineProfiles = () => [variant, source];
        const s = start();
        pane = AFTER_MENU;
        const rows = [];
        const kicked = [];
        const realRecord = store.sessionRuleDeliveries.record;
        store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
        launchKickoff.kickoff = (args) => { kicked.push(args); return Promise.resolve('sent'); };
        try {
          const done = new Promise((resolve) => { launchFinished = resolve; });
          sessions._deferEngineInit(
            s.tmuxSession, project.name, 'claude-sonnet-reviewer', variant, 'the prime', null, false,
            { sessionId: s.id, projectId: project.id, engineId: 'claude-sonnet-reviewer', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
            { sessionId: s.id, projectId: project.id, hasSequence: true }
          );
          await done;
          await new Promise((resolve) => setTimeout(resolve, 5));
          await turns();
        } finally {
          store.sessionRuleDeliveries.record = realRecord;
        }
        assert.deepEqual(typed, []);
        assert.deepEqual(kicked, []);
        assert.match(rows[0].skipReason, /^startup_dialogs_unreadable: engine profile "claude" declares startup dialogs TangleClaw could not read \(entry 2: /);
      });

      describe('when the installed profiles cannot be consulted, a profile that inherits has lost its declaration (A160 R8)', () => {
        // The first failures this module answers were on an operator's second
        // profile for Claude Code, which has no list of its own. If the lookup
        // that finds its program's dialogs fails and that reads as "nothing
        // declared", a store fault switches the protection off.
        const VARIANT = Object.freeze({ ...WITH_PREKEY, id: 'claude-sonnet-reviewer', command: 'claude', capabilities: { supportsPrimePrompt: true } });
        const FAULTS = {
          'the profile list throws': () => { throw new Error('profile-list-read-failed'); },
          'the profile list comes back empty': () => [],
          'the profile list comes back as nothing': () => null
        };

        /**
         * Launch through the real `_deferEngineInit` and the real watch, and wait
         * for every send to have been made or withheld.
         * @param {object} s - The session row
         * @param {object} profile - The engine profile
         * @returns {Promise<{rows: object[], kicked: object[]}>}
         */
        const launchReal = async (s, profile) => {
          const rows = [];
          const kicked = [];
          const realRecord = store.sessionRuleDeliveries.record;
          store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
          launchKickoff.kickoff = (args) => { kicked.push(args); return Promise.resolve('sent'); };
          try {
            const done = new Promise((resolve) => { launchFinished = resolve; });
            sessions._deferEngineInit(
              s.tmuxSession, project.name, profile.id, profile, 'the prime', null, false,
              { sessionId: s.id, projectId: project.id, engineId: profile.id, kind: 'startup', ruleIds: [1], digest: 'd' }, null,
              { sessionId: s.id, projectId: project.id, hasSequence: true }
            );
            await done;
            await new Promise((resolve) => setTimeout(resolve, 5));
            await turns();
          } finally {
            store.sessionRuleDeliveries.record = realRecord;
          }
          return { rows, kicked };
        };

        for (const [name, list] of Object.entries(FAULTS)) {
          it(`${name}, cold cache: not "undeclared"; the watch answers unreadable without reading the pane`, async () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = list;
            let paneReads = 0;
            startupDialog._internal.capturePane = async () => { paneReads += 1; return served(AFTER_MENU); };
            assert.deepEqual(startupDialog.declared(VARIANT), []);
            const problems = startupDialog.unreadable(VARIANT);
            assert.equal(problems.length, 1);
            assert.equal(problems[0].profile, 'claude-sonnet-reviewer');
            assert.match(problems[0].errors[0], /declared for its command "claude" could not be looked up/);
            const res = await startupDialog.watch({ tmuxName: 't', engineProfile: VARIANT });
            assert.equal(res.outcome, 'unreadable');
            assert.equal(paneReads, 0);
          });

          it(`${name}, cold cache: a launch types no pre-key, no prime and no kickoff, over a pane at its bare prompt`, async () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = list;
            const s = start();
            pane = AFTER_MENU;
            const { rows, kicked } = await launchReal(s, VARIANT);
            assert.deepEqual(typed, [], 'nothing was typed');
            assert.deepEqual(kicked, [], 'and the kickoff was not asked to');
            assert.equal(rows.length, 1);
            assert.equal(rows[0].outcome, 'skipped');
            assert.match(rows[0].skipReason, /^startup_dialogs_unreadable: startup dialogs that apply to engine profile "claude-sonnet-reviewer" could not be looked up: it takes them from the profile that declares for its command "claude"/);
            assert.match(rows[0].skipReason, /failure to read TangleClaw's installed engine profiles, not an error in that profile/);
            assert.doesNotMatch(rows[0].skipReason, /clears by itself/);
            assert.doesNotMatch(rows[0].skipReason, /Fix the declaration|declares startup dialogs TangleClaw could not read|the dialog it was written for/, 'it must not send anyone to edit a profile');
          });

          it(`${name}: a launch send asked on its own, and the kickoff's send, are refused too`, () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = list;
            const s = start();
            pane = AFTER_MENU;
            assert.equal(sessions._startupDialogAtSend(s.tmuxSession, VARIANT, 'claude', project.name, { sessionId: s.id }).code, startupDialog.DECLARATION_UNREADABLE);
            const seen = startupDialog.check(s.tmuxSession, VARIANT);
            assert.equal(startupDialog.withholdFor(seen, null, { launchSend: true }).code, startupDialog.DECLARATION_UNREADABLE);
          });
        }

        it('the fault is not remembered: once the list reads again the profile is watched and typed into as usual, and a later fault is not hidden by the good read', async () => {
          startupDialog.reset();
          let mode = 'throw';
          startupDialog._internal.engineProfiles = () => {
            if (mode === 'throw') throw new Error('profile-list-read-failed');
            return [VARIANT, { ...CLAUDE, id: 'claude', command: 'claude' }];
          };
          assert.equal(startupDialog.unreadable(VARIANT).length, 1);
          mode = 'ok';
          assert.deepEqual(startupDialog.unreadable(VARIANT), [], 'recovered at the next ask');
          assert.deepEqual(startupDialog.declared(VARIANT).map((d) => d.code), ['trust_required', 'bypass_permissions_confirm']);
          // A good read is kept, as before: the declarations of installed profiles do not change under a running server.
          mode = 'throw';
          assert.deepEqual(startupDialog.unreadable(VARIANT), []);
          assert.deepEqual(startupDialog.declared(VARIANT).map((d) => d.code), ['trust_required', 'bypass_permissions_confirm']);
        });

        describe('one snapshot per operation: a fault that comes or goes mid-operation cannot be mixed into "nothing declared, nothing wrong"', () => {
          const GOOD = () => [VARIANT, { ...CLAUDE, id: 'claude', command: 'claude' }];
          /**
           * A profile list that throws on the listed call numbers and reads well on the rest.
           * @param {number[]} failOn - 1-based call numbers that throw
           * @returns {{list: Function, calls: () => number}}
           */
          const flaky = (failOn) => {
            let n = 0;
            return {
              list: () => { n += 1; if (failOn.includes(n)) throw new Error('profile-list-read-failed'); return GOOD(); },
              calls: () => n
            };
          };

          it('resolve asks the list at most once, and never answers "no dialogs and no problems" for a profile that inherits', () => {
            for (const failOn of [[], [1], [2], [1, 2], [1, 3], [2, 3], [1, 2, 3]]) {
              startupDialog.reset();
              const f = flaky(failOn);
              startupDialog._internal.engineProfiles = f.list;
              for (let i = 0; i < 4; i++) {
                const before = f.calls();
                const got = startupDialog.resolve(VARIANT);
                assert.ok(f.calls() - before <= 1, `one lookup per snapshot (failOn ${failOn})`);
                assert.ok(got.dialogs.length > 0 || got.problems.length > 0, `failOn ${JSON.stringify(failOn)}, ask ${i + 1}: neither part may be empty together`);
                assert.equal(got.dialogs.length > 0 && got.problems.length > 0, false, 'and they are never mixed either way');
              }
            }
          });

          it('check, throw then recover: the look that met the fault refuses a launch send; the next look is ordinary', () => {
            startupDialog.reset();
            const f = flaky([1]);
            startupDialog._internal.engineProfiles = f.list;
            const s = start();
            pane = AFTER_MENU;
            const first = startupDialog.check(s.tmuxSession, VARIANT);
            assert.equal(f.calls(), 1, 'one lookup for the whole look');
            assert.equal(first.declared, false);
            assert.ok(first.unreadable, 'the fault is carried, not lost between two asks');
            assert.equal(startupDialog.withholdFor(first, null, { launchSend: true }).code, startupDialog.DECLARATION_UNREADABLE);
            const second = startupDialog.check(s.tmuxSession, VARIANT);
            assert.equal(second.unreadable, null);
            assert.equal(second.clear, true);
            assert.equal(startupDialog.withholdFor(second, null, { launchSend: true }), null);
          });

          it('a launch send, throw then recover: the send that met the fault is refused', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = flaky([1]).list;
            const s = start();
            pane = AFTER_MENU;
            assert.equal(sessions._startupDialogAtSend(s.tmuxSession, VARIANT, 'claude', project.name, { sessionId: s.id }).code, startupDialog.DECLARATION_UNREADABLE);
            assert.equal(sessions._startupDialogAtSend(s.tmuxSession, VARIANT, 'claude', project.name, { sessionId: s.id }), null, 'the next one, with the list read, is not');
          });

          it('the kickoff\'s send, throw then recover: refused, nothing typed', async () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = flaky([1]).list;
            const s = start();
            pane = AFTER_MENU;
            const realGet = store.engines.get;
            store.engines.get = (id) => (id === 'claude' ? { ...VARIANT, id: 'claude' } : realGet.call(store.engines, id));
            try {
              const sent = await launchKickoff._internal.inject(project.name, 'Run `tc start next`', { sessionId: s.id, launchSend: true });
              assert.equal(sent.ok, false);
              assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
              assert.deepEqual(typed, []);
            } finally {
              store.engines.get = realGet;
            }
          });

          it('watch, throw then recover: one snapshot, so it answers unreadable and does not go on to read the pane', async () => {
            startupDialog.reset();
            const f = flaky([1]);
            startupDialog._internal.engineProfiles = f.list;
            let paneReads = 0;
            startupDialog._internal.capturePane = async () => { paneReads += 1; return served(AFTER_MENU); };
            const res = await startupDialog.watch({ tmuxName: 't', engineProfile: VARIANT });
            assert.equal(res.outcome, 'unreadable');
            assert.equal(f.calls(), 1);
            assert.equal(paneReads, 0);
          });

          it('a launch, throw then recover: the decision and the watch share one snapshot, and no pre-key, prime or kickoff is typed', async () => {
            startupDialog.reset();
            const f = flaky([1]);
            startupDialog._internal.engineProfiles = f.list;
            const s = start();
            pane = AFTER_MENU;
            const { rows, kicked } = await launchReal(s, VARIANT);
            assert.equal(f.calls(), 1, 'the launch asked the list once: the watch used the launch\'s own snapshot');
            assert.deepEqual(typed, []);
            assert.deepEqual(kicked, []);
            assert.match(rows[0].skipReason, /^startup_dialogs_unreadable: /);
          });

          it('a launch, recover then throw: the good read stands for the whole launch, which is watched and then types', async () => {
            startupDialog.reset();
            const f = flaky([2, 3, 4, 5, 6, 7, 8]);
            startupDialog._internal.engineProfiles = f.list;
            let clock = 0;
            let watchReads = 0;
            startupDialog._internal.now = () => clock;
            startupDialog._internal.sleep = async (ms) => { clock += ms; };
            startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
            startupDialog._internal.paneDigest = (lines) => lines.join('\n');
            startupDialog._internal.capturePane = async () => { watchReads += 1; return served(AFTER_MENU); };
            const s = start();
            pane = AFTER_MENU;
            const { rows } = await launchReal(s, VARIANT);
            assert.ok(watchReads >= 2, 'the boot was watched, on the declaration read at the start');
            assert.ok(typed.some((t) => t.text === 'the prime'), 'and, the prompt having been seen, the launch typed');
            assert.ok(!rows.some((r) => r.outcome === 'skipped'));
            assert.deepEqual(startupDialog.resolve(VARIANT).dialogs.map((d) => d.code), ['trust_required', 'bypass_permissions_confirm'], 'the declaration is still in force after the later faults');
          });

          it('the dialog itself, recover then throw: still seen and still refused for every sender', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = flaky([2, 3, 4]).list;
            startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
            const s = start();
            pane = TRUST_DIALOG;
            for (let i = 0; i < 3; i++) {
              const seen = startupDialog.check(s.tmuxSession, VARIANT);
              assert.equal(seen.dialog.code, 'trust_required');
              assert.equal(startupDialog.withholdFor(seen, null).code, 'trust_required');
            }
          });
        });

        describe('every later sender is refused too, while the lookup stays unresolved (A160 R10)', () => {
          // With the lookup failed there is no dialog to read the pane against,
          // so no send by anyone can be shown safe. This is a different state
          // from a list with one bad entry, whose sound entries still read.
          const broken = () => { throw new Error('profile-list-read-failed'); };
          let paneReads;
          let realEngineGet;

          beforeEach(() => {
            paneReads = 0;
            tmux.capturePane = () => { paneReads += 1; return served(pane); };
            realEngineGet = store.engines.get;
            // The session's engine resolves to the inheriting profile.
            store.engines.get = (id) => (id === 'claude' ? { ...VARIANT, id: 'claude' } : realEngineGet.call(store.engines, id));
          });

          afterEach(() => { store.engines.get = realEngineGet; });

          it('the structured mark: a lookup fault sets `unresolved`; a malformed entry does not', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = broken;
            const fault = startupDialog.resolve(VARIANT);
            assert.equal(typeof fault.lookupFault, 'string');
            assert.equal(startupDialog.check('t', VARIANT).unresolved !== null, true);
            const mixed = CASES['one sound entry and one unreadable'];
            assert.equal(startupDialog.resolve(mixed).lookupFault, null);
            pane = AFTER_MENU;
            const seen = startupDialog.check('t', mixed);
            assert.ok(seen.unreadable, 'still reported');
            assert.equal(seen.unresolved, null, 'but it is not the lookup-fault state');
            assert.equal(startupDialog.resolve({ ...VARIANT, capabilities: { startupDialogs: [] } }).lookupFault, null);
          });

          const SENDERS = {
            'a command sent over the API': (s) => sessions.injectCommandAsync(project.name, 'ls'),
            'the switchboard wake': (s) => require('../lib/medusa-wake')._internal.injectCommand(project.name, 'you have mail', { sessionId: s.id, controlExempt: 'medusa-wake' }),
            'the unready nudge': (s) => require('../lib/launch-unready')._internal.inject(project.name, 'run tc start next', {}),
            'the wrap hand-back': (s) => require('../lib/wrap-handback')._internal.inject(project.name, 'wrap finished', {}),
            'the launch kickoff': (s) => launchKickoff._internal.inject(project.name, 'read your launch context', { sessionId: s.id, launchSend: true })
          };

          for (const [name, send] of Object.entries(SENDERS)) {
            it(`persistent fault, ${name}: refused as startup_dialogs_unreadable, nothing typed, the pane not read`, async () => {
              startupDialog.reset();
              startupDialog._internal.engineProfiles = broken;
              const s = start();
              pane = AFTER_MENU;
              const sent = await send(s);
              assert.equal(sent.ok, false);
              assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
              assert.equal(sent.startupDialog.label, null);
              assert.match(sent.error, /^startup_dialogs_unreadable: nothing was typed into the session\. The startup dialogs that apply to engine profile "claude" could not be looked up/);
              assert.match(sent.error, /Sends go through again as soon as TangleClaw can read its engine profiles\. If this keeps happening, an engine profile file cannot be read and needs repair: the server log names the error/);
              assert.doesNotMatch(sent.error, /launch's own text|Fix the declaration|Correct the declaration|clears by itself|nothing .* needs fixing/, 'wording true for any sender, and no promise that it mends itself');
              assert.deepEqual(typed, []);
              assert.equal(paneReads, 0, 'there is nothing to read the pane against');
              assert.equal(store.sessions.get(s.id).launchBlocker, null, 'and no dialog is recorded on a fault');
            });
          }

          it('persistent fault, the pane writer itself: refused for a send that names the engine, with the trust dialog up or not', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = broken;
            const s = start();
            for (const frame of [AFTER_MENU, TRUST_DIALOG, FRESH]) {
              pane = frame;
              const refused = tmux._startupDialogOn(s.tmuxSession, 'claude');
              assert.equal(refused.code, startupDialog.DECLARATION_UNREADABLE);
              assert.equal(startupDialog.refusalText(refused).startsWith('startup_dialogs_unreadable: nothing was typed into the session.'), true);
            }
            assert.equal(paneReads, 0);
          });

          it('persistent fault: a status read neither records nor clears anything, and a stored blocker does not let a send through', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = broken;
            const s = start();
            pane = AFTER_MENU;
            assert.equal(sessions.getSessionStatus(project.name).launchBlocker, null);
            store.sessions.setLaunchBlocker(s.id, BLOCKER);
            assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required', 'a bare composer cannot clear it while nothing can be read against it');
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
            assert.deepEqual(typed, []);
          });

          it('transient fault: the send that met it is refused; the next one, with the list read, is typed', () => {
            startupDialog.reset();
            let n = 0;
            startupDialog._internal.engineProfiles = () => {
              n += 1;
              if (n === 1) throw new Error('profile-list-read-failed');
              return [VARIANT, { ...CLAUDE, id: 'claude', command: 'claude' }];
            };
            startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
            const s = start();
            pane = AFTER_MENU;
            const first = sessions.injectCommand(project.name, 'ls');
            assert.equal(first.ok, false);
            assert.equal(first.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
            assert.deepEqual(typed, []);
            const second = sessions.injectCommand(project.name, 'ls');
            assert.equal(second.ok, true, 'an independent later lookup succeeded');
            assert.deepEqual(typed, [{ text: 'ls' }]);
            assert.ok(paneReads >= 1, 'and that send read the pane as usual');
            assert.equal(store.sessions.get(s.id).launchBlocker, null);
          });

          it('transient fault, then the dialog: once the list reads, the trust dialog is seen and refused under its own name', () => {
            startupDialog.reset();
            let n = 0;
            startupDialog._internal.engineProfiles = () => {
              n += 1;
              if (n === 1) throw new Error('profile-list-read-failed');
              return [VARIANT, { ...CLAUDE, id: 'claude', command: 'claude' }];
            };
            startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
            start();
            pane = TRUST_DIALOG;
            assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
            assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, 'trust_required');
            assert.deepEqual(typed, []);
          });

          it('control, own []: a later send is typed during the fault, because that profile does not depend on the lookup', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = broken;
            const optedOut = { ...VARIANT, id: 'claude', capabilities: { supportsPrimePrompt: true, startupDialogs: [] } };
            store.engines.get = (id) => (id === 'claude' ? optedOut : realEngineGet.call(store.engines, id));
            const s = start();
            pane = AFTER_MENU;
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null);
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
            assert.deepEqual(typed, [{ text: 'ls' }]);
          });

          it('control, a malformed entry beside a sound one: later sends still read the pane, are typed over a composer and refused at the dialog', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = broken;
            startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
            const mixed = { ...CASES['one sound entry and one unreadable'], id: 'claude', command: 'claude' };
            store.engines.get = (id) => (id === 'claude' ? mixed : realEngineGet.call(store.engines, id));
            start();
            pane = AFTER_MENU;
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, true, 'a later send over a bare composer is typed');
            assert.ok(paneReads >= 1, 'because the pane WAS read, against the entry that could be');
            typed.length = 0;
            pane = TRUST_DIALOG;
            const atDialog = sessions.injectCommand(project.name, 'ls');
            assert.equal(atDialog.ok, false);
            assert.equal(atDialog.startupDialog.code, 'trust_required');
            assert.deepEqual(typed, []);
          });

          it('a send that names no engine is outside this: it has no profile to resolve, and is refused only while a blocker is stored', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = broken;
            const s = start();
            pane = AFTER_MENU;
            assert.equal(tmux._startupDialogOn(s.tmuxSession, null), null);
          });
        });

        it('control: a profile that says [] for itself does not depend on the list, and types', async () => {
          startupDialog.reset();
          startupDialog._internal.engineProfiles = () => { throw new Error('profile-list-read-failed'); };
          const optedOut = { ...VARIANT, capabilities: { supportsPrimePrompt: true, startupDialogs: [] } };
          assert.deepEqual(startupDialog.unreadable(optedOut), []);
          const s = start();
          pane = AFTER_MENU;
          const { rows } = await launchReal(s, optedOut);
          assert.ok(typed.some((t) => t.text === 'the prime'), 'the prime was pasted');
          assert.ok(!rows.some((r) => r.outcome === 'skipped'));
        });

        it('control: a profile with a sound list of its own does not depend on the list either', () => {
          startupDialog.reset();
          startupDialog._internal.engineProfiles = () => { throw new Error('profile-list-read-failed'); };
          assert.deepEqual(startupDialog.unreadable(CLAUDE), []);
          assert.deepEqual(startupDialog.declared(CLAUDE).map((d) => d.code), ['trust_required', 'bypass_permissions_confirm']);
        });

        it('control: with the list readable, a command nothing declares for is still simply undeclared', async () => {
          startupDialog.reset();
          startupDialog._internal.engineProfiles = () => [CLAUDE, { id: 'aider', command: 'aider', capabilities: {} }];
          const aider = { id: 'aider', command: 'aider', capabilities: {} };
          assert.deepEqual(startupDialog.unreadable(aider), []);
          assert.equal((await startupDialog.watch({ tmuxName: 't', engineProfile: aider })).outcome, 'undeclared');
        });
      });

      describe('nothing of the declaration readable, or the profile itself not fetchable: every sender is refused (A160 R11)', () => {
        const ALL_BAD = Object.freeze({ ...CASES['every entry unreadable'], id: 'claude', command: 'claude' });
        const MIXED = Object.freeze({ ...CASES['one sound entry and one unreadable'], id: 'claude', command: 'claude' });
        const NOT_A_LIST = Object.freeze({ ...CASES['a value that is not a list'], id: 'claude', command: 'claude' });
        const OPTED_OUT = Object.freeze({ ...WITH_PREKEY, id: 'claude', command: 'claude', capabilities: { ...WITH_PREKEY.capabilities, startupDialogs: [] } });
        let paneReads;
        let realEngineGet;
        /** What `store.engines.get` answers for each profile id in a test; anything else falls through to the real store. */
        let profiles;

        beforeEach(() => {
          paneReads = 0;
          profiles = {};
          tmux.capturePane = () => { paneReads += 1; return served(pane); };
          startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
          realEngineGet = store.engines.get;
          store.engines.get = (id) => {
            if (!(id in profiles)) return realEngineGet.call(store.engines, id);
            if (profiles[id] instanceof Error) throw profiles[id];
            return profiles[id];
          };
        });

        afterEach(() => { store.engines.get = realEngineGet; });

        const SENDERS = {
          'a command sent over the API': (s) => sessions.injectCommandAsync(project.name, 'ls'),
          'the switchboard wake': (s) => require('../lib/medusa-wake')._internal.injectCommand(project.name, 'you have mail', { sessionId: s.id, controlExempt: 'medusa-wake' }),
          'the unready nudge': () => require('../lib/launch-unready')._internal.inject(project.name, 'run tc start next', {}),
          'the wrap hand-back': () => require('../lib/wrap-handback')._internal.inject(project.name, 'wrap finished', {}),
          'the launch kickoff': (s) => launchKickoff._internal.inject(project.name, 'read your launch context', { sessionId: s.id, launchSend: true })
        };

        /**
         * Assert a sender's answer is the every-sender refusal and that nothing reached, or was read from, the pane.
         * @param {object} sent - The sender's result
         * @param {RegExp} why - What the refusal must say
         * @returns {void}
         */
        const refusedUnread = (sent, why) => {
          assert.equal(sent.ok, false);
          assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
          assert.equal(sent.startupDialog.label, null);
          assert.match(sent.error, why);
          assert.deepEqual(typed, []);
          assert.equal(paneReads, 0, 'the pane is not read: there is nothing to read it against');
        };

        describe('an own declaration with no sound entry', () => {
          for (const [name, send] of Object.entries(SENDERS)) {
            it(`${name}: refused, nothing typed, the pane not read, no blocker recorded`, async () => {
              profiles.claude = ALL_BAD;
              const s = start();
              pane = TRUST_DIALOG;
              refusedUnread(await send(s), /^startup_dialogs_unreadable: nothing was typed into the session\. The engine profile "claude" declares startup dialogs TangleClaw could not read \(entry 1: /);
              assert.equal(store.sessions.get(s.id).launchBlocker, null);
            });
          }

          it('the pane writer refuses it, with the trust dialog up or a bare composer', () => {
            profiles.claude = ALL_BAD;
            const s = start();
            for (const frame of [TRUST_DIALOG, AFTER_MENU]) {
              pane = frame;
              const refused = tmux._startupDialogOn(s.tmuxSession, 'claude');
              assert.equal(refused.code, startupDialog.DECLARATION_UNREADABLE);
              assert.match(refused.meaning, /Correct the declaration in the engine profile, or set "startupDialogs": \[\] to declare none; sends go through again once the corrected profile is read/);
            }
            assert.equal(paneReads, 0);
          });

          it('a launch on it types nothing, as before', async () => {
            const s = start();
            pane = AFTER_MENU;
            const rows = [];
            const realRecord = store.sessionRuleDeliveries.record;
            store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
            launchKickoff.kickoff = () => Promise.resolve('sent');
            try {
              const done = new Promise((resolve) => { launchFinished = resolve; });
              sessions._deferEngineInit(s.tmuxSession, project.name, 'claude', ALL_BAD, 'the prime', null, false,
                { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
                { sessionId: s.id, projectId: project.id, hasSequence: true });
              await done;
              await new Promise((resolve) => setTimeout(resolve, 5));
              await turns();
            } finally {
              store.sessionRuleDeliveries.record = realRecord;
            }
            assert.deepEqual(typed, []);
            assert.match(rows[0].skipReason, /^startup_dialogs_unreadable: /);
          });

          it('it persists send after send, and lifts at the first send after the profile is corrected', () => {
            profiles.claude = ALL_BAD;
            const s = start();
            pane = AFTER_MENU;
            for (let i = 0; i < 3; i++) assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
            assert.deepEqual(typed, []);
            assert.equal(paneReads, 0);
            profiles.claude = { ...CLAUDE, id: 'claude', command: 'claude' };
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, true, 'the corrected profile is read at the next send');
            assert.deepEqual(typed, [{ text: 'ls' }]);
            assert.ok(paneReads >= 1);
            assert.equal(store.sessions.get(s.id).launchBlocker, null);
          });

          it('once corrected, the dialog it was written for is seen', () => {
            profiles.claude = ALL_BAD;
            start();
            pane = TRUST_DIALOG;
            assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
            profiles.claude = { ...CLAUDE, id: 'claude', command: 'claude' };
            assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, 'trust_required');
            assert.deepEqual(typed, []);
          });

          it('a value that is not a list, while the lookup of its program\'s dialogs has failed, is the same state', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = () => { throw new Error('profile-list-read-failed'); };
            profiles.claude = NOT_A_LIST;
            const s = start();
            pane = TRUST_DIALOG;
            const seen = startupDialog.check(s.tmuxSession, NOT_A_LIST);
            assert.equal(seen.unresolvedCause, 'declaration');
            refusedUnread(sessions.injectCommand(project.name, 'ls'), /^startup_dialogs_unreadable: /);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, startupDialog.DECLARATION_UNREADABLE);
          });

          it('control, a value that is not a list with its program\'s dialogs known: the pane IS read, the dialog refused by name, a composer typed into', () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = () => [{ ...CLAUDE, id: 'claude-canonical', command: 'claude' }];
            profiles.claude = NOT_A_LIST;
            start();
            pane = TRUST_DIALOG;
            assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, 'trust_required');
            pane = AFTER_MENU;
            typed.length = 0;
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
            assert.ok(paneReads >= 2);
          });

          it('control, one sound entry beside a bad one: later sends still read and judge the pane', () => {
            profiles.claude = MIXED;
            start();
            pane = AFTER_MENU;
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
            assert.ok(paneReads >= 1);
            typed.length = 0;
            pane = TRUST_DIALOG;
            assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, 'trust_required');
            assert.deepEqual(typed, []);
          });

          it('control, a literal []: an ordinary send, the pane not consulted for a dialog', () => {
            profiles.claude = OPTED_OUT;
            const s = start();
            pane = TRUST_DIALOG;
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null);
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
            assert.deepEqual(typed, [{ text: 'ls' }]);
          });
        });

        describe('the session\'s engine profile cannot be fetched', () => {
          const FAULTS = {
            'the read throws': () => new Error('Unexpected token } in JSON at position 41'),
            'there is no such profile': () => null
          };

          for (const [fault, make] of Object.entries(FAULTS)) {
            for (const [name, send] of Object.entries(SENDERS)) {
              it(`${fault}, ${name}: refused, nothing typed, the pane not read`, async () => {
                profiles.claude = make();
                const s = start();
                pane = TRUST_DIALOG;
                refusedUnread(await send(s), /^startup_dialogs_unreadable: nothing was typed into the session\. The engine profile "claude" is not available: /);
                assert.equal(store.sessions.get(s.id).launchBlocker, null);
              });
            }

            it(`${fault}: the pane writer refuses a send that names the engine, and says what would lift it`, () => {
              profiles.claude = make();
              const s = start();
              pane = AFTER_MENU;
              const refused = tmux._startupDialogOn(s.tmuxSession, 'claude');
              assert.equal(refused.code, startupDialog.DECLARATION_UNREADABLE);
              // One cause and one remedy for every way the fetch fails to yield a
              // profile: the store cannot tell a missing file from one holding
              // `null`, so the refusal names the possibilities and asserts none.
              assert.match(refused.meaning, /^Nothing was sent\. That engine profile may be missing, unreadable or malformed, or its file may not carry the profile's own `id`: install or restore a valid profile, or repair the file\. Sends go through again at the first send after it can be read as that profile\./);
              assert.doesNotMatch(startupDialog.refusalText(refused), /clears by itself|nothing .* needs fixing/);
              assert.equal(paneReads, 0);
            });

            it(`${fault}: it lifts at the first send after the profile reads again`, () => {
              profiles.claude = make();
              start();
              pane = AFTER_MENU;
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, false, 'and it persists while the fault does');
              profiles.claude = { ...CLAUDE, id: 'claude', command: 'claude' };
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
              assert.deepEqual(typed, [{ text: 'ls' }]);
            });

            it(`${fault}, with a blocker stored: still refused; the blocker is named as recorded and uncleared, not as on screen, and is not touched`, () => {
              profiles.claude = make();
              const s = start();
              store.sessions.setLaunchBlocker(s.id, BLOCKER);
              const before = JSON.stringify(store.sessions.get(s.id).launchBlocker);
              pane = AFTER_MENU;
              const sent = sessions.injectCommand(project.name, 'ls');
              assert.equal(sent.ok, false);
              assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
              assert.match(sent.error, /A launch blocker is also recorded for this session and has not been cleared \(trust_required, the engine's folder trust dialog\); TangleClaw cannot tell from here whether that dialog is still on screen/);
              assert.doesNotMatch(sent.error, /it is on screen/);
              assert.equal(paneReads, 0, 'the send did not read the pane');
              assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required', 'a status read does not clear it');
              assert.equal(JSON.stringify(store.sessions.get(s.id).launchBlocker), before, 'the record is unchanged');
              assert.deepEqual(typed, []);
            });
          }

          describe('a profile file that parses, but not to a profile', () => {
            // `store.engines.get` is a bare JSON.parse. A file overwritten with a
            // number, a string or a list comes back truthy and declares nothing,
            // which used to read as a healthy profile with no dialogs.
            const NOT_PROFILES = { 'a number': 7, 'a string': 'claude', 'a list': [], 'an empty list of profiles': [{}], 'null': null };
            for (const [what, value] of Object.entries(NOT_PROFILES)) {
              it(`${what}: every sender and the pane writer refuse, nothing typed, the pane not read`, async () => {
                profiles.claude = value;
                const s = start();
                pane = TRUST_DIALOG;
                for (const send of Object.values(SENDERS)) {
                  const sent = await send(s);
                  assert.equal(sent.ok, false);
                  assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
                  assert.match(sent.error, /The engine profile "claude" is not available: /);
                  assert.match(sent.error, /may be missing, unreadable or malformed, or its file may not carry the profile's own `id`: install or restore a valid profile, or repair the file/);
                }
                assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, startupDialog.DECLARATION_UNREADABLE);
                assert.deepEqual(typed, []);
                assert.equal(paneReads, 0);
                assert.equal(store.sessions.get(s.id).launchBlocker, null);
              });
            }

            it('handed straight to the module (as a launch hands its profile), it is an unreadable declaration, never "nothing declared"', async () => {
              for (const value of [7, 'claude', [], [{}]]) {
                const got = startupDialog.resolve(value);
                assert.equal(got.dialogs.length, 0);
                assert.equal(got.problems.length, 1, JSON.stringify(value));
                assert.equal((await startupDialog.watch({ tmuxName: 't', engineProfile: value })).outcome, 'unreadable');
                assert.equal(startupDialog.check('t', value).unresolvedCause, 'declaration');
              }
              assert.deepEqual(startupDialog.resolve(null), { dialogs: [], problems: [], wake: null, lookupFault: null }, 'no profile at all is the unnamed case, unchanged');
            });

            it('the refusal does not claim to know which it is', () => {
              for (const value of [null, 7, new Error('EACCES')]) {
                profiles.claude = value;
                const refused = startupDialog.withholdFor(startupDialog.checkEngine('t', 'claude'), null);
                assert.doesNotMatch(startupDialog.refusalText(refused), /no such engine profile is installed|is not installed|does not exist/);
              }
            });

            it('it lifts at the first send after the file holds a profile again', () => {
              profiles.claude = 7;
              start();
              pane = AFTER_MENU;
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
              profiles.claude = { ...CLAUDE, id: 'claude', command: 'claude' };
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
              assert.deepEqual(typed, [{ text: 'ls' }]);
            });
          });

          describe('a well-formed object is this profile only if it says so (A160 R14)', () => {
            // `{}` parses, is a plain object, declares nothing and has no command:
            // on shape alone it read as a healthy profile with no dialogs. Every
            // profile TangleClaw saves or validates carries its id, so the fetched
            // object must carry exactly the id that was asked for.
            const GOOD = { ...CLAUDE, id: 'claude', command: 'claude' };
            const UNIDENTIFIED = {
              'an empty object': {},
              'a profile with no id': (() => { const { id: _dropped, ...rest } = GOOD; return rest; })(),
              'another profile\'s id': { ...GOOD, id: 'codex' },
              'an id differing only in case': { ...GOOD, id: 'Claude' },
              'an id with stray whitespace': { ...GOOD, id: 'claude ' },
              'a number for an id': { ...GOOD, id: 7 },
              'a null id': { ...GOOD, id: null },
              'a list for an id': { ...GOOD, id: ['claude'] }
            };

            for (const [what, value] of Object.entries(UNIDENTIFIED)) {
              it(`${what}: every sender and the pane writer refuse, nothing typed, the pane not read, no blocker touched`, async () => {
                profiles.claude = value;
                const s = start();
                pane = TRUST_DIALOG;
                for (const send of Object.values(SENDERS)) {
                  const sent = await send(s);
                  assert.equal(sent.ok, false);
                  assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
                  assert.match(sent.error, /The engine profile "claude" is not available: what the store returned (does not carry an `id`|identifies itself as ")/);
                }
                const refused = tmux._startupDialogOn(s.tmuxSession, 'claude');
                assert.equal(refused.code, startupDialog.DECLARATION_UNREADABLE);
                assert.equal(startupDialog.checkEngine(s.tmuxSession, 'claude').unresolvedCause, 'profile');
                assert.deepEqual(typed, []);
                assert.equal(paneReads, 0);
                assert.equal(store.sessions.get(s.id).launchBlocker, null);
              });
            }

            it('with a blocker stored it is left byte-identical and named as recorded', () => {
              profiles.claude = {};
              const s = start();
              store.sessions.setLaunchBlocker(s.id, BLOCKER);
              const before = JSON.stringify(store.sessions.get(s.id).launchBlocker);
              pane = AFTER_MENU;
              const sent = sessions.injectCommand(project.name, 'ls');
              assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
              assert.match(sent.error, /A launch blocker is also recorded for this session and has not been cleared \(trust_required/);
              assert.equal(JSON.stringify(store.sessions.get(s.id).launchBlocker), before);
              assert.deepEqual(typed, []);
            });

            it('the refusal says the file may not carry the profile\'s own id, among the other possibilities, and asserts none', () => {
              profiles.claude = {};
              const refused = startupDialog.withholdFor(startupDialog.checkEngine('t', 'claude'), null);
              assert.match(refused.meaning, /may be missing, unreadable or malformed, or its file may not carry the profile's own `id`/);
            });

            it('recovery: the first send after the file is repaired to carry its id is typed, through the session and through the pane writer', () => {
              profiles.claude = {};
              const s = start();
              pane = AFTER_MENU;
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, startupDialog.DECLARATION_UNREADABLE);
              profiles.claude = GOOD;
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null, 'the pane writer reads the repaired profile at once');
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
              assert.deepEqual(typed, [{ text: 'ls' }]);
              assert.ok(paneReads >= 1);
            });

            it('once repaired, the dialog on the pane is seen and refused by name', () => {
              profiles.claude = { ...GOOD, id: 'codex' };
              start();
              pane = TRUST_DIALOG;
              assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
              profiles.claude = GOOD;
              assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, 'trust_required');
              assert.deepEqual(typed, []);
            });

            it('control, the bundled profile with its matching id: read as usual', () => {
              profiles.claude = GOOD;
              start();
              pane = AFTER_MENU;
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
              assert.ok(paneReads >= 1);
            });

            it('control, every bundled profile carries an id equal to its file name', () => {
              const dir = path.join(__dirname, '..', 'data', 'engines');
              const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
              assert.ok(files.length >= 5);
              for (const file of files) {
                const profile = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
                assert.equal(profile.id, file.replace(/\.json$/, ''), file);
              }
            });

            it('control, an operator\'s own profile with a matching id: fetched under its own id and typed into', () => {
              const custom = { ...GOOD, id: 'claude-sonnet-reviewer', capabilities: { ...GOOD.capabilities } };
              profiles['claude-sonnet-reviewer'] = custom;
              const s = store.sessions.start({ projectId: project.id, engineId: 'claude-sonnet-reviewer', tmuxSession: `a160-custom-${counter}` });
              pane = AFTER_MENU;
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude-sonnet-reviewer'), null);
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
              assert.deepEqual(typed, [{ text: 'ls' }]);
              // The same file with no id is the compatibility cost: refused.
              typed.length = 0;
              const { id: _dropped, ...identityless } = custom;
              profiles['claude-sonnet-reviewer'] = identityless;
              const sent = sessions.injectCommand(project.name, 'ls');
              assert.equal(sent.ok, false);
              assert.match(sent.error, /engine profile "claude-sonnet-reviewer" is not available: what the store returned does not carry an `id`/);
              assert.deepEqual(typed, []);
            });

            it('the OpenClaw mapping: the base profile must identify itself as `openclaw`, not as the connection', () => {
              const OPENCLAW = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'openclaw.json'), 'utf8'));
              const s = store.sessions.start({ projectId: project.id, engineId: 'openclaw:conn-7', tmuxSession: `a160-oc14-${counter}` });
              pane = AFTER_MENU;
              profiles.openclaw = OPENCLAW;
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'openclaw:conn-7'), null, 'id "openclaw" matches the base id asked for');
              assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
              typed.length = 0;
              profiles.openclaw = { ...OPENCLAW, id: 'openclaw:conn-7' };
              const sent = sessions.injectCommand(project.name, 'ls');
              assert.equal(sent.ok, false);
              assert.match(sent.error, /engine profile "openclaw" \(for engine "openclaw:conn-7"\) is not available: what the store returned identifies itself as "openclaw:conn-7"/);
              assert.deepEqual(typed, []);
            });

            it('control, no store open: an object with no id is looked at as it always was, not refused', () => {
              profiles.claude = {};
              startupDialog._internal.storeOpen = () => false;
              const seen = startupDialog.checkEngine('t', 'claude');
              assert.equal(seen.unresolved, null);
              assert.equal(startupDialog.withholdFor(seen, null), null);
            });

            it('the limit, stated: a matching id with broken fields is taken as the profile; what it declares is judged as any profile\'s is', () => {
              // Not caught by identity: an object that names itself correctly and
              // has lost its declaration and its command reads as declaring nothing.
              profiles.claude = { id: 'claude' };
              const s = start();
              pane = AFTER_MENU;
              assert.equal(startupDialog.checkEngine(s.tmuxSession, 'claude').unresolved, null);
              // A matching id with a declaration that cannot be read IS caught, by the declaration rule.
              profiles.claude = { id: 'claude', command: 'claude', capabilities: { startupDialogs: 'trust' } };
              startupDialog.reset();
              startupDialog._internal.engineProfiles = () => { throw new Error('unreadable'); };
              assert.equal(startupDialog.checkEngine(s.tmuxSession, 'claude').unresolvedCause, 'declaration');
            });
          });

          describe('a launch refuses an unidentified profile before it does anything (A160 R15)', () => {
            // A launch fetches the profile itself and then acts on its word: it
            // looks for the engine, creates the pane and schedules raw pre-keys.
            // The same identity test must stand in front of all of that.
            const enginesModule = require('../lib/engines');
            const real = { detectEngine: enginesModule.detectEngine, createSession: tmux.createSession };
            let detected;
            let created;

            beforeEach(() => {
              detected = [];
              created = [];
              // Had the launch gone on, it would have found the engine and made a pane.
              enginesModule.detectEngine = (profile) => { detected.push(profile && profile.id); return { available: true, path: '/bin/true' }; };
              tmux.createSession = (name) => { created.push(name); throw new Error('a pane must not be created in this test'); };
              tmux.hasSession = () => false;
            });

            afterEach(() => {
              enginesModule.detectEngine = real.detectEngine;
              tmux.createSession = real.createSession;
            });

            // Everything a launch would act on is there: only the identity is wrong.
            const LAUNCHABLE = {
              name: 'Launchable', command: 'claude', interactionModel: 'session',
              configFormat: { filename: null, syntax: null, generator: null },
              detection: { strategy: 'which', target: 'sh' },
              launch: { shellCommand: 'sh', args: [], env: {}, preKeys: ['Enter', 'Enter'], preKeyDelay: 1, guardedDialogs: [{ id: 'update', match: 'Update available', humanAction: 'Skip it.' }] },
              capabilities: { supportsPrimePrompt: true }
            };
            const UNIDENTIFIED = {
              'no id at all': { ...LAUNCHABLE },
              'another profile\'s id': { ...LAUNCHABLE, id: 'codex' },
              'an id differing only in case': { ...LAUNCHABLE, id: 'Claude' },
              'a number for an id': { ...LAUNCHABLE, id: 7 },
              'an empty object': {},
              'a list': [LAUNCHABLE],
              'a string': 'claude'
            };

            for (const [what, value] of Object.entries(UNIDENTIFIED)) {
              it(`${what}: refused with a code and a remedy; the engine is not looked for, no pane, no session row, no key`, () => {
                profiles.claude = value;
                const before = store.sessions.getActive(project.id);
                const result = sessions.launchSession(project.name);
                assert.equal(result.session, null);
                assert.equal(result.code, 'ENGINE_PROFILE_INVALID');
                assert.match(result.error, /^Engine "claude" was not launched: its profile "claude" is not usable \(what the store returned /);
                assert.match(result.error, /must be a JSON object whose "id" is exactly "claude"\. Install or restore a valid profile, or repair the file, then launch again\. Nothing was started\.$/);
                assert.deepEqual(detected, [], 'the engine was not looked for');
                assert.deepEqual(created, [], 'no pane was created');
                assert.deepEqual(typed, [], 'no pre-key or text was sent');
                assert.equal(store.sessions.getActive(project.id), before, 'no session row was started');
              });
            }

            it('a profile the store does not have at all keeps the answer it always had', () => {
              profiles.claude = null;
              const result = sessions.launchSession(project.name);
              assert.equal(result.session, null);
              assert.match(result.error, /^Engine "claude" not found$/);
              assert.equal(result.code, undefined);
              assert.deepEqual(detected, []);
              assert.deepEqual(created, []);
            });

            it('control, a profile carrying its own id: the launch goes on past the identity test, to the engine and the pane', () => {
              profiles.claude = { ...LAUNCHABLE, id: 'claude' };
              let result;
              try { result = sessions.launchSession(project.name); } catch (err) { result = { thrown: err.message }; }
              assert.deepEqual(detected, ['claude'], 'the engine was looked for');
              assert.equal(created.length, 1, 'and the launch reached the point of creating its pane');
              assert.notEqual(result && result.code, 'ENGINE_PROFILE_INVALID');
            });

            it('control, an operator\'s custom profile under its own matching id', () => {
              const custom = store.projects.create({ name: `r15-custom-${counter}`, path: path.join(base, `r15-custom-${counter}`), engine: 'claude-sonnet-reviewer' });
              profiles['claude-sonnet-reviewer'] = { ...LAUNCHABLE, id: 'claude-sonnet-reviewer' };
              let result;
              try { result = sessions.launchSession(custom.name); } catch (err) { result = { thrown: err.message }; }
              assert.deepEqual(detected, ['claude-sonnet-reviewer']);
              assert.notEqual(result && result.code, 'ENGINE_PROFILE_INVALID');
              // The same file without its id is refused before anything.
              detected.length = 0;
              created.length = 0;
              profiles['claude-sonnet-reviewer'] = { ...LAUNCHABLE };
              const refused = sessions.launchSession(custom.name);
              assert.equal(refused.code, 'ENGINE_PROFILE_INVALID');
              assert.match(refused.error, /its profile "claude-sonnet-reviewer" is not usable \(what the store returned does not carry an `id`\)/);
              assert.deepEqual(detected, []);
              assert.deepEqual(created, []);
            });

            it('the OpenClaw mapping: the base profile must say `openclaw`; a connection-qualified id inside the file is refused', () => {
              const oc = store.projects.create({ name: `r15-oc-${counter}`, path: path.join(base, `r15-oc-${counter}`), engine: 'openclaw:conn-7' });
              profiles.openclaw = { ...LAUNCHABLE, id: 'openclaw:conn-7', command: 'ssh' };
              const refused = sessions.launchSession(oc.name);
              assert.equal(refused.code, 'ENGINE_PROFILE_INVALID');
              assert.match(refused.error, /^Engine "openclaw:conn-7" was not launched: its profile "openclaw" is not usable \(what the store returned identifies itself as "openclaw:conn-7"\)/);
              assert.deepEqual(detected, []);
              profiles.openclaw = { ...LAUNCHABLE, id: 'openclaw', command: 'ssh' };
              let result;
              try { result = sessions.launchSession(oc.name); } catch (err) { result = { thrown: err.message }; }
              assert.notEqual(result && result.code, 'ENGINE_PROFILE_INVALID', 'the base id passes the identity test');
            });
          });

          it('control, no engine named: no profile to fetch; refused only while a blocker is stored', () => {
            profiles.claude = new Error('unreadable');
            const s = start();
            pane = AFTER_MENU;
            assert.equal(tmux._startupDialogOn(s.tmuxSession, null), null);
            assert.equal(startupDialog.checkEngine(s.tmuxSession, null).unresolved, null);
            store.sessions.setLaunchBlocker(s.id, BLOCKER);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, null).code, 'trust_required');
          });

          it('control, no store open: a process with no sessions has nothing to consult, and is not refused', () => {
            profiles.ghost = null;
            startupDialog._internal.storeOpen = () => false;
            const seen = startupDialog.checkEngine('t', 'ghost');
            assert.equal(seen.unresolved, null);
            assert.equal(startupDialog.withholdFor(seen, null), null);
            startupDialog._internal.storeOpen = () => true;
            assert.equal(startupDialog.checkEngine('t', 'ghost').unresolvedCause, 'profile');
          });

          it('the cause is a field, not wording: profile, declaration and lookup are told apart by `unresolvedCause`', () => {
            for (const unavailable of [null, new Error('EACCES'), 7, 'claude', []]) {
              profiles.claude = unavailable;
              assert.equal(startupDialog.checkEngine('t', 'claude').unresolvedCause, 'profile', JSON.stringify(unavailable));
            }
            profiles.claude = { ...CLAUDE, id: 'claude', command: 'claude' };
            const realCheck = startupDialog.check;
            startupDialog.check = () => { throw new Error('boom'); };
            try {
              assert.equal(startupDialog.look('t', { engineId: 'claude' }).unresolvedCause, 'look_failed');
            } finally {
              startupDialog.check = realCheck;
            }
            assert.equal(startupDialog.check('t', ALL_BAD).unresolvedCause, 'declaration');
            startupDialog.reset();
            startupDialog._internal.engineProfiles = () => { throw new Error('x'); };
            assert.equal(startupDialog.check('t', { id: 'v', command: 'claude', capabilities: {} }).unresolvedCause, 'lookup');
            assert.equal(startupDialog.check('t', MIXED).unresolvedCause, null);
            assert.equal(startupDialog.check('t', OPTED_OUT).unresolvedCause, null);
          });
        });

        describe('a connection-qualified engine id resolves to its base profile first', () => {
          const OPENCLAW = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'openclaw.json'), 'utf8'));
          const startOpenclaw = () => store.sessions.start({ projectId: project.id, engineId: 'openclaw:conn-7', tmuxSession: `a160-oc-${counter}` });

          it('the mapping is the one a launch makes', () => {
            assert.equal(startupDialog.profileIdOf('openclaw:conn-7'), 'openclaw');
            assert.equal(startupDialog.profileIdOf('claude'), 'claude');
            assert.equal(startupDialog.profileIdOf('claude-sonnet-reviewer'), 'claude-sonnet-reviewer');
            assert.equal(startupDialog.profileIdOf(null), null);
            assert.equal(startupDialog.profileIdOf(''), null);
          });

          it('a healthy OpenClaw session over SSH: its base profile is fetched (never "openclaw:conn-7"), and the send is typed', () => {
            const asked = [];
            const inner = store.engines.get;
            store.engines.get = (id) => { asked.push(id); return inner(id); };
            profiles.openclaw = OPENCLAW;
            const s = startOpenclaw();
            pane = AFTER_MENU;
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'openclaw:conn-7'), null);
            assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
            assert.deepEqual(typed, [{ text: 'ls' }]);
            assert.ok(asked.includes('openclaw'));
            assert.ok(!asked.includes('openclaw:conn-7'), 'a connection-qualified id is not looked up as a profile');
          });

          for (const [fault, value] of Object.entries({ 'is missing': null, 'cannot be read': new Error('EACCES: permission denied') })) {
            it(`the base profile ${fault}: that OpenClaw session's sends are refused, naming the base profile and the engine`, () => {
              profiles.openclaw = value;
              const s = startOpenclaw();
              pane = AFTER_MENU;
              const sent = sessions.injectCommand(project.name, 'ls');
              assert.equal(sent.ok, false);
              assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
              assert.match(sent.error, /engine profile "openclaw" \(for engine "openclaw:conn-7"\) is not available/);
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'openclaw:conn-7').code, startupDialog.DECLARATION_UNREADABLE);
              assert.deepEqual(typed, []);
            });
          }

          it('control, a Web UI session: refused earlier as it always was, for its own reason, with no profile fetched', () => {
            const asked = [];
            const inner = store.engines.get;
            store.engines.get = (id) => { asked.push(id); return inner(id); };
            profiles.openclaw = null;
            store.sessions.start({ projectId: project.id, engineId: 'openclaw:conn-7', tmuxSession: null, sessionMode: 'webui' });
            const sent = sessions.injectCommand(project.name, 'ls');
            assert.equal(sent.ok, false);
            assert.match(sent.error, /not supported for Web UI sessions/);
            assert.equal(sent.startupDialog, undefined);
            assert.deepEqual(asked, []);
          });
        });
      });

      describe('a look that throws is not a look that found nothing: every sender is refused (A160 R12)', () => {
        // The pane writer and the session's reconcile used to catch a throwing
        // look and carry on with "nothing seen", so with no blocker stored the
        // text was typed on no reading at all.
        const realCheck = startupDialog.check;
        let paneReads;
        let lookThrows;

        beforeEach(() => {
          paneReads = 0;
          lookThrows = () => true;
          tmux.capturePane = () => { paneReads += 1; return served(pane); };
          startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
          startupDialog.check = (...args) => {
            if (lookThrows()) throw new TypeError('Cannot read properties of null (reading \'id\')');
            return realCheck(...args);
          };
        });

        afterEach(() => { startupDialog.check = realCheck; });

        const SENDERS = {
          'a command sent over the API': (s) => sessions.injectCommandAsync(project.name, 'ls'),
          'the switchboard wake': (s) => require('../lib/medusa-wake')._internal.injectCommand(project.name, 'you have mail', { sessionId: s.id, controlExempt: 'medusa-wake' }),
          'the unready nudge': () => require('../lib/launch-unready')._internal.inject(project.name, 'run tc start next', {}),
          'the wrap hand-back': () => require('../lib/wrap-handback')._internal.inject(project.name, 'wrap finished', {}),
          'the launch kickoff': (s) => launchKickoff._internal.inject(project.name, 'read your launch context', { sessionId: s.id, launchSend: true })
        };

        for (const [name, send] of Object.entries(SENDERS)) {
          it(`${name}: refused as a failed look, nothing typed, the pane not read, no blocker recorded`, async () => {
            const s = start();
            pane = TRUST_DIALOG;
            const sent = await send(s);
            assert.equal(sent.ok, false);
            assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
            assert.match(sent.error, /^startup_dialogs_unreadable: nothing was typed into the session\. The check TangleClaw makes before typing into this session could not be completed \(Cannot read properties of null/);
            assert.match(sent.error, /Send it again: the check is made afresh each time\. If this keeps happening, the server log names the error/);
            assert.deepEqual(typed, []);
            assert.equal(paneReads, 0);
            assert.equal(store.sessions.get(s.id).launchBlocker, null);
          });
        }

        it('the pane writer, a launch send with the profile in hand, and a launch send with no session row: all refused', () => {
          const s = start();
          pane = AFTER_MENU;
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, startupDialog.DECLARATION_UNREADABLE);
          assert.equal(sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, { sessionId: s.id }).code, startupDialog.DECLARATION_UNREADABLE);
          assert.equal(sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, null).code, startupDialog.DECLARATION_UNREADABLE);
          assert.equal(startupDialog.look(s.tmuxSession, { engineId: 'claude' }).unresolvedCause, 'look_failed');
          assert.equal(startupDialog.look(s.tmuxSession, { engineId: 'claude', engineProfile: CLAUDE }).unresolvedCause, 'look_failed');
          assert.equal(paneReads, 0);
        });

        it('a stored blocker is left exactly as it was, by sends and by a status read, and is named as recorded', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          const before = JSON.stringify(store.sessions.get(s.id).launchBlocker);
          pane = AFTER_MENU;
          const sent = sessions.injectCommand(project.name, 'ls');
          assert.equal(sent.ok, false);
          assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
          assert.match(sent.error, /A launch blocker is also recorded for this session and has not been cleared \(trust_required, the engine's folder trust dialog\); TangleClaw cannot tell from here whether that dialog is still on screen/);
          assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
          assert.equal(JSON.stringify(store.sessions.get(s.id).launchBlocker), before);
          assert.deepEqual(typed, []);
        });

        it('nothing is remembered: the send after a look that throws once is made afresh and typed', () => {
          let n = 0;
          lookThrows = () => { n += 1; return n === 1; };
          start();
          pane = AFTER_MENU;
          assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
          assert.deepEqual(typed, []);
          assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
          assert.deepEqual(typed, [{ text: 'ls' }]);
          assert.ok(paneReads >= 1, 'that second look read the pane');
        });

        it('once the look works again, the dialog on the pane is seen and refused by name', () => {
          let n = 0;
          lookThrows = () => { n += 1; return n === 1; };
          start();
          pane = TRUST_DIALOG;
          assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
          assert.equal(sessions.injectCommand(project.name, 'ls').startupDialog.code, 'trust_required');
          assert.deepEqual(typed, []);
        });

        it('a throw from deeper in the look than `check` itself is the same failed look', () => {
          startupDialog.check = realCheck;
          startupDialog._internal.wakeProfiles = () => { throw new Error('wake table unavailable'); };
          const s = start();
          pane = AFTER_MENU;
          const refused = tmux._startupDialogOn(s.tmuxSession, 'claude');
          assert.equal(refused.code, startupDialog.DECLARATION_UNREADABLE);
          assert.match(refused.why, /could not be completed \(wake table unavailable\)/);
          assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
          assert.deepEqual(typed, []);
        });

        it('control, no engine named: nothing is looked up, so the throw is not this send\'s; refused only while a blocker is stored', () => {
          const s = start();
          pane = AFTER_MENU;
          assert.equal(tmux._startupDialogOn(s.tmuxSession, null), null);
          assert.throws(() => startupDialog.look(s.tmuxSession, { engineId: null, engineProfile: { capabilities: {} } }), /Cannot read properties of null/, 'with no engine named the throw is passed on, as before');
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, null).code, 'trust_required');
        });

        it('control, no store open: the throw is passed on to the caller, which sends as it always did', () => {
          startupDialog._internal.storeOpen = () => false;
          assert.throws(() => startupDialog.look('t', { engineId: 'claude' }), /Cannot read properties of null/);
          startupDialog._internal.storeOpen = () => true;
          assert.equal(startupDialog.look('t', { engineId: 'claude' }).unresolvedCause, 'look_failed');
        });
      });

      describe('one bad entry in the installed profiles is a failed lookup, not a crash (A160 R12)', () => {
        const VARIANT = Object.freeze({ id: 'claude-sonnet-reviewer', command: 'claude', capabilities: { supportsPrimePrompt: true } });
        for (const [name, bad] of Object.entries({ 'the JSON literal null': null, 'a string': 'claude', 'a list': [], 'a number': 7 })) {
          it(`${name} among the installed profiles: an inheriting profile is unresolved by lookup, and nothing throws`, () => {
            startupDialog.reset();
            startupDialog._internal.engineProfiles = () => [VARIANT, bad, { ...CLAUDE, id: 'claude', command: 'claude' }];
            let got;
            assert.doesNotThrow(() => { got = startupDialog.resolve(VARIANT); });
            assert.equal(got.lookupFault, 'an installed engine profile is not an object');
            assert.equal(got.dialogs.length, 0);
            assert.equal(startupDialog.check('t', VARIANT).unresolvedCause, 'lookup');
            assert.deepEqual(startupDialog.resolve(CLAUDE).dialogs.map((d) => d.code), ['trust_required', 'bypass_permissions_confirm'], 'a profile with its own list is unaffected');
          });
        }

        it('it is not cached: the lookup works again once the bad entry is gone', () => {
          startupDialog.reset();
          let list = [VARIANT, null, { ...CLAUDE, id: 'claude', command: 'claude' }];
          startupDialog._internal.engineProfiles = () => list;
          assert.equal(startupDialog.resolve(VARIANT).problems.length, 1);
          list = [VARIANT, { ...CLAUDE, id: 'claude', command: 'claude' }];
          assert.deepEqual(startupDialog.resolve(VARIANT).problems, []);
          assert.deepEqual(startupDialog.resolve(VARIANT).dialogs.map((d) => d.code), ['trust_required', 'bypass_permissions_confirm']);
        });
      });

      describe('a session on a declaration INHERITED from a profile whose every entry is unreadable (A160 R12)', () => {
        const SOURCE = Object.freeze({ ...CASES['every entry unreadable'], id: 'claude', command: 'claude' });
        const VARIANT = Object.freeze({ ...WITH_PREKEY, id: 'claude-sonnet-reviewer', command: 'claude', capabilities: { supportsPrimePrompt: true } });
        let realEngineGet;
        let paneReads;

        beforeEach(() => {
          paneReads = 0;
          tmux.capturePane = () => { paneReads += 1; return served(pane); };
          startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
          realEngineGet = store.engines.get;
          store.engines.get = (id) => (id === 'claude' ? { ...VARIANT, id: 'claude' } : realEngineGet.call(store.engines, id));
        });

        afterEach(() => { store.engines.get = realEngineGet; });

        it('every later sender is refused, naming the profile that holds the bad entry, with the pane not read', () => {
          startupDialog.reset();
          startupDialog._internal.engineProfiles = () => [VARIANT, SOURCE];
          const s = start();
          pane = TRUST_DIALOG;
          const sent = sessions.injectCommand(project.name, 'ls');
          assert.equal(sent.ok, false);
          assert.equal(sent.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
          assert.match(sent.error, /engine profile "claude" declares startup dialogs TangleClaw could not read \(entry 1: /);
          assert.match(sent.error, /for a declaration taken from another profile, after TangleClaw restarts/);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, startupDialog.DECLARATION_UNREADABLE);
          const viaWake = require('../lib/medusa-wake')._internal.injectCommand(project.name, 'you have mail', { sessionId: s.id, controlExempt: 'medusa-wake' });
          assert.equal(viaWake.ok, false);
          assert.deepEqual(typed, []);
          assert.equal(paneReads, 0);
        });

        it('correcting the source profile does not lift it until the declarations are read again, which a restart does', () => {
          startupDialog.reset();
          let source = SOURCE;
          startupDialog._internal.engineProfiles = () => [VARIANT, source];
          start();
          pane = AFTER_MENU;
          assert.equal(sessions.injectCommand(project.name, 'ls').ok, false);
          source = { ...CLAUDE, id: 'claude', command: 'claude' };
          assert.equal(sessions.injectCommand(project.name, 'ls').ok, false, 'the table built from the last good read is kept for the life of the server');
          startupDialog.reset(); // what a restart does
          assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
          assert.deepEqual(typed, [{ text: 'ls' }]);
        });
      });

      it('a command whose only declaration is unreadable still passes the refusal on', () => {
        const source = { ...CASES['every entry unreadable'], id: 'claude', command: 'claude' };
        startupDialog.reset();
        startupDialog._internal.engineProfiles = () => [source];
        assert.equal(startupDialog.unreadable({ id: 'v', command: 'claude', capabilities: {} }).length, 1);
      });

      it('the shipped profiles all read cleanly', () => {
        const dir = path.join(__dirname, '..', 'data', 'engines');
        for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
          const profile = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
          const own = profile.capabilities && profile.capabilities.startupDialogs;
          if (own !== undefined) assert.deepEqual(startupDialog.unreadable(profile), [], file);
        }
      });
    });

    it('launch, no blocker stored, REAL fresh composer: the pre-key, the prime and the kickoff are all typed', async () => {
      const s = start();
      pane = FRESH;
      const { kicks } = await launchedAfterTimeout(s);
      // Order is not the subject: this stand-in kickoff sends at once, where the real one first waits for the pane to rest.
      assert.deepEqual(typed.map((t) => t.key || t.text).sort(), ['Enter', 'Run `tc start next`', 'the prime']);
      assert.equal(kicks[0].ok, true);
    });

    it('launch, an unrecognised screen with no glyph-led row: the launch still types, as before', async () => {
      const s = start();
      pane = ['  Verifying your account…'];
      await launchedAfterTimeout(s);
      assert.ok(typed.some((t) => t.text === 'the prime'));
    });

    it('a stored blocker IS cleared by the real fresh composer and by the bare one', () => {
      for (const lines of [FRESH, AFTER_MENU, [...TRUST_DIALOG, ...FRESH]]) {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        pane = lines;
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker, null);
        assert.equal(store.sessions.get(s.id).launchBlocker, null);
        store.sessions.markCrashed(s.id, 'test cleanup');
      }
    });

    it('a later injection, no blocker stored, into a composer holding a draft is NOT refused here: the writer keeps and clears the draft', () => {
      const s = start();
      pane = DRAFT;
      assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null, 'the pane writer goes on to its prompt clear');
      const sent = sessions.injectCommand(project.name, 'ls');
      assert.equal(sent.ok, true);
      assert.deepEqual(typed, [{ text: 'ls' }]);
      assert.equal(store.sessions.get(s.id).launchBlocker, null);
    });

    for (const [name, lines] of Object.entries({ 'option 1': BYPASS_1, 'option 2': BYPASS_2 })) {
      it(`a later injection into the bypass confirmation with ${name} selected is refused by the session and by the pane writer, named and recorded as itself (#2205)`, () => {
        const s = start();
        pane = lines;
        const sent = sessions.injectCommand(project.name, 'ls');
        assert.equal(sent.ok, false);
        // Pre-#2205, this screen was mis-attributed to trust_required: it
        // shares that dialog's "No, exit" option, and nothing else declared
        // its OWN markers, so the first declared entry with any evidence won
        // by default, and — being merely a guessed "suspect", not a
        // confirmed dialog — recorded no blocker: the card badge and session
        // banner stayed silent, exactly the symptom #2205 reports. Now that
        // it is declared as itself, both its markers are fully present, it
        // is a real confirmed dialog match, and the session DOES record it.
        assert.equal(sent.startupDialog.code, 'bypass_permissions_confirm');
        assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'bypass_permissions_confirm');
        assert.deepEqual(typed, []);
        assert.equal(store.sessions.get(s.id).launchBlocker.code, 'bypass_permissions_confirm',
          'a confirmed dialog IS recorded, so the card badge and banner are not silent');
      });
    }

    it('a later injection, no blocker stored, into a draft below quoted dialog text is sent, and no blocker is recorded on the quote', () => {
      const s = start();
      pane = at([...QUOTING_SESSION.slice(0, 5), ...DRAFT], DRAFT_CURSOR);
      assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null);
      assert.equal(sessions.injectCommand(project.name, 'ls').ok, true);
      assert.deepEqual(typed, [{ text: 'ls' }]);
      assert.equal(sessions.getSessionStatus(project.name).launchBlocker, null);
    });

    it('a send that names no engine is refused only while a blocker is stored', () => {
      const s = start();
      pane = MENU_2;
      assert.equal(tmux._startupDialogOn(s.tmuxSession, null), null);
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      assert.equal(tmux._startupDialogOn(s.tmuxSession, null).code, 'trust_required');
    });
  });
});
});
