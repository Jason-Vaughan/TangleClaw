'use strict';

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const startupDialog = require('../lib/startup-dialog');
const medusaWake = require('../lib/medusa-wake');
const store = require('../lib/store');
const fixtures = require('./_startup-dialog-fixtures');
const { CLAUDE, TRUST_DIALOG, at, cursorOf, served, COMPOSER, QUOTING_SESSION, DIALOGS, GLYPH, WAKE, REAL_SEAMS } = fixtures;

describe('startup dialogs — declarations & one-look reads (#2128)', () => {
describe('what an engine declares (#2128)', () => {
  it('Claude Code declares its folder trust dialog, with evidence', () => {
    assert.equal(DIALOGS.length, 2, 'trust_required and bypass_permissions_confirm (#2205)');
    assert.equal(DIALOGS[0].code, 'trust_required');
    assert.deepEqual(DIALOGS[0].markers, ['Yes, I trust this folder', 'No, exit']);
    const entry = CLAUDE.capabilities.startupDialogs[0];
    assert.match(entry.evidence.verifiedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(entry.evidence.source, /2\.1\.283/, 'the evidence names the version it was captured on');
  });

  it('Grok and Antigravity declare their measured trust prompts and exact opt-in acceptance keys (#3702)', () => {
    const dir = path.join(__dirname, '..', 'data', 'engines');
    const cases = [
      {
        id: 'grok', keys: ['y'],
        lines: ['Do you trust the contents of this directory?', 'y Yes, proceed', 'n No, quit', 'Enter or y to trust · n or Esc to quit']
      },
      {
        id: 'antigravity', keys: ['Enter'],
        lines: ['Do you trust the contents of this project?', '> Yes, I trust this folder', '  No, exit', '↑/↓ Navigate · enter Confirm']
      }
    ];
    for (const c of cases) {
      const profile = JSON.parse(fs.readFileSync(path.join(dir, `${c.id}.json`), 'utf8'));
      const dialogs = startupDialog.declared(profile);
      assert.equal(dialogs.length, 1, c.id);
      assert.equal(dialogs[0].code, 'trust_required', c.id);
      assert.deepEqual(dialogs[0].acceptKeys, c.keys, c.id);
      assert.equal(startupDialog.classify(c.lines, dialogs, medusaWake.ENGINE_WAKE_PROFILES[c.id], null).state, 'dialog', c.id);
      assert.equal(require('../lib/sessions')._acceptsFolderTrust(dialogs[0], { acceptFolderTrust: true }), true, c.id);
      assert.equal(require('../lib/sessions')._acceptsFolderTrust(dialogs[0], { acceptFolderTrust: false }), false, c.id);
    }
  });

  it('Antigravity reads its measured idle-marker row beneath the bare composer as clear (#3702)', () => {
    const profile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'antigravity.json'), 'utf8'));
    const dialogs = startupDialog.declared(profile);
    const declaredWake = profile.capabilities.wake;
    const wake = { ...declaredWake, promptRe: new RegExp(declaredWake.promptPattern) };
    assert.equal(
      startupDialog.classify(['transcript', '> ', '? for shortcuts'], dialogs, wake, null).state,
      'clear',
      'the measured at-rest status row is part of Antigravity\'s positive composer signature'
    );
    assert.notEqual(
      startupDialog.classify(['transcript', '> ', 'an arbitrary row'], dialogs, wake, null).state,
      'clear',
      'text beneath a bare glyph remains unsafe unless it carries the engine\'s own measured idle marker'
    );
  });

  it('an engine that declares nothing has no dialogs', () => {
    assert.deepEqual(startupDialog.declared({ id: 'x', capabilities: {} }), []);
    assert.deepEqual(startupDialog.declared(null), []);
    assert.deepEqual(startupDialog.declared({ id: 'x', capabilities: { startupDialogs: 'trust' } }), []);
  });

  describe('a profile with no list of its own takes its program\'s', () => {
    // The first reported failures were on an operator-made second profile for
    // Claude Code, which the bundled-profile sync never updates.
    const VARIANT = Object.freeze({ id: 'claude-sonnet-reviewer', command: 'claude', capabilities: { supportsPrimePrompt: true } });

    beforeEach(() => {
      startupDialog.reset();
      startupDialog._internal.engineProfiles = () => [
        { id: 'aider', command: 'aider', capabilities: {} },
        VARIANT,
        CLAUDE
      ];
    });

    afterEach(() => {
      Object.assign(startupDialog._internal, REAL_SEAMS);
      startupDialog.reset();
    });

    it('an operator\'s second profile for the same command is covered', () => {
      assert.deepEqual(startupDialog.declared(VARIANT).map((d) => d.code), ['trust_required', 'bypass_permissions_confirm']);
    });

    it('a profile for another command is not', () => {
      assert.deepEqual(startupDialog.declared({ id: 'aider', command: 'aider', capabilities: {} }), []);
    });

    it('an empty list of its own is a profile saying its program shows none', () => {
      assert.deepEqual(startupDialog.declared({ ...VARIANT, capabilities: { startupDialogs: [] } }), []);
    });

    it('its own list wins over its program\'s', () => {
      const own = [{ code: 'login_required', label: 'login screen', meaning: 'Sign in.', markers: ['Sign in to continue'] }];
      assert.deepEqual(startupDialog.declared({ ...VARIANT, capabilities: { startupDialogs: own } }).map((d) => d.code), ['login_required']);
    });

    it('profiles that cannot be read leave a profile uncovered rather than failing the launch', () => {
      startupDialog._internal.engineProfiles = () => { throw new Error('unparsable profile'); };
      assert.deepEqual(startupDialog.declared(VARIANT), []);
    });

    describe('and its program\'s measured prompt signature', () => {
      // An operator's second profile often has no `wake` block of its own. The
      // prompt, like the dialog, belongs to the program.
      const pane = { lines: COMPOSER };
      beforeEach(() => {
        startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
        startupDialog._internal.capturePaneSync = () => served(pane.lines);
        startupDialog._internal.capturePane = async () => served(pane.lines);
        startupDialog._internal.paneDigest = (lines) => lines.join('\n');
        startupDialog._internal.settleSync = () => {};
        let clock = 0;
        startupDialog._internal.now = () => clock;
        startupDialog._internal.sleep = async (ms) => { clock += ms; };
      });

      it('takes the declaring profile\'s glyph, so its pane can be read as clear', () => {
        assert.equal(startupDialog.promptSignatureFor(VARIANT).promptGlyph, GLYPH);
        pane.lines = COMPOSER;
        const res = startupDialog.check('t', VARIANT);
        assert.equal(res.promptKnown, true);
        assert.equal(res.clear, true);
      });

      it('so its boot IS watched, to a dialog or to its prompt', async () => {
        pane.lines = TRUST_DIALOG;
        const blocked = await startupDialog.watch({ tmuxName: 't', engineProfile: VARIANT, answerWindowMs: 4000 });
        assert.equal(blocked.outcome, 'unanswered');
        assert.equal(blocked.dialog.code, 'trust_required');
        pane.lines = COMPOSER;
        assert.equal((await startupDialog.watch({ tmuxName: 't', engineProfile: VARIANT })).outcome, 'clear');
      });

      it('a dialog that draws late, after blank and booting frames, is caught before the first send', async () => {
        // The case an unwatched boot misses: a look at launch sees nothing,
        // and the dialog arrives after it.
        const frames = [[], ['  starting…'], ['  starting…'], TRUST_DIALOG];
        startupDialog._internal.capturePane = async () => served(frames.length > 1 ? frames.shift() : frames[0]);
        const seen = [];
        const res = await startupDialog.watch({ tmuxName: 't', engineProfile: VARIANT, answerWindowMs: 4000, onDialog: (d) => seen.push(d.code) });
        assert.deepEqual(seen, ['trust_required'], 'reported once, when it drew');
        assert.equal(res.outcome, 'unanswered');
        assert.notEqual(res.outcome, 'unprofiled');
      });

      it('a lookalike glyph is not borrowed across commands', () => {
        const other = { id: 'codex-variant', command: 'codex', capabilities: {} };
        startupDialog._internal.wakeProfiles = () => ({ claude: WAKE, codex: { promptGlyph: '›' } });
        assert.equal(startupDialog.promptSignatureFor(other), null, 'no dialog is declared for that command, so there is nothing to resolve a glyph for');
        assert.equal(startupDialog.promptSignatureFor({ id: 'x', command: 'claude-next', capabilities: {} }), null, 'a different command is a different program');
      });

      it('its own measured signature wins over the program\'s', () => {
        const own = { ...WAKE, promptGlyph: '›', promptRe: /^›$/ };
        startupDialog._internal.wakeProfiles = () => ({ claude: WAKE, 'claude-sonnet-reviewer': own });
        assert.equal(startupDialog.promptSignatureFor(VARIANT), own);
      });

      it('what is inherited is the whole measured signature, not the glyph alone', () => {
        const got = startupDialog.promptSignatureFor(VARIANT);
        assert.equal(got, WAKE, 'the declaring profile\'s wake profile itself');
        assert.ok(got.promptRe instanceof RegExp, 'with the bare-composer pattern');
        assert.equal(got.promptPad, '\u00a0');
        assert.deepEqual(got.placeholderSgr, [2], 'and the suggestion styling the cursor reading needs');
      });

      it('a glyph with no measured composer pattern is not a signature, for a profile or for its program', () => {
        startupDialog._internal.wakeProfiles = () => ({ claude: { promptGlyph: GLYPH } });
        assert.equal(startupDialog.promptSignatureFor(CLAUDE), null);
        assert.equal(startupDialog.promptSignatureFor(VARIANT), null);
        startupDialog._internal.wakeProfiles = () => ({ claude: WAKE, 'claude-sonnet-reviewer': { promptGlyph: '›' } });
        assert.equal(startupDialog.promptSignatureFor(VARIANT), WAKE, 'an unmeasured block of its own does not hide its program\'s measured one');
      });

      it('with no measured glyph for the profile or its command there is none, and nothing is guessed', async () => {
        startupDialog._internal.wakeProfiles = () => ({});
        assert.equal(startupDialog.promptSignatureFor(VARIANT), null);
        pane.lines = COMPOSER;
        const res = startupDialog.check('t', VARIANT);
        assert.equal(res.promptKnown, false);
        assert.equal(res.clear, false);
        assert.equal((await startupDialog.watch({ tmuxName: 't', engineProfile: VARIANT })).outcome, 'unprofiled');
      });
    });

    it('a store with no profiles yet is not remembered as the answer', () => {
      startupDialog._internal.engineProfiles = () => [];
      assert.deepEqual(startupDialog.declared(VARIANT), []);
      startupDialog._internal.engineProfiles = () => [CLAUDE];
      assert.equal(startupDialog.declared(VARIANT).length, 2);
    });
  });

  it('drops a malformed entry rather than matching on a guess', () => {
    const profile = {
      id: 'x',
      capabilities: {
        startupDialogs: [
          { code: 'trust_required', label: 'l', meaning: 'm', markers: [] },
          { code: 'Trust Required', label: 'l', meaning: 'm', markers: ['a'] },
          { code: 'ok_one', label: 'l', meaning: 'm', markers: ['a', ''] },
          { code: 'sound', label: 'l', meaning: 'm', markers: ['a'] },
          null
        ]
      }
    };
    assert.deepEqual(startupDialog.declared(profile).map((d) => d.code), ['sound']);
  });

  describe('acceptKeys (#2221, prep for #2168)', () => {
    it('drops an entry whose acceptKeys is malformed, same as any other bad field', () => {
      const bad = (acceptKeys) => ({ code: 'sound', label: 'l', meaning: 'm', markers: ['a'], acceptKeys });
      const profile = {
        id: 'x',
        capabilities: {
          startupDialogs: [
            bad([]),
            bad(['Down', '']),
            bad([1, 'Enter']),
            bad('Enter'),
            { code: 'ok', label: 'l', meaning: 'm', markers: ['b'] }
          ]
        }
      };
      assert.deepEqual(startupDialog.declared(profile).map((d) => d.code), ['ok']);
    });

    it('a sound entry\'s acceptKeys survives into declared() and resolve() unchanged; absent for an entry that declares none', () => {
      const trust = startupDialog.declared(CLAUDE).find((d) => d.code === 'trust_required');
      assert.deepEqual(trust.acceptKeys, ['Down', 'Enter']);
      assert.deepEqual(startupDialog.resolve(CLAUDE).dialogs.find((d) => d.code === 'trust_required').acceptKeys, ['Down', 'Enter']);
      const bypass = startupDialog.declared(CLAUDE).find((d) => d.code === 'bypass_permissions_confirm');
      assert.equal(bypass.acceptKeys, undefined, 'an entry that declares none has no acceptKeys field at all');
    });
  });
});


