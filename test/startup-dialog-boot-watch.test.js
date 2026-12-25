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
const { uniqueSessionName } = require('./_tmux-session-names');
const { createTmuxSandbox } = require('./helpers/tmux-sandbox');
const fixtures = require('./_startup-dialog-fixtures');

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();
const { CLAUDE, TRUST_DIALOG, at, cursorOf, served, COMPOSER, QUOTING_SESSION, DIALOGS, WAKE, REAL_SEAMS } = fixtures;

describe('startup dialogs — boot watch & senders (#2128)', () => {

describe('the boot watch (#2128)', () => {
  let clock;
  let frames;
  let seen;

  /**
   * Script the pane: each read returns the next frame, the last one repeating.
   * A frame that is an Error is thrown; `null` is a pane tmux says has ended.
   * @param {Array<string[]|Error|null>} script
   */
  const play = (script) => { frames = script.slice(); };

  beforeEach(() => {
    Object.assign(startupDialog._internal, REAL_SEAMS);
    clock = 0;
    seen = [];
    startupDialog._internal.now = () => clock;
    startupDialog._internal.sleep = async (ms) => { clock += ms; };
    startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
    startupDialog._internal.paneDigest = (lines) => lines.join('\n');
    startupDialog._internal.probeSession = () => ({ answered: true, live: true, cause: null });
    startupDialog._internal.capturePane = () => {
      const frame = frames.length > 1 ? frames.shift() : frames[0];
      if (frame === null) throw new Error('tmux session "t" does not exist');
      if (frame instanceof Error) throw frame;
      return served(frame);
    };
  });

  after(() => { Object.assign(startupDialog._internal, REAL_SEAMS); });

  const watch = (over = {}) => startupDialog.watch({ tmuxName: 't', engineProfile: CLAUDE, onDialog: (d) => seen.push(d), ...over });

  it('every outcome it can return has a declared meaning', async () => {
    play([COMPOSER]);
    const res = await watch();
    assert.equal(res.meaning, startupDialog.OUTCOME_MEANINGS[res.outcome]);
    assert.deepEqual(Object.keys(startupDialog.OUTCOME_MEANINGS).sort(),
      ['answered', 'clear', 'pane-gone', 'timeout', 'unanswered', 'undeclared', 'unprofiled', 'unreadable']);
  });

  it('does not watch an engine that declares no dialogs', async () => {
    play([TRUST_DIALOG]);
    const res = await watch({ engineProfile: { id: 'aider', capabilities: {} } });
    assert.equal(res.outcome, 'undeclared');
    assert.equal(clock, 0, 'and reads nothing');
  });

  it('does not watch an engine with no prompt glyph to tell a finished boot by', async () => {
    startupDialog._internal.wakeProfiles = () => ({});
    play([TRUST_DIALOG]);
    assert.equal((await watch()).outcome, 'unprofiled');
  });

  it('no dialog: a prompt that holds still is clear, and nothing is reported', async () => {
    play([[], ['  starting…'], COMPOSER]);
    const res = await watch();
    assert.equal(res.outcome, 'clear');
    assert.equal(res.dialog, null);
    assert.deepEqual(seen, []);
    assert.ok(res.waitedMs < startupDialog.BOOT_WINDOW_MS);
  });

  it('a prompt seen once is not yet clear: the frame after it can be the dialog', async () => {
    play([COMPOSER, TRUST_DIALOG]);
    const res = await watch({ answerWindowMs: 4000 });
    assert.equal(res.outcome, 'unanswered');
    assert.equal(seen.length, 1);
  });

  it('a dialog is reported once, and an unanswered one says which', async () => {
    play([[], TRUST_DIALOG]);
    const res = await watch({ answerWindowMs: 10_000 });
    assert.equal(res.outcome, 'unanswered');
    assert.equal(res.dialog.code, 'trust_required');
    assert.deepEqual(seen.map((d) => d.code), ['trust_required']);
  });

  it('the operator answers: the prompt after a dialog is `answered`', async () => {
    play([TRUST_DIALOG, TRUST_DIALOG, ['  loading…'], COMPOSER]);
    const res = await watch();
    assert.equal(res.outcome, 'answered');
    assert.equal(res.dialog.code, 'trust_required');
    assert.equal(seen.length, 1);
  });

  describe('after a dialog, the watch judges a frame as every later look does', () => {
    // Text of an answered dialog can stay in the rows of history the watch
    // captures. Judged by the boot rule (no marker anywhere), such a pane is
    // never clear again and the launch never resumes.
    const ANSWERED_WITH_HISTORY = Object.freeze([...TRUST_DIALOG, ...COMPOSER]);

    it('dialog text left in history with a stable prompt below it resumes: `answered`', async () => {
      play([TRUST_DIALOG, ANSWERED_WITH_HISTORY]);
      const res = await watch();
      assert.equal(res.outcome, 'answered');
      assert.equal(res.dialog.code, 'trust_required');
      assert.ok(res.waitedMs < startupDialog.ANSWER_WINDOW_MS, 'well before the answer window ends');
    });

    it('it still takes two stable reads: a prompt seen once below the history is not yet the answer', async () => {
      const moving = [...TRUST_DIALOG, ...COMPOSER, '  output still arriving'];
      play([TRUST_DIALOG, ANSWERED_WITH_HISTORY, moving, ANSWERED_WITH_HISTORY, ANSWERED_WITH_HISTORY]);
      startupDialog._internal.paneDigest = (lines) => lines.join('\n');
      const reads = [];
      const real = startupDialog._internal.capturePane;
      startupDialog._internal.capturePane = (...a) => { const r = real(...a); reads.push(r.lines.length); return r; };
      const res = await watch();
      assert.equal(res.outcome, 'answered');
      assert.ok(reads.length >= 5, `answered only once the frame held still (reads: ${reads.length})`);
    });

    it('a stale composer ABOVE a live dialog still withholds', async () => {
      play([TRUST_DIALOG, [...COMPOSER, ...TRUST_DIALOG]]);
      const res = await watch({ answerWindowMs: 6000 });
      assert.equal(res.outcome, 'unanswered');
    });

    it('a stale composer above a HALF-DRAWN dialog still withholds', async () => {
      play([TRUST_DIALOG, [...COMPOSER, ...TRUST_DIALOG.slice(0, 13)]]);
      assert.equal((await watch({ answerWindowMs: 6000 })).outcome, 'unanswered');
    });

    it('the boot stage stays conservative: marker text with a prompt below it is not yet clear', async () => {
      // Before any dialog has been seen, text that looks like one is taken as
      // one on its way. A fresh pane has no history to quote it from.
      play([ANSWERED_WITH_HISTORY]);
      const res = await watch();
      assert.equal(res.outcome, 'timeout');
      assert.deepEqual(seen, [], 'and no dialog is reported, because none was fully on screen');
    });

    it('the one-read check and the answer stage agree on every frame', () => {
      const frames = {
        dialog: TRUST_DIALOG,
        composer: COMPOSER,
        'answered, text in history': ANSWERED_WITH_HISTORY,
        'composer above a dialog': [...COMPOSER, ...TRUST_DIALOG],
        'composer above half a dialog': [...COMPOSER, ...TRUST_DIALOG.slice(0, 13)],
        'half a dialog': TRUST_DIALOG.slice(0, 13),
        quoting: QUOTING_SESSION,
        neither: ['  Verifying your account…'],
        empty: []
      };
      startupDialog._internal.settleSync = () => {};
      for (const [name, lines] of Object.entries(frames)) {
        startupDialog._internal.capturePaneSync = () => served(lines);
        const viaCheck = startupDialog.check('t', CLAUDE);
        const viaClassify = startupDialog.classify(lines, DIALOGS, WAKE, cursorOf(lines));
        assert.equal(viaCheck.clear, viaClassify.state === 'clear', `clear: ${name}`);
        assert.equal(!!viaCheck.dialog, viaClassify.state === 'dialog', `dialog: ${name}`);
      }
      assert.equal(startupDialog.classify(ANSWERED_WITH_HISTORY, DIALOGS, WAKE, cursorOf(ANSWERED_WITH_HISTORY)).state, 'clear');
      assert.equal(startupDialog.classify([...COMPOSER, ...TRUST_DIALOG], DIALOGS, WAKE).state, 'dialog');
    });
  });

  it('the pane ends behind its dialog: `pane-gone`, still naming the dialog', async () => {
    startupDialog._internal.probeSession = () => ({ answered: true, live: false, cause: null });
    play([TRUST_DIALOG, null]);
    const res = await watch();
    assert.equal(res.outcome, 'pane-gone');
    assert.equal(res.dialog.code, 'trust_required');
  });

  it('timeout: a screen nobody recognises ends the window with no dialog claimed', async () => {
    play([['  Verifying your account…']]);
    const res = await watch();
    assert.equal(res.outcome, 'timeout');
    assert.equal(res.dialog, null);
    assert.deepEqual(seen, []);
    assert.ok(res.waitedMs >= startupDialog.BOOT_WINDOW_MS);
  });

  it('a pane that cannot be read is not assumed gone while tmux does not say so', async () => {
    startupDialog._internal.probeSession = () => ({ answered: false, live: false, cause: 'tmux-unreachable' });
    play([new Error('tmux did not answer')]);
    assert.equal((await watch()).outcome, 'timeout');
  });

  it('never rejects, even when recording the dialog throws', async () => {
    play([TRUST_DIALOG]);
    const res = await startupDialog.watch({
      tmuxName: 't', engineProfile: CLAUDE, answerWindowMs: 2000,
      onDialog: () => { throw new Error('store is closed'); }
    });
    assert.equal(res.outcome, 'unanswered');
  });
});



/**
 * Which TangleClaw send ended the reported sessions.
 *
 * The server log of the first reported launch (session 1352, 2026-10-06) shows
 * the prime paste clearing "a draft" of one row and 8 characters from the
 * prompt 2.1 s after launch, and the pane gone 6.5 s later. These tests pin
 * each launch-time sender against the captured dialog: the senders behind the
 * shared idle gate refuse it, and the blind paste's prompt clear reads the
 * dialog's selected option as exactly that draft before typing over it.
 */
describe('each launch-time sender, against the dialog (#2128)', () => {
  const medusaWake = require('../lib/medusa-wake');
  const WAKE = Object.freeze({
    busyMarker: CLAUDE.capabilities.wake.busyMarker,
    promptRe: new RegExp(CLAUDE.capabilities.wake.promptPattern),
    promptGlyph: CLAUDE.capabilities.wake.promptGlyph,
    promptPad: CLAUDE.capabilities.wake.promptPad,
    placeholderSgr: CLAUDE.capabilities.wake.placeholderSgr,
    idleMarker: CLAUDE.capabilities.wake.idleMarker
  });
  const SELECTED = TRUST_DIALOG.find((row) => row.includes('No,'));

  it('the idle gate the kickoff, the wake nudge and the unready nudge share refuses the dialog', () => {
    // Wherever the terminal cursor rests: unknown, on the selected option, or below the footer.
    for (const cursor of [null, { x: 1, y: 12, line: SELECTED }, { x: 9, y: 12, line: SELECTED }, { x: 0, y: 16, line: '' }]) {
      let state = {};
      for (let tick = 0; tick < 4; tick++) {
        state = medusaWake.assessSessionIdle({ lines: TRUST_DIALOG, profile: WAKE, cursor, prevDigest: state.digest, idleTicks: state.idleTicks });
      }
      assert.equal(state.idle, false, `cursor ${JSON.stringify(cursor && cursor.x)}`);
      assert.ok(['no-prompt', 'composer-has-input'].includes(state.reason), state.reason);
    }
  });

  it('the paste\'s prompt clear reads the selected option as a one-row, 8-character draft: the log\'s signature', () => {
    // The reading does not depend on where along the row the cursor rests, only
    // on its being past the glyph: just after it, or at the end of the text.
    for (const x of [2, 11]) {
      const draft = medusaWake.readComposerDraft(TRUST_DIALOG, { x, y: 12, line: SELECTED }, WAKE);
      assert.equal(draft.state, 'draft', `cursor column ${x}`);
      assert.equal(draft.text, 'No, exit');
      assert.equal(draft.text.length, 8);
      assert.equal(draft.rows, 1);
    }
  });

  describe('every sender that injects is refused at the dialog', () => {
    let base;
    let project;
    let session;
    let typed;
    const real = { hasSession: tmux.hasSession, capturePane: tmux.capturePane, sendKeys: tmux.sendKeys, probeSession: tmux.probeSession };

    before(() => {
      base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-startup-dialog-senders-'));
      store._setBasePath(base);
      store.init();
      startupDialog.reset();
      project = store.projects.create({ name: 'sender-proj', path: path.join(base, 'sender-proj'), engine: 'claude' });
      session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'sender-proj' });
      tmux.hasSession = () => true;
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.capturePane = () => served(TRUST_DIALOG);
      tmux.sendKeys = (name, text) => { typed.push(text); };
    });

    beforeEach(() => { typed = []; });

    after(() => {
      Object.assign(tmux, real);
      try { store.close(); } catch { /* already closed */ }
      fs.rmSync(base, { recursive: true, force: true });
      startupDialog.reset();
    });

    const SENDERS = {
      'the launch kickoff': () => launchKickoff._internal.inject('sender-proj', 'read your launch context', {}),
      'the unready nudge': () => require('../lib/launch-unready')._internal.inject('sender-proj', 'run tc start next', {}),
      'the switchboard wake': () => medusaWake._internal.injectCommand('sender-proj', 'you have mail', { sessionId: session.id, controlExempt: 'medusa-wake' }),
      'the wrap hand-back': () => require('../lib/wrap-handback')._internal.inject('sender-proj', 'wrap finished', {}),
      'a command sent over the API': () => sessions.injectCommandAsync('sender-proj', 'ls')
    };

    for (const [name, send] of Object.entries(SENDERS)) {
      it(`${name} types nothing and is told why`, async () => {
        const res = await send();
        assert.equal(res.ok, false);
        assert.match(res.error, /^trust_required: /);
        assert.deepEqual(typed, []);
      });
    }
  });
});


