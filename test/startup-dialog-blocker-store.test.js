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
const launchBootstrap = require('../lib/launch-bootstrap');
const sessionLeftovers = require('../lib/session-leftovers');
const fixtures = require('./_startup-dialog-fixtures');

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();
const { CLAUDE, TRUST_DIALOG, at, served, COMPOSER, WAKE, REAL_SEAMS } = fixtures;

describe('startup dialogs — the session keeps its blocker: store & API (#2128)', () => {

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


  describe('in the store', () => {
    it('schema: a fresh store has the column, and this is the version that added it', () => {
      assert.ok(store.CURRENT_SCHEMA_VERSION >= 58);
      const stamped = store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v;
      assert.equal(stamped, store.CURRENT_SCHEMA_VERSION);
      const cols = store.getDb().prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
      assert.ok(cols.includes('launch_blocker'));
    });

    // v57 is the store just before this migration (v57 added a column to
    // another table, #2186). v56 is one release further back, and must come
    // through both steps.
    for (const from of [57, 56]) it(`a v${from} store gains the column on upgrade and keeps its sessions`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-startup-dialog-v${from}-`));
      try {
        store.close();
        store._setBasePath(dir);
        store.init();
        const p = store.projects.create({ name: 'carried', path: path.join(dir, 'carried'), engine: 'claude' });
        const s = store.sessions.start({ projectId: p.id, engineId: 'claude', tmuxSession: 'carried' });
        store.close();
        const db = new DatabaseSync(path.join(dir, 'tangleclaw.db'));
        // Put `sessions` back to its earlier shape by rebuilding it from its own
        // stored DDL with the one column line removed. Not `DROP COLUMN`: the
        // column's line carries a trailing SQL comment, and some SQLite builds
        // rewrite that into DDL they then cannot parse.
        //
        // Positionally robust on purpose (#2249 added columns after this one,
        // which is what first broke a version of this that assumed
        // `launch_blocker` was always the LAST column): strip the comment to
        // tell whether the line itself ends with a comma — if it does, later
        // columns follow it and nothing else needs adjusting; if it doesn't,
        // it was last and the line above it must lose the comma that used to
        // separate the two.
        const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get().sql;
        const ddlLines = ddl.split('\n');
        const blockerIndex = ddlLines.findIndex((line) => /^\s*launch_blocker\b/.test(line));
        const blockerHadTrailingComma = ddlLines[blockerIndex].replace(/--.*$/, '').trimEnd().endsWith(',');
        const withoutBlockerLine = ddlLines.filter((_, i) => i !== blockerIndex).join('\n');
        const beforeDdl = (blockerHadTrailingComma
          ? withoutBlockerLine
          : withoutBlockerLine.replace(/(launch_dirty\s+TEXT),/, '$1')
        ).replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?"?sessions"?/, 'CREATE TABLE sessions_before');
        assert.doesNotMatch(beforeDdl, /launch_blocker/, 'precondition: the rebuilt DDL has no such column');
        const kept = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name).filter((c) => c !== 'launch_blocker').join(', ');
        db.exec('PRAGMA foreign_keys = OFF');
        db.exec('PRAGMA legacy_alter_table = ON');
        db.exec(beforeDdl);
        db.exec(`INSERT INTO sessions_before (${kept}) SELECT ${kept} FROM sessions`);
        db.exec('DROP TABLE sessions');
        db.exec('ALTER TABLE sessions_before RENAME TO sessions');
        assert.ok(!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'launch_blocker'),
          'precondition: the earlier store has no launch_blocker column');
        db.exec('DELETE FROM schema_version');
        db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(from);
        db.close();

        store.init();
        const cols = store.getDb().prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
        assert.ok(cols.includes('launch_blocker'));
        assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
        assert.ok(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v >= 58, 'this migration is v58: v57 belongs to #2186');
        assert.ok(store.getDb().prepare('PRAGMA table_info(startup_prompt_fires)').all().some((c) => c.name === 'dispatch_note'), 'and the v57 column is there too');
        assert.equal(store.sessions.get(s.id).launchBlocker, null, 'a session from before has no blocker');
        // The rebuild above dropped the table's three indexes with it. A real
        // earlier store has them; init creates them if absent, so the upgraded
        // store ends with the same indexes as a fresh one.
        const indexes = store.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND name LIKE 'idx_sessions_%'").all().map((r) => r.name).sort();
        assert.deepEqual(indexes, ['idx_sessions_project', 'idx_sessions_started', 'idx_sessions_status']);
      } finally {
        store.close();
        store._setBasePath(base);
        store.init();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('a session starts with no blocker', () => {
      assert.equal(start().launchBlocker, null);
    });

    it('records a blocker on an active session, and says so in the activity log', () => {
      const s = start();
      const after = store.sessions.setLaunchBlocker(s.id, BLOCKER);
      assert.equal(after.launchBlocker.code, 'trust_required');
      assert.equal(after.launchBlocker.label, 'folder trust dialog');
      assert.equal(after.launchBlocker.engineId, 'claude');
      assert.match(after.launchBlocker.observedAt, /^\d{4}-\d{2}-\d{2}T/);
      const events = store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' });
      assert.equal(events.length, 1);
      assert.equal(events[0].detail.code, 'trust_required');
    });

    it('refuses a blocker with no code, and one for a session that has ended', () => {
      const s = start();
      assert.equal(store.sessions.setLaunchBlocker(s.id, { label: 'x' }), null);
      store.sessions.markCrashed(s.id, 'tmux session died');
      assert.equal(store.sessions.setLaunchBlocker(s.id, BLOCKER), null, 'how a session ended is not rewritten afterwards');
      assert.equal(store.sessions.get(s.id).launchBlocker, null);
    });

    it('crash-cause retention: the blocker outlives the pane, and the crash entry names it', () => {
      const s = start();
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      const crashed = store.sessions.markCrashed(s.id, 'tmux session died');
      assert.equal(crashed.status, 'crashed');
      assert.equal(crashed.launchBlocker.code, 'trust_required');
      assert.equal(store.sessions.getLatest(project.id).launchBlocker.code, 'trust_required', 'and a later read still has it');
      const [event] = store.activity.query({ sessionId: s.id, eventType: 'session.crashed' });
      assert.equal(event.detail.error, 'tmux session died');
      assert.equal(event.detail.cause, 'trust_required');
      assert.equal(event.detail.causeMeaning, 'Answer it in the pane.');
    });

    it('a crash with no blocker names no cause', () => {
      const s = start();
      store.sessions.markCrashed(s.id, 'tmux session died');
      const [event] = store.activity.query({ sessionId: s.id, eventType: 'session.crashed' });
      assert.deepEqual(event.detail, { error: 'tmux session died' });
    });

    it('clears an active session\'s blocker, and never a dead session\'s', () => {
      const s = start();
      assert.equal(store.sessions.clearLaunchBlocker(s.id), null, 'nothing to clear');
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      assert.equal(store.sessions.clearLaunchBlocker(s.id).launchBlocker, null);
      assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_unblocked' }).length, 1);

      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      store.sessions.markCrashed(s.id, 'tmux session died');
      assert.equal(store.sessions.clearLaunchBlocker(s.id), null);
      assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
    });

    describe('the same dialog is recorded once, whoever records it (#2195)', () => {
      const blockedEvents = (id) => store.activity.query({ sessionId: id, eventType: 'session.launch_blocked' });

      it('a second record of the stored code writes nothing, logs nothing, and returns the session as it stands', () => {
        const s = start();
        const first = store.sessions.setLaunchBlocker(s.id, BLOCKER);
        const again = store.sessions.setLaunchBlocker(s.id, BLOCKER);
        assert.equal(blockedEvents(s.id).length, 1);
        assert.equal(again.launchBlocker.code, 'trust_required', 'the caller is told what is stored, not "nothing"');
        assert.equal(again.launchBlocker.observedAt, first.launchBlocker.observedAt, 'it still says when the dialog was first seen');
      });

      it('a different code is a different dialog: it replaces the stored one and is logged', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        const other = store.sessions.setLaunchBlocker(s.id, { ...BLOCKER, code: 'login_required', label: 'login screen' });
        assert.equal(other.launchBlocker.code, 'login_required');
        assert.deepEqual(blockedEvents(s.id).map((e) => e.detail.code).sort(), ['login_required', 'trust_required']);
      });

      it('a stored blocker that cannot be read is not "the same": it is replaced and logged', () => {
        const s = start();
        store.getDb().prepare('UPDATE sessions SET launch_blocker = ? WHERE id = ?').run('{not json', s.id);
        const after = store.sessions.setLaunchBlocker(s.id, BLOCKER);
        assert.equal(after.launchBlocker.code, 'trust_required');
        assert.equal(blockedEvents(s.id).length, 1);
      });

      it('a dialog shown again after it was answered is a new event', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        store.sessions.clearLaunchBlocker(s.id);
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        assert.equal(blockedEvents(s.id).length, 2);
        assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_unblocked' }).length, 1);
      });
    });
  });


  describe('in what the API serves', () => {
    it('a live session at its dialog says so in its status', () => {
      const s = start();
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      tmux.probeSession = () => ({ answered: false, live: false, cause: 'tmux-unreachable' });
      const status = sessions.getSessionStatus(project.name);
      assert.equal(status.active, true);
      assert.equal(status.launchBlocker.code, 'trust_required');
    });

    it('a healthy live session carries a null blocker, not a missing field', () => {
      start();
      tmux.probeSession = () => ({ answered: false, live: false, cause: 'tmux-unreachable' });
      const status = sessions.getSessionStatus(project.name);
      assert.ok('launchBlocker' in status);
      assert.equal(status.launchBlocker, null);
    });

    it('crash-cause retention: the status read that finds the pane dead still serves the cause', () => {
      const s = start();
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      tmux.probeSession = () => ({ answered: true, live: false, cause: null });
      const status = sessions.getSessionStatus(project.name);
      assert.equal(status.active, false);
      assert.equal(status.lastSession.sessionId, s.id);
      assert.equal(status.lastSession.status, 'crashed');
      assert.equal(status.lastSession.launchBlocker.code, 'trust_required');
      assert.match(status.lastSession.launchBlocker.meaning, /Answer it in the pane/);
      // And again on the next read, when there is no longer anything to observe.
      assert.equal(sessions.getSessionStatus(project.name).lastSession.launchBlocker.code, 'trust_required');
    });

    describe('the record is kept true to the pane by whoever reads it', () => {
      // Nothing tells TangleClaw when the operator answers a dialog. The boot
      // watch stops after its window, and a server restart ends it early.
      beforeEach(() => {
        tmux.hasSession = () => true;
        tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      });

      it('a status read clears a blocker whose dialog is gone, so a healthy session is not called blocked', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => served(COMPOSER);
        const status = sessions.getSessionStatus(project.name);
        assert.equal(status.active, true);
        assert.equal(status.launchBlocker, null);
        assert.equal(store.sessions.get(s.id).launchBlocker, null);
      });

      it('and a death long after is then not blamed on the dialog', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => served(COMPOSER);
        sessions.getSessionStatus(project.name);
        tmux.probeSession = () => ({ answered: true, live: false, cause: null });
        const status = sessions.getSessionStatus(project.name);
        assert.equal(status.lastSession.status, 'crashed');
        assert.equal(status.lastSession.launchBlocker, null);
        const [event] = store.activity.query({ sessionId: s.id, eventType: 'session.crashed' });
        assert.equal(event.detail.cause, undefined);
      });

      it('a status read keeps a blocker whose dialog is still up', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => served(TRUST_DIALOG);
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
        assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' }).length, 1, 'and does not record it again');
      });

      it('a reader holding a row from before the boot watch recorded the dialog does not record it twice (#2195)', () => {
        const s = start();
        const snapshot = store.sessions.get(s.id);
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => served(TRUST_DIALOG);
        const res = sessions._reconcileLaunchBlocker(snapshot, 'claude');
        assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' }).length, 1);
        assert.equal(res.launchBlocker.code, 'trust_required', 'it reports the stored blocker, not its snapshot\'s none');
        assert.equal(res.withhold.code, 'trust_required');
      });

      it('a pane that could not be read changes nothing: unread is not answered', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => { throw new Error('tmux did not answer'); };
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
        assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      });

      it('an EMPTY read is not an answered dialog: tmux\'s reader returns no lines when a capture fails', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => served([]);
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
        tmux.capturePane = () => served(['', '   ', '']);
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
        assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      });

      it('a screen showing neither a dialog nor the prompt clears nothing', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => served(['  Verifying your account…']);
        assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
        assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      });

      it('a healthy session with no blocker is not read for one', () => {
        start();
        let reads = 0;
        const real = startupDialog.check;
        startupDialog.check = (...args) => { reads += 1; return real(...args); };
        try {
          tmux.capturePane = () => served(COMPOSER);
          sessions.getSessionStatus(project.name);
        } finally {
          startupDialog.check = real;
        }
        assert.equal(reads, 0);
      });

      describe('a status read never sleeps on a half-drawn frame; a sender still reads it again (#2194)', () => {
        const HALF_DRAWN = TRUST_DIALOG.slice(0, 13);
        let settles;

        beforeEach(() => {
          settles = 0;
          startupDialog._internal.settleSync = () => { settles += 1; };
          tmux.capturePane = () => served(HALF_DRAWN);
        });

        it('the status read answers from its one frame, and the stored blocker stands', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          assert.equal(sessions.getSessionStatus(project.name).launchBlocker.code, 'trust_required');
          assert.equal(settles, 0);
          assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
        });

        it('an injection on the same frame reads it once more before refusing', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          const res = sessions.injectCommand(project.name, 'tc start next');
          assert.equal(res.ok, false);
          assert.deepEqual(typed, []);
          assert.equal(settles, 1);
        });

        it('a launch send on the same frame reads it once more before withholding', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          const withhold = sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, { sessionId: s.id });
          assert.equal(withhold.code, 'trust_required');
          assert.equal(settles, 1);
        });
      });

      describe('a store write that fails is logged, and the pane read still decides (#2204)', () => {
        let out;
        const realSet = store.sessions.setLaunchBlocker;
        const realClear = store.sessions.clearLaunchBlocker;
        const failing = () => { throw new Error('database is locked'); };

        beforeEach(() => {
          out = '';
          setConsoleStream({ write: (chunk) => { out += chunk; } });
          setLevel('warn');
        });

        afterEach(() => {
          store.sessions.setLaunchBlocker = realSet;
          store.sessions.clearLaunchBlocker = realClear;
          setLevel('error');
          setConsoleStream(null);
        });

        it('a failed set: no throw, a warning, the stored value kept, and a send still withheld', () => {
          const s = start();
          tmux.capturePane = () => served(TRUST_DIALOG);
          store.sessions.setLaunchBlocker = failing;
          const res = sessions._reconcileLaunchBlocker(store.sessions.get(s.id), 'claude');
          assert.equal(res.dialog.code, 'trust_required');
          assert.equal(res.launchBlocker, null, 'nothing was stored, and nothing is claimed as stored');
          assert.equal(res.withhold.code, 'trust_required');
          assert.match(out, /database is locked/);
        });

        it('a failed clear: no throw, a warning, and the prompt on the pane still clears the answer', () => {
          const s = start();
          realSet(s.id, BLOCKER);
          tmux.capturePane = () => served(COMPOSER);
          store.sessions.clearLaunchBlocker = failing;
          const res = sessions._reconcileLaunchBlocker(store.sessions.get(s.id), 'claude');
          assert.equal(res.launchBlocker, null);
          assert.equal(res.withhold, null);
          assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required', 'the row stays as it was until a later reader writes it');
          assert.match(out, /database is locked/);
        });

        it('the status read survives a failed clear and serves what the pane showed', () => {
          const s = start();
          realSet(s.id, BLOCKER);
          tmux.capturePane = () => served(COMPOSER);
          store.sessions.clearLaunchBlocker = failing;
          assert.equal(sessions.getSessionStatus(project.name).launchBlocker, null);
        });
      });

      describe('one reader\'s view of a live session\'s blocker, shared by the status read and the card (#2196)', () => {
        let reads;

        beforeEach(() => {
          reads = 0;
        });

        it('with no blocker stored, the pane is not read', () => {
          const s = start();
          tmux.capturePane = () => { reads += 1; return served(COMPOSER); };
          assert.equal(sessions.liveLaunchBlocker(store.sessions.get(s.id), store.projects.get(project.id)), null);
          assert.equal(reads, 0);
        });

        it('a stored blocker whose dialog was answered is cleared, and null is served', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          tmux.capturePane = () => { reads += 1; return served(COMPOSER); };
          assert.equal(sessions.liveLaunchBlocker(store.sessions.get(s.id), store.projects.get(project.id)), null);
          assert.equal(reads, 1);
          assert.equal(store.sessions.get(s.id).launchBlocker, null);
        });

        it('a stored blocker whose dialog is still up is served as stored', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          tmux.capturePane = () => served(TRUST_DIALOG);
          assert.equal(sessions.liveLaunchBlocker(store.sessions.get(s.id), store.projects.get(project.id)).code, 'trust_required');
        });
      });

      describe('liveLaunchBlocker: readyAt fast path and the TTL cache (#3332)', () => {
        beforeEach(() => {
          sessions._resetLiveLaunchBlockerCacheForTests();
        });
        afterEach(() => {
          sessions._resetLiveLaunchBlockerCacheForTests();
        });

        it('once the session\'s own launch sequence attests readyAt, the pane is never read at all', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          // A minimal real launch_sequences row with ready_at already stamped --
          // same minimal column set test/launch-ready.test.js's own fixtures use.
          store.getDb().prepare(
            `INSERT INTO launch_sequences (launch_id, session_id, project_id, engine_id, page_budget,
               applicability, preflight, source_manifest, ready_at)
             VALUES (?, ?, ?, 'claude', 8000, 'applicable', '{"verdict":"ok"}', '{}', datetime('now'))`
          ).run(`test-launch-${s.id}`, s.id, project.id);
          let reads = 0;
          tmux.capturePane = () => { reads += 1; return served(TRUST_DIALOG); };
          assert.equal(sessions.liveLaunchBlocker(store.sessions.get(s.id), store.projects.get(project.id)), null,
            'a ready session\'s stored blocker is a startup artifact, not a live condition');
          assert.equal(reads, 0, 'readyAt means this never needed the pane at all');
        });

        it('a second call within the TTL serves the cached answer with no new pane read', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          let reads = 0;
          tmux.capturePane = () => { reads += 1; return served(TRUST_DIALOG); };
          const active = store.sessions.get(s.id);
          const projectRow = store.projects.get(project.id);
          const first = sessions.liveLaunchBlocker(active, projectRow);
          assert.equal(reads, 1);
          const second = sessions.liveLaunchBlocker(active, projectRow);
          assert.equal(reads, 1, 'a fresh-enough cache entry must not trigger a second pane read');
          assert.deepEqual(second, first);
        });

        it('{skipCacheRead: true} always re-reads the pane, even within the TTL -- the sweep\'s own contract', () => {
          const s = start();
          store.sessions.setLaunchBlocker(s.id, BLOCKER);
          let reads = 0;
          tmux.capturePane = () => { reads += 1; return served(TRUST_DIALOG); };
          const active = store.sessions.get(s.id);
          const projectRow = store.projects.get(project.id);
          sessions.liveLaunchBlocker(active, projectRow);
          assert.equal(reads, 1);
          sessions.liveLaunchBlocker(active, projectRow, { skipCacheRead: true });
          assert.equal(reads, 2, 'skipCacheRead must bypass the cache read, never serve a stale answer to a retrying sweep');
        });

        it('a session id reused by a DIFFERENT session is never served the old session\'s cached blocker', () => {
          const s1 = start();
          store.sessions.setLaunchBlocker(s1.id, BLOCKER);
          tmux.capturePane = () => served(TRUST_DIALOG);
          const active1 = store.sessions.get(s1.id);
          sessions.liveLaunchBlocker(active1, store.projects.get(project.id));

          // A second, unrelated session with a DIFFERENT tmuxSession/startedAt,
          // simulated as reusing s1's numeric id (the real shape a wrapped-then-
          // reused session row would have, #3332).
          const reused = { ...active1, tmuxSession: `${active1.tmuxSession}-reused`, startedAt: '2026-11-27 12:34:56', launchBlocker: BLOCKER };
          let reads = 0;
          tmux.capturePane = () => { reads += 1; return served(COMPOSER); };
          const result = sessions.liveLaunchBlocker(reused, store.projects.get(project.id));
          assert.equal(reads, 1, 'the id-reused session must get its OWN fresh pane read, never the old one\'s cached answer');
          assert.equal(result, null, 'its own pane (COMPOSER, no dialog) is what actually answers it');
        });
      });
    });

    it('the project list\'s last-session answer carries it too', () => {
      const s = start();
      store.sessions.setLaunchBlocker(s.id, BLOCKER);
      store.sessions.markCrashed(s.id, 'tmux session died');
      const health = sessionLeftovers.read(store.projects.get(project.id));
      assert.equal(health.status, 'crashed');
      assert.equal(health.launchBlocker.code, 'trust_required');
    });
  });


  describe('the launch types nothing into a dialog', () => {
    /** Have the boot watch answer as scripted, reporting a dialog first when it names one. */
    const watchAnswers = (outcome, dialog = null) => {
      startupDialog.watch = async (args) => {
        if (dialog && args.onDialog) args.onDialog(dialog);
        return { outcome, meaning: startupDialog.OUTCOME_MEANINGS[outcome], dialog, waitedMs: 7000 };
      };
    };
    const DIALOG = Object.freeze({ code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' });
    const PROFILE = Object.freeze({ ...CLAUDE, launch: { ...CLAUDE.launch, startupDelay: 1 } });
    // Pre-keys are spaced 500 ms apart by the launch, so the profile that has
    // one is used only where the pre-key itself is the subject.
    const WITH_PREKEY = Object.freeze({ ...CLAUDE, launch: { ...CLAUDE.launch, startupDelay: 1, preKeys: ['Enter'], preKeyDelay: 1 } });
    const launch = (s, { silentPrime = false, profile = PROFILE, startupDelivery } = {}) => sessions._deferEngineInit(
      s.tmuxSession, project.name, 'claude', profile, 'the prime', null, silentPrime, null, null,
      { sessionId: s.id, projectId: project.id, hasSequence: true, startupDelivery }
    );

    /**
     * Launch, and wait for the launch itself to finish: every send it was
     * going to make has been made or withheld by the time this resolves.
     * @param {object} s - The session row
     * @param {object} [opts] - As `launch`
     * @returns {Promise<void>}
     */
    const launched = async (s, opts) => {
      const done = new Promise((resolve) => { launchFinished = resolve; });
      launch(s, opts);
      await done;
      // The bootstrap is scheduled at the launch's base delay. The paste is
      // scheduled at that delay PLUS the profile's startup delay whenever the
      // boot watch saw no prompt, so it can still be pending here. A timer of
      // that same length, set now, cannot expire before the paste's: timers
      // fire in order of expiry, and this one was set later for no less time.
      const startupDelay = ((opts && opts.profile) || PROFILE).launch.startupDelay || 1500;
      await new Promise((resolve) => setTimeout(resolve, startupDelay + 2));
      await turns();
    };

    beforeEach(() => {
      tmux.probeSession = () => ({ answered: true, live: true, cause: null });
      tmux.hasSession = () => true;
      // The launch reads the pane before each send. Left to the real tmux,
      // that read is as slow as the host makes it, and on a slow one a launch
      // ran on into the next test. Each test states what the pane shows.
      tmux.capturePane = () => served(COMPOSER);
      startupDialog._internal.settleSync = () => {};
    });

    it('an unanswered dialog: no pre-key, no paste, no kickoff, and the blocker is recorded', async () => {
      const s = start();
      watchAnswers('unanswered', DIALOG);
      await launched(s, { profile: WITH_PREKEY });
      assert.deepEqual(typed, [], 'nothing was typed');
      assert.deepEqual(kicked, [], 'and the kickoff was not asked to');
      const blocker = store.sessions.get(s.id).launchBlocker;
      assert.equal(blocker.code, 'trust_required');
      assert.equal(blocker.engineId, 'claude');
    });

    it('a silently primed launch at a dialog is not kicked off either', async () => {
      const s = start();
      watchAnswers('unanswered', DIALOG);
      await launched(s, { silentPrime: true });
      assert.deepEqual(typed, []);
      assert.deepEqual(kicked, []);
    });

    it('the pane dying behind the dialog leaves the blocker for the crash to carry', async () => {
      const s = start();
      watchAnswers('pane-gone', DIALOG);
      await launched(s);
      assert.deepEqual(typed, []);
      store.sessions.markCrashed(s.id, 'tmux session died');
      assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
    });

    it('an answered dialog: the blocker is cleared and the launch types its first turn', async () => {
      const s = start();
      watchAnswers('answered', DIALOG);
      await launched(s);
      assert.equal(store.sessions.get(s.id).launchBlocker, null);
      assert.ok(typed.some((t) => t.text === 'the prime'), 'the prime was pasted');
      assert.equal(kicked.length, 1);
      assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_unblocked' }).length, 1);
    });

    it('no dialog: the launch types as it always did, and records nothing', async () => {
      const s = start();
      watchAnswers('clear');
      await launched(s, { profile: WITH_PREKEY });
      assert.ok(typed.some((t) => t.key === 'Enter'), 'the declared pre-key');
      assert.ok(typed.some((t) => t.text === 'the prime'));
      assert.equal(kicked.length, 1);
      assert.equal(store.sessions.get(s.id).launchBlocker, null);
      assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' }).length, 0);
    });

    it('timeout: an unrecognised screen does not cost the launch its prime', async () => {
      const s = start();
      watchAnswers('timeout');
      await launched(s);
      assert.ok(typed.some((t) => t.text === 'the prime'));
      assert.equal(kicked.length, 1);
      assert.equal(store.sessions.get(s.id).launchBlocker, null);
    });

    it('observation deadline: a dialog that draws after the window is still caught at the send', async () => {
      // The watch gave up having recognised nothing, so the launch goes ahead;
      // the pre-key and the paste each look once more before they type.
      const s = start();
      watchAnswers('timeout');
      let reads = 0;
      tmux.capturePane = () => { reads += 1; return { lines: TRUST_DIALOG, alternateScreen: false }; };
      await launched(s, { profile: WITH_PREKEY });
      assert.deepEqual(typed, [], 'neither the pre-key nor the prime was typed');
      assert.equal(reads >= 2, true, `both sends were reached and looked at the pane (reads: ${reads})`);
      assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' }).length, 1, 'recorded once, not once per send');
    });

    it('an operator\'s own profile for the same program is watched too', async () => {
      const s = start();
      startupDialog.reset();
      startupDialog._internal.engineProfiles = () => [CLAUDE];
      let watched = 0;
      startupDialog.watch = async () => { watched += 1; return { outcome: 'timeout', meaning: '', dialog: null, waitedMs: 0 }; };
      const variant = { ...PROFILE, id: 'claude-sonnet-reviewer', capabilities: { ...PROFILE.capabilities } };
      delete variant.capabilities.startupDialogs;
      await launched(s, { profile: variant });
      assert.equal(watched, 1);
      startupDialog.reset();
    });

    describe('an answered dialog whose record cannot be cleared still lets the pane decide (#2450)', () => {
      let out;
      let rows;
      const realClear = store.sessions.clearLaunchBlocker;
      const realGet = store.sessions.get;
      const realRecord = store.sessionRuleDeliveries.record;

      beforeEach(() => {
        out = '';
        rows = [];
        setConsoleStream({ write: (chunk) => { out += chunk; } });
        setLevel('warn');
        store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
      });

      afterEach(() => {
        store.sessions.clearLaunchBlocker = realClear;
        store.sessions.get = realGet;
        store.sessionRuleDeliveries.record = realRecord;
        setLevel('error');
        setConsoleStream(null);
      });

      /**
       * Launch with a delivery ledger, so a withheld paste would leave a row.
       * A launch that gave up never reaches its bootstrap, so the wait for it
       * is bounded: the assertions then say what was not sent.
       * @param {object} s - The session row
       * @param {object} profile - The engine profile
       * @returns {Promise<void>}
       */
      const launchedWithLedger = async (s, profile) => {
        let limit;
        const done = new Promise((resolve) => {
          launchFinished = resolve;
          limit = setTimeout(resolve, 3000);
        });
        sessions._deferEngineInit(
          s.tmuxSession, project.name, 'claude', profile, 'the prime', null, false,
          { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
          { sessionId: s.id, projectId: project.id, hasSequence: true }
        );
        await done;
        clearTimeout(limit);
        await new Promise((resolve) => setTimeout(resolve, profile.launch.startupDelay + 2));
        await turns();
      };

      it('a clear that throws once: warned, the launch types its pre-key, prime and kickoff, and the send-time look clears the record', async () => {
        const s = start();
        watchAnswers('answered', DIALOG);
        let clears = 0;
        store.sessions.clearLaunchBlocker = (id) => {
          clears += 1;
          if (clears === 1) throw new Error('database is locked');
          return realClear(id);
        };
        await launchedWithLedger(s, WITH_PREKEY);
        assert.match(out, /Could not clear a session's launch blocker; the send-time look still decides/);
        assert.match(out, /database is locked/);
        assert.doesNotMatch(out, /Launch boot watch failed/);
        assert.equal(rows.filter((r) => r.channel === 'prime-paste' && r.outcome === 'skipped').length, 0, 'no withheld-paste row');
        assert.ok(typed.some((t) => t.key === 'Enter'), 'the declared pre-key');
        assert.ok(typed.some((t) => t.text === 'the prime'), 'the prime was pasted');
        assert.equal(kicked.length, 1, 'the kickoff was asked');
        assert.ok(clears >= 2, 'a send-time look cleared it again');
        assert.equal(store.sessions.get(s.id).launchBlocker, null);
      });

      it('a clear that always throws: the launch still types at the prompt, and the record stands until a clear succeeds', async () => {
        const s = start();
        watchAnswers('answered', DIALOG);
        store.sessions.clearLaunchBlocker = () => { throw new Error('database is locked'); };
        await launchedWithLedger(s, PROFILE);
        assert.doesNotMatch(out, /Launch boot watch failed/);
        assert.ok(typed.some((t) => t.text === 'the prime'));
        assert.equal(kicked.length, 1);
        assert.equal(store.sessions.get(s.id).launchBlocker.code, 'trust_required');
      });

      it('the same throw with the dialog still up at send time: nothing is typed, and a launch send is refused', async () => {
        const s = start();
        watchAnswers('answered', DIALOG);
        store.sessions.clearLaunchBlocker = () => { throw new Error('database is locked'); };
        tmux.capturePane = () => served(TRUST_DIALOG);
        await launchedWithLedger(s, WITH_PREKEY);
        assert.doesNotMatch(out, /Launch boot watch failed/);
        assert.deepEqual(typed, [], 'neither the pre-key nor the prime was typed');
        // The kickoff is stubbed here; what it would send goes through the
        // same look, which refuses while the dialog is up.
        const refused = sessions.injectCommand(project.name, 'kickoff', { sessionId: s.id, launchSend: true });
        assert.equal(refused.ok, false);
        assert.equal(refused.startupDialog.code, 'trust_required');
        assert.deepEqual(typed, []);
      });

      it('a throw elsewhere after the watch still withholds every send, and says so', async () => {
        const s = start();
        watchAnswers('answered', DIALOG);
        store.sessions.get = () => { throw new Error('store gone'); };
        sessions._deferEngineInit(
          s.tmuxSession, project.name, 'claude', PROFILE, 'the prime', null, false,
          { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
          { sessionId: s.id, projectId: project.id, hasSequence: true }
        );
        await turns();
        await new Promise((resolve) => setTimeout(resolve, PROFILE.launch.startupDelay + 20));
        await turns();
        assert.match(out, /Launch boot watch failed; no further launch sends will be made/);
        assert.deepEqual(typed, []);
        assert.deepEqual(kicked, []);
        const skipped = rows.filter((r) => r.channel === 'prime-paste' && r.outcome === 'skipped');
        assert.equal(skipped.length, 1);
        assert.match(skipped[0].skipReason, /store gone/);
      });
    });

    it('a session that ended while its boot was watched types nothing into the pane that reused its name', async () => {
      // Kill and relaunch inside the answer window: the old watch then reads
      // the NEW session's pane, sees its prompt, and reports `answered`.
      const s = start();
      let release;
      startupDialog.watch = (args) => new Promise((resolve) => {
        args.onDialog(DIALOG);
        release = () => resolve({ outcome: 'answered', meaning: '', dialog: DIALOG, waitedMs: 60_000 });
      });
      // This launch never finishes: its sends are dropped before any is
      // scheduled, so there is no finish to wait on, only the watch's answer.
      launch(s);
      await turns();
      store.sessions.kill(s.id, 'operator killed it at the dialog');
      release();
      await turns();
      assert.deepEqual(typed, []);
      assert.deepEqual(kicked, []);
    });

    it('a launch send is withheld on a half-drawn dialog too, at the pre-key and at the paste', async () => {
      const s = start();
      watchAnswers('timeout');
      let looks = 0;
      const realCheck = startupDialog.check;
      startupDialog.check = (...args) => { looks += 1; return realCheck(...args); };
      tmux.capturePane = () => served(TRUST_DIALOG.slice(0, 13));
      try {
        await launched(s, { profile: WITH_PREKEY });
      } finally {
        startupDialog.check = realCheck;
      }
      assert.deepEqual(typed, []);
      assert.equal(looks, 2, 'the pre-key and the paste were both reached, and each looked');
      assert.equal(store.sessions.get(s.id).launchBlocker, null, 'a suspicion records no blocker');
    });

    describe('a send at the moment of typing, when the launch\'s session is not there to ask', () => {
      const PASTE = Object.freeze({ ...PROFILE });

      it('the session ended after the watch let the launch through: the paste is withheld, and the ledger says why', async () => {
        const s = start();
        const rows = [];
        const realRecord = store.sessionRuleDeliveries.record;
        store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
        let attempts = 0;
        const realCheck = startupDialog.check;
        startupDialog.check = (...args) => { attempts += 1; return realCheck(...args); };
        startupDialog.watch = async () => {
          // The watch answers, the launch is scheduled, and the session is
          // killed before its paste timer fires.
          setImmediate(() => store.sessions.kill(s.id, 'killed between the watch and the paste'));
          return { outcome: 'timeout', meaning: '', dialog: null, waitedMs: 0 };
        };
        const profile = { ...PASTE, launch: { ...PASTE.launch, startupDelay: 30 } };
        try {
          const done = new Promise((resolve) => { launchFinished = resolve; });
          sessions._deferEngineInit(
            s.tmuxSession, project.name, 'claude', profile, 'the prime', null, false,
            { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
            { sessionId: s.id, projectId: project.id, hasSequence: true }
          );
          await done;
          await new Promise((resolve) => setTimeout(resolve, 32));
          await turns();
        } finally {
          store.sessionRuleDeliveries.record = realRecord;
          startupDialog.check = realCheck;
        }
        assert.deepEqual(typed, []);
        // The paste was reached and refused, not merely not yet attempted: it
        // wrote its row, and it never got as far as reading the pane.
        assert.equal(rows.length, 1);
        assert.equal(rows[0].channel, 'prime-paste');
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, /^session_ended: nothing was typed when the prime was due, because the launch's session had ended \(killed\)/);
        assert.equal(attempts, 0);
      });

      it('with no row to ask and a holder lookup that throws, only a positive reading sends', () => {
        const realLookup = store.sessions.getActiveByTmuxSession;
        store.sessions.getActiveByTmuxSession = () => { throw new Error('database is locked'); };
        try {
          tmux.capturePane = () => served([]);
          assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null).code, 'launch_blocker_unreadable');
          tmux.capturePane = () => served(COMPOSER);
          assert.equal(sessions._startupDialogAtSend('some-pane', CLAUDE, 'claude', project.name, null), null);
        } finally {
          store.sessions.getActiveByTmuxSession = realLookup;
        }
      });

      it('a store that cannot say whether the session ended leaves the decision to the pane and its holder', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        const realGet = store.sessions.get;
        store.sessions.get = () => { throw new Error('database is locked'); };
        try {
          tmux.capturePane = () => served([]);
          assert.equal(sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, { sessionId: s.id }).code, 'trust_required');
          tmux.capturePane = () => served(COMPOSER);
          assert.equal(sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, { sessionId: s.id }), null);
        } finally {
          store.sessions.get = realGet;
        }
      });

      it('an ended session\'s send is named as such, whatever the pane shows', () => {
        const s = start();
        store.sessions.kill(s.id, 'ended');
        const res = sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, { sessionId: s.id });
        assert.equal(res.code, 'session_ended');
        assert.match(res.why, /had ended \(killed\)/);
      });

      it('an id the store does not hold is not an ended session: the pane\'s holder is asked instead', () => {
        const holder = start();
        store.sessions.setLaunchBlocker(holder.id, BLOCKER);
        tmux.capturePane = () => served([]);
        assert.equal(sessions._startupDialogAtSend(holder.tmuxSession, CLAUDE, 'claude', project.name, { sessionId: 987654 }).code, 'trust_required');
        assert.equal(sessions._startupDialogAtSend('nobody-holds-this', CLAUDE, 'claude', project.name, { sessionId: 987654 }), null);
      });

      it('a caller launching no session still honours the blocker stored for that pane', () => {
        const s = start();
        store.sessions.setLaunchBlocker(s.id, BLOCKER);
        tmux.capturePane = () => { throw new Error('tmux did not answer'); };
        assert.equal(sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, null).code, 'trust_required');
        const realCheck = startupDialog.check;
        startupDialog.check = () => { throw new Error('profiles unreadable'); };
        try {
          // Architect ruling A160 R12 reverses what this pinned under A146: a look that
          // throws, for a send that names its engine with the store open, is refused
          // for every sender, blocker stored or not. It used to be an ordinary send
          // when none was stored.
          const withBlocker = sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, null);
          assert.equal(withBlocker.code, startupDialog.DECLARATION_UNREADABLE, 'and when the check itself throws');
          assert.match(withBlocker.meaning, /A launch blocker is also recorded for this session and has not been cleared \(trust_required/);
          store.sessions.clearLaunchBlocker(s.id);
          assert.equal(sessions._startupDialogAtSend(s.tmuxSession, CLAUDE, 'claude', project.name, null).code, startupDialog.DECLARATION_UNREADABLE, 'with none stored it is refused too (R12)');
        } finally {
          startupDialog.check = realCheck;
        }
      });
    });

    it('dialogs declared but no prompt signature known: the launch types nothing, and the ledger names the remedy', async () => {
      const s = start();
      const rows = [];
      const realRecord = store.sessionRuleDeliveries.record;
      store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
      watchAnswers('unprofiled');
      try {
        const done = new Promise((resolve) => { launchFinished = resolve; });
        sessions._deferEngineInit(
          s.tmuxSession, project.name, 'claude', WITH_PREKEY, 'the prime', null, false,
          { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
          { sessionId: s.id, projectId: project.id, hasSequence: true }
        );
        await done;
        await new Promise((resolve) => setTimeout(resolve, WITH_PREKEY.launch.startupDelay + 2));
        await turns();
      } finally {
        store.sessionRuleDeliveries.record = realRecord;
      }
      assert.deepEqual(typed, [], 'no pre-key and no paste');
      assert.deepEqual(kicked, []);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].outcome, 'skipped');
      assert.match(rows[0].skipReason, /^prompt_unverified: .*cannot tell a finished boot from a dialog and typed nothing/);
      assert.match(rows[0].skipReason, /Add a measured wake declaration to the profile, or start the session by typing in its pane/);
      assert.equal(store.sessions.get(s.id).launchBlocker, null, 'no dialog was seen, so none is recorded');
    });

    it('the operator answers, the dialog\'s text stays in history: the REAL watch resumes and the prime and kickoff are sent', async () => {
      const s = start();
      const history = [...TRUST_DIALOG, ...COMPOSER];
      const frames = [TRUST_DIALOG, TRUST_DIALOG, history];
      let clock = 0;
      startupDialog._internal.now = () => clock;
      startupDialog._internal.sleep = async (ms) => { clock += ms; };
      startupDialog._internal.wakeProfiles = () => ({ claude: WAKE });
      startupDialog._internal.paneDigest = (lines) => lines.join('\n');
      startupDialog._internal.capturePane = async () => served(frames.length > 1 ? frames.shift() : frames[0]);
      // What each send's own look sees once the watch has let the launch go.
      tmux.capturePane = () => served(history);
      await launched(s);
      assert.ok(typed.some((t) => t.text === 'the prime'), 'the prime was pasted');
      assert.equal(kicked.length, 1, 'and the kickoff was asked');
      assert.equal(store.sessions.get(s.id).launchBlocker, null, 'the blocker recorded at the dialog is cleared');
      assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_blocked' }).length, 1);
      assert.equal(store.activity.query({ sessionId: s.id, eventType: 'session.launch_unblocked' }).length, 1);
    });

    it('a dialog the store cannot record at the paste still withholds it, and the ledger says why (#2204)', async () => {
      const s = start();
      watchAnswers('timeout');
      tmux.capturePane = () => served(TRUST_DIALOG);
      const rows = [];
      const realRecord = store.sessionRuleDeliveries.record;
      const realSet = store.sessions.setLaunchBlocker;
      store.sessionRuleDeliveries.record = (entry) => { rows.push(entry); return entry; };
      store.sessions.setLaunchBlocker = () => { throw new Error('database is locked'); };
      try {
        const done = new Promise((resolve) => { launchFinished = resolve; });
        sessions._deferEngineInit(
          s.tmuxSession, project.name, 'claude', PROFILE, 'the prime', null, false,
          { sessionId: s.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [1], digest: 'd' }, null,
          { sessionId: s.id, projectId: project.id, hasSequence: true }
        );
        await done;
        await new Promise((resolve) => setTimeout(resolve, PROFILE.launch.startupDelay + 2));
        await turns();
      } finally {
        store.sessionRuleDeliveries.record = realRecord;
        store.sessions.setLaunchBlocker = realSet;
      }
      assert.deepEqual(typed, []);
      const pastes = rows.filter((row) => row.channel === 'prime-paste');
      assert.equal(pastes.length, 1, 'the paste was reached and its row written, not lost to a throw');
      assert.equal(pastes[0].outcome, 'skipped');
      assert.match(pastes[0].skipReason, /^trust_required: nothing was typed when the prime was due, because of the engine's folder trust dialog/);
    });

    it('a withheld launch says why in the log even when no prime was owed', async () => {
      const s = start();
      watchAnswers('unprofiled');
      let out = '';
      setConsoleStream({ write: (chunk) => { out += chunk; } });
      setLevel('warn');
      try {
        await launched(s, { silentPrime: true });
      } finally {
        setLevel('error');
        setConsoleStream(null);
      }
      assert.deepEqual(typed, []);
      assert.match(out, /Launch sends withheld by the boot gate/);
      assert.match(out, /prompt_unverified/);
    });

    it('an engine that declares no dialogs is not watched at all', async () => {
      const s = start();
      let watched = 0;
      startupDialog.watch = async () => { watched += 1; return { outcome: 'clear', dialog: null, waitedMs: 0 }; };
      await launched(s, { profile: { ...PROFILE, capabilities: { ...PROFILE.capabilities, startupDialogs: [] } } });
      assert.equal(watched, 0);
      assert.ok(typed.some((t) => t.text === 'the prime'));
    });

    it('a native launch is not watched: it types nothing whatever the pane shows', async () => {
      const s = start();
      let watched = 0;
      startupDialog.watch = async () => { watched += 1; return { outcome: 'clear', dialog: null, waitedMs: 0 }; };
      await launched(s, { startupDelivery: 'native' });
      assert.equal(watched, 0);
      assert.deepEqual(typed, []);
    });

    it('a watch that fails outright types nothing rather than typing blind', async () => {
      const s = start();
      startupDialog.watch = () => Promise.reject(new Error('defect'));
      // Nothing is scheduled after a failed watch, so there is no finish to wait on.
      launch(s);
      await turns();
      assert.deepEqual(typed, []);
      assert.deepEqual(kicked, []);
    });
  });
});
});
