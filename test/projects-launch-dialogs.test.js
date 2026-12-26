'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
const projects = require('../lib/projects');
const engines = require('../lib/engines');
const sessions = require('../lib/sessions');
const startupDialog = require('../lib/startup-dialog');
const tmux = require('../lib/tmux');
const engineModels = require('../lib/engine-models');
const { spawn } = require('node:child_process');
const { standInCodex, detectWithCodex } = require('./_codex-launchable');

require('./_tmux-guard').installTmuxGuard();

describe('projects — launchSession folder-trust & model-selection dialogs', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projects-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();

    // Set projectsDir in config
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });


  describe('launchSession — folder-trust acceptance wiring (#2168, A85)', () => {
    const TRUST_DIALOG = Object.freeze({
      code: 'trust_required', label: 'Trust this folder?', meaning: 'x', acceptKeys: ['Down', 'Enter']
    });

    let realWatch;
    let realCheck;
    let realSendRawKey;
    let realDetectEngine;
    let realHasSession;
    let realCreateSession;
    let sentKeys;

    beforeEach(() => {
      realWatch = startupDialog.watch;
      realCheck = startupDialog.check;
      realSendRawKey = tmux.sendRawKey;
      realDetectEngine = engines.detectEngine;
      realHasSession = tmux.hasSession;
      realCreateSession = tmux.createSession;
      sentKeys = [];
      engines.detectEngine = () => ({ available: true });
      // No pane is started: where `claude` is installed, a real one would run
      // it for real (#4008).
      tmux.createSession = () => true;
      // `stillOurs()` (inside `_deferEngineInit`) asks `tmux.hasSession`
      // before each staggered key. This describe block tests
      // `_deferEngineInit`'s WIRING around the session/pane check, not whether
      // a real pane stays alive, so the liveness half of `stillOurs()` is
      // stubbed to always say "yes" — the DB row's own ACTIVE status (the
      // other half, and the actual fix for the tmux-name-reuse finding) still
      // decides the mid-sequence-kill tests below.
      tmux.hasSession = () => true;
      // Fires onDialog synchronously with the scripted trust dialog, same
      // seam test/startup-dialog.test.js's own suite uses — the boot watch
      // itself (reading a real pane for a real redraw) is not this car's to
      // re-test; only what `_deferEngineInit` does once it is called is.
      startupDialog.watch = async (args) => {
        if (args.onDialog) args.onDialog(TRUST_DIALOG);
        return { outcome: 'answered', meaning: 'x', dialog: TRUST_DIALOG, waitedMs: 1 };
      };
      // `_deferEngineInit` now re-confirms the dialog is still positively
      // showing (via `startupDialog.check`) immediately before each
      // staggered key (PRR-B/Arc A-Gate HOLD, PR #2712 round 3). This
      // describe block tests the WIRING around that confirmation, not the
      // real pane classifier underneath it (this test's session has no pane
      // to classify, and so never shows the scripted dialog) — so the
      // confirmation itself is stubbed to agree with the scripted dialog,
      // the same way `watch` already is. The real classifier path is
      // covered separately, below.
      startupDialog.check = () => ({ declared: true, dialog: { code: TRUST_DIALOG.code }, clear: false });
      tmux.sendRawKey = (session, key) => { sentKeys.push({ session, key }); };
    });

    afterEach(() => {
      startupDialog.watch = realWatch;
      startupDialog.check = realCheck;
      tmux.sendRawKey = realSendRawKey;
      engines.detectEngine = realDetectEngine;
      tmux.hasSession = realHasSession;
      tmux.createSession = realCreateSession;
    });

    /**
     * Wait long enough for both staggered acceptKeys sends (0ms, 500ms) to
     * have fired, with margin.
     * @returns {Promise<void>}
     */
    const settleAcceptSends = () => new Promise((resolve) => setTimeout(resolve, 700));

    it('sends the declared acceptKeys in order and logs a durable audit entry, when opted in', async () => {
      const name = 'aft-launch-accept';
      projects.createProject({ name, engine: 'claude' });
      await projects.updateProject(name, { acceptFolderTrust: true });
      let result;
      try {
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        await settleAcceptSends();

        assert.deepEqual(sentKeys.map((k) => k.key), ['Down', 'Enter']);
        assert.ok(sentKeys.every((k) => k.session === result.session.tmuxSession));

        const logged = store.activity.query({ sessionId: result.session.id, eventType: sessions.FOLDER_TRUST_ACCEPTED_EVENT });
        assert.equal(logged.length, 1);
        assert.deepEqual(logged[0].detail, {
          projectName: name, workDir: result.session.projectPath || store.projects.getByName(name).path,
          dialogCode: 'trust_required', acceptFolderTrust: true
        });
      } finally {
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });

    it('answers no dialog for a folder that is never trusted, and still answers one for an ordinary folder (#4267)', async () => {
      const name = 'aft-launch-broad';
      projects.createProject({ name, engine: 'claude' });
      const ordinary = store.projects.getByName(name).path;
      const home = path.join(tmpDir, 'home');
      fs.mkdirSync(home, { recursive: true });
      const realHome = process.env.HOME;
      const real = { getByName: store.projects.getByName, load: store.projectConfig.load };
      const kinds = { 'the home folder': home, 'the disk root': '/', 'the projects folder': projectsDir, 'a folder above it': tmpDir, 'an ordinary folder': ordinary };
      process.env.HOME = home;
      try {
        for (const [kind, folder] of Object.entries(kinds)) {
          sentKeys = [];
          startupDialog.watch = async (args) => {
            store.projects.getByName = (n) => (n === name ? { ...real.getByName(n), path: folder } : real.getByName(n));
            store.projectConfig.load = (dir, opts) => (dir === folder ? { ...real.load(ordinary, opts), acceptFolderTrust: true } : real.load(dir, opts));
            try { args.onDialog(TRUST_DIALOG); } finally { Object.assign(store.projects, { getByName: real.getByName }); store.projectConfig.load = real.load; }
            return { outcome: 'answered', meaning: 'x', dialog: TRUST_DIALOG, waitedMs: 1 };
          };
          const result = sessions.launchSession(name, {});
          assert.equal(result.error, null, result.error);
          await settleAcceptSends();
          sessions.killSession(name, 'test cleanup');
          assert.deepEqual(sentKeys.map((k) => k.key), kind === 'an ordinary folder' ? ['Down', 'Enter'] : [], kind);
        }
      } finally {
        if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
      }
    });

    it('withholds a later staggered key once the session has ended, never sending it to a pane this launch no longer owns (PRR-B, PR #2712)', async () => {
      const name = 'aft-launch-killed-midway';
      projects.createProject({ name, engine: 'claude' });
      await projects.updateProject(name, { acceptFolderTrust: true });
      let result;
      try {
        // The FIRST send (0ms) kills the session itself, simulating the
        // pane going away (or being reused by a relaunch under the same
        // tmux name) in the gap before the SECOND send (500ms) fires.
        tmux.sendRawKey = (session, key) => {
          sentKeys.push({ session, key });
          if (key === 'Down') sessions.killSession(name, 'simulated mid-sequence end');
        };
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        const sessionId = result.session.id;
        await settleAcceptSends();

        assert.deepEqual(sentKeys.map((k) => k.key), ['Down'],
          'Enter must be withheld once the original session is no longer ACTIVE, not sent to whatever now has that pane');
        // A partial sequence is not an acceptance — the audit trail must not
        // say otherwise (Critic, verify-resolutions round 2).
        assert.deepEqual(store.activity.query({ sessionId, eventType: sessions.FOLDER_TRUST_ACCEPTED_EVENT }), []);
      } finally {
        result = null; // already killed above; nothing further to clean up
      }
    });

    it('cancels a later staggered key once the live pane no longer shows the dialog, even though the session and tmux pane are still this launch\'s own (Arc A-Gate HOLD, PR #2712 round 3)', async () => {
      const name = 'aft-launch-answered-midway';
      projects.createProject({ name, engine: 'claude' });
      await projects.updateProject(name, { acceptFolderTrust: true });
      let result;
      let dialogStillShowing = true;
      startupDialog.check = () => ({ declared: true, dialog: dialogStillShowing ? { code: TRUST_DIALOG.code } : null, clear: !dialogStillShowing });
      try {
        // The FIRST send (0ms) goes through, same as the operator having
        // answered nothing yet. Between it and the SECOND send (500ms), the
        // operator answers the dialog by hand — the session row stays
        // ACTIVE and the tmux pane stays this launch's own the whole time,
        // so `stillOurs()` alone would wrongly allow `Enter` through onto
        // whatever the operator's own answer left in the composer.
        tmux.sendRawKey = (session, key) => {
          sentKeys.push({ session, key });
          if (key === 'Down') dialogStillShowing = false;
        };
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        const sessionId = result.session.id;
        await settleAcceptSends();

        assert.deepEqual(sentKeys.map((k) => k.key), ['Down'],
          'Enter must be cancelled once the live pane no longer shows the trust dialog, even though the session/tmux pane are unchanged');
        assert.deepEqual(store.activity.query({ sessionId, eventType: sessions.FOLDER_TRUST_ACCEPTED_EVENT }), []);
      } finally {
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });

    it('cancels the whole sequence when the session-row read throws on the first precheck, even though a later read recovers (PRR-B exact-head HOLD, PR #2712)', async (t) => {
      const name = 'aft-launch-read-throws';
      projects.createProject({ name, engine: 'claude' });
      await projects.updateProject(name, { acceptFolderTrust: true });
      let result;
      const realGet = store.sessions.get;
      // #3777 de-flake: the original window gated the simulated fault on
      // real wall-clock time (`Date.now() < throwUntil`), racing the host's
      // own scheduling of the first staggered key's 0ms `setTimeout` — on a
      // loaded host that timer could fire later than the 250ms budget,
      // letting the "fault" window close before the first precheck ever
      // ran and making `Down` send after all. Mocking `setTimeout` makes
      // both staggered keys fire only on an explicit `tick()`, so which
      // precheck sees the fault is controlled by test code, not real time.
      // Enabled before `launchSession` because `_deferEngineInit` schedules
      // both keys' timers synchronously within this same call (the scripted
      // `startupDialog.watch` above fires `onDialog` inline).
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        const sessionId = result.session.id;
        // Installed only after launch returns, so the launch's own
        // bookkeeping (which also reads session rows, e.g. the boot watch's
        // own "answered" handling) is unaffected by the fault below — only
        // calls made from here on can throw. Unconditional (no time check):
        // covers the FIRST staggered key's (`Down`, 0ms) precheck regardless
        // of how many incidental reads land first. `stillOurs()` must treat
        // the throw as "not ours" rather than let it escape uncaught.
        store.sessions.get = () => { throw new Error('simulated store read fault'); };
        // Fires the first key's timer (scheduled at relative 0ms) under the
        // fault — deterministic, no real time elapses.
        t.mock.timers.tick(0);
        await Promise.resolve();
        await Promise.resolve();
        assert.deepEqual(sentKeys, [], 'the first key must already be withheld once its own precheck throws');

        // The read recovers well before the SECOND key's (`Enter`, 500ms)
        // precheck, which would truthfully report ACTIVE on its own — but
        // the sequence is already cancelled (`allSent` latched false once
        // withheld), so `Enter` must never fire alone just because its own,
        // later check happened to succeed.
        store.sessions.get = realGet;
        t.mock.timers.tick(500);
        await Promise.resolve();
        await Promise.resolve();

        assert.deepEqual(sentKeys, [], 'neither key may send once the first precheck throws, even though the second would have recovered');
        assert.deepEqual(store.activity.query({ sessionId, eventType: sessions.FOLDER_TRUST_ACCEPTED_EVENT }), []);
      } finally {
        store.sessions.get = realGet;
        t.mock.timers.reset();
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });

    it('sends nothing and logs nothing when the project has not opted in', async () => {
      const name = 'aft-launch-noopt';
      // #3342 flipped createProject's own default to true for a project
      // that says nothing — this test is specifically about the NOT-opted-in
      // path, so it now opts out explicitly instead of relying on the
      // (changed) default.
      projects.createProject({ name, engine: 'claude', acceptFolderTrust: false });
      let result;
      try {
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        await settleAcceptSends();

        assert.deepEqual(sentKeys, []);
        assert.deepEqual(store.activity.query({ sessionId: result.session.id, eventType: sessions.FOLDER_TRUST_ACCEPTED_EVENT }), []);
        // The dialog is still observed and recorded, same as before this car
        // — opting out changes only whether it is answered. Checked via the
        // pre-existing deferred-first-turn record rather than the live
        // `launchBlocker` field, which the (unrelated, already-existing)
        // "answered" handling clears right after `onDialog` either way.
        assert.equal(store.activity.query({ sessionId: result.session.id, eventType: sessions.FIRST_TURN_DEFERRED_EVENT })[0].detail.code, 'trust_required');
      } finally {
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });
  });


  describe('launchSession — folder-trust acceptance through a REAL pane capture (#2168, Critic review PR #2712)', () => {
    // Stubbing `startupDialog.watch` itself (as the describe block above
    // does, for the OTHER half of this feature) cannot catch a defect in
    // `lib/startup-dialog.js#_read` dropping a field before it reaches
    // `onDialog` — that is exactly what the first Critic review round on this
    // PR caught: `_read` hands `onDialog` only `{code, label, meaning}`, never
    // `acceptKeys`, so a hand-built dialog fixture masked a dead production
    // path. This block drives the REAL `watch()`/`_read()`/`assessBoot()`
    // pipeline instead, stubbing only the pane capture — the one seam
    // `test/startup-dialog.test.js`'s own suite uses for the same reason.
    //
    // The captured rows are the real folder-trust dialog as measured on
    // Claude Code 2.1.283 (same fixture `test/startup-dialog.test.js` pins).
    const ESC = '\u001b';
    const styled = (text) => text.split(' ').map((w) => `${ESC}[38;5;153m${w}${ESC}[39m`).join(' ');
    const TRUST_DIALOG_PANE = Object.freeze([
      '──────────────────────────────────────────────────────────────',
      ` ${ESC}[1m${ESC}[38;5;220mAccessing${ESC}[0m ${ESC}[1m${ESC}[38;5;220mworkspace:${ESC}[0m`,
      '',
      ' /private/tmp/scratch/repo',
      '',
      ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open',
      ' source project, or work from your team). If not, take a moment to review what\'s in this folder first.',
      '',
      ' Claude Code\'ll be able to read, edit, and execute files here.',
      '',
      ' Security guide',
      '',
      ` ${styled('❯ No, exit')}`,
      '   Yes, I trust this folder',
      '',
      ` ${styled('Enter to confirm · Esc to cancel')}`,
      ''
    ]);

    let realCapturePane;
    let realCapturePaneSync;
    let realCursorInfoSync;
    let realSendRawKey;
    let realDetectEngine;
    let realHasSession;
    let realCreateSession;
    let sentKeys;

    beforeEach(() => {
      realCapturePane = startupDialog._internal.capturePane;
      realCapturePaneSync = startupDialog._internal.capturePaneSync;
      realCursorInfoSync = startupDialog._internal.cursorInfoSync;
      realSendRawKey = tmux.sendRawKey;
      realDetectEngine = engines.detectEngine;
      realHasSession = tmux.hasSession;
      realCreateSession = tmux.createSession;
      sentKeys = [];
      engines.detectEngine = () => ({ available: true });
      // No pane, and one that always counts as live, for the same reasons as
      // the wiring describe block above; this block's own point is the real
      // dialog CLASSIFIER (`capturePaneSync`/`cursorInfoSync` below), not real
      // pane liveness.
      tmux.createSession = () => true;
      tmux.hasSession = () => true;
      // The dialog's own cursor is hidden (#2128 evidence) — null is the
      // real answer `tmux.cursorInfo` gives for this exact captured frame.
      startupDialog._internal.capturePane = async () => ({ lines: TRUST_DIALOG_PANE, alternateScreen: false, cursor: null });
      // `_deferEngineInit` now re-confirms the dialog via `startupDialog.check`
      // before each staggered key (PRR-B/Arc A-Gate HOLD, PR #2712 round 3),
      // which reads the pane through the SYNC seam (`capturePaneSync` +
      // `cursorInfoSync`), a different pair from the async `capturePane` the
      // boot watch itself uses above — both are stubbed with the same real
      // captured frame so the per-key re-check sees the same dialog the boot
      // watch already detected, through the real classifier either way.
      startupDialog._internal.capturePaneSync = () => ({ lines: TRUST_DIALOG_PANE, alternateScreen: false });
      startupDialog._internal.cursorInfoSync = () => null;
      tmux.sendRawKey = (session, key) => { sentKeys.push({ session, key }); };
    });

    afterEach(() => {
      startupDialog._internal.capturePane = realCapturePane;
      startupDialog._internal.capturePaneSync = realCapturePaneSync;
      startupDialog._internal.cursorInfoSync = realCursorInfoSync;
      tmux.sendRawKey = realSendRawKey;
      engines.detectEngine = realDetectEngine;
      tmux.hasSession = realHasSession;
      tmux.createSession = realCreateSession;
    });

    it('detects the real dialog through the real boot watch and sends the real declared keys, when opted in', async () => {
      const name = 'aft-real-pane-accept';
      projects.createProject({ name, engine: 'claude' });
      await projects.updateProject(name, { acceptFolderTrust: true });
      let result;
      try {
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        // The boot poll is every 500ms (`BOOT_POLL_MS`); the dialog matches
        // on the very first read, then the accept sends stagger at 0/500ms.
        await new Promise((resolve) => setTimeout(resolve, 1200));

        assert.deepEqual(sentKeys.map((k) => k.key), ['Down', 'Enter'],
          'the real declared keys for claude.json\'s trust_required entry, found through resolve(), not a test fixture');
        const logged = store.activity.query({ sessionId: result.session.id, eventType: sessions.FOLDER_TRUST_ACCEPTED_EVENT });
        assert.equal(logged.length, 1);
        assert.equal(logged[0].detail.dialogCode, 'trust_required');
      } finally {
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });
  });


  describe('launchSession — model selection (#2188/#1967, PRR-A findings 1+2 on PR #2757)', () => {
    let realDetectEngine;
    let realHasSession;
    let realCreateSession;
    let realCheckSelection;
    let realScheduleReconciliation;
    let restoreCodex;
    let scheduled;

    beforeEach(() => {
      realDetectEngine = engines.detectEngine;
      realHasSession = tmux.hasSession;
      realCreateSession = tmux.createSession;
      realCheckSelection = engineModels.checkSelection;
      realScheduleReconciliation = sessions._scheduleModelReconciliation;
      scheduled = [];
      // The established codex-launchable harness (test/_codex-launchable.js):
      // Codex launches only once its version answers (#2233), and `otherPath`
      // covers every non-Codex engine these tests also use. `createSession`
      // fakes a successful tmux create outright, so nothing here shells to a
      // real tmux server at all.
      engines.detectEngine = detectWithCodex('/usr/bin/claude');
      tmux.hasSession = () => false;
      tmux.createSession = () => true;
      restoreCodex = standInCodex(require('../lib/startup-control-codex'));
      // Captured, not invoked for real: the real wrapper schedules a 6-second
      // timer onto the actual reconciler, which is `_verifyModelAfterLaunch`'s
      // own test's job (test/profile-reconciler.test.js), not this one's. This
      // test's job is proving `launchSession` ASKS for it, with the right args.
      sessions._scheduleModelReconciliation = (...args) => { scheduled.push(args); };
    });

    afterEach(() => {
      restoreCodex();
      engines.detectEngine = realDetectEngine;
      tmux.hasSession = realHasSession;
      tmux.createSession = realCreateSession;
      engineModels.checkSelection = realCheckSelection;
      sessions._scheduleModelReconciliation = realScheduleReconciliation;
    });

    it('refuses to launch when the selected model cannot be confirmed for the engine — no session is created', async () => {
      const name = 'launch-model-refused';
      engineModels.checkSelection = () => ({ ok: true });
      projects.createProject({ name, engine: 'codex' });
      await projects.updateProject(name, { model: 'gpt-5.6-sol' });
      // Now the model can no longer be confirmed — the roster moved, or the
      // installed CLI dropped it, between save time and this launch.
      engineModels.checkSelection = () => ({ ok: false, code: 'MODEL_UNAVAILABLE', reason: 'the installed codex CLI does not list this model for this account' });
      const result = sessions.launchSession(name, {});
      assert.equal(result.session, null);
      assert.equal(result.code, 'MODEL_UNCONFIRMED');
      assert.ok(result.error.includes('does not list this model'));
      assert.equal(store.sessions.getActive(store.projects.getByName(name).id), null,
        'a refused launch must not have created a session');
      assert.equal(scheduled.length, 0, 'nothing is scheduled when the launch itself was refused');
    });

    it('refuses MODEL_RETIRED, naming the suggested replacement, when nothing opts into auto-remap (#3440)', async () => {
      const name = 'launch-model-retired';
      const realResolveRetirement = engineModels.resolveModelRetirementForLaunch;
      engineModels.checkSelection = () => ({ ok: true });
      projects.createProject({ name, engine: 'codex' });
      await projects.updateProject(name, { model: 'gpt-5.6-sol' });
      engineModels.resolveModelRetirementForLaunch = () => ({ retired: true, action: 'prompt', replaceWith: 'gpt-6-luna', retiredOn: '2026-12-01' });
      try {
        const result = sessions.launchSession(name, {});
        assert.equal(result.session, null);
        assert.equal(result.code, 'MODEL_RETIRED');
        assert.match(result.error, /retired/);
        assert.match(result.error, /gpt-6-luna/);
        assert.equal(store.sessions.getActive(store.projects.getByName(name).id), null,
          'a refused launch must not have created a session');
        assert.equal(scheduled.length, 0, 'nothing is scheduled when the launch itself was refused');
      } finally {
        engineModels.resolveModelRetirementForLaunch = realResolveRetirement;
      }
    });

    it('auto-remaps to the replacement model when options.autoRemapRetiredModel opts in (#3440)', async () => {
      const name = 'launch-model-retired-automap';
      const realResolveRetirement = engineModels.resolveModelRetirementForLaunch;
      let checkedModel = null;
      engineModels.checkSelection = (profile, modelId) => { checkedModel = modelId; return { ok: true }; };
      projects.createProject({ name, engine: 'codex' });
      await projects.updateProject(name, { model: 'gpt-5.6-sol' });
      let seenOpts = null;
      engineModels.resolveModelRetirementForLaunch = (profile, modelId, opts) => {
        seenOpts = opts;
        return { retired: true, action: opts.autoRemap === true ? 'auto-remap' : 'prompt', replaceWith: 'gpt-6-luna', retiredOn: '2026-12-01' };
      };
      let result;
      try {
        result = sessions.launchSession(name, { autoRemapRetiredModel: true, retiredModelTier: 'lightweight' });
        assert.equal(result.error, null, result.error);
        assert.equal(seenOpts.autoRemap, true);
        assert.equal(seenOpts.tier, 'lightweight');
        assert.equal(checkedModel, 'gpt-6-luna', 'the launch must proceed with the REPLACEMENT model, not the retired one');
      } finally {
        engineModels.resolveModelRetirementForLaunch = realResolveRetirement;
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });

    it('launches normally with no model selected — the new check is a no-op when nothing is configured', () => {
      const name = 'launch-model-none';
      projects.createProject({ name, engine: 'claude' });
      let result;
      try {
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        assert.equal(scheduled.length, 0);
      } finally {
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });

    it('on a successful launch with a confirmed model, schedules the launch-time reconciliation with the right arguments', async () => {
      // Real engine profile with a real `models` block (codex) — unlike the
      // stubbed-checkSelection-only tests above, `_buildLaunchCommand` calls
      // the REAL `modelArgv`, which reads the profile's actual block, so an
      // engine with none (claude) throws here rather than silently passing.
      const name = 'launch-model-scheduled';
      engineModels.checkSelection = () => ({ ok: true });
      projects.createProject({ name, engine: 'codex' });
      await projects.updateProject(name, { model: 'gpt-5.6-sol' });
      let result;
      try {
        result = sessions.launchSession(name, {});
        assert.equal(result.error, null, result.error);
        assert.equal(scheduled.length, 1);
        const [tmuxSession, sessionId, projectId, engineId, model] = scheduled[0];
        assert.equal(tmuxSession, tmux.toSessionName(name));
        assert.equal(sessionId, result.session.id);
        assert.equal(projectId, store.projects.getByName(name).id);
        assert.equal(engineId, 'codex');
        assert.equal(model, 'gpt-5.6-sol');
      } finally {
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });

    it('does not apply a model chosen for the project\'s own engine to a launch that overrides to a different engine', async () => {
      const name = 'launch-model-override';
      engineModels.checkSelection = () => ({ ok: true });
      projects.createProject({ name, engine: 'codex' });
      await projects.updateProject(name, { model: 'gpt-5.6-sol' });
      let result;
      try {
        result = sessions.launchSession(name, { engineOverride: 'claude' });
        assert.equal(result.error, null, result.error);
        assert.equal(scheduled.length, 0, 'the override engine has nothing to do with the model chosen for the project\'s own engine');
      } finally {
        if (result && result.session) sessions.killSession(name, 'test cleanup');
      }
    });
  });
});

describe('launch readiness timers release killed-session test workers (#3564)', () => {
  it('a pending 90-second readiness watch does not keep its process alive', async () => {
    const script = `
      const sessions = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'sessions.js'))});
      sessions._awaitPaneReady('already-killed', 'test-engine', {
        profiles: { 'test-engine': { idleMarker: 'READY', decorativeRe: null } },
        capture: () => ({ lines: ['still booting'] })
      });
    `;
    const started = Date.now();
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = await Promise.race([
      new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
      new Promise((resolve) => setTimeout(() => resolve(null), 5000))
    ]);
    if (!exited) child.kill('SIGKILL');
    assert.ok(exited, 'the worker must not wait out PANE_READY_TIMEOUT_MS');
    assert.deepEqual(exited, { code: 0, signal: null }, stderr);
    assert.ok(Date.now() - started < 5000, 'exit should be a small constant after the watch starts');
  });
});
