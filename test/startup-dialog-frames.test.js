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
const sessions = require('../lib/sessions');
const fixtures = require('./_startup-dialog-fixtures');
const { CLAUDE, ESC, styled, TRUST_DIALOG, at, cursorOf, served, COMPOSER, QUOTING_SESSION, DIALOGS, GLYPH, WAKE, REAL_SEAMS } = fixtures;

describe('startup dialogs — only the composer at rest is a prompt: frames (#2128, A160)', () => {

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


  describe('one frame', () => {
    it('the measured bare-composer pattern is what Claude declares, and an option row does not match it', () => {
      assert.equal(WAKE.promptRe.source, CLAUDE.capabilities.wake.promptPattern);
      for (const bare of ['❯', '❯ ', '❯ ', '  ❯ ']) assert.ok(WAKE.promptRe.test(bare), JSON.stringify(bare));
      for (const not of [' ❯ 2. Yes, I accept', ' ❯ 1. Yes', FRESH_ROW, '❯ /model', '❯  ']) assert.ok(!WAKE.promptRe.test(not), JSON.stringify(not));
    });

    it('REAL: a fresh composer showing its suggestion is clear, on its cursor, its styling and its box together', () => {
      assert.equal(medusaWake._composerEmpty(FRESH_CURSOR, WAKE), true, 'precondition: the cursor reading says empty');
      assert.equal(classify(FRESH), 'clear');
      assert.equal(boot(FRESH), 'clear');
    });

    it('the same frame is NOT clear without each of those', () => {
      const full = (cursor) => startupDialog.classify(FRESH, DIALOGS, WAKE, cursor);
      assert.equal(classify(FRESH, null), 'noncomposer', 'no cursor reading');
      assert.equal(full(null).selector, false, '(#2219) no cursor row to confirm a selector either');
      assert.equal(boot(FRESH, null), 'undecided');
      const unstyled = { ...FRESH_CURSOR, line: FRESH_ROW };
      assert.equal(classify(FRESH, unstyled), 'noncomposer', 'a cursor row with no styling: the suggestion reads as typed text');
      assert.equal(full(unstyled).selector, false, '(#2219) shown, on the suggestion\'s own column, boxed: not a selector reading');
      // (#2219) A hidden cursor is positive selector evidence on its OWN, by
      // the architect's ruling, whatever the row's content -- even this
      // genuinely-at-rest composer's suggestion, which is why `selector`
      // alone must be read as "not positively a draft", never as "confirmed
      // menu": `withholdFor` only ever uses it to refuse, never to name one.
      assert.equal(classify(FRESH, { ...FRESH_CURSOR, visible: false }), 'noncomposer', 'the cursor hidden, as on every selector captured');
      assert.equal(full({ ...FRESH_CURSOR, visible: false }).selector, true, '(#2219) hidden is positive selector evidence on its own');
      assert.equal(classify(FRESH, { ...FRESH_CURSOR, visible: null }), 'noncomposer', 'tmux did not say whether the cursor is shown');
      assert.equal(full({ ...FRESH_CURSOR, visible: null }).selector, false, '(#2219) neither hidden nor shown: not positive either way');
      const { visible: _omitted, ...noFlag } = FRESH_CURSOR;
      assert.equal(classify(FRESH, noFlag), 'noncomposer', 'a cursor reading with no visibility flag at all');
      assert.equal(full(noFlag).selector, false, '(#2219) same as an explicit null flag');
      assert.equal(boot(FRESH, noFlag), 'undecided');
      assert.equal(classify(FRESH, { ...FRESH_CURSOR, x: 0 }), 'noncomposer', 'the cursor on the glyph, as a selector parks it');
      assert.equal(full({ ...FRESH_CURSOR, x: 0 }).selector, false, '(#2219) shown AND on the glyph AND boxed: the boxed composer wins the ambiguity, not selector');
      assert.equal(classify(FRESH, { ...FRESH_CURSOR, x: 12 }), 'noncomposer', 'the cursor past text: that text was typed');
      assert.equal(full({ ...FRESH_CURSOR, x: 12 }).selector, false, '(#2219) shown and past the glyph: never selector evidence');
      assert.equal(classify(FRESH, { x: 2, y: 3, line: `❯ ${ESC}[2mTry something else${ESC}[0m` }), 'noncomposer', 'the cursor on some other row');
      const noUpper = FRESH.filter((row, i) => i !== FRESH.indexOf(BORDER));
      assert.equal(classify(noUpper, FRESH_CURSOR), 'noncomposer', 'no border directly above');
      assert.equal(startupDialog.classify(noUpper, DIALOGS, WAKE, FRESH_CURSOR).selector, false, '(#2219) shown and on the suggestion\'s own (offset) column: unboxed alone does not make it a selector');
      const noLower = FRESH.filter((row, i) => i !== FRESH.lastIndexOf(BORDER));
      assert.equal(classify(noLower, FRESH_CURSOR), 'noncomposer', 'no border directly below');
    });

    it('REAL: a bare composer is clear with no cursor reading, and the transcript row above it under the same glyph does not matter', () => {
      assert.equal(classify(AFTER_MENU, null), 'clear');
      assert.equal(classify(AFTER_MENU), 'clear');
      assert.equal(boot(AFTER_MENU, null), 'clear');
    });

    for (const [name, lines] of Object.entries(NOT_A_PROMPT)) {
      it(`${name}: never a prompt, wherever the cursor is`, () => {
        const selected = lines.find((row) => row.trimStart().startsWith(GLYPH));
        for (const cursor of [cursorOf(lines), ...cursorsOn(selected)]) {
          const state = classify(lines, cursor);
          assert.notEqual(state, 'clear', `cursor ${JSON.stringify(cursor && cursor.x)}`);
          assert.notEqual(state, 'unknown', 'and not the "nothing recognised" a launch types through');
          assert.equal(boot(lines, cursor), 'undecided');
          assert.equal(startupDialog.detect(lines, DIALOGS, WAKE, cursor), null, 'nor is it reported as the folder trust dialog');
        }
      });
    }

    it('names the bypass confirmation as its own declared dialog, with either option selected; the rest name none (#2205)', () => {
      for (const lines of [BYPASS_1, BYPASS_2]) {
        for (const cursor of [null, ...cursorsOn(lines.find((row) => row.trimStart().startsWith(GLYPH))).map((c) => c && { ...c, visible: true })]) {
          // Both its own markers ("Yes, I accept" and "No, exit") are fully
          // present, so it is a real dialog match, not a guess from sharing
          // "No, exit" with trust_required.
          assert.equal(classify(lines, cursor), 'dialog', 'whatever the cursor reading, shown included: a full match needs no composer box');
        }
        assert.equal(startupDialog.classify(lines, DIALOGS, WAKE).dialog.code, 'bypass_permissions_confirm');
      }
      for (const lines of [MENU_1, MENU_2, MODEL_MENU, MODEL_MENU_DOWN, THEME_PICKER, LOGIN_METHOD, DRAFT]) assert.equal(classify(lines), 'noncomposer');
    });

    it('REAL: on every selector captured, the cursor is on the selected row\'s glyph, which the composer reading rejects by itself', () => {
      for (const lines of [MODEL_MENU, MODEL_MENU_DOWN, THEME_PICKER, LOGIN_METHOD]) {
        const cursor = cursorOf(lines);
        assert.equal([...medusaWake._strip(cursor.line)].indexOf(GLYPH), cursor.x, 'the cursor column is the glyph\'s');
        assert.equal(medusaWake._composerEmpty(cursor, WAKE), null);
        assert.ok(!cursor.line.includes(`${ESC}[2m`), 'and nothing on the row is drawn faint');
      }
    });

    it('REAL: the folder trust dialog is still the dialog with its real cursor', () => {
      assert.equal(medusaWake._composerEmpty(TRUST_CURSOR, WAKE), null, 'the cursor sits on the glyph, not at an input column');
      assert.equal(classify(TRUST_DIALOG, TRUST_CURSOR), 'dialog');
    });

    it('a selected option painted faint, with the cursor where a composer keeps it, is still not a prompt', () => {
      // `_composerEmpty` alone passes this row. Whether any menu paints an
      // option this way is unverified, so nothing rests on its not happening.
      const faint = { visible: true, x: 2, y: 9, line: `❯ ${ESC}[2m2. Yes, I accept${ESC}[0m` };
      assert.equal(medusaWake._composerEmpty(faint, WAKE), true, 'precondition: the cursor reading alone says "empty composer"');
      const row = '❯ Yes, I accept';
      // Both of bypass_permissions_confirm's own markers are present (#2205):
      // a full dialog match, which needs no composer box either way.
      assert.equal(classify([...BYPASS_HEAD, '   No, exit', row, ...BYPASS_FOOT], faint), 'dialog', 'both its own markers are present');
      // The border-position cases below carry NO declared marker text at
      // all (#2205 made "Yes, I accept" one, so it can no longer serve
      // that purpose): a different selected-option text, cursor styled
      // the same way.
      const plainRow = '❯ 2. Something else';
      const plainFaint = { ...faint, line: `❯ ${ESC}[2m2. Something else${ESC}[0m` };
      assert.equal(classify([' Proceed?', '   1. No', plainRow, '', ' Esc to cancel'], plainFaint), 'noncomposer', 'no declared text at all');
      assert.equal(classify([' Proceed?', BORDER, plainRow, '   3. Something else', BORDER], plainFaint), 'noncomposer', 'a border above only: the option below gives it away');
      assert.equal(classify([' Proceed?', BORDER, '   1. No', plainRow, BORDER], plainFaint), 'noncomposer', 'a border below only');
    });

    it('ordering: a stale composer ABOVE a declared dialog does not clear, with the cursor reading on either row', () => {
      // bypass_permissions_confirm's own full marker set sits below the
      // stale composer either way, so this IS a real, live dialog (#2205);
      // what's under test is that the stale composer does not win instead.
      const staleBare = [...AFTER_MENU, ...BYPASS_2];
      assert.equal(classify(staleBare, null), 'dialog');
      assert.equal(classify(staleBare, cursorOf(AFTER_MENU)), 'dialog', 'the cursor still reported on the old composer');
      assert.equal(classify([...AFTER_MENU, ...MENU_2], cursorOf(AFTER_MENU)), 'noncomposer', 'the same with no declared marker on screen');
      const staleFresh = [...FRESH, ...BYPASS_2];
      assert.equal(classify(staleFresh, FRESH_CURSOR), 'dialog');
      assert.equal(classify([...FRESH, ...MENU_2], FRESH_CURSOR), 'noncomposer', 'the same with no declared marker on screen');
      assert.equal(classify([...FRESH, ...BYPASS_1], FRESH_CURSOR), 'dialog');
      assert.equal(boot(staleFresh, FRESH_CURSOR), 'dialog');
    });

    it('a resolved trust dialog does not lend its stale "No, exit" to a later, different live dialog that shares it (#2711 PRR-A)', () => {
      // TRUST_DIALOG was answered (FRESH shows the composer afterward), then
      // a genuinely NEW, different dialog (BYPASS_1) is drawn later. Before
      // this fix, trust_required's OWN "Yes, I trust this folder" (stale, in
      // TRUST_DIALOG's history) combined with "No, exit" found anywhere
      // AFTER it — including BYPASS_1's current, unrelated occurrence of that
      // same default-option text — and reported a CONFIRMED match for the
      // wrong, no-longer-live dialog.
      const resolvedThenLive = [...TRUST_DIALOG, ...FRESH, ...BYPASS_1];
      assert.equal(classify(resolvedThenLive, FRESH_CURSOR), 'dialog');
      const seen = startupDialog.classify(resolvedThenLive, DIALOGS, WAKE, FRESH_CURSOR);
      assert.equal(seen.dialog.code, 'bypass_permissions_confirm', 'the LIVE dialog, not the stale, already-answered one');
      // The same with the other option selected, and with no cursor reading
      // at all (the full-match rule needs no composer box, same as #2205's
      // single-dialog case above).
      const resolvedThenLive2 = [...TRUST_DIALOG, ...FRESH, ...BYPASS_2];
      assert.equal(startupDialog.classify(resolvedThenLive2, DIALOGS, WAKE, null).dialog.code, 'bypass_permissions_confirm');
    });

    it('a valid dialog whose own markers sit far apart still confirms, with nothing between them (#2711 PRR-A C2)', () => {
      // The documented contract (docs/configuration-reference.md) places no
      // distance limit on a dialog's markers: "ALL must be on screen". With
      // no competing candidate, a dialog's own internal span never enters
      // into it at all (see _read's ranking comment).
      const filler = Array.from({ length: 20 }, (_, i) => ` body line ${i}`);
      const spreadTrust = [' Accessing workspace:', '', ' ❯ No, exit', ...filler, '   Yes, I trust this folder', ''];
      assert.equal(classify(spreadTrust, null), 'dialog', 'both markers present, 20+ rows apart');
      assert.equal(startupDialog.classify(spreadTrust, DIALOGS, WAKE, null).dialog.code, 'trust_required');
    });

    it('a valid custom dialog shaped like the composer\'s own box still confirms (#2711 PRR-A C2, box-shaped regression)', () => {
      // A divider-content-divider shape is not unique to the composer --
      // any dialog's own body can draw one. The boundary (_lastComposerBoxRow)
      // also requires the content row to start with the engine's own prompt
      // GLYPH, which this custom dialog's plain body text does not -- so no
      // reset is drawn here, and a lone declared candidate wins regardless
      // of what its own body happens to look like.
      const CUSTOM = [{ code: 'custom_dialog', label: 'a custom dialog', markers: ['Title', 'Continue'], meaning: 'test fixture' }];
      const boxShaped = [' Title', BORDER, ' some body text', BORDER, ' Continue'];
      const seen = startupDialog.classify(boxShaped, CUSTOM, WAKE, null);
      assert.equal(seen.state, 'dialog');
      assert.equal(seen.dialog.code, 'custom_dialog');
    });

    it('with no measured wake, a live bypass dialog still outranks a stale trust dialog sharing its marker (#2711 PRR-A C2, wake-null regression)', () => {
      // prompt.last is always -1 with no wake (_promptRow cannot read a
      // composer at all), so the ranking -- not a composer-reset point --
      // is what has to prefer the live dialog here.
      const resolvedThenLive = [...TRUST_DIALOG, ...FRESH, ...BYPASS_1];
      const seen = startupDialog.classify(resolvedThenLive, DIALOGS, null, null);
      assert.equal(seen.state, 'dialog');
      assert.equal(seen.dialog.code, 'bypass_permissions_confirm', 'the live dialog, not the stale one sharing "No, exit"');
    });

    it('a genuinely partial, mid-drawing bypass frame after resolved trust history reports neutral, not the stale dialog (#2711 PRR-A, cross-screen-partial regression)', () => {
      // Only the first 7 rows of BYPASS_1 -- through "No, exit", before
      // "Yes, I accept" is drawn. bypass_permissions_confirm is genuinely
      // NOT fully present (it may still be mid-render); ranking alone only
      // picks among FULLY-present candidates, so without the reset boundary
      // trust_required would wrongly become the sole fully-present
      // candidate by combining its own stale "Yes, I trust this folder"
      // with this live "No, exit" -- markers from two different screens.
      // The boundary excludes trust's stale marker; with bypass not yet
      // complete either, neither confirms, and the ambiguous "No, exit"
      // alone must not be attributed to either dialog specifically.
      const partialBypassAfterTrust = [...TRUST_DIALOG, ...FRESH, ...BYPASS_1.slice(0, 7)];
      const seen = startupDialog.classify(partialBypassAfterTrust, DIALOGS, WAKE, FRESH_CURSOR);
      assert.equal(seen.state, 'partial');
      assert.equal(seen.partial.code, startupDialog.STARTUP_SCREEN_SUSPECT, 'not trust_required via cross-screen marker assembly');
    });

    it('ordering: an answered menu left ABOVE a fresh composer is history, and the composer clears', () => {
      assert.equal(classify([...BYPASS_2, ...FRESH], FRESH_CURSOR), 'clear');
      assert.equal(classify([...BYPASS_1, ...AFTER_MENU], null), 'clear');
      assert.equal(classify([...MENU_2, ...FRESH], FRESH_CURSOR), 'clear');
      assert.equal(classify([...TRUST_DIALOG, ...FRESH], FRESH_CURSOR), 'clear', 'the #2213 case, on the real suggestion row');
      assert.equal(classify([...TRUST_DIALOG, ...FRESH], null), 'partial', 'and without the cursor that proves it, the dialog\'s text still withholds every sender');
      assert.equal(classify([...TRUST_DIALOG, ...FRESH], { ...FRESH_CURSOR, visible: false }), 'partial', 'the same with the cursor hidden');
      assert.equal(classify([...TRUST_DIALOG, ...FRESH], { ...FRESH_CURSOR, visible: null }), 'partial', 'or with tmux not saying whether it is shown');
      assert.equal(boot([...BYPASS_2, ...FRESH], FRESH_CURSOR), 'undecided', 'boot is stricter: marker text on a fresh pane is a dialog on its way');
    });

    it('an option whose label wrapped below a bare glyph is not a prompt', () => {
      const wrapped = [...BYPASS_HEAD, '   No, exit', ' ❯ ', '   Yes, I accept', ...BYPASS_FOOT];
      // Both of bypass_permissions_confirm's markers are present, and its
      // last marker row sits BELOW the bare-looking wrapped glyph row, so
      // the bare glyph correctly loses to the confirmed dialog (#2205).
      assert.equal(classify(wrapped, null), 'dialog');
      assert.equal(boot(wrapped, null), 'dialog');
      assert.equal(classify([' Proceed?', ' ❯ ', '   1. Yes'], null), 'noncomposer');
      assert.equal(classify(['some output', '❯ ', ''], null), 'clear', 'a blank row beneath is not text');
      assert.equal(classify(['some output', '❯ '], null), 'clear', 'nor is the end of the capture');
    });

    it('the cursor is bound to the judged row by its text: on another row it proves nothing', () => {
      // The cursor reports the fresh composer, but the last glyph-led row is different text.
      const other = [...FRESH, BORDER, '❯ Try "something else"', BORDER];
      assert.equal(classify(other, FRESH_CURSOR), 'noncomposer');
      // Two identical boxed suggestion rows: the cursor's text matches the last one, which is judged.
      assert.equal(classify([...FRESH, ...FRESH], FRESH_CURSOR), 'clear');
    });

    it('a profile with no measured composer pattern never reads clear, whatever is on screen', () => {
      for (const wake of [null, { promptGlyph: GLYPH }, { promptGlyph: GLYPH, promptPad: ' ', placeholderSgr: [2] }]) {
        for (const lines of [FRESH, AFTER_MENU, COMPOSER, QUOTING_SESSION]) {
          assert.notEqual(startupDialog.classify(lines, DIALOGS, wake, cursorOf(lines)).state, 'clear');
          assert.notEqual(startupDialog.assessBoot(lines, DIALOGS, wake, cursorOf(lines)).state, 'clear');
        }
      }
    });
  });


  describe('the one look before a send', () => {
    const STORED = Object.freeze({ code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' });
    let cursorReads;

    beforeEach(() => {
      cursorReads = 0;
      startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
      startupDialog._internal.settleSync = () => {};
      startupDialog._internal.cursorInfoSync = () => { cursorReads += 1; return cursorOf(fixtures.lastServed); };
    });

    const look = (lines) => {
      startupDialog._internal.capturePaneSync = () => served(lines);
      return startupDialog.check('t', CLAUDE);
    };

    for (const [name, lines] of Object.entries(NOT_A_PROMPT)) {
      it(`${name}: not clear; a stored blocker stands, and a launch send is refused with or without one`, () => {
        const seen = look(lines);
        assert.equal(seen.clear, false);
        assert.equal(seen.dialog, null);
        const stored = startupDialog.withholdFor(seen, STORED);
        assert.equal(stored.code, 'trust_required', 'a stored blocker keeps every sender out');
        assert.equal(startupDialog.withholdFor(seen, STORED, { launchSend: true }).code, 'trust_required');
        const launch = startupDialog.withholdFor(seen, null, { launchSend: true });
        assert.ok(launch, 'a launch send is refused with no blocker stored');
        if (lines === BYPASS_1 || lines === BYPASS_2) {
          assert.equal(launch.code, 'trust_required', 'it shows declared text with no composer below: withheld as a suspect frame');
          assert.equal(startupDialog.withholdFor(seen, null).code, 'trust_required', 'for every sender');
        } else {
          assert.equal(seen.noncomposer, true);
          assert.equal(launch.code, startupDialog.NOT_AT_PROMPT);
          assert.equal(launch.label, null, 'it names no dialog');
          assert.doesNotMatch(startupDialog.refusalText(launch), /trust/i);
          assert.match(startupDialog.refusalText(launch), /^pane_not_at_prompt: nothing was typed into the session\./);
        }
      });
    }

    it('a later injection with no blocker stored keeps and clears a draft, but is refused on a positively identified selector row (#2219)', () => {
      // A located draft (DRAFT: cursor shown, after the typed text, inside
      // the composer's box) still keeps the pane writer's draft-then-clear
      // path (Rule #38) -- unchanged by #2219.
      assert.equal(startupDialog.withholdFor(look(DRAFT), null), null, 'a located draft still passes through');
      // MODEL_MENU already carries its own REAL cursor via `at()` (hidden,
      // parked on the selected row's glyph, no composer box): the default
      // stub (`cursorInfoSync = () => cursorOf(fixtures.lastServed)`) reads it as is.
      const modelSeen = look(MODEL_MENU);
      assert.equal(modelSeen.selector, true, 'positively identified as a selector');
      assert.equal(
        startupDialog.withholdFor(modelSeen, null).code, startupDialog.NOT_AT_PROMPT,
        'a later injection into the real /model selector is refused too, not only a launch send'
      );
      // MENU_2 ("a selector with no declared text at all") carries no stated
      // cursor in this file; give it the same REAL shape a live pane would
      // report for its own selected row (hidden, on the glyph).
      const menuRow = MENU_2.find((row) => row.trimStart().startsWith(GLYPH));
      startupDialog._internal.cursorInfoSync = () => ({ visible: false, x: menuRow.indexOf(GLYPH), y: 9, line: menuRow });
      const menuSeen = look(MENU_2);
      assert.equal(menuSeen.selector, true);
      assert.equal(startupDialog.withholdFor(menuSeen, null).code, startupDialog.NOT_AT_PROMPT);
    });

    it('with no cursor reading at all, a non-composer row cannot be positively called a selector, and a later injection is not refused on it (unchanged ambiguous case)', () => {
      startupDialog._internal.cursorInfoSync = () => null;
      for (const lines of [DRAFT, MENU_2, MODEL_MENU]) {
        const seen = look(lines);
        assert.equal(seen.selector, false, 'no cursor evidence to confirm it either way');
        assert.equal(startupDialog.withholdFor(seen, null), null, 'still only a launch send is refused on the broader noncomposer reading');
        assert.equal(startupDialog.withholdFor(seen, null, { launchSend: true }).code, startupDialog.NOT_AT_PROMPT);
      }
    });

    it('a shown cursor resting on the glyph\'s own column, with no composer box around the row, is positive selector evidence too', () => {
      // The second disjunct of `selector` (#2219): not every engine hides the
      // cursor on a selector, so a visible cursor that still sits exactly on
      // the glyph (never offset past it, the way a bare prompt's or a
      // draft's cursor always is) and draws no border around the row is
      // treated the same as a hidden one.
      const selected = MENU_2.find((row) => row.trimStart().startsWith(GLYPH));
      startupDialog._internal.cursorInfoSync = () => ({ visible: true, x: selected.indexOf(GLYPH), y: 9, line: selected });
      const seen = look(MENU_2);
      assert.equal(seen.selector, true);
      assert.equal(startupDialog.withholdFor(seen, null).code, startupDialog.NOT_AT_PROMPT);
    });

    it('a shown cursor past the glyph\'s own column is never selector evidence, boxed or not', () => {
      const selected = MENU_2.find((row) => row.trimStart().startsWith(GLYPH));
      startupDialog._internal.cursorInfoSync = () => ({ visible: true, x: selected.indexOf(GLYPH) + 2, y: 9, line: selected });
      const seen = look(MENU_2);
      assert.equal(seen.selector, false);
      assert.equal(startupDialog.withholdFor(seen, null), null, 'the broader noncomposer reading alone does not refuse a later injection');
    });

    // #4159: a launch's own send was refused at text nobody typed, which the idle gate lets through
    // because the send clears it away. In a session held for an unobserved model that is the only
    // send there is, so such a launch was never asked to begin.
    describe('text nobody typed at the prompt (#4159)', () => {
      const wakeTransports = require('../lib/wake-transports');
      const REPLY = '[?1;2c';
      const NUDGE = wakeTransports.withNonce(medusaWake._nudgeLineFor('/api/sessions/proj-a/medusa', 1, 'http://localhost:3102'), 'a1b2c3d4e5f6');
      const LAUNCH = { launchSend: true, clearsLine: true };

      /**
       * A Claude pane whose input line holds this text, wrapped as Claude Code wraps it.
       * @param {string} text - What the input line holds
       * @param {{above?: string[], below?: string[], cursor?: (object|null)}} [frame] - Rows above and below the text, and what the cursor read differs in
       * @returns {string[]} The rows, with the cursor stated for them
       */
      const holding = (text, { above = [...HEAD, BORDER], below = [BORDER, ...FOOTER], cursor = {} } = {}) => {
        const rows = text.match(/.{1,96}/g).map((part, i) => `${i ? '  ' : '❯\u00a0'}${part}`);
        const line = rows[rows.length - 1];
        return at([...above, ...rows, ...below], cursor && { visible: true, x: [...line].length, y: 36, line, ...cursor });
      };

      for (const [what, text] of Object.entries({ 'the terminal\'s own reply': REPLY, 'a switchboard line that lost its Enter': NUDGE })) {
        it(`${what}: lets a launch send through that clears the line first, and no other`, () => {
          const seen = look(holding(text));
          assert.deepEqual([seen.strayText, seen.noncomposer, seen.clear, seen.selector], [true, true, false, false], 'it is not an empty input line');
          assert.equal(startupDialog.withholdFor(seen, null, LAUNCH), null);
          assert.equal(startupDialog.withholdFor(seen, null, { launchSend: true }).code, startupDialog.NOT_AT_PROMPT, 'a key pressed on it would submit it');
          assert.equal(startupDialog.withholdFor(seen, null), null, 'a later send is let through as before');
          assert.equal(startupDialog.withholdFor(seen, STORED, LAUNCH).code, 'trust_required', 'and it answers no dialog');
          assert.equal(startupDialog.withholdFor(seen, null, { ...LAUNCH, storedUnknown: 'the store is locked' }).code, 'launch_blocker_unreadable');
        });

        const MENU = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'];
        const REFUSED = {
          'with something a person typed after it': holding(`${text} and rebase first`),
          'with something a person typed before it': holding(`wait ${text}`),
          'with a menu below it': holding(text, { below: [BORDER, ...MENU] }),
          'with a menu below it, its footer still there': holding(text, { below: [BORDER, ...FOOTER, ...MENU] }),
          'while a turn is running': holding(text, { below: [BORDER, '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'] }),
          'with half a declared dialog below it': holding(text, { below: [BORDER, ' ❯ No, exit'] }),
          'with the cursor hidden': holding(text, { cursor: { visible: false } }),
          'with a cursor tmux did not say is shown': holding(text, { cursor: { visible: null } }),
          'with the cursor on another row': holding(text, { cursor: { x: 0, line: '' } }),
          'with no cursor reading': holding(text, { cursor: null })
        };
        for (const [how, frame] of Object.entries(REFUSED)) {
          it(`${what}, ${how}: still stops a launch send`, () => {
            const seen = look(frame);
            assert.equal('strayText' in seen, false);
            assert.ok(startupDialog.withholdFor(seen, null, LAUNCH), 'nothing is typed');
          });
        }
      }

      it('an option drawn faint under a shown cursor, which the idle gate takes for an empty prompt, still stops a launch send', () => {
        const frame = at([...HEAD, ' Pick one', FRESH_ROW, '  Type something else', '', ' Esc to cancel'], FRESH_CURSOR);
        assert.equal(medusaWake._assessPane(frame, WAKE, FRESH_CURSOR).idle, true, 'precondition');
        const seen = look(frame);
        assert.equal('strayText' in seen, false);
        assert.equal(startupDialog.withholdFor(seen, null, LAUNCH).code, startupDialog.NOT_AT_PROMPT);
      });

      it('is read again when the first look caught half a dialog', () => {
        const frames = [holding(REPLY, { below: [BORDER, ' ❯ No, exit'] }), holding(REPLY)];
        startupDialog._internal.settleSync = () => {};
        startupDialog._internal.capturePaneSync = () => served(frames.length > 1 ? frames.shift() : frames[0]);
        const seen = startupDialog.check('t', CLAUDE);
        assert.deepEqual([seen.suspect, seen.strayText, frames.length], [null, true, 1]);
        assert.equal(startupDialog.withholdFor(seen, null, LAUNCH), null);
      });

      it('a switchboard line whose end was not seen still stops a launch send', () => {
        const seen = look(holding(NUDGE, { below: [] }));
        assert.equal('strayText' in seen, false);
        assert.equal(startupDialog.withholdFor(seen, null, LAUNCH).code, startupDialog.NOT_AT_PROMPT);
      });

      it('a menu, a draft and a menu under a transcript still stop a launch send that clears the line', () => {
        for (const [name, lines] of Object.entries(NOT_A_PROMPT)) {
          const seen = look(lines);
          assert.equal('strayText' in seen, false, name);
          assert.ok(startupDialog.withholdFor(seen, null, LAUNCH), name);
        }
        const quoted = look(at([`❯ ${REPLY}`, '', ...MODEL_MENU], cursorOf(MODEL_MENU)));
        assert.equal(startupDialog.withholdFor(quoted, null, LAUNCH).code, startupDialog.NOT_AT_PROMPT);
      });
    });

    it('declared text quoted ABOVE a located draft is a transcript: a later injection keeps its draft path, a launch send does not, and a blocker is not cleared', () => {
      const quoting = at([...QUOTING_SESSION.slice(0, 5), ...DRAFT], DRAFT_CURSOR);
      const seen = look(quoting);
      assert.equal(seen.noncomposer, true);
      assert.equal(seen.clear, false);
      assert.equal(seen.dialog, null, 'and it is not recorded as the dialog');
      assert.equal(startupDialog.withholdFor(seen, null), null);
      assert.equal(startupDialog.withholdFor(seen, null, { launchSend: true }).code, startupDialog.NOT_AT_PROMPT);
      assert.equal(startupDialog.withholdFor(seen, STORED).code, 'trust_required');
      // The draft must be positively located: each piece missing puts every sender back out.
      const lacking = {
        'no cursor reading': null,
        'the cursor hidden': { ...DRAFT_CURSOR, visible: false },
        'tmux not saying whether it is shown': { ...DRAFT_CURSOR, visible: null },
        'the cursor on the glyph, as a selector parks it': { ...DRAFT_CURSOR, x: 0 },
        'the cursor on another row': { ...DRAFT_CURSOR, line: `${GLYPH} other text` }
      };
      for (const [why, cursor] of Object.entries(lacking)) {
        startupDialog._internal.cursorInfoSync = () => cursor;
        const got = look(quoting);
        assert.equal(got.noncomposer, false, why);
        assert.equal(startupDialog.withholdFor(got, null).code, 'trust_required', why);
      }
      startupDialog._internal.cursorInfoSync = () => DRAFT_CURSOR;
      const unboxed = quoting.filter((row) => row !== BORDER);
      assert.equal(startupDialog.withholdFor(look(unboxed), null).code, 'trust_required', 'no composer box');
    });

    it('bypass option 2, no blocker stored: a later injection is refused too, with the cursor shown or not', () => {
      const selected = BYPASS_2.find((row) => row.trimStart().startsWith(GLYPH));
      for (const cursor of [null, ...cursorsOn(selected), ...cursorsOn(selected).filter(Boolean).map((c) => ({ ...c, visible: true }))]) {
        startupDialog._internal.cursorInfoSync = () => cursor;
        const seen = look(BYPASS_2);
        assert.equal(seen.clear, false);
        // Both of bypass_permissions_confirm's own markers are present
        // (#2205): a real, confirmed dialog, named as itself.
        assert.equal(startupDialog.withholdFor(seen, null).code, 'bypass_permissions_confirm');
      }
    });

    it('a screen with no glyph-led row at all keeps its old allowance, for a launch send too', () => {
      const seen = look(['  Verifying your account…']);
      assert.equal(seen.noncomposer, false);
      assert.equal(startupDialog.withholdFor(seen, null, { launchSend: true }), null);
    });

    it('REAL: the fresh composer and the bare one are clear, so a stored blocker is released', () => {
      for (const lines of [FRESH, AFTER_MENU, [...TRUST_DIALOG, ...FRESH], [...BYPASS_2, ...FRESH]]) {
        const seen = look(lines);
        assert.equal(seen.clear, true);
        assert.equal(startupDialog.withholdFor(seen, STORED, { launchSend: true }), null);
      }
    });

    it('the cursor is read only when it can change the answer', () => {
      look(AFTER_MENU);
      assert.equal(cursorReads, 0, 'a bare composer needs none');
      look(['  Verifying your account…']);
      assert.equal(cursorReads, 0, 'nor does a screen with no glyph-led row');
      look(FRESH);
      assert.equal(cursorReads, 1, 'a non-bare glyph row does');
    });

    it('a cursor that cannot be read, or reads as nothing, never clears the suggestion row', () => {
      startupDialog._internal.cursorInfoSync = () => { throw new Error('tmux did not answer'); };
      assert.equal(look(FRESH).clear, false);
      assert.equal(look(FRESH).noncomposer, true);
      assert.equal(look(AFTER_MENU).clear, true, 'the bare composer does not depend on it');
      startupDialog._internal.cursorInfoSync = () => null;
      assert.equal(look(FRESH).clear, false);
    });

    it('the pane changing between the row read and the cursor read does not clear', () => {
      // Rows read: a menu. Cursor read, a moment later: the composer that replaced it.
      startupDialog._internal.cursorInfoSync = () => FRESH_CURSOR;
      assert.equal(look(MENU_2).clear, false);
      // Rows read: the fresh composer. Cursor read: the menu that replaced it.
      startupDialog._internal.cursorInfoSync = () => cursorOf(MODEL_MENU);
      assert.equal(look(FRESH).clear, false);
    });

    it('the one-read check, the classifier and the watch\'s reader agree on every frame, with and without a cursor', async () => {
      const frames = { ...NOT_A_PROMPT, fresh: FRESH, 'after the menu': AFTER_MENU, trust: TRUST_DIALOG, 'history then fresh': [...TRUST_DIALOG, ...FRESH], 'stale then option': [...FRESH, ...BYPASS_2] };
      for (const [name, lines] of Object.entries(frames)) {
        for (const cursor of [cursorOf(lines), null]) {
          startupDialog._internal.cursorInfoSync = () => cursor;
          const viaCheck = look(lines);
          const viaClassify = startupDialog.classify(lines, DIALOGS, WAKE, cursor).state;
          assert.equal(viaCheck.clear, viaClassify === 'clear', `clear: ${name}, cursor ${cursor ? 'read' : 'missing'}`);
          assert.equal(!!viaCheck.dialog, viaClassify === 'dialog', `dialog: ${name}`);
          assert.equal(viaCheck.noncomposer, viaClassify === 'noncomposer', `noncomposer: ${name}`);
          // The watch reads the same frame through the async reader.
          let clock = 0;
          startupDialog._internal.now = () => clock;
          startupDialog._internal.sleep = async (ms) => { clock += ms; };
          startupDialog._internal.paneDigest = (rows) => rows.join('\n');
          startupDialog._internal.probeSession = () => ({ answered: true, live: true, cause: null });
          startupDialog._internal.capturePane = async () => ({ lines, alternateScreen: false, cursor });
          const watched = await startupDialog.watch({ tmuxName: 't', engineProfile: CLAUDE, bootWindowMs: 3000, answerWindowMs: 6000 });
          const bootState = startupDialog.assessBoot(lines, DIALOGS, WAKE, cursor).state;
          const expected = bootState === 'clear' ? 'clear' : (bootState === 'dialog' ? (viaClassify === 'clear' ? 'answered' : 'unanswered') : 'timeout');
          assert.equal(watched.outcome, expected, `watch: ${name}, cursor ${cursor ? 'read' : 'missing'}`);
        }
      }
    });
  });


  describe('every frame reads as it did before the one-reading refactor (#2202)', () => {
    // A behaviour pin: what `detect`, `assessBoot` and `classify` answered for
    // every pane fixture in this file, recorded on the code before the three
    // were re-expressed over one reading. Each frame is read with its own
    // cursor and with none, with Claude's measured prompt signature and with
    // none, and against Claude's declared dialogs and a list that adds a second
    // dialog sharing the "No, exit" marker, so the per-dialog marker rule in
    // `detect` and the owner a `partial` names are pinned too.
    const SECOND = Object.freeze({ code: 'bypass_confirm', label: 'bypass confirmation', meaning: 'pinned only', markers: ['Yes, I accept', 'No, exit'] });
    const LISTS = Object.freeze({ claude: DIALOGS, 'claude+second': [...DIALOGS, SECOND] });
    const FRAMES = Object.freeze({
      'trust dialog': TRUST_DIALOG,
      'trust dialog, half drawn': TRUST_DIALOG.slice(0, 13),
      'trust dialog, history then the composer': [...TRUST_DIALOG, ...COMPOSER],
      'trust dialog, history then fresh': [...TRUST_DIALOG, ...FRESH],
      composer: COMPOSER,
      'quoting session': QUOTING_SESSION,
      fresh: FRESH,
      draft: DRAFT,
      'model menu': MODEL_MENU,
      'model menu, next option': MODEL_MENU_DOWN,
      'after the menu': AFTER_MENU,
      'bypass 1': BYPASS_1,
      'bypass 2': BYPASS_2,
      'stale then option': [...FRESH, ...BYPASS_2],
      'theme picker': THEME_PICKER,
      'login method': LOGIN_METHOD,
      'menu 1': MENU_1,
      'menu 2': MENU_2,
      'codex at rest': ['', '› Ask Codex to do anything', '', '  gpt-6-sol high · 100% left'],
      'update prompt': ['  Update available · 1 → 2', '  1. Update now', '  enter continue · esc skip'],
      empty: [],
      blank: ['', '   ', '']
    });
    const CURSOR_FOR = Object.freeze({ 'trust dialog': TRUST_CURSOR });

    /**
     * One frame's three answers, as one comparable string.
     * @param {string[]} lines - The frame
     * @param {Array<object>} dialogs - The declared list
     * @param {object|null} wake - A prompt signature, or null
     * @param {object|null} cursor - The cursor reading, or null
     * @returns {string}
     */
    const read = (lines, dialogs, wake, cursor) => {
      const hit = startupDialog.detect(lines, dialogs, wake, cursor);
      const boot = startupDialog.assessBoot(lines, dialogs, wake, cursor);
      const seen = startupDialog.classify(lines, dialogs, wake, cursor);
      const named = seen.dialog || seen.partial;
      return `detect=${hit ? hit.code : null} boot=${boot.state}${boot.dialog ? `:${boot.dialog.code}` : ''} classify=${seen.state}${named ? `:${named.code}` : ''}`;
    };

    const EXPECTED = Object.freeze({
      'claude | trust dialog | wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | trust dialog | wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | trust dialog | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | trust dialog | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | trust dialog, half drawn | wake | cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude | trust dialog, half drawn | wake | no cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude | trust dialog, half drawn | no wake | cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude | trust dialog, half drawn | no wake | no cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude | trust dialog, history then the composer | wake | cursor': 'detect=null boot=undecided classify=clear',
      // #2711 PRR-A: PRESERVED as the pre-existing pin, per explicit
      // reviewer policy -- the conditional `floor` in `_read` only applies
      // the composer-reset boundary when something marker-shaped exists
      // AFTER it too; with nothing newer than this resolved trust dialog
      // anywhere in the frame, the boundary stands down and the old,
      // specific naming holds (see the cross-screen-partial regression,
      // below, for the case where something newer DOES exist).
      'claude | trust dialog, history then the composer | wake | no cursor': 'detect=null boot=undecided classify=partial:trust_required',
      'claude | trust dialog, history then the composer | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | trust dialog, history then the composer | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | trust dialog, history then fresh | wake | cursor': 'detect=null boot=undecided classify=clear',
      'claude | trust dialog, history then fresh | wake | no cursor': 'detect=null boot=undecided classify=partial:trust_required',
      'claude | trust dialog, history then fresh | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | trust dialog, history then fresh | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | composer | wake | cursor': 'detect=null boot=clear classify=clear',
      'claude | composer | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | composer | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | composer | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | quoting session | wake | cursor': 'detect=null boot=undecided classify=clear',
      'claude | quoting session | wake | no cursor': 'detect=null boot=undecided classify=clear',
      'claude | quoting session | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | quoting session | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude | fresh | wake | cursor': 'detect=null boot=clear classify=clear',
      'claude | fresh | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | fresh | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | fresh | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | draft | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | draft | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | draft | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | draft | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | model menu | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | model menu | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | model menu | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | model menu | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | model menu, next option | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | model menu, next option | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | model menu, next option | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | model menu, next option | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | after the menu | wake | cursor': 'detect=null boot=clear classify=clear',
      'claude | after the menu | wake | no cursor': 'detect=null boot=clear classify=clear',
      'claude | after the menu | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | after the menu | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | bypass 1 | wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | bypass 1 | wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | bypass 1 | no wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | bypass 1 | no wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | bypass 2 | wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | bypass 2 | wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | bypass 2 | no wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | bypass 2 | no wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | stale then option | wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | stale then option | wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | stale then option | no wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | stale then option | no wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude | theme picker | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | theme picker | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | theme picker | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | theme picker | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | login method | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | login method | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | login method | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | login method | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | menu 1 | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | menu 1 | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | menu 1 | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | menu 1 | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | menu 2 | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | menu 2 | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude | menu 2 | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | menu 2 | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | codex at rest | wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | codex at rest | wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | codex at rest | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | codex at rest | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | update prompt | wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | update prompt | wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | update prompt | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude | update prompt | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude | empty | wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude | empty | wake | no cursor': 'detect=null boot=undecided classify=empty',
      'claude | empty | no wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude | empty | no wake | no cursor': 'detect=null boot=undecided classify=empty',
      'claude | blank | wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude | blank | wake | no cursor': 'detect=null boot=undecided classify=empty',
      'claude | blank | no wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude | blank | no wake | no cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | trust dialog | wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | trust dialog | wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | trust dialog | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | trust dialog | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | trust dialog, half drawn | wake | cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude+second | trust dialog, half drawn | wake | no cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude+second | trust dialog, half drawn | no wake | cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude+second | trust dialog, half drawn | no wake | no cursor': 'detect=null boot=undecided classify=partial:startup_screen_suspect',
      'claude+second | trust dialog, history then the composer | wake | cursor': 'detect=null boot=undecided classify=clear',
      'claude+second | trust dialog, history then the composer | wake | no cursor': 'detect=null boot=undecided classify=partial:trust_required',
      'claude+second | trust dialog, history then the composer | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | trust dialog, history then the composer | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | trust dialog, history then fresh | wake | cursor': 'detect=null boot=undecided classify=clear',
      'claude+second | trust dialog, history then fresh | wake | no cursor': 'detect=null boot=undecided classify=partial:trust_required',
      'claude+second | trust dialog, history then fresh | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | trust dialog, history then fresh | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | composer | wake | cursor': 'detect=null boot=clear classify=clear',
      'claude+second | composer | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | composer | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | composer | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | quoting session | wake | cursor': 'detect=null boot=undecided classify=clear',
      'claude+second | quoting session | wake | no cursor': 'detect=null boot=undecided classify=clear',
      'claude+second | quoting session | no wake | cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | quoting session | no wake | no cursor': 'detect=trust_required boot=dialog:trust_required classify=dialog:trust_required',
      'claude+second | fresh | wake | cursor': 'detect=null boot=clear classify=clear',
      'claude+second | fresh | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | fresh | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | fresh | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | draft | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | draft | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | draft | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | draft | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | model menu | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | model menu | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | model menu | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | model menu | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | model menu, next option | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | model menu, next option | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | model menu, next option | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | model menu, next option | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | after the menu | wake | cursor': 'detect=null boot=clear classify=clear',
      'claude+second | after the menu | wake | no cursor': 'detect=null boot=clear classify=clear',
      'claude+second | after the menu | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | after the menu | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | bypass 1 | wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | bypass 1 | wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | bypass 1 | no wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | bypass 1 | no wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | bypass 2 | wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | bypass 2 | wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | bypass 2 | no wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | bypass 2 | no wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | stale then option | wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | stale then option | wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | stale then option | no wake | cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | stale then option | no wake | no cursor': 'detect=bypass_permissions_confirm boot=dialog:bypass_permissions_confirm classify=dialog:bypass_permissions_confirm',
      'claude+second | theme picker | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | theme picker | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | theme picker | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | theme picker | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | login method | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | login method | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | login method | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | login method | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | menu 1 | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | menu 1 | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | menu 1 | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | menu 1 | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | menu 2 | wake | cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | menu 2 | wake | no cursor': 'detect=null boot=undecided classify=noncomposer',
      'claude+second | menu 2 | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | menu 2 | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | codex at rest | wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | codex at rest | wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | codex at rest | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | codex at rest | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | update prompt | wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | update prompt | wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | update prompt | no wake | cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | update prompt | no wake | no cursor': 'detect=null boot=undecided classify=unknown',
      'claude+second | empty | wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | empty | wake | no cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | empty | no wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | empty | no wake | no cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | blank | wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | blank | wake | no cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | blank | no wake | cursor': 'detect=null boot=undecided classify=empty',
      'claude+second | blank | no wake | no cursor': 'detect=null boot=undecided classify=empty'
    });

    it('detect, assessBoot and classify answer every frame exactly as recorded', () => {
      const actual = {};
      for (const [list, dialogs] of Object.entries(LISTS)) {
        for (const [name, lines] of Object.entries(FRAMES)) {
          const own = CURSOR_FOR[name] || cursorOf(lines);
          for (const [wakeName, wake] of [['wake', WAKE], ['no wake', null]]) {
            for (const [cursorName, cursor] of [['cursor', own], ['no cursor', null]]) {
              actual[`${list} | ${name} | ${wakeName} | ${cursorName}`] = read(lines, dialogs, wake, cursor);
            }
          }
        }
      }
      assert.deepEqual(actual, EXPECTED);
    });
  });


  describe('a non-breaking space between marker words (#2203)', () => {
    // An engine may pad a dialog's words with U+00A0. `_plain` collapses it, so
    // the marker still matches; the escape is spelled out in the source because
    // a literal U+00A0 looks like a space and an editor or formatter can turn
    // it into one, which would silently stop the collapse.
    const NBSP = '\u00a0';
    const PADDED = Object.freeze(TRUST_DIALOG.map((row) => row.replace('Yes, I trust', `Yes,${NBSP}I${NBSP}trust`)));

    it('the trust dialog is still seen when its marker words are separated by a non-breaking space', () => {
      assert.ok(PADDED.some((row) => row.includes(NBSP)), 'precondition: the fixture carries the character');
      assert.equal(startupDialog.detect(PADDED, DIALOGS, WAKE, TRUST_CURSOR).code, 'trust_required');
      assert.equal(startupDialog.classify(PADDED, DIALOGS, WAKE, TRUST_CURSOR).state, 'dialog');
      assert.equal(startupDialog.assessBoot(PADDED, DIALOGS, WAKE, TRUST_CURSOR).state, 'dialog');
    });

    it('and with an ordinary space, as captured', () => {
      assert.equal(startupDialog.detect(TRUST_DIALOG, DIALOGS, WAKE, TRUST_CURSOR).code, 'trust_required');
    });

    it('lib/startup-dialog.js holds no literal non-breaking space', () => {
      const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'startup-dialog.js'), 'utf8');
      assert.equal(source.includes(NBSP), false, 'spell it as an escape, never the character');
    });
  });


  describe('a missing list of dialogs reads as none (#2202)', () => {
    // No production caller passes one: `declared` always answers with an
    // array. These pin that a null or undefined list is read as an empty one
    // rather than thrown on, in all three readings.
    for (const missing of [null, undefined]) {
      it(`${missing} on a composer: clear, and no dialog`, () => {
        const cursor = cursorOf(COMPOSER);
        assert.equal(startupDialog.detect(COMPOSER, missing, WAKE, cursor), null);
        assert.equal(startupDialog.assessBoot(COMPOSER, missing, WAKE, cursor).state, 'clear');
        assert.equal(startupDialog.classify(COMPOSER, missing, WAKE, cursor).state, 'clear');
      });

      it(`${missing} on the trust dialog: its selected option is not a prompt, and nothing is named`, () => {
        assert.equal(startupDialog.detect(TRUST_DIALOG, missing, WAKE, TRUST_CURSOR), null);
        assert.deepEqual(startupDialog.assessBoot(TRUST_DIALOG, missing, WAKE, TRUST_CURSOR).state, 'undecided');
        const seen = startupDialog.classify(TRUST_DIALOG, missing, WAKE, TRUST_CURSOR);
        assert.equal(seen.state, 'noncomposer');
        assert.equal(seen.partial, undefined);
      });

      it(`${missing} on an empty capture: empty`, () => {
        assert.equal(startupDialog.classify([], missing, WAKE, null).state, 'empty');
      });
    }
  });


  describe('the watch', () => {
    let clock;
    let frames;
    let reads;

    beforeEach(() => {
      clock = 0;
      reads = 0;
      startupDialog._internal.now = () => clock;
      startupDialog._internal.sleep = async (ms) => { clock += ms; };
      startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
      startupDialog._internal.probeSession = () => ({ answered: true, live: true, cause: null });
      // The transcript digest is held EQUAL throughout: it leaves out the last
      // glyph-led row and everything under it, which is where these frames differ.
      startupDialog._internal.paneDigest = () => 'same transcript';
      startupDialog._internal.capturePane = async () => {
        reads += 1;
        const frame = frames.length > 1 ? frames.shift() : frames[0];
        return { lines: frame.lines, alternateScreen: false, cursor: frame.cursor };
      };
    });

    const f = (lines, cursor = cursorOf(lines)) => ({ lines, cursor });
    const watch = (over = {}) => startupDialog.watch({ tmuxName: 't', engineProfile: CLAUDE, ...over });

    for (const [name, lines] of Object.entries(NOT_A_PROMPT)) {
      it(`${name}: boot does not clear on it, however long it holds still`, async () => {
        frames = [f(lines)];
        assert.equal((await watch()).outcome, 'timeout');
      });

      it(`${name}: after a dialog, it is not the answer and the launch does not resume`, async () => {
        frames = [f(TRUST_DIALOG), f(lines)];
        const res = await watch({ answerWindowMs: 60_000 });
        assert.equal(res.outcome, 'unanswered');
        assert.equal(res.dialog.code, 'trust_required');
      });
    }

    it('REAL: after a dialog, a bare composer below the retained history resumes after two stable reads', async () => {
      frames = [f(TRUST_DIALOG), f([...TRUST_DIALOG, ...AFTER_MENU], null)];
      const res = await watch();
      assert.equal(res.outcome, 'answered');
      assert.equal(reads, 3, 'the dialog, then the composer twice');
    });

    it('REAL: so does the fresh composer showing its suggestion, on its cursor', async () => {
      frames = [f(TRUST_DIALOG), f([...TRUST_DIALOG, ...FRESH], FRESH_CURSOR)];
      assert.equal((await watch()).outcome, 'answered');
      frames = [f(TRUST_DIALOG), f([...TRUST_DIALOG, ...FRESH], null)];
      assert.equal((await watch({ answerWindowMs: 60_000 })).outcome, 'unanswered', 'and not without it');
    });

    it('REAL: a fresh boot with no dialog clears on the suggestion row, and only with its cursor', async () => {
      frames = [f(FRESH)];
      assert.equal((await watch()).outcome, 'clear');
      frames = [f(FRESH, null)];
      assert.equal((await watch()).outcome, 'timeout');
    });

    it('two clear reads count as stable only if the judged row and the cursor held still too', async () => {
      const other = [...HEAD, BORDER, '❯ Try "refactor <filepath>"', BORDER, ...FOOTER];
      const otherCursor = { visible: true, x: 2, y: 36, line: `${ESC}[39m❯ ${ESC}[2mTry "refactor <filepath>"${ESC}[0m` };
      // Each frame is clear on its own, and the transcript digest never changes.
      frames = [f(FRESH), f(other, otherCursor), f(FRESH), f(other, otherCursor), f(other, otherCursor)];
      assert.equal((await watch()).outcome, 'clear');
      assert.equal(reads, 5, 'not on any pair of differing rows: only once one frame repeated');
      // A cursor that moves on an unchanged row is movement as well.
      reads = 0;
      const styledTwice = { ...FRESH_CURSOR, line: `${FRESH_CURSOR.line}${ESC}[0m` };
      frames = [f(FRESH), f(FRESH, styledTwice), f(FRESH), f(FRESH)];
      assert.equal((await watch()).outcome, 'clear');
      assert.equal(reads, 4);
    });

    it('the same holds in the answer stage', async () => {
      const other = [...TRUST_DIALOG, ...HEAD, BORDER, '❯ Try "refactor <filepath>"', BORDER, ...FOOTER];
      const otherCursor = { visible: true, x: 2, y: 36, line: `${ESC}[39m❯ ${ESC}[2mTry "refactor <filepath>"${ESC}[0m` };
      const fresh = [...TRUST_DIALOG, ...FRESH];
      frames = [f(TRUST_DIALOG), f(fresh, FRESH_CURSOR), f(other, otherCursor), f(fresh, FRESH_CURSOR), f(fresh, FRESH_CURSOR)];
      assert.equal((await watch()).outcome, 'answered');
      assert.equal(reads, 5);
    });
  });
});
});