describe('reading one pane (#2128)', () => {
  it('sees the dialog through the per-word styling', () => {
    const hit = startupDialog.detect(TRUST_DIALOG, DIALOGS, WAKE);
    assert.equal(hit.code, 'trust_required');
    assert.equal(hit.label, 'folder trust dialog');
    assert.match(hit.meaning, /No, exit/);
  });

  it('sees it whichever option is selected', () => {
    const moved = TRUST_DIALOG.map((row) => row.includes('Yes, I trust') ? ' ❯ Yes, I trust this folder' : row.replace(/❯/, ' '));
    assert.equal(startupDialog.detect(moved, DIALOGS, WAKE).code, 'trust_required');
  });

  it('does not see one at the composer', () => {
    assert.equal(startupDialog.detect(COMPOSER, DIALOGS, WAKE), null);
  });

  it('false positive: a session quoting the dialog above its composer is not showing it', () => {
    assert.equal(startupDialog.detect(QUOTING_SESSION, DIALOGS, WAKE), null);
    // The same text with nothing below it IS the dialog: the composer is what tells them apart.
    assert.equal(startupDialog.detect(QUOTING_SESSION.slice(0, 4), DIALOGS, WAKE).code, 'trust_required');
  });

  it('one marker alone does not confirm trust_required; a full match of its OWN markers correctly names the other dialog instead (#2205)', () => {
    const bypass = [' WARNING: Claude Code running in Bypass Permissions mode', ' ❯ 1. No, exit', '   2. Yes, I accept', ' Enter to confirm · Esc to cancel'];
    const hit = startupDialog.detect(bypass, DIALOGS, WAKE);
    assert.equal(hit && hit.code, 'bypass_permissions_confirm', 'both of ITS OWN markers are present, so this is a real match, not a guess from sharing "No, exit" with trust_required');
  });

  it('a booting pane is undecided until it shows a prompt or a dialog', () => {
    assert.equal(startupDialog.assessBoot([], DIALOGS, WAKE).state, 'undecided');
    assert.equal(startupDialog.assessBoot(['', '  starting…'], DIALOGS, WAKE).state, 'undecided');
    assert.equal(startupDialog.assessBoot(COMPOSER, DIALOGS, WAKE, cursorOf(COMPOSER)).state, 'clear');
    assert.equal(startupDialog.assessBoot(COMPOSER, DIALOGS, WAKE).state, 'undecided', 'the suggestion row is not a prompt without the cursor that says so');
    assert.equal(startupDialog.assessBoot(TRUST_DIALOG, DIALOGS, WAKE).state, 'dialog');
  });

  it('a half-drawn dialog is not a prompt, though its selected row leads with the prompt glyph', () => {
    const half = TRUST_DIALOG.slice(0, 13);
    assert.ok(half.some((row) => row.includes('No,')), 'precondition: the selected row is drawn');
    assert.equal(startupDialog.detect(half, DIALOGS, WAKE), null, 'one marker is not the dialog');
    assert.equal(startupDialog.assessBoot(half, DIALOGS, WAKE).state, 'undecided');
  });
});


