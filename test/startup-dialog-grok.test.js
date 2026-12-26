'use strict';

/**
 * Grok's start (#4271): its folder question, the answer, and its prompt.
 *
 * Grok draws a frame around its input line and writes the model's name into the
 * bottom border. The start check knew neither, so an answered question never
 * counted as answered and the start text was not typed. The screens are whole
 * panes captured from Grok 1.0.116 (`fixtures/grok-panes`).
 */

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const startupDialog = require('../lib/startup-dialog');
const medusaWake = require('../lib/medusa-wake');
const store = require('../lib/store');
const tmux = require('../lib/tmux');
const sessions = require('../lib/sessions');
const launchKickoff = require('../lib/launch-kickoff');
const launchBootstrap = require('../lib/launch-bootstrap');

require('./_tmux-guard').installTmuxGuard();
// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();

const { panes } = require('./fixtures/grok-panes/grok-1.0.116.json');
const GROK = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'grok.json'), 'utf8'));
const DIALOGS = startupDialog.declared(GROK);
const WAKE = medusaWake._buildWakeProfiles([GROK]).grok;
const AT_REST = ['home', 'afterTurn', 'afterTurn80x24'];

/** The cursor of a captured pane. @param {string} name @param {boolean|null} [visible] @returns {object} */
const cursorOf = (name, visible = true) => ({ ...panes[name].cursor, visible });
/** @param {string[]} rows @param {object|null} [cursor] @returns {object} */
const classify = (rows, cursor = null) => startupDialog.classify(rows, DIALOGS, WAKE, cursor);
/** The row of the input line. @param {string[]} rows @returns {number} */
const inputRow = (rows) => rows.findLastIndex((row) => /^\s*│ ❯/.test(row));

describe('Grok\'s prompt in its frame (#4271)', () => {
  for (const name of AT_REST) {
    it(`${name}: the empty input line is the prompt, with and without a cursor reading`, () => {
      const { rows } = panes[name];
      for (const cursor of [null, cursorOf(name), cursorOf(name, false), cursorOf(name, null)]) {
        assert.equal(classify(rows, cursor).state, 'clear');
        assert.equal(startupDialog.assessBoot(rows, DIALOGS, WAKE, cursor).state, 'clear');
      }
    });
  }

  it('the folder question is the declared dialog, and no prompt', () => {
    const seen = classify(panes.trust.rows, cursorOf('trust'));
    assert.deepEqual([seen.state, seen.dialog.code], ['dialog', 'trust_required']);
  });

  for (const name of ['draft', 'menu', 'modelMenu']) {
    it(`${name}: text in the input line is never the prompt at rest, wherever the cursor is said to be`, () => {
      const { rows } = panes[name];
      for (const cursor of [null, cursorOf(name), cursorOf(name, false), cursorOf(name, null)]) {
        assert.equal(classify(rows, cursor).state, 'noncomposer');
        assert.equal(startupDialog.assessBoot(rows, DIALOGS, WAKE, cursor).state, 'undecided');
      }
      assert.equal(classify(rows, cursorOf(name)).selector, false, 'a shown cursor behind typed text is a draft, not a selected option');
    });
  }

  /** A captured pane whose transcript quotes the folder question. @param {string} name @returns {string[]} */
  const quoting = (name) => [...panes[name].rows.slice(0, 28), ...panes.trust.rows.slice(18, 26), ...panes[name].rows.slice(28)];

  it('a half-typed text below a quoted question is a draft in its box, not a question half drawn', () => {
    assert.equal(classify(quoting('draft'), cursorOf('draft')).state, 'noncomposer');
  });

  it('a question quoted in the transcript above the prompt is history; one drawn below it is live', () => {
    assert.equal(classify(quoting('home')).state, 'clear');
    const below = [...panes.home.rows, ...panes.trust.rows];
    assert.equal(classify(below).state, 'dialog');
  });

  it('an old question above the prompt does not complete a half-drawn one below it', () => {
    const half = [...panes.trust.rows, ...panes.home.rows, '   Yes, proceed   y'];
    assert.equal(classify(half).state, 'partial');
  });

  it('a frame around a row that is not led by the frame\'s own side is no input line, so the question above it stays live', () => {
    const framed = ['  ╭──────────╮', '  ❯ an option', '  ╰─ x ─────╯'];
    assert.equal(classify([...panes.trust.rows, ...framed, '   Yes, proceed   y']).state, 'dialog');
  });

  describe('only the measured frame counts', () => {
    /** The home screen with one row changed. @param {number} offset - From the input row @param {function(string): string} change @returns {object} */
    const changed = (offset, change) => {
      const rows = panes.home.rows.slice();
      const i = inputRow(rows) + offset;
      rows[i] = change(rows[i]);
      return classify(rows);
    };
    for (const [name, offset, change] of [
      ['a bottom border without its label', 1, (r) => r.replace(/ Grok.*approve /, '─')],
      ['another model\'s name in it', 1, (r) => r.replace('Grok 4.7 (high)', 'Grok 5 Fast')]
    ]) {
      it(`${name}: still the prompt`, () => assert.equal(changed(offset, change).state, 'clear'));
    }
    for (const [name, offset, change] of [
      ['plain text below', 1, () => '  Go on'],
      ['a bottom border one column to the right', 1, (r) => ` ${r}`],
      ['a bottom border cut off at its right end', 1, (r) => r.slice(0, -1)],
      ['a bottom border cut off at its left end', 1, (r) => r.replace('╰─', '  ')],
      ['no border above', -1, () => ''],
      ['a labelled border above', -1, (r) => r.replace('╭───', '╭─ x')],
      ['a border above one column to the right', -1, (r) => ` ${r}`]
    ]) {
      it(`${name}: not the prompt`, () => assert.notEqual(changed(offset, change).state, 'clear'));
    }
  });
});