/**
 * The floor under every sender: the pane writer itself.
 *
 * The check a sender makes before typing only protects the senders that make
 * it. Two that type a line ending in Enter did not (the wrap's content prompt
 * and the /critic action), so the refusal also sits in `tmux.sendKeys`, where
 * every typed send converges.
 */
describe('the pane writer refuses a declared dialog (#2128)', () => {
  const realCheck = startupDialog.check;
  let base;
  // #3349: this block's real panes live on a private tmux server, never the
  // host's shared default one (where concurrent suite files and, on a
  // developer's machine, the live fleet's own sessions also live).
  const sandbox = createTmuxSandbox();

  before(() => {
    sandbox.start();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-startup-dialog-writer-'));
    store._setBasePath(base);
    store.init();
  });

  afterEach(() => { startupDialog.check = realCheck; });

  after(() => {
    startupDialog.check = realCheck;
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(base, { recursive: true, force: true });
    sandbox.stop();
  });

  // A real pane, as `test/tmux-draft-capture.test.js` uses: the writer asks tmux
  // itself whether the session exists, so there is nothing to stub in its place.
  const PANE = uniqueSessionName('startup_dialog_writer');
  // #3349: how long a real pane is given to reach a state before the test
  // fails. Generous for a loaded host; a pass returns as soon as it holds.
  const PANE_WAIT_MS = 10000;
  const pause = () => require('node:child_process').execFileSync('sleep', ['0.1']);
  /**
   * Poll the pane until `ready()` holds, failing the test with `what` once
   * {@link PANE_WAIT_MS} has passed (#3349: a fixed sleep raced a loaded host).
   * @param {() => boolean} ready
   * @param {string} what - What was being waited for.
   * @returns {void}
   */
  const waitForPane = (ready, what) => {
    const deadline = Date.now() + PANE_WAIT_MS;
    while (!ready()) {
      if (Date.now() >= deadline) assert.fail(`timed out after ${PANE_WAIT_MS}ms waiting for ${what}`);
      pause();
    }
  };
  const capture = () => tmux.capturePane(PANE, { full: true }).lines.join('\n');
  // Ready once its shell has drawn a prompt: the first read a test makes is of
  // a pane that has started, never of one still spawning.
  const openPane = () => {
    tmux.createSession(PANE, { command: 'exec bash --norc --noprofile' });
    waitForPane(() => capture().trim() !== '', 'the pane\'s shell to draw its prompt');
  };
  // For "nothing was typed": absence cannot be polled for, so the pane is
  // given a moment to show anything it was sent before it is read.
  const paneText = () => {
    require('node:child_process').execSync('sleep 0.3');
    return capture();
  };
  /**
   * The pane's text once `re` shows in it (#3349): a send is read as soon as
   * it lands, and only fails the test if it never does.
   * @param {RegExp} re
   * @returns {string}
   */
  const paneTextOnce = (re) => {
    waitForPane(() => re.test(capture()), `${re} to show in the pane`);
    return capture();
  };

  it('the synchronous cursor read says whether the cursor is shown, on a real pane', () => {
    try {
      openPane();
      assert.equal(tmux.cursorInfo(PANE).visible, true, 'a shell shows its cursor');
      require('node:child_process').execSync(`tmux send-keys -t '=${PANE}:' 'tput civis' Enter`);
      waitForPane(() => tmux.cursorInfo(PANE).visible === false, 'tmux to report the cursor hidden');
      assert.equal(tmux.cursorInfo(PANE).visible, false, 'and tmux reports it hidden once the program hides it');
    } finally {
      try { tmux.killSession(PANE); } catch { /* already gone */ }
    }
  });

  it('throws STARTUP_DIALOG, naming the dialog, and types nothing', () => {
    try {
      openPane();
      let asked = null;
      startupDialog.check = (session, profile) => {
        asked = { session, engine: profile && profile.id };
        return { declared: true, dialog: { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' }, suspect: null, clear: false, unread: null };
      };
      assert.throws(() => tmux.sendKeys(PANE, 'SHOULD-NOT-PASTE', { enter: true, engineId: 'claude' }), (err) => {
        assert.equal(err.code, 'STARTUP_DIALOG');
        assert.equal(err.startupDialog.code, 'trust_required');
        assert.match(err.message, /^trust_required: nothing was typed into the session, because of its engine's folder trust dialog \(it is on screen\)/);
        return true;
      });
      assert.deepEqual(asked, { session: PANE, engine: 'claude' });
      assert.doesNotMatch(paneText(), /SHOULD-NOT-PASTE/);
    } finally {
      try { tmux.killSession(PANE); } catch { /* already gone */ }
    }
  });

  it('a stored blocker the read did not clear stops a real send through the writer', () => {
    const p = store.projects.create({ name: 'writer-proj', path: path.join(base, 'writer-proj'), engine: 'claude' });
    try {
      openPane();
      const session = store.sessions.start({ projectId: p.id, engineId: 'claude', tmuxSession: PANE });
      store.sessions.setLaunchBlocker(session.id, { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' });
      startupDialog.check = () => ({ declared: true, dialog: null, suspect: null, clear: false, unread: 'the pane read came back empty' });
      assert.throws(() => tmux.sendKeys(PANE, 'SHOULD-NOT-PASTE', { enter: true, engineId: 'claude' }), (err) => {
        assert.equal(err.code, 'STARTUP_DIALOG');
        assert.match(err.message, /^trust_required: .*its pane could not be read/);
        return true;
      });
      assert.doesNotMatch(paneText(), /SHOULD-NOT-PASTE/);
      // The same unread pane with no blocker standing is an ordinary send.
      store.sessions.clearLaunchBlocker(session.id);
      tmux.sendKeys(PANE, 'echo NOW-PASTED', { enter: false, engineId: 'claude' });
      assert.match(paneTextOnce(/NOW-PASTED/), /NOW-PASTED/);
    } finally {
      try { tmux.killSession(PANE); } catch { /* already gone */ }
    }
  });

  it('with no dialog on the pane the send goes through', () => {
    try {
      openPane();
      startupDialog.check = () => ({ declared: true, dialog: null, suspect: null, clear: true, unread: null });
      tmux.sendKeys(PANE, 'echo DID-PASTE', { enter: false, engineId: 'claude' });
      assert.match(paneTextOnce(/DID-PASTE/), /DID-PASTE/);
    } finally {
      try { tmux.killSession(PANE); } catch { /* already gone */ }
    }
  });

  it('a check that cannot be made STOPS a send that names its engine (A160 R12, reversing the A146 expectation)', () => {
    // This test used to assert the opposite: under A146 a look that threw was
    // "not this send's problem" and the text was pasted. The Architect's ruling
    // R12 reverses it: typing on no reading at all is the fault this whole
    // mechanism exists to prevent.
    try {
      openPane();
      startupDialog.check = () => { throw new Error('profiles unreadable'); };
      assert.throws(() => tmux.sendKeys(PANE, 'echo MUST-NOT-PASTE', { enter: false, engineId: 'claude' }), (err) => {
        assert.equal(err.code, 'STARTUP_DIALOG');
        assert.equal(err.startupDialog.code, startupDialog.DECLARATION_UNREADABLE);
        assert.match(err.message, /^startup_dialogs_unreadable: nothing was typed into the session\. The check TangleClaw makes before typing into this session could not be completed \(profiles unreadable\)/);
        assert.match(err.message, /Send it again: the check is made afresh each time/);
        return true;
      });
      assert.doesNotMatch(paneText(), /MUST-NOT-PASTE/);
    } finally {
      try { tmux.killSession(PANE); } catch { /* already gone */ }
    }
  });

  it('control: a send that names NO engine is not looked up at all, so a failing check cannot stop it', () => {
    try {
      openPane();
      startupDialog.check = () => { throw new Error('profiles unreadable'); };
      tmux.sendKeys(PANE, 'echo STILL-PASTED', { enter: false });
      assert.match(paneTextOnce(/STILL-PASTED/), /STILL-PASTED/);
    } finally {
      try { tmux.killSession(PANE); } catch { /* already gone */ }
    }
  });

  it('every caller of the pane writer names the session\'s engine, which is what arms the check', () => {
    const lib = path.join(__dirname, '..', 'lib');
    const files = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js') && full !== path.join(lib, 'tmux.js')) files.push(full);
      }
    })(lib);
    const unarmed = [];
    let calls = 0;
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const re = /\bsendKeys(?:Async)?\(/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const lineStart = src.lastIndexOf('\n', m.index) + 1;
        const line = src.slice(lineStart, src.indexOf('\n', m.index));
        // A comment, a declaration, or a seam that only forwards to the writer is not a call that types.
        if (/^\s*(\/\/|\*)/.test(line) || /=>\s*require\(/.test(line) || /function\s+sendKeys/.test(line)) continue;
        calls += 1;
        // The call's own argument list, by bracket matching.
        let depth = 0;
        let end = m.index + m[0].length - 1;
        for (let i = end; i < src.length; i++) {
          if (src[i] === '(') depth += 1;
          else if (src[i] === ')' && --depth === 0) { end = i; break; }
        }
        if (!/\bengineId\b/.test(src.slice(m.index, end))) unarmed.push(`${path.relative(lib, file)}: ${line.trim()}`);
      }
    }
    assert.ok(calls >= 5, `expected to find the known senders, found ${calls}`);
    assert.deepEqual(unarmed, [], 'a typed send that does not name its engine is not checked for a startup dialog');
  });
});
});