describe('one look before a send (#2128)', () => {
  let frames;
  let settles;

  beforeEach(() => {
    Object.assign(startupDialog._internal, REAL_SEAMS);
    settles = 0;
    startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
    startupDialog._internal.settleSync = () => { settles += 1; };
    startupDialog._internal.capturePaneSync = () => {
      const frame = frames.length > 1 ? frames.shift() : frames[0];
      if (frame instanceof Error) throw frame;
      return served(frame);
    };
  });

  after(() => { Object.assign(startupDialog._internal, REAL_SEAMS); });

  const look = () => startupDialog.check('t', CLAUDE);

  it('the dialog is a dialog, and not clear', () => {
    frames = [TRUST_DIALOG];
    const res = look();
    assert.equal(res.dialog.code, 'trust_required');
    assert.equal(res.clear, false);
    assert.equal(settles, 0);
  });

  it('the composer is clear', () => {
    frames = [COMPOSER];
    assert.deepEqual(look(), { declared: true, dialog: null, suspect: null, clear: true, noncomposer: false, selector: false, midSessionQuestion: false, unread: null, promptKnown: true, unreadable: null, unresolved: null, unresolvedCause: null });
  });

  it('a session quoting the dialog above its composer is clear: the prompt is the evidence', () => {
    frames = [QUOTING_SESSION];
    const res = look();
    assert.equal(res.dialog, null);
    assert.equal(res.clear, true);
    assert.equal(settles, 0, 'and it is not mistaken for a half-drawn frame');
  });

  it('a half-drawn dialog is read once more, and the finished frame decides', () => {
    frames = [TRUST_DIALOG.slice(0, 13), TRUST_DIALOG];
    const res = look();
    assert.equal(settles, 1);
    assert.equal(res.dialog.code, 'trust_required');
  });

  it('a frame that stays half-drawn, showing a marker two declared dialogs share, is neither a dialog nor clear, and is named as an unattributed suspect (#2205)', () => {
    frames = [TRUST_DIALOG.slice(0, 13)];
    const res = look();
    assert.equal(settles, 1, 'one re-read, not a loop');
    assert.equal(res.dialog, null);
    assert.equal(res.clear, false);
    // "No, exit" alone is shared by trust_required AND bypass_permissions_confirm,
    // and neither dialog's OWN other marker is drawn yet: naming either one
    // specifically would be a guess, which is exactly what #2205 replaces.
    assert.deepEqual(res.suspect, {
      code: 'startup_screen_suspect', label: null,
      meaning: 'A startup screen may be showing, but TangleClaw cannot tell which one: what is visible is shared by more than one declared dialog, or does not confirm any one of them.'
    });
  });

  describe('a reader that types nothing does not wait for a half-drawn frame (#2194)', () => {
    it('with settle off, the first frame is the answer: no sleep, one read, and still suspect', () => {
      frames = [TRUST_DIALOG.slice(0, 13), TRUST_DIALOG];
      let reads = 0;
      const capture = startupDialog._internal.capturePaneSync;
      startupDialog._internal.capturePaneSync = (...args) => { reads += 1; return capture(...args); };
      const res = startupDialog.check('t', CLAUDE, { settle: false });
      assert.equal(settles, 0);
      assert.equal(reads, 1, 'the finished frame behind it was never read');
      assert.equal(res.dialog, null);
      assert.equal(res.clear, false);
      assert.equal(res.suspect.code, 'startup_screen_suspect', '#2205 — shared marker, ambiguous between two declared dialogs');
    });

    it('look and checkEngine carry the option through, and without it each still settles', () => {
      startupDialog._internal.engineProfile = () => CLAUDE;
      frames = [TRUST_DIALOG.slice(0, 13)];
      startupDialog.checkEngine('t', 'claude', { settle: false });
      startupDialog.look('t', { engineId: 'claude', settle: false });
      startupDialog.look('t', { engineProfile: CLAUDE, settle: false });
      assert.equal(settles, 0);
      startupDialog.look('t', { engineId: 'claude' });
      startupDialog.look('t', { engineProfile: CLAUDE });
      assert.equal(settles, 2);
    });
  });

  describe('a prompt is evidence only below the last marker', () => {
    it('a stale composer ABOVE a half-drawn dialog is not clear: the minimal case', () => {
      frames = [['❯', 'No, exit']];
      const res = look();
      assert.equal(res.clear, false);
      assert.equal(res.dialog, null);
      // "No, exit" alone does not distinguish trust_required from
      // bypass_permissions_confirm (#2205) — ambiguous, named as neither.
      assert.equal(res.suspect.code, 'startup_screen_suspect');
    });

    it('the same with a real composer row and a boxed prompt above the dialog being drawn', () => {
      frames = [[...COMPOSER, ...TRUST_DIALOG.slice(0, 13)]];
      const res = look();
      assert.equal(res.clear, false);
      assert.equal(res.suspect.code, 'startup_screen_suspect');
    });

    it('a composer above the FULL dialog is still the dialog', () => {
      frames = [[...COMPOSER, ...TRUST_DIALOG]];
      assert.equal(look().dialog.code, 'trust_required');
    });

    it('a quoted dialog with the composer BELOW it is still clear', () => {
      frames = [QUOTING_SESSION];
      assert.equal(look().clear, true);
      frames = [['⏺ it said "No, exit"', '', '❯\u00a0']];
      assert.equal(look().clear, true);
    });
  });

  describe('a first partial read is not lost when the re-read cannot see the pane', () => {
    it('partial, then an empty re-read: still suspect, and unread', () => {
      frames = [TRUST_DIALOG.slice(0, 13), []];
      const res = look();
      assert.equal(settles, 1);
      assert.equal(res.suspect.code, 'startup_screen_suspect');
      assert.equal(res.clear, false);
      assert.match(res.unread, /came back empty/);
    });

    it('partial, then a re-read that throws: still suspect', () => {
      frames = [TRUST_DIALOG.slice(0, 13), new Error('tmux did not answer')];
      const res = look();
      assert.equal(res.suspect.code, 'startup_screen_suspect');
      assert.equal(res.unread, 'tmux did not answer');
    });

    it('partial, then a re-read that shows the prompt: the readable frame decides, and it is clear', () => {
      frames = [TRUST_DIALOG.slice(0, 13), COMPOSER];
      const res = look();
      assert.equal(res.suspect, null);
      assert.equal(res.clear, true);
    });
  });

  it('a profile with no prompt glyph is never read as clear: it has no positive evidence to give', () => {
    startupDialog._internal.wakeProfiles = () => ({});
    frames = [COMPOSER];
    assert.deepEqual(look(), { declared: true, dialog: null, suspect: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, unread: null, promptKnown: false, unreadable: null, unresolved: null, unresolvedCause: null });
    frames = [TRUST_DIALOG];
    assert.equal(look().dialog.code, 'trust_required', 'though it still sees the dialog by its markers');
  });

  describe('withholdFor: a send goes ahead only on positive evidence, or when nothing stands against it', () => {
    const STORED = { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it.' };
    const seen = (over) => ({ declared: true, dialog: null, suspect: null, clear: false, unread: null, ...over });
    const w = startupDialog.withholdFor;

    it('a dialog on screen withholds, stored or not', () => {
      assert.equal(w(seen({ dialog: STORED }), null).why, 'it is on screen');
      assert.equal(w(seen({ dialog: STORED }), STORED).why, 'it is on screen');
    });

    it('a positive reading withholds nothing, stored or not', () => {
      assert.equal(w(seen({ clear: true }), null), null);
      assert.equal(w(seen({ clear: true }), STORED), null);
    });

    it('with a blocker stored, EVERY reading short of positive withholds', () => {
      const short = {
        'the check could not be made': null,
        'the profile declares nothing now': seen({ declared: false }),
        'no profile was found': { declared: false, dialog: null, suspect: null, clear: false, unread: null },
        'the pane was unread': seen({ unread: 'tmux did not answer' }),
        'the read was empty': seen({ unread: 'the pane read came back empty' }),
        'neither dialog nor prompt': seen(),
        'a suspect frame': seen({ suspect: STORED }),
        'a suspect frame whose re-read was unread': seen({ suspect: STORED, unread: 'x' })
      };
      for (const [name, answer] of Object.entries(short)) {
        const res = w(answer, STORED);
        assert.equal(res && res.code, 'trust_required', name);
      }
    });

    it('when the stored blocker could not be read, only a positive reading sends', () => {
      const unknown = { storedUnknown: 'database is locked' };
      assert.equal(w(seen({ clear: true }), null, unknown), null);
      assert.equal(w(seen({ dialog: STORED }), null, unknown).code, 'trust_required');
      assert.equal(w(seen({ suspect: STORED }), null, unknown).code, 'trust_required');
      for (const [name, answer] of Object.entries({
        'check not made': null,
        'undeclared': seen({ declared: false }),
        'unread': seen({ unread: 'x' }),
        'neither': seen()
      })) {
        const res = w(answer, null, unknown);
        assert.equal(res && res.code, 'launch_blocker_unreadable', name);
        assert.equal(res.label, null, `${name}: names no dialog`);
      }
    });

    it('a blocker that stands on a profile with no verified prompt signature says so, and says the way out', () => {
      const res = w(seen({ promptKnown: false }), STORED);
      assert.equal(res.code, 'trust_required');
      assert.match(res.why, /no verified prompt signature, so TangleClaw cannot confirm the dialog was answered/);
      assert.match(res.why, /relaunch the session after approving it, or add a measured wake declaration/);
      assert.doesNotMatch(res.why, /shows neither/);
      assert.match(w(seen({ promptKnown: true }), STORED).why, /shows neither that dialog nor the engine's prompt/);
    });

    it('with none stored, only a suspect frame withholds', () => {
      assert.equal(w(null, null), null);
      assert.equal(w(seen({ declared: false }), null), null);
      assert.equal(w(seen({ unread: 'x' }), null), null);
      assert.equal(w(seen(), null), null);
      assert.equal(w(seen({ suspect: STORED }), null).code, 'trust_required');
      assert.equal(w(seen({ suspect: STORED, unread: 'x' }), null).code, 'trust_required', 'a first partial kept across an unread re-read');
    });
  });

  it('an empty read is unread, not clear', () => {
    frames = [[]];
    const res = look();
    assert.equal(res.clear, false);
    assert.match(res.unread, /came back empty/);
  });

  it('a read that throws is unread, not clear', () => {
    frames = [new Error('tmux did not answer')];
    const res = look();
    assert.equal(res.clear, false);
    assert.equal(res.unread, 'tmux did not answer');
  });

  it('a screen with neither a dialog nor a prompt is not clear', () => {
    frames = [['  Verifying your account…']];
    assert.deepEqual(look(), { declared: true, dialog: null, suspect: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, unread: null, promptKnown: true, unreadable: null, unresolved: null, unresolvedCause: null });
  });

  it('an engine that declares nothing is not read', () => {
    frames = [new Error('must not be read')];
    assert.deepEqual(startupDialog.check('t', { id: 'aider', command: 'aider', capabilities: { startupDialogs: [] } }),
      { declared: false, dialog: null, suspect: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, unread: null, promptKnown: false, unreadable: null, unresolved: null, unresolvedCause: null });
  });
});
});