describe('a Grok launch at its folder question (#4271)', () => {
  const real = {
    hasSession: tmux.hasSession, capturePane: tmux.capturePane, sendKeys: tmux.sendKeys, sendRawKey: tmux.sendRawKey,
    probeSession: tmux.probeSession, cursorInfo: tmux.cursorInfo, bootstrap: launchBootstrap.bootstrap, kickoff: launchKickoff.kickoff
  };
  const seams = { ...startupDialog._internal };
  const PROFILE = { ...GROK, launch: { ...GROK.launch, startupDelay: 1 } };
  let base;
  let project;
  let typed;
  let pane;
  let counter = 0;
  let finished;

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-startup-dialog-grok-'));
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
    const dir = path.join(base, `grok-${counter}`);
    fs.mkdirSync(dir, { recursive: true });
    project = store.projects.create({ name: `grok-${counter}`, path: dir, engine: 'grok' });
    typed = [];
    pane = 'trust';
    tmux.hasSession = () => true;
    tmux.probeSession = () => ({ answered: true, live: true, cause: null });
    tmux.capturePane = () => ({ lines: panes[pane].rows, alternateScreen: true });
    tmux.cursorInfo = () => cursorOf(pane);
    tmux.sendKeys = (session, text) => { typed.push(text); };
    tmux.sendRawKey = (session, key) => { typed.push(`key ${key}`); if (pane === 'trust' && key === 'y') pane = 'home'; };
    startupDialog._internal.capturePane = async () => ({ lines: panes[pane].rows, cursor: cursorOf(pane) });
    startupDialog._internal.settleSync = () => {};
    startupDialog._internal.sleep = () => new Promise((resolve) => setTimeout(resolve, 5));
    launchKickoff.kickoff = async () => 'sent';
    finished = new Promise((resolve) => { launchBootstrap.bootstrap = () => { resolve(); return Promise.resolve({ code: 'legacy-recorded' }); }; });
  });

  afterEach(() => {
    const { bootstrap, kickoff, ...pane_ } = real;
    Object.assign(tmux, pane_);
    launchBootstrap.bootstrap = bootstrap;
    launchKickoff.kickoff = kickoff;
    Object.assign(startupDialog._internal, seams);
  });

  /** Start a session as a launch does. @returns {object} The session row */
  const launch = () => {
    const s = store.sessions.start({ projectId: project.id, engineId: 'grok', tmuxSession: `grok-${counter}` });
    sessions._deferEngineInit(s.tmuxSession, project.name, 'grok', PROFILE, 'the start text', null, false, null, null, { sessionId: s.id, projectId: project.id, hasSequence: true });
    return s;
  };
  /** Wait until the launch's sends are made. @returns {Promise<void>} */
  const settle = async () => {
    // Bounded: a launch that never sees the prompt would otherwise wait out the whole answer window here.
    let late;
    const limit = new Promise((_, reject) => { late = setTimeout(() => reject(new Error(`the launch made no sends; typed so far: ${JSON.stringify(typed)}`)), 5000); });
    try { await Promise.race([finished, limit]); } finally { clearTimeout(late); }
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it('answered by the project\'s own switch: `y` once, then the start text, and later sends go through', async () => {
    store.projectConfig.save(project.path, { ...store.projectConfig.load(project.path), acceptFolderTrust: true });
    const s = launch();
    await settle();
    assert.deepEqual(typed.filter((t) => t === 'key y' || t === 'the start text'), ['key y', 'the start text']);
    assert.equal(store.sessions.get(s.id).launchBlocker, null);
    assert.equal(startupDialog.withholdFor(startupDialog.check(s.tmuxSession, GROK), null, { launchSend: true }), null);
  });

  it('answered by hand: nothing is typed until then, and the start text after it', async () => {
    const s = launch();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(typed, []);
    assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
    pane = 'home';
    await settle();
    assert.deepEqual(typed.filter((t) => t === 'the start text'), ['the start text']);
    assert.equal(store.sessions.get(s.id).launchBlocker, null);
  });
});
