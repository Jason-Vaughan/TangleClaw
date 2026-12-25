'use strict';

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { setLevel, setConsoleStream } = require('../lib/logger');

setLevel('error');

const startupDialog = require('../lib/startup-dialog');
const store = require('../lib/store');
const tmux = require('../lib/tmux');
const sessions = require('../lib/sessions');
const launchKickoff = require('../lib/launch-kickoff');
const { uniqueSessionName } = require('./_tmux-session-names');
const launchBootstrap = require('../lib/launch-bootstrap');
const fixtures = require('./_startup-dialog-fixtures');

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();
const { CLAUDE, TRUST_DIALOG, at, served, COMPOSER, QUOTING_SESSION, REAL_SEAMS } = fixtures;

describe('startup dialogs — the session keeps its blocker: a later send (#2128)', () => {

describe('the session keeps its blocker (#2128)', () => {
  let base;
  let project;
  const realProbe = tmux.probeSession;
  const realHas = tmux.hasSession;
  const realCapture = tmux.capturePane;
  const realSendKeys = tmux.sendKeys;
  const realSendRaw = tmux.sendRawKey;
  const realKickoff = launchKickoff.kickoff;
  const realBootstrap = launchBootstrap.bootstrap;
  const realWatch = startupDialog.watch;
  let typed;
  let kicked;
  let launchFinished;
  let counter = 0;

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-startup-dialog-'));
    store._setBasePath(base);
    store.init();
  });

  after(() => {
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(base, { recursive: true, force: true });
  });

  beforeEach(() => {
    counter += 1;
    const name = `trust-proj-${counter}`;
    project = store.projects.create({ name, path: path.join(base, name), engine: 'claude' });
    typed = [];
    kicked = [];
    tmux.sendKeys = (session, text) => { typed.push({ session, text }); };
    tmux.sendRawKey = (session, key) => { typed.push({ session, key }); };
    launchKickoff.kickoff = (args) => { kicked.push(args); return Promise.resolve('sent'); };
    // The bootstrap reads a real pane; it is not the subject here, and left
    // real it runs its reads inside the next test's window.
    // It is also the LAST thing a launch's deferred init schedules, after the
    // pre-keys, the paste and the kickoff, so its call is the signal that the
    // launch has finished: a test waits on that, never on a guessed delay.
    launchFinished = null;
    launchBootstrap.bootstrap = () => {
      if (launchFinished) launchFinished();
      return Promise.resolve({ code: 'legacy-recorded' });
    };
  });

  afterEach(() => {
    tmux.probeSession = realProbe;
    tmux.hasSession = realHas;
    tmux.capturePane = realCapture;
    tmux.sendKeys = realSendKeys;
    tmux.sendRawKey = realSendRaw;
    launchKickoff.kickoff = realKickoff;
    launchBootstrap.bootstrap = realBootstrap;
    startupDialog.watch = realWatch;
    Object.assign(startupDialog._internal, REAL_SEAMS);
    const active = store.sessions.getActive(project.id);
    if (active) store.sessions.markCrashed(active.id, 'test cleanup');
  });

  const start = () => store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: `t-${counter}` });
  const BLOCKER = Object.freeze({ code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude' });
  /** Let promise continuations and zero-delay timers that are already queued run. */
  const turns = async (n = 4) => {
    for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
  };


  describe('a later send is refused while the dialog is up', () => {
    let pane;

    beforeEach(() => {
      tmux.hasSession = () => true;
      tmux.capturePane = () => served(pane);
    });

    it('refuses with the named code, types nothing, and records the blocker', () => {
      const s = start();
      pane = TRUST_DIALOG;
      const res = sessions.injectCommand(project.name, 'tc start next');
      assert.equal(res.ok, false);
      assert.match(res.error, /^trust_required: /);
      assert.match(res.error, /nothing was typed into the session, because of its engine's folder trust dialog \(it is on screen\)/);
      assert.equal(res.startupDialog.code, 'trust_required');
      assert.deepEqual(typed, []);
      assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      // A second refusal does not log the same blocker again.
      sessions.injectCommand(project.name, 'tc start next');
      assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' }).length, 1);
    });

    it('once the operator has answered, the stale blocker is cleared and the send goes through', () => {
      const s = start();
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      pane = COMPOSER;
      const res = sessions.injectCommand(project.name, 'tc start next');
      assert.deepEqual(res, { ok: true, error: null });
      assert.deepEqual(typed.map((t) => t.text), ['tc start next']);
      assert.equal(store.sessions.get(s.id).launchBlocker, null);
    });

    it('a refusal the pane writer makes on its own second read keeps its name for the caller', () => {
      // The dialog finishes drawing between injectCommand's read and the writer's.
      start();
      pane = COMPOSER;
      tmux.sendKeys = () => {
        const err = new Error('trust_required: nothing was typed into the session');
        err.code = 'STARTUP_DIALOG';
        err.startupDialog = { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' };
        throw err;
      };
      const res = sessions.injectCommand(project.name, 'ls');
      assert.equal(res.ok, false);
      assert.equal(res.startupDialog.code, 'trust_required', 'so the command route answers 409, not 500');
    });

    describe('a trust_required raised somewhere else is not this blocker', () => {
      // Live on 2026-10-07 (session 1363, Codex 0.156.1, a project directory
      // renamed that day): the native startup fire was refused `trust_required`
      // from Codex's own config, twice, while the pane showed Codex's ordinary
      // prompt and no dialog. That refusal is a fire-row fact from another
      // mechanism. The session's launch blocker is set only from what the pane
      // shows, so a refusal like that one can neither store it nor make it stick.
      const CODEX = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'codex.json'), 'utf8'));
      const CODEX_AT_REST = ['', '› Ask Codex to do anything', '', '  gpt-6-sol high · 100% left'];

      it('a Codex session at its ordinary prompt has no blocker, takes its sends, and its pane is not even read for one', () => {
        const s = store.sessions.start({ projectId: project.id, engineId: 'codex', tmuxSession: `t-codex-${counter}` });
        const realGet = store.engines.get;
        store.engines.get = (id) => (id === 'codex' ? CODEX : realGet(id));
        let reads = 0;
        tmux.capturePane = () => { reads += 1; return { lines: CODEX_AT_REST, alternateScreen: false }; };
        tmux.probeSession = () => ({ answered: true, live: true, cause: null });
        try {
          // #2221 deliberately does NOT converge `launch.guardedDialogs` into
          // `resolve`/`declared`: lib/sessions.js#_deferEngineInit branches
          // its whole launch path on this being empty for a profile with no
          // capabilities.startupDialogs (Codex's shape), to reach its own,
          // separately tested #2223 readiness-gate instead of this module's
          // boot watch, which has no measured composer evidence for Codex.
          assert.deepEqual(startupDialog.declared(CODEX), [], 'precondition: Codex declares no startup dialog here');
          const res = sessions.injectCommand(project.name, 'tc start next', { sessionId: s.id });
          assert.deepEqual(res, { ok: true, error: null });
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'codex'), null);
          assert.equal(store.sessions.get(s.id).launchBlocker, null);
          assert.equal(reads, 0, 'no declaration, so no pane read was made on its account');
          assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' }).length, 0);
        } finally {
          store.engines.get = realGet;
          store.sessions.kill(s.id, 'test cleanup');
        }
      });

      it('nothing but a pane read can record the blocker: its only writers are the boot watch and the reconcile', () => {
        const lib = path.join(__dirname, '..', 'lib');
        const writers = [];
        (function walk(dir) {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            // The store defines the method (the facade, and lib/store/sessions.js
            // where the sessions domain lives); a writer is anything that calls it
            // from outside those two files, other store modules included.
            if (!entry.name.endsWith('.js') || full === path.join(lib, 'store.js') || full === path.join(lib, 'store', 'sessions.js')) continue;
            const src = fs.readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
            const n = (src.match(/\bsetLaunchBlocker\(/g) || []).length;
            if (n) writers.push(`${path.relative(lib, full)}:${n}`);
          }
        })(lib);
        assert.deepEqual(writers, ['sessions.js:2'],
          'a new writer of the launch blocker must be one that has just read the dialog off the pane');
        const sessionsSrc = fs.readFileSync(path.join(lib, 'sessions.js'), 'utf8');
        // Both writers pass the dialog a pane read returned, never a code from elsewhere.
        assert.match(sessionsSrc, /setLaunchBlocker\(session\.id, \{ \.\.\.seen\.dialog, engineId \}\)/);
        assert.match(sessionsSrc, /setLaunchBlocker\(sessionId, \{ \.\.\.dialog, engineId \}\)/);
      });

      it('a blocker that was recorded for a pane now at its prompt is cleared by the next look: it cannot stick', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        pane = COMPOSER;
        tmux.probeSession = () => ({ answered: true, live: true, cause: null });
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker, null, 'so the badge and banner have nothing to show');
        assert.deepEqual(sessions.injectCommand(project.name, 'tc start next'), { ok: true, error: null });
      });
    });

    it('false positive: a session quoting the dialog still takes its input', () => {
      start();
      pane = QUOTING_SESSION;
      assert.equal(sessions.injectCommand(project.name, 'hello').ok, true);
      assert.equal(typed.length, 1);
    });

    it('a pane that cannot be read refuses nothing when no blocker stands', () => {
      start();
      tmux.capturePane = () => { throw new Error('tmux did not answer'); };
      assert.equal(sessions.injectCommand(project.name, 'hello').ok, true);
    });

    describe('a stored blocker withholds every send until a positive prompt reading clears it', () => {
      // The dialog may still be up on a pane this read could not vouch for,
      // and one Enter into it ends the session.
      const NOT_CLEAR = {
        'the pane cannot be read': () => { throw new Error('tmux did not answer'); },
        'the read comes back empty': () => served([]),
        'the pane shows neither the dialog nor the prompt': () => served(['  Verifying your account…']),
        'the dialog is half-drawn': () => served(TRUST_DIALOG.slice(0, 13))
      };

      for (const [when, capture] of Object.entries(NOT_CLEAR)) {
        it(`when ${when}: a command over the API path is refused and the blocker stands`, () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          tmux.capturePane = capture;
          const res = sessions.injectCommand(project.name, 'tc start next');
          assert.equal(res.ok, false);
          assert.match(res.error, /^trust_required: nothing was typed into the session/);
          assert.equal(res.startupDialog.code, 'trust_required');
          assert.deepEqual(typed, []);
          assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
        });

        it(`when ${when}: the switchboard wake is refused too`, () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          tmux.capturePane = capture;
          const res = require('../lib/medusa-wake')._internal.injectCommand(project.name, 'you have mail', { sessionId: s.id, controlExempt: 'medusa-wake' });
          assert.equal(res.ok, false);
          assert.match(res.error, /^trust_required: /);
          assert.deepEqual(typed, []);
        });

        it(`when ${when}: the pane writer itself refuses a direct send`, () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          tmux.capturePane = capture;
          // The writer's own decision; a real pane is driven in the pane-writer block below.
          const refusal = tmux._startupDialogOn(s.tmuxSession, 'claude');
          assert.equal(refusal.code, 'trust_required');
          assert.match(refusal.why, /could not be read|neither that dialog nor the engine's prompt/);
        });
      }

      it('when the check itself fails: the writer still withholds, because the blocker stands', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        const realCheck = startupDialog.check;
        startupDialog.check = () => { throw new Error('profiles unreadable'); };
        try {
          // Architect ruling A160 R12 reverses what this pinned under A146: a failed
          // look no longer "stops nothing" when no blocker is stored. For a send that
          // names its engine with the store open it is refused either way, and a
          // stored blocker is named in the refusal as recorded and uncleared.
          const refusal = tmux._startupDialogOn(s.tmuxSession, 'claude');
          assert.equal(refusal.code, startupDialog.DECLARATION_UNREADABLE);
          assert.match(refusal.why, /could not be completed \(profiles unreadable\)/);
          assert.match(refusal.meaning, /A launch blocker is also recorded for this session and has not been cleared \(trust_required/);
          assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required', 'the record is untouched');
          store.sessions.clearLaunchBlocker(s.id);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, startupDialog.DECLARATION_UNREADABLE, 'and with no blocker a failed look is refused too (R12)');
          assert.equal(tmux._startupDialogOn(s.tmuxSession, null), null, 'a send that names no engine has nothing to look up and is unchanged');
        } finally {
          startupDialog.check = realCheck;
        }
      });

      it('when the session\'s own check throws: the API path is refused and the record stands', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        const realCheck = startupDialog.check;
        startupDialog.check = () => { throw new Error('profiles unreadable'); };
        try {
          const res = sessions.injectCommand(project.name, 'tc start next');
          assert.equal(res.ok, false);
          // A160 R12: refused as a failed look, with the stored blocker named as recorded.
          assert.match(res.error, /^startup_dialogs_unreadable: .*could not be completed \(profiles unreadable\)/);
          assert.match(res.error, /A launch blocker is also recorded for this session and has not been cleared \(trust_required/);
          assert.deepEqual(typed, []);
          tmux.probeSession = () => ({ answered: true, live: true, cause: null });
          assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
        } finally {
          startupDialog.check = realCheck;
        }
      });

      describe('when the stored blocker cannot be READ, it is not assumed absent', () => {
        // The record is the floor under the readings that fall short. A lookup
        // that throws is "unknown", and only a positive prompt reading may
        // then let a send through.
        let realLookup;
        beforeEach(() => {
          realLookup = store.sessions.getActiveByTmuxSession;
          store.sessions.getActiveByTmuxSession = () => { throw new Error('database is locked'); };
        });
        afterEach(() => { store.sessions.getActiveByTmuxSession = realLookup; });

        it('an unreadable pane refuses, and says the record could not be read, not that a dialog was seen', () => {
          const s = start();
          for (const capture of [
            () => { throw new Error('tmux did not answer'); },
            () => served([])
          ]) {
            tmux.capturePane = capture;
            const refusal = tmux._startupDialogOn(s.tmuxSession, 'claude');
            assert.equal(refusal.code, 'launch_blocker_unreadable');
            assert.equal(refusal.label, null);
            assert.match(refusal.why, /could not read whether a launch blocker is recorded for this session \(database is locked\)/);
            assert.doesNotMatch(startupDialog.refusalText(refusal), /trust|dialog/i, 'it claims no dialog');
          }
        });

        it('an undecided pane (neither dialog nor prompt) refuses the same way', () => {
          const s = start();
          tmux.capturePane = () => served(['  Verifying your account…']);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'launch_blocker_unreadable');
        });

        it('a dialog, or part of one, still withholds under its own name', () => {
          const s = start();
          tmux.capturePane = () => served(TRUST_DIALOG);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'trust_required');
          // Half-drawn, this shares its only visible marker with
          // bypass_permissions_confirm, so it withholds under the neutral,
          // unattributed code instead of guessing (#2205).
          tmux.capturePane = () => served(TRUST_DIALOG.slice(0, 13));
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'startup_screen_suspect');
        });

        it('only a positive prompt reading lets the send through', () => {
          const s = start();
          tmux.capturePane = () => served(COMPOSER);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null);
          tmux.capturePane = () => served(QUOTING_SESSION);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null, 'a prompt below quoted dialog text is positive too');
          tmux.capturePane = () => served(['❯', 'No, exit']);
          assert.notEqual(tmux._startupDialogOn(s.tmuxSession, 'claude'), null, 'a prompt ABOVE a marker is not');
        });

        it('a send that names no engine, or an engine with no declared dialog, cannot be positively read, so it is refused', () => {
          const s = start();
          tmux.capturePane = () => served(COMPOSER);
          assert.equal(tmux._startupDialogOn(s.tmuxSession, null).code, 'launch_blocker_unreadable');
          assert.equal(tmux._startupDialogOn(s.tmuxSession, 'aider').code, 'launch_blocker_unreadable');
        });

        it('the real writer throws STARTUP_DIALOG with that code and types nothing', () => {
          const s = start();
          tmux.capturePane = () => served([]);
          tmux.sendKeys = realSendKeys;
          const unreadablePane = uniqueSessionName('startup_dialog_unreadable');
          tmux.hasSession = realHas;
          tmux.createSession(unreadablePane, { command: 'exec bash --norc --noprofile' });
          try {
            assert.throws(() => tmux.sendKeys(unreadablePane, 'SHOULD-NOT-PASTE', { enter: true, engineId: 'claude' }), (err) => {
              assert.equal(err.code, 'STARTUP_DIALOG');
              assert.equal(err.startupDialog.code, 'launch_blocker_unreadable');
              assert.match(err.message, /^launch_blocker_unreadable: nothing was typed into the session\. /);
              return true;
            });
            tmux.capturePane = realCapture;
            require('node:child_process').execSync('sleep 0.3');
            assert.doesNotMatch(tmux.capturePane(unreadablePane, { full: true }).lines.join('\n'), /SHOULD-NOT-PASTE/);
          } finally {
            try { tmux.killSession(unreadablePane); } catch { /* already gone */ }
          }
          assert.ok(s.id);
        });
      });

      describe('a lookup that SUCCEEDS and finds no session is a different fact: an ordinary send', () => {
        it('no active row for the pane, and the pane unread: not refused', () => {
          tmux.capturePane = () => served([]);
          assert.equal(store.sessions.getActiveByTmuxSession('nobody-holds-this-pane'), null, 'precondition: the lookup answers, with no row');
          assert.equal(tmux._startupDialogOn('nobody-holds-this-pane', 'claude'), null);
          assert.equal(tmux._startupDialogOn('nobody-holds-this-pane', null), null);
        });

        it('a process with no store open is its own explicit case, asked of the store, not inferred from a throw', () => {
          const realGetDb = store.getDb;
          const realLookup = store.sessions.getActiveByTmuxSession;
          let asked = 0;
          store.getDb = () => null;
          store.sessions.getActiveByTmuxSession = () => { asked += 1; throw new Error('Store not initialized'); };
          try {
            tmux.capturePane = () => served([]);
            assert.equal(tmux._startupDialogOn('standalone-pane', 'claude'), null);
            assert.equal(asked, 0, 'the lookup is not attempted, so nothing is inferred from its failure');
            tmux.capturePane = () => served(TRUST_DIALOG);
            assert.equal(tmux._startupDialogOn('standalone-pane', 'claude').code, 'trust_required', 'and a dialog on screen still withholds there');
          } finally {
            store.getDb = realGetDb;
            store.sessions.getActiveByTmuxSession = realLookup;
          }
        });
      });

      describe('a locked store gets one bounded retry and one diagnostic, and a failed lookup is still never "none" (#2206)', () => {
        // The shapes node:sqlite throws, as measured on Node v22: a second
        // connection holding an exclusive lock gives errcode 5.
        const sqliteError = (errcode, message) => Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode, errstr: message });
        const busy = () => sqliteError(5, 'database is locked');
        const ioerr = () => sqliteError(10, 'disk I/O error');
        const realLookup = store.sessions.getActiveByTmuxSession;
        const realWait = tmux._storedBlockerSeams.wait;
        let calls;
        let waits;
        let out;

        /** Stub the lookup with a script: each entry is thrown (an Error) or answered (anything else). */
        const scripted = (...steps) => {
          store.sessions.getActiveByTmuxSession = (name) => {
            const step = steps[Math.min(calls, steps.length - 1)];
            calls += 1;
            if (step instanceof Error) throw step;
            return step === REAL ? realLookup.call(store.sessions, name) : step;
          };
        };
        const REAL = Symbol('real lookup');
        const lines = (level) => out.split('\n').filter((l) => l.includes('Could not read the stored launch blocker') && l.includes(`[${level}]`));

        beforeEach(() => {
          calls = 0;
          waits = [];
          out = '';
          tmux._storedBlockerSeams.wait = (ms) => { waits.push(ms); };
          // A lookup that answers ends every condition an earlier test left open.
          tmux.readStoredLaunchBlocker('no-pane-at-all');
          assert.equal(tmux._storedBlockerConditionLog._size(), 0);
          setConsoleStream({ write: (chunk) => { out += chunk; } });
          setLevel('debug');
        });

        afterEach(() => {
          store.sessions.getActiveByTmuxSession = realLookup;
          tmux._storedBlockerSeams.wait = realWait;
          setLevel('error');
          setConsoleStream(null);
        });

        describe('T1: busy once, then the lookup answers', () => {
          it('the send gate gets the answer, after exactly two lookups, with no warning', () => {
            const s = start();
            scripted(busy(), null);
            tmux.capturePane = () => served(COMPOSER);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null);
            assert.equal(calls, 2);
            assert.deepEqual(waits, [tmux.STORED_BLOCKER_RETRY_WAIT_MS]);
            assert.equal(lines('WARN').length, 0);
          });

          it('a stored blocker found on the retry stands', () => {
            const s = start();
            scripted(busy(), { launchBlocker: BLOCKER });
            tmux.capturePane = () => served([]);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'trust_required');
            assert.equal(calls, 2);
          });

          it('the same on the launch path with no row to ask', () => {
            scripted(busy(), null);
            tmux.capturePane = () => served(COMPOSER);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null), null);
            assert.equal(calls, 2);
            calls = 0;
            scripted(busy(), { launchBlocker: BLOCKER });
            tmux.capturePane = () => served([]);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null).code, 'trust_required');
            assert.equal(calls, 2);
            assert.equal(lines('WARN').length, 0);
          });
        });

        describe('T2: busy twice, the retry is spent, and the answer is unknown, never "none"', () => {
          it('only a positive prompt reading sends; anything short of it refuses', () => {
            const s = start();
            scripted(busy());
            tmux.capturePane = () => served(COMPOSER);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null, 'A146: the prompt on screen is positive evidence');
            assert.equal(calls, 2, 'one try and one retry, no more');
            for (const pane of [[], ['  Verifying your account…']]) {
              tmux.capturePane = () => served(pane);
              const refusal = tmux._startupDialogOn(s.tmuxSession, 'claude');
              assert.equal(refusal.code, 'launch_blocker_unreadable');
              assert.match(refusal.why, /database is locked/);
            }
            tmux.capturePane = () => { throw new Error('tmux did not answer'); };
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'launch_blocker_unreadable');
            tmux.capturePane = () => served(TRUST_DIALOG);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'trust_required');
            tmux.capturePane = () => served(COMPOSER);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, null).code, 'launch_blocker_unreadable', 'an unnamed engine');
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'aider').code, 'launch_blocker_unreadable', 'an engine that declares no dialog');
          });
        });

        describe('T3: a failure that is not a lock is not retried', () => {
          for (const [name, make] of [['an SQLITE_IOERR', ioerr], ['a store that is not initialized', () => new Error('Store not initialized')]]) {
            it(`${name}: one lookup, no wait, and the same unknown answers`, () => {
              const s = start();
              scripted(make());
              tmux.capturePane = () => served([]);
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'launch_blocker_unreadable');
              assert.equal(calls, 1);
              assert.deepEqual(waits, []);
              tmux.capturePane = () => served(COMPOSER);
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null);
              tmux.capturePane = () => served(TRUST_DIALOG);
              assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'trust_required');
            });
          }
        });

        it('T4: a real exclusive lock on the store file is retried, refused while held, and resolved once released', () => {
          const s = start();
          tmux._storedBlockerSeams.wait = (ms) => { waits.push(ms); realWait(ms); };
          scripted(REAL);
          const holder = new DatabaseSync(path.join(base, 'tangleclaw.db'));
          try {
            holder.exec('BEGIN EXCLUSIVE');
            tmux.capturePane = () => served([]);
            const refusal = tmux._startupDialogOn(s.tmuxSession, 'claude');
            assert.equal(refusal.code, 'launch_blocker_unreadable');
            assert.match(refusal.why, /database is locked/);
            assert.equal(calls, 2);
            assert.deepEqual(waits, [tmux.STORED_BLOCKER_RETRY_WAIT_MS]);
            assert.equal(lines('WARN').length, 1);
            assert.match(lines('WARN')[0], /errorClass=SQLITE_BUSY/);
            assert.equal(tmux._storedBlockerConditionLog._size(), 1);
            holder.exec('ROLLBACK');
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null, 'the lock is gone, no blocker is stored, so the send goes through');
            assert.equal(tmux._storedBlockerConditionLog._size(), 0, 'the answered lookup resolved the condition');
          } finally {
            try { holder.exec('ROLLBACK'); } catch { /* already rolled back */ }
            holder.close();
          }
        });

        describe('T5: one diagnostic per incident and per error class', () => {
          it('repeated locked sends warn once, then debug; another class warns on its own; an answer re-arms both', () => {
            const s = start();
            tmux.capturePane = () => served([]);
            scripted(busy());
            for (let i = 0; i < 3; i++) tmux._startupDialogOn(s.tmuxSession, 'claude');
            assert.equal(lines('WARN').length, 1);
            assert.match(lines('WARN')[0], /errorClass=SQLITE_BUSY/);
            assert.match(lines('WARN')[0], /attempts=2/);
            assert.match(lines('WARN')[0], /pane=t-/);
            assert.equal(lines('DEBUG').length, 2);
            calls = 0;
            scripted(ioerr());
            tmux._startupDialogOn(s.tmuxSession, 'claude');
            assert.equal(lines('WARN').length, 2, 'a disk error during a lock is a new fault, not a repeat');
            assert.match(lines('WARN')[1], /errorClass=SQLITE_IOERR/);
            assert.match(lines('WARN')[1], /attempts=1/);
            assert.equal(tmux._storedBlockerConditionLog._size(), 2);
            store.sessions.getActiveByTmuxSession = realLookup;
            tmux._startupDialogOn(s.tmuxSession, 'claude');
            assert.equal(tmux._storedBlockerConditionLog._size(), 0);
            scripted(busy());
            tmux._startupDialogOn(s.tmuxSession, 'claude');
            assert.equal(lines('WARN').length, 3, 'the next incident is loud again');
          });

          it('the classes are a fixed list: anything else is "unknown", under one key', () => {
            const s = start();
            tmux.capturePane = () => served([]);
            const odd = [
              Object.assign(new Error('odd one'), { code: 'EWHATEVER1' }),
              Object.assign(new Error('odd two'), { code: 'EWHATEVER2' }),
              sqliteError(14, 'unable to open database file'),
              new Error('Store not initialized')
            ];
            for (const err of odd) {
              scripted(err);
              tmux._startupDialogOn(s.tmuxSession, 'claude');
              assert.ok(tmux._storedBlockerConditionLog._size() <= 1);
            }
            assert.equal(lines('WARN').length, 1);
            assert.match(lines('WARN')[0], /errorClass=unknown/);
            assert.equal(lines('DEBUG').length, 3);
            assert.ok(lines('DEBUG').every((l) => /errorClass=unknown/.test(l)));
            assert.ok(!/EWHATEVER/.test(lines('WARN')[0].replace(/error=.*$/, '')), 'a thrown code is never a class');
            calls = 0;
            scripted(sqliteError(10 | (3 << 8), 'disk I/O error'));
            tmux._startupDialogOn(s.tmuxSession, 'claude');
            assert.match(lines('WARN')[1], /errorClass=SQLITE_IOERR/, 'an extended code maps to its primary class');
            assert.equal(tmux._storedBlockerConditionLog._size(), 2);
          });
        });

        it('T6: the wait is the constant, and happens at most once per lookup', () => {
          const s = start();
          tmux.capturePane = () => served([]);
          assert.equal(tmux.STORED_BLOCKER_RETRY_WAIT_MS, 50);
          scripted(busy());
          tmux._startupDialogOn(s.tmuxSession, 'claude');
          assert.deepEqual(waits, [50]);
          tmux._startupDialogOn(s.tmuxSession, 'claude');
          assert.deepEqual(waits, [50, 50], 'one per lookup, never more');
          assert.equal(calls, 4);
        });

        describe('T7: the launch path with no row to ask gives the same answers', () => {
          it('busy twice: two lookups, unknown, and only a positive reading sends', () => {
            scripted(busy());
            tmux.capturePane = () => served([]);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null).code, 'launch_blocker_unreadable');
            assert.equal(calls, 2);
            tmux.capturePane = () => served(COMPOSER);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null), null);
            tmux.capturePane = () => served(TRUST_DIALOG);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null).code, 'trust_required');
          });

          it('a disk error: one lookup, unknown, the same answers', () => {
            scripted(ioerr());
            tmux.capturePane = () => served([]);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null).code, 'launch_blocker_unreadable');
            assert.equal(calls, 1);
            assert.deepEqual(waits, []);
            tmux.capturePane = () => served(COMPOSER);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null), null);
          });

          it('an id the store does not hold falls to the same lookup', () => {
            scripted(busy());
            tmux.capturePane = () => served([]);
            assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, { sessionId: 987654 }).code, 'launch_blocker_unreadable');
            assert.equal(calls, 2);
          });
        });

        it('T8: with no store open, the launch path still asks, is not retried, and withholds unless the prompt shows', () => {
          const realGetDb = store.getDb;
          store.getDb = () => null;
          try {
            scripted(new Error('Store not initialized'));
            tmux.capturePane = () => served([]);
            assert.equal(sessions._startupDialogAtSend('standalone-pane', CLAUDE, 'claude', project.name, null).code, 'launch_blocker_unreadable');
            assert.equal(calls, 1);
            assert.deepEqual(waits, []);
            tmux.capturePane = () => served(COMPOSER);
            assert.equal(sessions._startupDialogAtSend('standalone-pane', CLAUDE, 'claude', project.name, null), null);
          } finally {
            store.getDb = realGetDb;
          }
        });
      });

      it('the positive reading clears it and the send goes through', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => served(COMPOSER);
        assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude'), null, 'the writer sees the prompt');
        assert.deepEqual(sessions.injectCommand(project.name, 'tc start next'), { ok: true, error: null });
        assert.equal(store.sessions.get(s.id).launchBlocker, null);
      });
    });

    describe('a stored blocker stands when its declaration is lost', () => {
      // An operator's own profile can lose its declaration, or the lookup can
      // find no profile at all. Neither is evidence the dialog was answered.
      let realGet;
      beforeEach(() => { realGet = store.engines.get; });
      afterEach(() => { store.engines.get = realGet; });

      const LOST = {
        'the profile declares none now': () => ({ ...CLAUDE, capabilities: { ...CLAUDE.capabilities, startupDialogs: [] } }),
        'no profile is found': () => null
      };

      for (const [when, get] of Object.entries(LOST)) {
        it(`when ${when}: the API path, the wake and the pane writer all still refuse`, () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          pane = COMPOSER;
          store.engines.get = get;
          const viaApi = sessions.injectCommand(project.name, 'tc start next');
          assert.equal(viaApi.ok, false);
          const viaWake = require('../lib/medusa-wake')._internal.injectCommand(project.name, 'you have mail', { sessionId: s.id, controlExempt: 'medusa-wake' });
          assert.equal(viaWake.ok, false);
          if (when === 'no profile is found') {
            // A profile that cannot be fetched is refused in its own right, for
            // every sender. The recorded blocker is named in it as recorded and
            // uncleared, never as on screen.
            assert.match(viaApi.error, /^startup_dialogs_unreadable: .*engine profile "claude" is not available: the store returned no profile/);
            assert.match(viaApi.error, /A launch blocker is also recorded for this session and has not been cleared \(trust_required, the engine's folder trust dialog\); TangleClaw cannot tell from here whether that dialog is still on screen/);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, startupDialog.DECLARATION_UNREADABLE);
          } else {
            assert.match(viaApi.error, /^trust_required: .*declares no such dialog now/);
            assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'trust_required');
          }
          assert.deepEqual(typed, []);
          assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required', 'and the record is not cleared');
        });
      }

      it('a send that names no engine is refused by the writer too while the blocker stands', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        assert.equal(tmux._startupDialogOn(s.tmuxSession, null).code, 'trust_required');
        store.sessions.clearLaunchBlocker(s.id);
        assert.equal(tmux._startupDialogOn(s.tmuxSession, null), null, 'and is an ordinary send with none stored');
      });

      it('a status read does not clear it either', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.probeSession = () => ({ answered: true, live: true, cause: null });
        pane = COMPOSER;
        store.engines.get = LOST['the profile declares none now'];
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
      });
    });

    it('a stale composer above a half-drawn dialog does not clear a stored blocker or let a send through', () => {
      const s = start();
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      pane = ['❯', 'No, exit'];
      const res = sessions.injectCommand(project.name, 'tc start next');
      assert.equal(res.ok, false);
      assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'trust_required');
      assert.deepEqual(typed, []);
    });

    it('a first partial read followed by an empty re-read withholds the send, with no blocker stored', () => {
      const s = start();
      const reads = [TRUST_DIALOG.slice(0, 13), []];
      tmux.capturePane = () => served(reads.length > 1 ? reads.shift() : reads[0]);
      const res = sessions.injectCommand(project.name, 'hello');
      assert.equal(res.ok, false);
      assert.match(res.error, /^startup_screen_suspect: .*may still be drawing/);
      assert.deepEqual(typed, []);
      assert.equal(store.sessions.get(s.id).launchBlocker, null);
    });

    it('a half-drawn dialog withholds a send even with no blocker stored, and records none', () => {
      const s = start();
      tmux.capturePane = () => served(TRUST_DIALOG.slice(0, 13));
      const res = sessions.injectCommand(project.name, 'hello');
      assert.equal(res.ok, false);
      assert.match(res.error, /^startup_screen_suspect: .*part of it is on screen and it may still be drawing/);
      assert.deepEqual(typed, []);
      assert.equal(store.sessions.get(s.id).launchBlocker, null, 'a suspicion is not recorded as a dialog');
      assert.equal(tmux._startupDialogOn(s.tmuxSession, 'claude').code, 'startup_screen_suspect', 'and the writer withholds it too');
    });
  });
});
});
