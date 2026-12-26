'use strict';

/*
 * Governed model/engine switch (#2598): target validation through
 * `lib/engine-models.js`, the boundary-mode safety gate (clearance, inbox,
 * git), the outage-takeover recovery path (worktree snapshot + termination),
 * and the decider-outage escalation check. Every production side effect
 * (session refresh, kill, git) is exercised through an injected fake here —
 * nothing in this file starts tmux, touches the real database, or runs `git`
 * against a repo it did not create itself in a temp directory.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { initRepo } = require('./_temp-repo');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const modelSwitch = require('../lib/model-switch');
const profileReconciler = require('../lib/profile-reconciler');
const continuity = require('../lib/continuity');
const engineModels = require('../lib/engine-models');

require('./_tmux-guard').installTmuxGuard();

// #3440 PRR-A/PRR-B R-Gate BLOCKING 1/3 follow-up: `checkSelectionAsync`'s
// `agy-models-cli` reader caches a read for AGY_MODELS_CACHE_TTL_MS keyed
// only on the command/args, never on the injected `runAgyModels` stub or
// test identity. File-level (not nested in one `describe`) because the
// pollution is cross-describe, not just cross-test within one block: an
// earlier `describe('...validateSwitchTarget')` test's injected roster
// silently answered a LATER `describe('...attemptModelRetirementRecovery')`
// test's different injected roster the first time this was scoped to only
// the first block — exactly the cross-test masking risk PRR-A/PRR-B's own
// review raised, just one level wider than the first fix caught.
beforeEach(() => {
  engineModels._internals._clearAgyModelsCache();
});

describe('lib/model-switch — validateSwitchTarget', () => {
  it('refuses a malformed engine id', async () => {
    const result = await modelSwitch.validateSwitchTarget({ engine: 'not/an/id', model: 'claude-sonnet-5' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ENGINE_MALFORMED');
  });

  it('refuses a malformed model id', async () => {
    const result = await modelSwitch.validateSwitchTarget({ engine: 'claude', model: '--not-a-model' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MODEL_MALFORMED');
  });

  it('refuses an unknown engine', async () => {
    const result = await modelSwitch.validateSwitchTarget(
      { engine: 'nonexistent-engine', model: 'claude-sonnet-5' },
      { getEngineProfile: () => null }
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ENGINE_UNKNOWN');
  });

  it('refuses when the engine profile declares no models block', async () => {
    const result = await modelSwitch.validateSwitchTarget(
      { engine: 'bare-engine', model: 'claude-sonnet-5' },
      { getEngineProfile: () => ({ id: 'bare-engine', name: 'Bare' }) }
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ENGINE_HAS_NO_MODELS');
  });

  it('refuses a model not on the engine\'s offered list', async () => {
    const profile = {
      id: 'fake', name: 'Fake',
      models: { flag: '--model', offered: ['claude-sonnet-5'], roster: { source: 'codex-models-cache' } }
    };
    const result = await modelSwitch.validateSwitchTarget(
      { engine: 'fake', model: 'claude-opus-5-5' },
      { getEngineProfile: () => profile, readFile: () => JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: 'claude-sonnet-5' }] }) }
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MODEL_NOT_OFFERED');
  });

  it('refuses when the installed CLI\'s roster cannot be read', async () => {
    const profile = {
      id: 'fake', name: 'Fake',
      models: { flag: '--model', offered: ['claude-sonnet-5'], roster: { source: 'codex-models-cache' } }
    };
    const result = await modelSwitch.validateSwitchTarget(
      { engine: 'fake', model: 'claude-sonnet-5' },
      { getEngineProfile: () => profile, readFile: () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); } }
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ROSTER_UNAVAILABLE');
  });

  it('accepts an offered model the installed CLI\'s roster actually lists', async () => {
    const profile = {
      id: 'fake', name: 'Fake',
      models: { flag: '--model', offered: ['claude-sonnet-5'], roster: { source: 'codex-models-cache' } }
    };
    const fakeCache = JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: 'claude-sonnet-5', display_name: 'Sonnet' }] });
    const result = await modelSwitch.validateSwitchTarget(
      { engine: 'fake', model: 'claude-sonnet-5' },
      { getEngineProfile: () => profile, readFile: () => fakeCache }
    );
    assert.equal(result.ok, true);
  });

  it('refuses a switch to a model the CLI hides, and says which one to take (#4265)', async () => {
    const profile = {
      id: 'fake', name: 'Fake',
      models: { flag: '--model', offered: ['gpt-old'], roster: { source: 'codex-models-cache' } }
    };
    const cache = JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: 'gpt-old', visibility: 'hide', upgrade: { model: 'gpt-new' } }, { slug: 'gpt-new' }] });
    const deps = { getEngineProfile: () => profile, readFile: () => cache };
    const refused = await modelSwitch.validateSwitchTarget({ engine: 'fake', model: 'gpt-old' }, deps);
    assert.equal(refused.code, 'MODEL_NOT_OFFERED');
    assert.match(refused.reason, /gpt-new/);
    const named = await modelSwitch.validateSwitchTarget({ engine: 'fake', model: 'gpt-old' }, { ...deps, newChoice: false });
    assert.equal(named.ok, true, 'TangleClaw\'s own replacement is nobody\'s choice');
  });

  it('accepts an offered model on an ASYNC-only roster via checkSelectionAsync (#3440 PRR-A/PRR-B R-Gate BLOCKING 1)', async () => {
    const profile = {
      id: 'antigravity', name: 'Antigravity',
      models: { flag: '--model', offered: ['gemini-4-neon-high'], roster: { source: 'agy-models-cli' } }
    };
    const result = await modelSwitch.validateSwitchTarget(
      { engine: 'antigravity', model: 'gemini-4-neon-high' },
      { getEngineProfile: () => profile, runAgyModels: async () => 'gemini-4-neon-high\tGemini 4 Neon (High)\n' }
    );
    assert.deepEqual(result, { ok: true });
  });

  it('refuses MODEL_UNAVAILABLE for an offered model the async roster does not actually list', async () => {
    const profile = {
      id: 'antigravity', name: 'Antigravity',
      models: { flag: '--model', offered: ['gemini-4-neon-high'], roster: { source: 'agy-models-cli' } }
    };
    const result = await modelSwitch.validateSwitchTarget(
      { engine: 'antigravity', model: 'gemini-4-neon-high' },
      { getEngineProfile: () => profile, runAgyModels: async () => 'gemini-4-carbon-high\tGemini 4 Carbon (High)\n' }
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MODEL_UNAVAILABLE');
  });
});

describe('lib/model-switch — switchSessionModel', () => {
  let tmpDir;
  let projectPath;
  let project;

  const target = () => ({
    getEngineProfile: () => ({
      id: 'fake', name: 'Fake',
      models: { flag: '--model', offered: ['claude-sonnet-5'], roster: { source: 'codex-models-cache' } }
    }),
    readFile: () => JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: 'claude-sonnet-5', display_name: 'Sonnet' }] })
  });

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-project-'));
    project = store.projects.create({ name: `proj-${Date.now()}-${Math.random().toString(36).slice(2)}`, path: projectPath });
  });

  it('refuses before touching anything when target validation fails', async () => {
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'not/valid', model: 'claude-sonnet-5' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ENGINE_MALFORMED');
  });

  it('refuses an unknown project', async () => {
    const result = await modelSwitch.switchSessionModel('no-such-project', { engine: 'fake', model: 'claude-sonnet-5' }, target());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PROJECT_NOT_FOUND');
  });

  it('refuses boundary mode when there is no active session', async () => {
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, target());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NO_ACTIVE_SESSION');
  });

  it('refuses boundary mode when the boundary check finds blockers, and touches nothing', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let refreshCalled = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: false, blockers: ['git worktree is not clean'], details: {} }),
      refreshSession: () => { refreshCalled = true; }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
    assert.deepEqual(result.blockers, ['git worktree is not clean']);
    assert.equal(refreshCalled, false);
    assert.equal(store.projects.get(project.id).engineId, 'claude');
  });

  it('cross-provider: calls sessions.triggerWrap with the project name and the side-effect-neutralizing options, before killing or relaunching (PRR-A Round 4 BLOCKING 2, #2598)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let wrapArgs = null;
    let killed = false;
    let launched = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: (name, wopts) => { wrapArgs = { name, wopts }; return { ok: true, lifecycleCompleted: true, sessionId: session.id }; },
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(wrapArgs, {
      name: project.name,
      wopts: { keepSessionRunning: false, skipTests: true, prHandling: 'defer', bumpLevel: 'none' }
    });
    assert.equal(killed, true);
    assert.equal(launched, true);
  });

  it('cross-provider: refuses (SESSION_SUPERSEDED) without killing or relaunching, when triggerWrap reports lifecycleCompleted: false (PRR-A Round 5 BLOCKING 2, #2598)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    let launched = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      // The PIPELINE succeeded (`ok: true`) but the SESSION did not — e.g.
      // the session this wrap was claimed against was killed or replaced
      // mid-wrap (lib/sessions.js's own triggerWrap doc comment: "a
      // pipeline that succeeds against a session someone killed mid-wrap
      // writes nothing").
      triggerWrap: () => ({ ok: true, lifecycleCompleted: false, sessionId: session.id }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.code, 'SESSION_SUPERSEDED');
    assert.equal(killed, false, 'must never kill a session once the wrap itself reports it did not complete the lifecycle');
    assert.equal(launched, false, 'must never launch a successor on an unconfirmed lifecycle');
    // #3216 (Pillar 3 — PRR-A R2 finding 1): SQLite and project.json both
    // roll back together, not left on the never-completed target.
    assert.equal(store.projects.get(project.id).engineId, 'claude');
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
  });

  it('cross-provider: refuses (SESSION_SUPERSEDED) when triggerWrap\'s own sessionId does not match the session this switch started with', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    let launched = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id + 999 }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SESSION_SUPERSEDED');
    assert.equal(killed, false);
    assert.equal(launched, false);
    assert.equal(store.projects.get(project.id).engineId, 'claude');
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
  });

  it('cross-provider: refuses (SESSION_SUPERSEDED) rather than killing a REPLACEMENT session or launching a third, when a different session is active after triggerWrap', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const replacement = { id: session.id + 1, name: project.name };
    let killed = false;
    let launched = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      getActiveSession: () => replacement,
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.code, 'SESSION_SUPERSEDED');
    assert.equal(killed, false, 'must never kill the replacement session');
    assert.equal(launched, false, 'must never launch a third session');
    assert.equal(store.projects.get(project.id).engineId, 'claude');
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
  });

  it('cross-provider: refuses (WRAP_FAILED) before killing or relaunching, when the governed wrap itself fails', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    let launched = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: false, error: 'test step failed: 3 failing assertions' }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'WRAP_FAILED');
    assert.match(result.error, /3 failing assertions/);
    assert.equal(killed, false, 'must not kill the session once the governed wrap itself failed');
    assert.equal(launched, false);
    // #3216 (Pillar 3 — PRR-A R2 finding 1): the config write already
    // happened (it precedes the wrap), but this switch did NOT complete —
    // both SQLite and project.json are rolled back to what they held
    // before this attempt, not left on the never-applied target.
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
    assert.equal(store.projects.get(project.id).engineId, 'claude');
  });

  // PRR-A R-Gate R3 finding (PR #3237): `loadProjectConfig`'s default
  // implementation merges in every default field, so restoring THAT
  // object would create a project.json where none existed, or inflate a
  // sparse one with keys it never had — lossy. Rollback must restore the
  // exact raw on-disk state instead.
  it('rollback when .tangleclaw/project.json did not exist before this attempt: the file remains absent after rollback, not created with defaults', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const configPath = path.join(projectPath, '.tangleclaw', 'project.json');
    assert.equal(fs.existsSync(configPath), false, 'precondition: no project.json exists yet');
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: false, error: 'test step failed' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'WRAP_FAILED');
    assert.equal(fs.existsSync(configPath), false, 'rollback must not CREATE a default-expanded project.json where none existed before');
    assert.equal(store.projects.get(project.id).engineId, 'claude');
  });

  it('rollback when .tangleclaw/project.json was initially SPARSE: the exact original sparse bytes are preserved, not expanded with defaults', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const configDir = path.join(projectPath, '.tangleclaw');
    const configPath = path.join(configDir, 'project.json');
    fs.mkdirSync(configDir, { recursive: true });
    // A deliberately sparse file — fewer keys than DEFAULT_PROJECT_CONFIG,
    // and in a non-canonical key order/formatting a round-trip through
    // JSON.stringify would not reproduce byte-for-byte.
    const sparseRaw = '{\n  "engine": "claude",\n  "customField": "keep-me"\n}\n';
    fs.writeFileSync(configPath, sparseRaw);
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: false, error: 'test step failed' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'WRAP_FAILED');
    assert.equal(fs.readFileSync(configPath, 'utf8'), sparseRaw, 'the exact original raw bytes are restored, not a default-expanded reconstruction');
    assert.equal(store.projects.get(project.id).engineId, 'claude');
  });

  it('cross-provider: refuses (WRAP_FAILED) when triggerWrap returns a falsy result entirely', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => null
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'WRAP_FAILED');
    assert.match(result.error, /governed wrap failed/);
  });

  it('switches (cross-provider relaunch), refreshes the session, and persists engine/model when at boundary', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let refreshArgs = null;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      refreshSession: (p, s) => { refreshArgs = { projectName: p.name }; }
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'boundary');
    assert.equal(result.sameProvider, false); // project was on 'claude', target engine is 'fake'
    assert.deepEqual(refreshArgs, { projectName: project.name });
    assert.equal(store.projects.get(project.id).engineId, 'fake');
    const savedConfig = store.projectConfig.load(projectPath);
    assert.equal(savedConfig.model, 'claude-sonnet-5');
    // effort has no persisted field (#2188's schema has none) — only the
    // live reconciler sees it, and this is the cross-provider (relaunch)
    // path, which never touches the reconciler at all.
    assert.equal(savedConfig.effort, undefined);
  });

  it('persists the new config BEFORE refreshing the session, so an interrupted refresh never leaves the old config behind', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let engineIdWhenRefreshRan = null;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      refreshSession: () => { engineIdWhenRefreshRan = store.projects.get(project.id).engineId; }
    });
    assert.equal(result.ok, true);
    assert.equal(engineIdWhenRefreshRan, 'fake', 'the project row must already carry the new engine by the time refresh runs');
  });

  it('cross-provider: refuses (KILL_FAILED) when killSession fails, using the real default refreshSession', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      // The real default `getActiveSession` reads `store.sessions.getActive`,
      // which is still active here (the stubbed triggerWrap didn't end it) —
      // this is exactly the "lightweight test double" case the kill-as-
      // cleanup fallback exists for.
      killSession: () => ({ error: 'tmux has-session: no server running' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'KILL_FAILED');
    assert.match(result.error, /tmux has-session/);
    assert.equal(store.projects.get(project.id).engineId, 'claude');
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
  });

  it('cross-provider: refuses (LAUNCH_FAILED) when launchSession fails after a successful kill', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => ({ error: 'ENGINE_PROFILE_INVALID' })
    });
    assert.equal(killed, true);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'LAUNCH_FAILED');
    assert.match(result.error, /ENGINE_PROFILE_INVALID/);
    assert.equal(store.projects.get(project.id).engineId, 'claude');
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
  });

  it('cross-provider: the real default killSession records stoppedBy \'model-switch\' on the session row (#2249)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      // killSession NOT overridden: this exercises the real default closure
      // (lib/model-switch.js's `refreshSession`), which must tag the kill
      // with SESSION_STOP_SOURCES.MODEL_SWITCH — never the route's default.
      launchSession: () => ({ error: null })
    });
    assert.equal(result.ok, true);
    const row = store.sessions.get(session.id);
    assert.equal(row.status, 'killed');
    assert.equal(row.stoppedBy, 'model-switch');
    assert.match(row.stopReason, /governed model switch/);
  });

  it('cross-provider: writes a continuity handoff naming the active plan before killing', async () => {
    const plansDir = path.join(projectPath, '.tangleclaw', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    const olderPlan = path.join(plansDir, 'older-plan.md');
    fs.writeFileSync(olderPlan, '# old\n');
    fs.utimesSync(olderPlan, new Date(Date.now() - 3600000), new Date(Date.now() - 3600000));
    const newestPlan = path.join(plansDir, 'newest-plan.md');
    fs.writeFileSync(newestPlan, '# newest\n');

    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', reason: 'ship chunk 2' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      refreshSession: () => ({ ok: true })
    });
    assert.equal(result.ok, true);
    const handoff = JSON.parse(fs.readFileSync(path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json'), 'utf8'));
    assert.equal(handoff.project, project.name);
    assert.equal(handoff.mode, 'boundary');
    assert.equal(handoff.reason, 'ship chunk 2');
    assert.equal(handoff.planPath, newestPlan);
    assert.equal(handoff.appliedModel, 'claude-sonnet-5');
    assert.ok(handoff.writtenAt);
    // The REAL mechanism lib/sessions.js#_resumeSource reads back at the
    // next launch (continuity.readIndex) — confirmed by reading that
    // function directly, not assumed.
    const index = continuity.readIndex(projectPath);
    assert.ok(index, 'a continuity index must exist after a cross-provider switch');
    assert.match(index.currentState, /ship chunk 2|session/i);
    assert.match(index.nextAction, new RegExp(newestPlan.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  it('cross-provider: preserves an existing curated Map in the continuity index rather than wiping it (PRR-A WARNING, Round 4)', async () => {
    // A prior wrap's curated Map, written before this switch ever runs.
    continuity.writeIndex(projectPath, {
      project: project.name, currentState: 'old state', nextAction: 'old action',
      map: '- `lib/foo.js` — does the foo thing\n- `lib/bar.js` — does the bar thing',
      freshness: { sha: 'deadbeef', branch: 'main', writtenAt: new Date().toISOString(), tier: 'full' }
    });

    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      refreshSession: () => ({ ok: true })
    });
    assert.equal(result.ok, true, result.error);
    const existing = continuity.readIndexRaw(projectPath);
    assert.match(existing.map, /lib\/foo\.js/, 'a curated Map from before this switch must survive it, not be wiped by writeIndex regenerating the file');
    assert.match(existing.map, /lib\/bar\.js/);
  });

  it('cross-provider: refuses (EFFORT_UNSUPPORTED_ON_RELAUNCH) before touching anything', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', effort: 'high' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EFFORT_UNSUPPORTED_ON_RELAUNCH');
    assert.equal(store.projects.get(project.id).engineId, 'claude', 'nothing touched — refused before _applyToProjectConfig');
  });

  it('cross-provider: fails closed (HANDOFF_WRITE_FAILED) before killing, when the continuity index cannot be written', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      killSession: () => { killed = true; return { error: null }; },
      writeContinuityIndex: () => { throw new Error('disk full'); }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'HANDOFF_WRITE_FAILED');
    assert.match(result.error, /disk full/);
    assert.equal(killed, false, 'must not kill the session once the handoff cannot be recorded');
    assert.equal(store.projects.get(project.id).engineId, 'claude');
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
  });

  it('same-provider: reconciles the live session through lib/profile-reconciler instead of relaunching', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'fake', tmuxSession: 'the-tmux-name', primePrompt: null });
    store.projects.update(project.id, { engine_id: 'fake' });
    let setArgs = null;
    let checkpointArgs = null;
    let reconcileArgs = null;
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', effort: 'high' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      // PRR-A Round 5 BLOCKING 3: this test's `effort: 'high'` now gates on
      // the engine's adapter supporting `effortMode` BEFORE anything below
      // is touched — the fake engine needs one that does, to keep
      // exercising the plumbing this test is actually about.
      getAdapter: () => ({ supports: (c) => c === 'effortMode' }),
      setDesiredProfile: (id, profile) => { setArgs = { id, profile }; },
      recordCheckpoint: (id, receipt) => { checkpointArgs = { id, receipt }; },
      reconcile: (id, tmuxSession, rdeps) => { reconcileArgs = { id, tmuxSession, rdeps }; return { ok: true, state: 'verified' }; }
    });
    assert.equal(result.ok, true);
    assert.equal(result.sameProvider, true);
    assert.deepEqual(setArgs, { id: `session:${session.id}`, profile: { engine: 'fake', model: 'claude-sonnet-5', effort: 'high' } });
    assert.equal(checkpointArgs.id, `session:${session.id}`);
    assert.equal(checkpointArgs.receipt.safeToClear, true);
    assert.equal(checkpointArgs.receipt.generation, session.id);
    assert.equal(reconcileArgs.id, `session:${session.id}`);
    assert.equal(reconcileArgs.tmuxSession, 'the-tmux-name');
    assert.equal(reconcileArgs.rdeps.currentGeneration, session.id);
    // Required, not optional: lib/profile-reconciler.js's Claude adapter
    // fails closed (returns null, which can never match) unless BOTH are
    // given — a prior version of this call omitted them entirely.
    assert.equal(reconcileArgs.rdeps.projectPath, projectPath);
    assert.equal(reconcileArgs.rdeps.startedAtMs, profileReconciler.parseLaunchTimestampMs(session.startedAt));
    assert.ok(Number.isFinite(reconcileArgs.rdeps.startedAtMs), 'startedAtMs must be a finite number, not NaN/undefined');
    // PRR-A Round 4 (#2598): never trust a pre-switch match by coincidence —
    // `/clear` must always run for a live switch.
    assert.equal(reconcileArgs.rdeps.requireClear, true);
  });

  // #3216 (Pillar 3): projects.engine_id (SQLite) can drift from the LIVE
  // session's own engine — a prior switch's relaunch succeeding but a later
  // write racing or failing, or a session started with an engineOverride
  // never persisted back. sameProvider must be decided from the live
  // session, not the drifted row.
  describe('engine SSOT convergence — projects.engine_id drifted from the live session (#3216)', () => {
    it('project row drifted to "codex" while the live session is still on "antigravity": switching to "codex" is a CROSS-PROVIDER relaunch, not a same-provider reconcile', async () => {
      store.projects.update(project.id, { engine_id: 'codex' }); // SQLite: stale, says codex
      const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null }); // live: actually antigravity
      let killed = false;
      let launched = false;
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'codex', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
        killSession: () => { killed = true; return { error: null }; },
        launchSession: () => { launched = true; return { error: null }; }
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.sameProvider, false, 'the LIVE session is on antigravity, not codex — this must relaunch, not reconcile in place');
      assert.equal(killed, true, 'a cross-provider switch kills the old session');
      assert.equal(launched, true, 'and launches a codex successor');
      assert.equal(store.projects.get(project.id).engineId, 'codex');
    });

    it('project row drifted to "antigravity" while the live session is still on "claude": switching to "claude" is a SAME-PROVIDER reconcile, and heals projects.engine_id back to "claude"', async () => {
      store.projects.update(project.id, { engine_id: 'antigravity' }); // SQLite: stale, says antigravity
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'the-tmux-name', primePrompt: null }); // live: actually claude
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        setDesiredProfile: () => {},
        recordCheckpoint: () => {},
        reconcile: () => ({ ok: true, state: 'verified' })
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.sameProvider, true, 'the LIVE session is already on claude, same as the target — this must reconcile in place, not relaunch');
      assert.equal(store.projects.get(project.id).engineId, 'claude', 'projects.engine_id is healed back to what the live session actually runs');
    });

    it('project.json already names a stale "engine" field: a switch updates it to the target engine alongside model, never leaving it behind', async () => {
      fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, '.tangleclaw', 'project.json'), JSON.stringify({ engine: 'antigravity', model: 'old-model' }));
      store.projects.update(project.id, { engine_id: 'antigravity' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
        killSession: () => ({ error: null }),
        launchSession: () => ({ error: null })
      });
      assert.equal(result.ok, true, result.error);
      const savedConfig = store.projectConfig.load(projectPath);
      assert.equal(savedConfig.engine, 'claude', 'project.json#engine must track the target, never stay on the stale value');
      assert.equal(savedConfig.model, 'claude-sonnet-5');
    });

    // PRR-A R1 finding 1 (PR #3237): `updateSessionEngine`'s own default
    // must resolve to a REAL write, not stay a no-op forever waiting on a
    // store method that doesn't exist — and convergence must actually run
    // whenever a session row's `engine_id` differs from the target, not
    // only in the narrow case `sameProvider`'s own computation happens to
    // produce.
    it('updateSessionEngine (no deps override): a falsy session.engine_id falls back to project.engineId for sameProvider, then the REAL raw-SQLite fallback (store.getDb()) persists the convergence', async () => {
      store.projects.update(project.id, { engine_id: 'claude' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      // `sessions.start` requires a truthy engineId, so the only way to
      // reach the state `activeEngineId` falls back to `project.engineId`
      // (session.engineId falsy) is a raw write after creation — simulating
      // a legacy/corrupted row.
      store.getDb().prepare('UPDATE sessions SET engine_id = ? WHERE id = ?').run('', session.id);
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        setDesiredProfile: () => {},
        recordCheckpoint: () => {},
        reconcile: () => ({ ok: true, state: 'verified' })
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.sameProvider, true, 'falls back to project.engineId ("claude"), matching the target — a same-provider reconcile');
      // No store.sessions.update/updateEngine method exists (confirmed
      // against lib/store/sessions.js) — this only persists if the raw
      // SQLite UPDATE through store.getDb() actually ran.
      assert.equal(store.sessions.get(session.id).engineId, 'claude', 'the real DB row is converged, not left at the falsy value');
    });

    it('cross-provider relaunch: converges the SUCCESSOR session row\'s engine_id when launchSession leaves it on the wrong value', async () => {
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      let successorId = null;
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
        killSession: () => {
          store.sessions.kill(session.id, 'test switch (#3216)', store.SESSION_STOP_SOURCES.MODEL_SWITCH);
          return { error: null };
        },
        // Simulate a real launch that creates the successor row but — the
        // exact bug this convergence check exists to correct — persists
        // the WRONG engine_id on it.
        launchSession: () => {
          const successor = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'y', primePrompt: null });
          successorId = successor.id;
          return { error: null };
        }
      });
      assert.equal(result.ok, true, result.error);
      assert.ok(successorId, 'a successor session row must have been created by the stub');
      assert.equal(
        store.sessions.get(successorId).engineId, 'fake',
        'the successor row is converged to the target engine, not left at the wrong value the stub persisted'
      );
    });

    it('cross-provider relaunch: a successor row already correct is left untouched (no spurious write)', async () => {
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      let successorId = null;
      let updateCalls = 0;
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
        killSession: () => {
          store.sessions.kill(session.id, 'test switch (#3216)', store.SESSION_STOP_SOURCES.MODEL_SWITCH);
          return { error: null };
        },
        launchSession: () => {
          const successor = store.sessions.start({ projectId: project.id, engineId: 'fake', tmuxSession: 'y', primePrompt: null });
          successorId = successor.id;
          return { error: null };
        },
        updateSessionEngine: () => { updateCalls += 1; }
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(updateCalls, 0, 'already correct — no convergence write needed');
      assert.equal(store.sessions.get(successorId).engineId, 'fake');
    });
  });

  // PRR-A R1 finding 2 (PR #3237): a `project.json` read/write failure
  // after SQLite's own `projects.engine_id` was already updated must not
  // leave the two split.
  describe('_applyToProjectConfig rollback — project.json write fails after SQLite already updated (#3216)', () => {
    it('saveProjectConfig throws: SQLite engine_id is rolled back to the PREVIOUS value, and the error propagates', async () => {
      store.projects.update(project.id, { engine_id: 'claude' });
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      await assert.rejects(
        () => modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
          ...target(),
          checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
          setDesiredProfile: () => {},
          recordCheckpoint: () => {},
          reconcile: () => ({ ok: true, state: 'verified' }),
          saveProjectConfig: () => { throw new Error('disk full'); }
        }),
        /disk full/
      );
      assert.equal(store.projects.get(project.id).engineId, 'claude', 'rolled back to the value before this call — never left naming the new engine while project.json failed to update');
    });

    // PRR-A R-Gate R5 finding 2 (PR #3237): raw-byte restoration must
    // apply even when saveProjectConfig is a CUSTOM test double, as long
    // as it actually touches the real on-disk file — e.g. one that
    // truncates/partially writes project.json (simulating ENOSPC mid-
    // write) before throwing. The object-based round-trip via the
    // injected saveProjectConfig itself cannot recover from this, since
    // calling that SAME throwing double again would just throw again.
    it('saveProjectConfig truncates the real project.json then throws: the ORIGINAL bytes are restored, not the truncated partial write', async () => {
      store.projects.update(project.id, { engine_id: 'claude' });
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      const configDir = path.join(projectPath, '.tangleclaw');
      const configPath = path.join(configDir, 'project.json');
      fs.mkdirSync(configDir, { recursive: true });
      const originalRaw = '{\n  "engine": "antigravity",\n  "customField": "keep-me"\n}\n';
      fs.writeFileSync(configPath, originalRaw);
      await assert.rejects(
        () => modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
          ...target(),
          checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
          setDesiredProfile: () => {},
          recordCheckpoint: () => {},
          reconcile: () => ({ ok: true, state: 'verified' }),
          saveProjectConfig: (p) => {
            // Simulates a real partial write (e.g. ENOSPC mid-write):
            // some bytes actually landed on disk before the failure.
            fs.writeFileSync(path.join(p, '.tangleclaw', 'project.json'), '{\n  "engine": "cla');
            throw new Error('ENOSPC');
          }
        }),
        /ENOSPC/
      );
      assert.equal(fs.readFileSync(configPath, 'utf8'), originalRaw, 'the exact ORIGINAL bytes are restored, not the truncated partial write the throwing double left behind');
      assert.equal(store.projects.get(project.id).engineId, 'claude');
    });

    it('loadProjectConfig throws: SQLite engine_id is rolled back the same way', async () => {
      store.projects.update(project.id, { engine_id: 'claude' });
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      await assert.rejects(
        () => modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
          ...target(),
          checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
          setDesiredProfile: () => {},
          recordCheckpoint: () => {},
          reconcile: () => ({ ok: true, state: 'verified' }),
          loadProjectConfig: () => { throw new Error('EACCES'); }
        }),
        /EACCES/
      );
      assert.equal(store.projects.get(project.id).engineId, 'claude');
    });

    it('a cross-provider switch rolling back still restores the PREVIOUS (different) engine, not the target', async () => {
      store.projects.update(project.id, { engine_id: 'antigravity' });
      store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
      await assert.rejects(
        () => modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
          ...target(),
          checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
          saveProjectConfig: () => { throw new Error('disk full'); }
        }),
        /disk full/
      );
      assert.equal(store.projects.get(project.id).engineId, 'antigravity', 'restored to what it was before this switch attempt, not left on the target engine');
    });
  });

  it('same-provider: refuses (EFFORT_UNSUPPORTED_BY_ENGINE) before mutating project.json or sending any tmux keys, when the engine adapter does not support effortMode (PRR-A Round 5 BLOCKING 3, #2598)', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const sentKeys = [];
    // No getAdapter override here — this exercises the REAL
    // lib/profile-reconciler.js#CLAUDE_ADAPTER.supports('effortMode'),
    // confirmed false by reading that adapter's own source.
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5', effort: 'high' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      tmux: { sendKeysAsync: async (sessionArg, cmd) => sentKeys.push({ session: sessionArg, cmd }) }
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.code, 'EFFORT_UNSUPPORTED_BY_ENGINE');
    assert.equal(store.projects.get(project.id).engineId, 'claude', 'nothing touched — refused before _applyToProjectConfig');
    assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'project.json')), false, 'project.json must never be written');
    assert.deepEqual(sentKeys, [], 'no tmux keys sent');
  });

  it('same-provider: refuses (EFFORT_UNSUPPORTED_BY_ENGINE) for an engine with no registered adapter at all', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'fake', tmuxSession: 'x', primePrompt: null });
    store.projects.update(project.id, { engine_id: 'fake' });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', effort: 'high' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EFFORT_UNSUPPORTED_BY_ENGINE');
  });

  it('same-provider: a non-stubbed reconcile actually sends /clear + /model and verifies against the post-switch transcript (#2598 BLOCKING 2, PRR-A Round 3 BLOCKING 1)', async () => {
    const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-claudehome-'));
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'the-real-tmux', primePrompt: null });
    const startedAtMs = profileReconciler.parseLaunchTimestampMs(session.startedAt);

    // Pre-switch evidence that the session already ran on a DIFFERENT
    // model, so the initial observation genuinely does not match the
    // upcoming switch target (proving /clear + /model fire for a real
    // reason, not skipped by coincidence). `startedAtMs + 2000` clears the
    // reader's own one-second same-instant ambiguity window around
    // `session.startedAt` (SQLite's `started_at` column has only
    // second resolution) the same way the BLOCKING 2 test above does.
    const transcriptDir = path.join(claudeHome, 'projects', 'some-slug');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'abc123.jsonl');
    fs.writeFileSync(transcriptFile, JSON.stringify({
      type: 'assistant', cwd: projectPath, timestamp: new Date(startedAtMs + 2000).toISOString(),
      message: { model: 'claude-opus-4-6' }
    }) + '\n');

    const sentKeys = [];
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      claudeHome,
      tmux: {
        sendKeysAsync: async (sessionArg, cmd) => {
          sentKeys.push({ session: sessionArg, cmd });
          // A real Claude Code session appends a new transcript record once
          // `/model <id>` actually lands — simulated here by appending one
          // ourselves, which also refreshes the file's own mtime past the
          // switch's start instant, same as the real file would.
          if (cmd === '/model claude-sonnet-5') {
            fs.appendFileSync(transcriptFile, JSON.stringify({
              type: 'assistant', cwd: projectPath, timestamp: new Date().toISOString(),
              message: { model: 'claude-sonnet-5' }
            }) + '\n');
          }
        }
      }
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.sameProvider, true);
    // Proof this actually drove the live control loop against the real
    // adapter/observer — not a stub that always answers ok, and not an
    // early-exit match against stale pre-switch evidence.
    assert.ok(sentKeys.some((k) => k.cmd === '/clear'), 'must send /clear');
    assert.ok(sentKeys.some((k) => k.cmd === '/model claude-sonnet-5'), 'must send /model claude-sonnet-5');
  });

  it('same-provider: a non-stubbed reconcile polls past an ASYNCHRONOUS post-command write (the real shape — sendKeys returns before the CLI flushes, and NO assistant turn ever runs) and still reaches verified (PRR-A Round 5 BLOCKING 1, #2598)', async () => {
    const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-claudehome-'));
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'the-real-tmux', primePrompt: null });
    const startedAtMs = profileReconciler.parseLaunchTimestampMs(session.startedAt);

    const transcriptDir = path.join(claudeHome, 'projects', 'some-slug');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'abc123.jsonl');
    fs.writeFileSync(transcriptFile, JSON.stringify({
      type: 'assistant', cwd: projectPath, timestamp: new Date(startedAtMs + 2000).toISOString(),
      message: { model: 'claude-opus-4-6' }
    }) + '\n');

    const sentKeys = [];
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      claudeHome,
      // A smaller, faster poll budget than the real default — this test
      // still exercises the REAL setTimeout-based `sleep`, just tuned so
      // the whole test finishes in well under a second.
      postControlPollAttempts: 10, postControlPollMs: 10,
      tmux: {
        sendKeysAsync: async (sessionArg, cmd) => {
          sentKeys.push({ session: sessionArg, cmd });
          // The real asynchronous delivery shape: `tmux.sendKeysAsync` settles
          // IMMEDIATELY, before Claude Code has written anything — the
          // system/local_command record lands moments later, scheduled
          // here via a real setTimeout rather than synchronously before
          // this function returns. No assistant turn ever runs at all —
          // a clean chunk boundary prompts no new conversation.
          if (cmd === '/model claude-sonnet-5') {
            setTimeout(() => {
              // The REAL succeeded two-row exchange (PRR-A Round 7,
              // verified against a live Claude Code v2.1.283 probe on
              // this host) — both rows `type: "user"`, neither carrying a
              // `commandRun` field at all.
              const now = new Date().toISOString();
              fs.appendFileSync(transcriptFile, [
                JSON.stringify({
                  type: 'user', uuid: 'inv-1', cwd: projectPath, timestamp: now,
                  message: { role: 'user', content: '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>claude-sonnet-5</command-args>' }
                }),
                JSON.stringify({
                  type: 'user', uuid: 'conf-1', parentUuid: 'inv-1', cwd: projectPath, timestamp: now,
                  message: { role: 'user', content: '<local-command-stdout>Set model to `Sonnet 5` and saved as your default for new sessions</local-command-stdout>' }
                })
              ].join('\n') + '\n');
            }, 15);
          }
        }
      }
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.sameProvider, true);
    assert.ok(sentKeys.some((k) => k.cmd === '/clear'));
    assert.ok(sentKeys.some((k) => k.cmd === '/model claude-sonnet-5'));
  });

  it('same-provider: a non-stubbed reconcile still sends /clear + /model and re-verifies against a post-clear record, even when the PRE-switch transcript already names the target model (PRR-A Round 4 BLOCKING 1)', async () => {
    const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-claudehome-'));
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'the-real-tmux', primePrompt: null });
    const startedAtMs = profileReconciler.parseLaunchTimestampMs(session.startedAt);

    // The stale-coincidence scenario Round 3 named: the session already ran
    // on the SAME model being "switched" to (e.g. it drifted away and back
    // with no conversation turn in between). Without `requireClear: true`
    // this would short-circuit `verified` with nothing sent at all.
    const transcriptDir = path.join(claudeHome, 'projects', 'some-slug');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'abc123.jsonl');
    fs.writeFileSync(transcriptFile, JSON.stringify({
      type: 'assistant', cwd: projectPath, timestamp: new Date(startedAtMs + 2000).toISOString(),
      message: { model: 'claude-sonnet-5' }
    }) + '\n');

    const sentKeys = [];
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      claudeHome,
      tmux: {
        sendKeysAsync: async (sessionArg, cmd) => {
          sentKeys.push({ session: sessionArg, cmd });
          // The post-clear record `requireClear`'s recency scoping needs:
          // without this, the only matching-model record on file predates
          // the clear and can no longer satisfy the re-observation.
          if (cmd === '/model claude-sonnet-5') {
            fs.appendFileSync(transcriptFile, JSON.stringify({
              type: 'assistant', cwd: projectPath, timestamp: new Date().toISOString(),
              message: { model: 'claude-sonnet-5' }
            }) + '\n');
          }
        }
      }
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.sameProvider, true);
    // The whole point of this test: /clear + /model still fire even though
    // the pre-switch transcript already named the target model.
    assert.ok(sentKeys.some((k) => k.cmd === '/clear'), 'must send /clear despite the coincidental pre-switch match');
    assert.ok(sentKeys.some((k) => k.cmd === '/model claude-sonnet-5'), 'must send /model claude-sonnet-5 despite the coincidental pre-switch match');
  });

  it('same-provider: fails closed (RECONCILE_FAILED) when requireClear cannot verify because no post-clear record ever appears', async () => {
    const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-claudehome-'));
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'the-real-tmux', primePrompt: null });
    const startedAtMs = profileReconciler.parseLaunchTimestampMs(session.startedAt);

    const transcriptDir = path.join(claudeHome, 'projects', 'some-slug');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'abc123.jsonl');
    fs.writeFileSync(transcriptFile, JSON.stringify({
      type: 'assistant', cwd: projectPath, timestamp: new Date(startedAtMs + 2000).toISOString(),
      message: { model: 'claude-sonnet-5' }
    }) + '\n');

    const sentKeys = [];
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      claudeHome,
      // `clearAppliedAtMs` reads from THIS seam, forced well past the
      // fixture's only record (startedAtMs + 2000) — without it, a
      // fast-executing test would see real `Date.now()` land only
      // milliseconds after `startedAtMs`, which is BEFORE that record and
      // would make it look like valid post-clear evidence by accident.
      now: () => startedAtMs + 5000,
      // No new record ever gets appended here — the engine never actually
      // ran a turn after /model landed, so there is nothing post-clear to
      // confirm against. `sleep` faked so the real post-control poll's
      // retry budget (BLOCKING 1, PRR-A Round 5) exhausts without real
      // wall-clock delay — this test proves the GENUINE-failure path, not
      // how long the poll itself takes.
      sleep: () => Promise.resolve(),
      tmux: { sendKeysAsync: async (sessionArg, cmd) => sentKeys.push({ session: sessionArg, cmd }) }
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'RECONCILE_FAILED');
    assert.ok(sentKeys.some((k) => k.cmd === '/clear'));
    assert.ok(sentKeys.some((k) => k.cmd === '/model claude-sonnet-5'));
  });

  it('same-provider: fails closed (RECONCILE_FAILED) when the engine REJECTS the /model command, with the exact real rejected fixture (PRR-A Round 7, #2598)', async () => {
    const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-claudehome-'));
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'the-real-tmux', primePrompt: null });
    const startedAtMs = profileReconciler.parseLaunchTimestampMs(session.startedAt);

    const transcriptDir = path.join(claudeHome, 'projects', 'some-slug');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'abc123.jsonl');
    fs.writeFileSync(transcriptFile, JSON.stringify({
      type: 'assistant', cwd: projectPath, timestamp: new Date(startedAtMs + 2000).toISOString(),
      message: { model: 'claude-opus-4-6' }
    }) + '\n');

    const sentKeys = [];
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      claudeHome,
      now: () => startedAtMs + 5000,
      sleep: () => Promise.resolve(),
      tmux: {
        sendKeysAsync: async (sessionArg, cmd) => {
          sentKeys.push({ session: sessionArg, cmd });
          // The engine REJECTS the switch — the exact real two-row
          // exchange a live Claude Code v2.1.283 probe wrote on this host
          // for a rejected `/model <id>`: `commandRun` on the rejection's
          // own stdout row names the SAME id that was rejected, which is
          // exactly the signal a prior version of this reader mistook for
          // confirmation.
          if (cmd === '/model claude-sonnet-5') {
            fs.appendFileSync(transcriptFile, [
              JSON.stringify({
                type: 'system', subtype: 'local_command', uuid: 'inv-1', cwd: projectPath, timestamp: new Date().toISOString(),
                content: '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>claude-sonnet-5</command-args>'
              }),
              JSON.stringify({
                type: 'system', subtype: 'local_command', uuid: 'conf-1', parentUuid: 'inv-1', cwd: projectPath, timestamp: new Date().toISOString(),
                content: "<local-command-stdout>Model 'claude-sonnet-5' not found</local-command-stdout>",
                commandRun: { command: 'model', args: 'claude-sonnet-5' }
              })
            ].join('\n') + '\n');
          }
        }
      }
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'RECONCILE_FAILED');
    assert.ok(sentKeys.some((k) => k.cmd === '/clear'));
    assert.ok(sentKeys.some((k) => k.cmd === '/model claude-sonnet-5'));
  });

  it('same-provider: refuses when the reconciler cannot verify the live profile, but the config stays updated', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'fake', tmuxSession: 'x', primePrompt: null });
    store.projects.update(project.id, { engine_id: 'fake' });
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
      ...target(),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      setDesiredProfile: () => {},
      recordCheckpoint: () => {},
      reconcile: () => ({ ok: false, state: 'hold', reason: 'the observed profile still did not match after reconciliation' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'RECONCILE_FAILED');
    assert.match(result.error, /did not match/);
    // #3216 (Pillar 3 — PRR-A R2 finding 1): the config write already
    // happened (it precedes the reconcile attempt on purpose), but this
    // switch did NOT complete — project.json is rolled back to what it
    // held before this attempt, not left on the never-confirmed target.
    assert.equal(store.projectConfig.load(projectPath).model, undefined);
    assert.equal(store.projects.get(project.id).engineId, 'fake');
  });

  it('outage-takeover: refuses when there is no active session to take over', async () => {
    const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover' }, target());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NO_ACTIVE_SESSION');
  });

  it('outage-takeover: refuses (EFFORT_UNSUPPORTED_ON_RELAUNCH) before touching anything', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', effort: 'high'
    }, target());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EFFORT_UNSUPPORTED_ON_RELAUNCH');
    assert.equal(store.projects.get(project.id).engineId, 'claude');
  });

  it('outage-takeover: fails closed (HANDOFF_WRITE_FAILED) before killing, when the continuity index cannot be written', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killed = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, {
      ...target(),
      killSession: () => { killed = true; return { error: null }; },
      writeContinuityIndex: () => { throw new Error('disk full'); }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'HANDOFF_WRITE_FAILED');
    assert.match(result.error, /disk full/);
    assert.equal(killed, false, 'must not kill the wedged session once the handoff cannot be recorded');
    assert.equal(store.projects.get(project.id).engineId, 'claude', 'nothing touched — refused before _applyToProjectConfig');
  });

  it('outage-takeover: snapshots a dirty worktree onto a wip branch, terminates the session, launches a successor, and applies the switch', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'uncommitted.txt'), 'wip\n');
    const plansDir = path.join(projectPath, '.tangleclaw', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    const planPath = path.join(plansDir, 'in-progress.md');
    fs.writeFileSync(planPath, '# plan\n');

    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let killedProject = null;
    let handoffWrittenBeforeKill = null;
    let launchArgs = null;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      branchTimestamp: () => 1234567890,
      killSession: (name) => {
        killedProject = name;
        handoffWrittenBeforeKill = fs.existsSync(path.join(projectPath, '.tangleclaw', 'outage-handoff.json'));
        return { error: null };
      },
      launchSuccessor: (name, engineOverride) => { launchArgs = { name, engineOverride }; return { error: null }; }
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'outage-takeover');
    assert.equal(result.wipBranch, `wip/${project.name}-outage-1234567890`);
    assert.equal(result.handoff.snapshot.committed, true);
    assert.equal(result.handoff.sessionTerminated, true);
    assert.equal(result.handoff.successorLaunched, true);
    assert.equal(result.handoff.planPath, planPath);
    assert.deepEqual(launchArgs, { name: project.name, engineOverride: 'fake' });
    assert.equal(killedProject, project.name);
    assert.equal(handoffWrittenBeforeKill, true, 'the continuity handoff must be written BEFORE the kill, not after');
    assert.equal(store.projects.get(project.id).engineId, 'fake');

    const handoff = JSON.parse(fs.readFileSync(result.handoff.continuityHandoffFile, 'utf8'));
    assert.equal(handoff.project, project.name);
    assert.equal(handoff.mode, 'outage-takeover');
    assert.equal(handoff.sessionId, session.id);
    assert.equal(handoff.planPath, planPath);

    // The REAL mechanism the successor's own launch reads back
    // (lib/sessions.js#_resumeSource -> continuity.readIndex).
    const index = continuity.readIndex(projectPath);
    assert.ok(index);
    assert.match(index.currentState, new RegExp(result.wipBranch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(index.nextAction, new RegExp(planPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(index.freshness.branch, result.wipBranch);

    const branches = execFileSync('git', ['branch', '--list', result.wipBranch], { cwd: projectPath, encoding: 'utf8' });
    assert.match(branches, /wip\//);
    // The snapshot commit itself left nothing of ITS OWN uncommitted — the
    // `.tangleclaw/project.json` write that follows (this test's fixture
    // repo has no .gitignore, unlike a real managed project's) is a separate,
    // later write and no part of what this assertion checks.
    const committedLog = execFileSync('git', ['log', result.wipBranch, '--oneline'], { cwd: projectPath, encoding: 'utf8' });
    assert.match(committedLog, /Outage takeover snapshot/);
  });

  it('outage-takeover: a commit failure (the governed pre-commit hook refusing) restores the worktree to its exact pre-attempt state — no stray wip branch, nothing left staged (#3612)', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
    const originalBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(projectPath, 'uncommitted.txt'), 'wip\n');

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const wipBranch = `wip/${project.name}-outage-1234567890`;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      branchTimestamp: () => 1234567890,
      // Real git for every call except the snapshot commit itself, which
      // fails the same way the governed pre-commit hook does (#3612): `add
      // -A` has already staged the dirty file by the time this throws.
      execGit: (args) => {
        if (args[0] === 'commit') {
          throw new Error("Command failed: git commit\nTangleClaw control: pre-commit refused: TangleClaw is unreachable, so this governed checkout fails closed\n");
        }
        return execFileSync('git', args, { cwd: projectPath, encoding: 'utf8' });
      },
      killSession: () => ({ error: null }),
      launchSuccessor: () => ({ error: null })
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'SNAPSHOT_FAILED');
    assert.match(result.error, /TangleClaw is unreachable/);

    const branchNow = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, encoding: 'utf8' }).trim();
    assert.equal(branchNow, originalBranch, 'must be back on the original branch, not stranded on the wip branch');

    const branches = execFileSync('git', ['branch', '--list', wipBranch], { cwd: projectPath, encoding: 'utf8' });
    assert.equal(branches.trim(), '', 'the wip branch that never got a snapshot commit must not be left behind');

    const status = execFileSync('git', ['status', '--porcelain'], { cwd: projectPath, encoding: 'utf8' });
    assert.match(status, /\?\? uncommitted\.txt/, 'the file must be back to untracked/unstaged, not still staged from the failed add -A');
    assert.doesNotMatch(status, /^A\s+uncommitted\.txt/m, 'nothing may be left staged after the rollback');
  });

  it('outage-takeover: a commit failure preserves a pre-existing STAGED change exactly, alongside a separately unstaged one (PRR-A, #3612)', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'tracked.txt'), 'one\n');
    fs.writeFileSync(path.join(projectPath, 'other.txt'), 'one\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
    const originalBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, encoding: 'utf8' }).trim();

    // A change ALREADY staged before the outage-takeover begins at all — the
    // operator's own `git add`, not this session's `add -A`.
    fs.writeFileSync(path.join(projectPath, 'tracked.txt'), 'two\n');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: projectPath });
    // A SEPARATE path, left unstaged.
    fs.writeFileSync(path.join(projectPath, 'other.txt'), 'two\n');
    const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: projectPath, encoding: 'utf8' });

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const wipBranch = `wip/${project.name}-outage-1234567891`;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage'
    }, {
      ...target(),
      branchTimestamp: () => 1234567891,
      execGit: (args) => {
        if (args[0] === 'commit') {
          throw new Error("Command failed: git commit\nTangleClaw control: pre-commit refused: TangleClaw is unreachable, so this governed checkout fails closed\n");
        }
        return execFileSync('git', args, { cwd: projectPath, encoding: 'utf8' });
      },
      killSession: () => ({ error: null }),
      launchSuccessor: () => ({ error: null })
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'SNAPSHOT_FAILED');

    const branchNow = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, encoding: 'utf8' }).trim();
    assert.equal(branchNow, originalBranch, 'must be back on the original branch');

    const branches = execFileSync('git', ['branch', '--list', wipBranch], { cwd: projectPath, encoding: 'utf8' });
    assert.equal(branches.trim(), '', 'the wip branch must not be left behind');

    const statusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: projectPath, encoding: 'utf8' });
    assert.equal(statusAfter, statusBefore, 'index state (which path is staged vs unstaged) must be restored exactly, not just unstaged wholesale');
    assert.match(statusAfter, /^M {2}tracked\.txt$/m, 'tracked.txt must still be STAGED');
    assert.match(statusAfter, /^ M other\.txt$/m, 'other.txt must still be unstaged');
  });

  it('outage-takeover: reports a successor-launch failure without treating it as an overall failure', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, {
      ...target(),
      killSession: () => ({ error: null }),
      launchSuccessor: () => { throw new Error('no engine installed on this host'); }
    });

    assert.equal(result.ok, true, 'the recovery (snapshot + terminate) already succeeded; a launch failure is reported, not escalated');
    assert.equal(result.handoff.successorLaunched, false);
    assert.match(result.handoff.successorError, /no engine installed/);
  });

  // #3216 (Pillar 3 — PRR-A R2 finding 2): the same successor-convergence
  // check the boundary mode's cross-provider relaunch already makes,
  // applied to the outage-takeover successor launch too.
  it('outage-takeover: converges the SUCCESSOR session row\'s engine_id when launchSuccessor leaves it on the wrong value', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let successorId = null;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, {
      ...target(),
      killSession: () => {
        store.sessions.kill(session.id, 'test outage (#3216)', store.SESSION_STOP_SOURCES.MODEL_SWITCH);
        return { error: null };
      },
      // Simulate a real launch that creates the successor row but — the
      // exact bug this convergence check exists to correct — persists
      // the WRONG engine_id on it.
      launchSuccessor: () => {
        const successor = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'y', primePrompt: null });
        successorId = successor.id;
        return { error: null };
      }
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.handoff.successorLaunched, true);
    assert.ok(successorId, 'a successor session row must have been created by the stub');
    assert.equal(
      store.sessions.get(successorId).engineId, 'fake',
      'the successor row is converged to the target engine, not left at the wrong value the stub persisted'
    );
  });

  // #3514: the result reports the successor as it actually converged (session
  // id, engine read back from its row, model as persisted), and a coordinator
  // takeover's eligibility evidence is recorded in the handoff (audit).
  it('outage-takeover: reports the converged successor and records the takeover evidence in the handoff (#3514)', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let successorId = null;
    const takeoverEligibility = { eligible: true, healthy: false, path: 'startup-not-ready', reasons: ['launch not READY (starting) for 360s'], authority: 'fleet-coordinator', requesterProjectId: 99, evidence: { sessionId: session.id, launchId: null } };
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', takeoverEligibility
    }, {
      ...target(),
      killSession: () => {
        store.sessions.kill(session.id, 'test outage (#3514)', store.SESSION_STOP_SOURCES.MODEL_SWITCH);
        return { error: null };
      },
      launchSuccessor: () => {
        successorId = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'y', primePrompt: null }).id;
        return { error: null };
      }
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.successorSessionId, successorId);
    assert.notEqual(result.successorSessionId, session.id);
    assert.equal(result.successorEngine, 'fake', 'read back from the converged successor row');
    assert.equal(result.successorModel, 'claude-sonnet-5', 'read back from the persisted project config');
    assert.equal(result.handoff.successorSessionId, successorId);
    assert.deepEqual(result.handoff.takeoverEligibility, takeoverEligibility);
    const onDisk = JSON.parse(fs.readFileSync(result.handoff.continuityHandoffFile, 'utf8'));
    assert.deepEqual(onDisk.takeoverEligibility, takeoverEligibility, 'the audit record on disk carries the admitting evidence');
  });

  // PR #3529 R-Gate blocker 1: the takeover was admitted on evidence about ONE
  // session/launch; if a healthy successor replaced it before the takeover ran,
  // it must refuse with zero side effects — no git, no kill, no handoff.
  it('outage-takeover: refuses TAKEOVER_TARGET_CHANGED, untouched, when a successor replaced the admitted session (#3514)', async () => {
    initRepo(projectPath, ['-q']);
    const admittedSession = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const takeoverEligibility = { eligible: true, path: 'startup-not-ready', reasons: [], evidence: { sessionId: admittedSession.id, launchId: null } };
    // The interleaving: after eligibility was judged, the stuck session ends
    // and a healthy successor launches — before the takeover call runs.
    store.sessions.kill(admittedSession.id, 'relaunched (test)', store.SESSION_STOP_SOURCES.MODEL_SWITCH);
    const successor = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'y', primePrompt: null });
    let gitCalls = 0;
    let kills = 0;
    try {
      const result = await modelSwitch.switchSessionModel(project.name, {
        engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', takeoverEligibility
      }, {
        ...target(),
        // Throws, so a regression that reaches the snapshot fails fast rather than looping on branch names.
        execGit: () => { gitCalls += 1; throw new Error('snapshot attempted'); },
        killSession: () => { kills += 1; return { error: null }; },
        launchSuccessor: () => { throw new Error('must not launch'); }
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 409);
      assert.equal(result.code, 'TAKEOVER_TARGET_CHANGED');
      assert.match(result.error, new RegExp(`admitted session ${admittedSession.id}.*live session ${successor.id}`));
      assert.equal(gitCalls, 0, 'no snapshot was attempted');
      assert.equal(kills, 0, 'the healthy successor was not terminated');
      assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'outage-handoff.json')), false, 'no handoff was written');
      assert.equal(store.sessions.get(successor.id).status, 'active');
    } finally {
      if (store.sessions.get(successor.id).status === 'active') store.sessions.kill(successor.id, 'test cleanup');
    }
  });

  // PR #3529 R-Gate (PRR-B): takeovers serialize per target. Two requests both
  // hold proof for launch A; the first replaces A with a healthy B; the second
  // must not snapshot or kill B, nor reuse A's proof.
  it('outage-takeover: serializes per target — a concurrent second request is refused untouched, and A\'s proof cannot be reused on B (#3514)', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
    const a = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'a', primePrompt: null });
    const proofForA = { eligible: true, path: 'startup-not-ready', reasons: [], evidence: { sessionId: a.id, launchId: null } };
    let b = null;
    const kills = [];
    const first = modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', takeoverEligibility: proofForA }, {
      ...target(),
      killSession: () => { kills.push('first'); store.sessions.kill(a.id, 'takeover (test)', store.SESSION_STOP_SOURCES.MODEL_SWITCH); return { error: null }; },
      launchSuccessor: () => { b = store.sessions.start({ projectId: project.id, engineId: 'fake', tmuxSession: 'b', primePrompt: null }); return { error: null }; }
    });
    // Issued while the first is still awaiting its validation.
    let secondGit = 0;
    const second = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', takeoverEligibility: proofForA }, {
      ...target(),
      execGit: () => { secondGit += 1; throw new Error('snapshot attempted'); },
      killSession: () => { kills.push('second'); return { error: null }; }
    });
    assert.equal(second.code, 'TAKEOVER_IN_PROGRESS');
    assert.equal(secondGit, 0);
    const firstResult = await first;
    assert.equal(firstResult.ok, true, firstResult.error);
    assert.ok(b, 'the first takeover launched B');
    // A later request still carrying A's proof is refused on B's identity.
    let thirdGit = 0;
    const third = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', takeoverEligibility: proofForA }, {
      ...target(),
      execGit: () => { thirdGit += 1; throw new Error('snapshot attempted'); },
      killSession: () => { kills.push('third'); return { error: null }; }
    });
    assert.equal(third.code, 'TAKEOVER_TARGET_CHANGED');
    assert.equal(thirdGit, 0);
    assert.deepEqual(kills, ['first'], 'only the admitted launch A was ever terminated');
    assert.equal(store.sessions.get(b.id).status, 'active', 'healthy B survives');
    store.sessions.kill(b.id, 'test cleanup');
  });

  it('outage-takeover: refuses TAKEOVER_TARGET_HEALTHY, untouched, when the admitted launch recovered during validation (#3514)', async () => {
    initRepo(projectPath, ['-q']);
    const a = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'a', primePrompt: null });
    let gitCalls = 0;
    try {
      const result = await modelSwitch.switchSessionModel(project.name, {
        engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover',
        takeoverEligibility: { eligible: true, path: 'startup-not-ready', reasons: [], evidence: { sessionId: a.id, launchId: null } }
      }, {
        ...target(),
        // The fresh verdict at the moment of acting: same launch, now healthy.
        reassessTakeover: () => ({ eligible: false, healthy: true, path: null, reasons: ['launch is READY with a current workload receipt and no terminal marker'], evidence: { sessionId: a.id, launchId: null } }),
        execGit: () => { gitCalls += 1; throw new Error('snapshot attempted'); },
        killSession: () => { throw new Error('must not kill'); }
      });
      assert.equal(result.code, 'TAKEOVER_TARGET_HEALTHY');
      assert.match(result.error, /no longer eligible for takeover at the moment of acting/);
      assert.equal(gitCalls, 0);
      assert.equal(store.sessions.get(a.id).status, 'active');
    } finally {
      store.sessions.kill(a.id, 'test cleanup');
    }
  });

  it('outage-takeover: refuses TAKEOVER_TARGET_CHANGED when the same session is now on a different launch (#3514)', async () => {
    initRepo(projectPath, ['-q']);
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let gitCalls = 0;
    try {
      const result = await modelSwitch.switchSessionModel(project.name, {
        engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover',
        takeoverEligibility: { eligible: true, path: 'startup-not-ready', reasons: [], evidence: { sessionId: session.id, launchId: 'the-launch-that-was-judged' } }
      }, {
        ...target(),
        getLaunchSequence: () => ({ launchId: 'a-newer-launch' }),
        // Throws, so a regression that reaches the snapshot fails fast rather than looping on branch names.
        execGit: () => { gitCalls += 1; throw new Error('snapshot attempted'); },
        killSession: () => { throw new Error('must not kill'); }
      });
      assert.equal(result.code, 'TAKEOVER_TARGET_CHANGED');
      assert.equal(gitCalls, 0);
    } finally {
      store.sessions.kill(session.id, 'test cleanup');
    }
  });

  it('outage-takeover: with no successor launched, the successor fields are null (#3514)', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, { ...target(), killSession: () => ({ error: null }), launchSuccessor: () => ({ error: 'ENGINE_PROFILE_INVALID' }) });
    assert.equal(result.ok, true);
    assert.equal(result.successorSessionId, null);
    assert.equal(result.successorEngine, null);
    assert.equal(result.handoff.takeoverEligibility, null, 'a non-coordinator takeover records no eligibility evidence');
  });

  it('outage-takeover: a successor-launch FAILURE is not converged — nothing was created to converge', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let updateCalls = 0;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, {
      ...target(),
      killSession: () => ({ error: null }),
      launchSuccessor: () => ({ error: 'ENGINE_PROFILE_INVALID' }),
      updateSessionEngine: () => { updateCalls += 1; }
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.handoff.successorLaunched, false);
    assert.equal(updateCalls, 0, 'no successor launched — nothing to converge');
  });

  it('outage-takeover: a clean worktree is left uncommitted, with wipBranch null', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, { ...target(), killSession: () => ({ error: null }), launchSuccessor: () => ({ error: null }) });

    assert.equal(result.ok, true);
    assert.equal(result.wipBranch, null);
    assert.equal(result.handoff.snapshot.committed, false);
  });

  it('outage-takeover: the real default killSession records stoppedBy \'model-switch\' and the caller\'s reason (#2249)', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover', reason: 'test outage reason'
      // killSession NOT overridden: this exercises the real default closure,
      // which must tag the kill with SESSION_STOP_SOURCES.MODEL_SWITCH even
      // though the caller supplied its own `reason` text.
    }, { ...target(), launchSuccessor: () => ({ error: null }) });

    assert.equal(result.ok, true);
    const row = store.sessions.get(session.id);
    assert.equal(row.status, 'killed');
    assert.equal(row.stoppedBy, 'model-switch');
    assert.equal(row.stopReason, 'test outage reason');
  });

  it('outage-takeover: refuses, and does not touch the project config, when terminating the session fails', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'uncommitted.txt'), 'wip\n');

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, { ...target(), branchTimestamp: () => 9999, killSession: () => ({ error: 'tmux has-session: no server running' }) });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'TERMINATE_FAILED');
    assert.match(result.error, /tmux has-session/);
    // The snapshot itself already landed — the branch name is still reported
    // so nothing is lost, even though the overall call failed.
    assert.equal(result.wipBranch, `wip/${project.name}-outage-9999`);
    assert.equal(store.projects.get(project.id).engineId, 'claude', 'engine must NOT be switched when termination failed');
  });

  // #3468: the gap the boundary-mode relaunch already closed (#3440 PRR-A
  // R4 BLOCKING 1 / PRR-B R5 addendum, mirrored two tests above this one
  // for the recovery path) existed for outage-takeover too: TERMINATE_FAILED
  // left the handoff/index this SAME attempt had just written on disk,
  // naming an outage takeover that never actually happened.
  it('outage-takeover: TERMINATE_FAILED leaves no stale handoff or continuity index behind, when neither existed before', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, { ...target(), branchTimestamp: () => 8888, killSession: () => ({ error: 'tmux has-session: no server running' }) });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'TERMINATE_FAILED');
    assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'outage-handoff.json')), false,
      'a failed termination must not leave a stale handoff naming a takeover that never happened');
    assert.equal(continuity.readIndex(projectPath), null,
      'a failed termination must not leave a stale continuity index a later launch could read back as this takeover having happened');
  });

  it('outage-takeover: TERMINATE_FAILED restores a PRE-EXISTING handoff and continuity index to their exact prior bytes, not wiped or clobbered', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    // A real prior record -- e.g. an earlier, unrelated wrap or switch --
    // this attempt's own write (then rollback) must not clobber or wipe.
    continuity.writeIndex(projectPath, {
      currentState: 'A real prior session state, unrelated to this outage takeover attempt.',
      nextAction: 'Resume the prior plan.',
      freshness: { sha: 'def456', branch: 'feat/prior-work', writtenAt: new Date().toISOString(), tier: 'wrap' }
    });
    const indexBefore = fs.readFileSync(continuity.indexPath(projectPath), 'utf8');
    const handoffPath = path.join(projectPath, '.tangleclaw', 'outage-handoff.json');
    const handoffBefore = JSON.stringify({ project: project.name, mode: 'outage-takeover', appliedEngine: 'claude', appliedModel: 'claude-sonnet-5', writtenAt: new Date().toISOString() }, null, 2) + '\n';
    fs.writeFileSync(handoffPath, handoffBefore);

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, { ...target(), branchTimestamp: () => 7777, killSession: () => ({ error: 'tmux has-session: no server running' }) });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'TERMINATE_FAILED');
    assert.equal(fs.readFileSync(handoffPath, 'utf8'), handoffBefore,
      'a pre-existing handoff must be restored byte-for-byte, not left on this failed attempt\'s own overwrite');
    assert.equal(fs.readFileSync(continuity.indexPath(projectPath), 'utf8'), indexBefore,
      'a pre-existing index must be restored byte-for-byte, not wiped nor left on this failed attempt\'s own overwrite');
  });

  // PRR-A R-Gate R5 finding 2 (PR #3237): outage-takeover's own
  // _applyToProjectConfig call (after the kill already succeeded) gets
  // the SAME raw-byte rollback as boundary mode — a partial write that
  // truncates the real project.json before throwing is restored to its
  // ORIGINAL bytes, not left truncated.
  it('outage-takeover: saveProjectConfig truncates the real project.json then throws — the ORIGINAL bytes are restored', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });

    const configDir = path.join(projectPath, '.tangleclaw');
    const configPath = path.join(configDir, 'project.json');
    fs.mkdirSync(configDir, { recursive: true });
    const originalRaw = '{\n  "engine": "antigravity",\n  "customField": "keep-me"\n}\n';
    fs.writeFileSync(configPath, originalRaw);

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    await assert.rejects(
      () => modelSwitch.switchSessionModel(project.name, {
        engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
      }, {
        ...target(),
        killSession: () => ({ error: null }),
        launchSuccessor: () => ({ error: null }),
        saveProjectConfig: (p) => {
          fs.writeFileSync(path.join(p, '.tangleclaw', 'project.json'), '{\n  "engine": "f');
          throw new Error('ENOSPC');
        }
      }),
      /ENOSPC/
    );
    assert.equal(fs.readFileSync(configPath, 'utf8'), originalRaw, 'the exact ORIGINAL bytes are restored, not the truncated partial write');
    assert.equal(store.projects.get(project.id).engineId, 'claude');
  });

  it('outage-takeover: a colliding branch name is disambiguated with a numeric suffix', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
    // A prior outage already claimed this exact branch name.
    execFileSync('git', ['branch', `wip/${project.name}-outage-9999`], { cwd: projectPath });
    // `-B` creates (or resets) the branch deterministically, regardless of
    // `initRepo`'s own default branch name — CI's `git init` defaults to
    // `master`, not `main` (#2762 exact-head CI run 41251763636).
    execFileSync('git', ['checkout', '-q', '-B', 'main'], { cwd: projectPath }).toString();
    fs.writeFileSync(path.join(projectPath, 'uncommitted.txt'), 'wip\n');

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, { ...target(), branchTimestamp: () => 9999, killSession: () => ({ error: null }), launchSuccessor: () => ({ error: null }) });

    assert.equal(result.ok, true);
    assert.equal(result.wipBranch, `wip/${project.name}-outage-9999-1`);
  });

  it('outage-takeover: restores the original branch when the snapshot commit itself fails', async () => {
    initRepo(projectPath, ['-q']);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
    execFileSync('git', ['add', '-A'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'uncommitted.txt'), 'wip\n');
    const originalBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, encoding: 'utf8' }).trim();

    store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    let commitAttempted = false;
    const result = await modelSwitch.switchSessionModel(project.name, {
      engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
    }, {
      ...target(),
      branchTimestamp: () => 4242,
      execGit: (args) => {
        if (args[0] === 'commit') {
          commitAttempted = true;
          throw new Error('commit failed: nothing configured to sign with');
        }
        return execFileSync('git', args, { cwd: projectPath, encoding: 'utf8' });
      }
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'SNAPSHOT_FAILED');
    assert.equal(commitAttempted, true);
    const nowOn = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, encoding: 'utf8' }).trim();
    assert.equal(nowOn, originalBranch, 'worktree must be restored to the branch it started on, not left on the half-made recovery branch');
  });

  // #3507: a real engine change never carries forward a non-default stored
  // `defaultLaunchMode` — reset to `'default'` in persisted config, with a
  // structured warning on the result, even when the new engine happens to
  // define a mode of the same name (cross-engine mode semantics are never
  // assumed equivalent). Preserve #2189: a same-engine (model-only) switch
  // retains the configured mode untouched, with no warning.
  describe('defaultLaunchMode cross-engine reset and warning (#3507)', () => {
    it('cross-provider (boundary, relaunch): resets a stale defaultLaunchMode to "default" and returns a structured launchModeWarning', async () => {
      store.projectConfig.save(projectPath, { defaultLaunchMode: 'yesAlways' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
        killSession: () => ({ error: null }),
        launchSession: () => ({ error: null })
      });
      assert.equal(result.ok, true, result.error);
      assert.ok(result.launchModeWarning, 'a non-default stored mode dropped by a real engine change must be reported');
      assert.equal(result.launchModeWarning.oldEngine, 'claude');
      assert.equal(result.launchModeWarning.newEngine, 'fake');
      assert.equal(result.launchModeWarning.configuredMode, 'yesAlways');
      assert.equal(result.launchModeWarning.appliedMode, 'default');
      assert.match(result.launchModeWarning.reason, /does not carry forward/);
      // The reset is actually persisted, not just reported.
      assert.equal(store.projectConfig.load(projectPath).defaultLaunchMode, 'default');
    });

    it('cross-provider (boundary, relaunch): still resets and warns even when the NEW engine defines a mode of the SAME name (never assumed equivalent)', async () => {
      store.projectConfig.save(projectPath, { defaultLaunchMode: 'bypassPermissions' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
        ...target(),
        getEngineProfile: () => ({
          id: 'fake', name: 'Fake',
          models: { flag: '--model', offered: ['claude-sonnet-5'], roster: { source: 'codex-models-cache' } },
          launchModes: { bypassPermissions: {} }
        }),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
        killSession: () => ({ error: null }),
        launchSession: () => ({ error: null })
      });
      assert.equal(result.ok, true, result.error);
      assert.ok(result.launchModeWarning, 'the name matching on the new engine must not suppress the warning');
      assert.equal(result.launchModeWarning.configuredMode, 'bypassPermissions');
      assert.equal(result.launchModeWarning.appliedMode, 'default');
      assert.match(result.launchModeWarning.evidence, /never assumed equivalent/);
      assert.equal(store.projectConfig.load(projectPath).defaultLaunchMode, 'default');
    });

    it('same-engine (model-only) switch: retains the configured defaultLaunchMode untouched and reports no warning', async () => {
      store.projectConfig.save(projectPath, { defaultLaunchMode: 'yesAlways' });
      store.sessions.start({ projectId: project.id, engineId: 'fake', tmuxSession: 'x', primePrompt: null });
      store.projects.update(project.id, { engine_id: 'fake' });
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        setDesiredProfile: () => {},
        recordCheckpoint: () => {},
        reconcile: async () => ({ ok: true })
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.launchModeWarning, null);
      assert.equal(store.projectConfig.load(projectPath).defaultLaunchMode, 'yesAlways', 'a same-engine switch must never touch the configured mode');
    });

    it('a project with no configured defaultLaunchMode (or already "default") reports no warning on a real engine change', async () => {
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'fake', model: 'claude-sonnet-5' }, {
        ...target(),
        checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
        triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
        killSession: () => ({ error: null }),
        launchSession: () => ({ error: null })
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.launchModeWarning, null);
    });

    it('outage-takeover: a real engine change also resets a stale defaultLaunchMode and reports the warning on the takeover result', async () => {
      initRepo(projectPath, ['-q']);
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectPath });
      fs.writeFileSync(path.join(projectPath, 'committed.txt'), 'a\n');
      execFileSync('git', ['add', '-A'], { cwd: projectPath });
      execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: projectPath });
      store.projectConfig.save(projectPath, { defaultLaunchMode: 'yesAlways' });
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
      const result = await modelSwitch.switchSessionModel(project.name, {
        engine: 'fake', model: 'claude-sonnet-5', mode: 'outage-takeover'
      }, { ...target(), killSession: () => ({ error: null }), launchSuccessor: () => ({ error: null }) });
      assert.equal(result.ok, true, result.error);
      assert.ok(result.launchModeWarning, 'a real engine change via outage-takeover must also report the reset');
      assert.equal(result.launchModeWarning.configuredMode, 'yesAlways');
      assert.equal(result.launchModeWarning.appliedMode, 'default');
      assert.equal(store.projectConfig.load(projectPath).defaultLaunchMode, 'default');
    });
  });
});

/*
 * #2598 follow-up (self/Coordinator admission bugs discovered during live
 * Charter A508 boundary-switch execution): `_defaultCheckBoundary` is not
 * exported, so these drive it through `switchSessionModel` with NO
 * `checkBoundary` override, faking only the seams it already takes
 * (`observer`, `execGit`) plus the store reads `workloadFleet.laneFor` makes
 * internally (`launchSequences.getBySession`, `workloadReceipts.*`,
 * `control.getOpenForProject`) — the same monkeypatch shape
 * `test/workload-fleet.test.js`'s wrap-supersession test already uses for the
 * same seam. This exercises the real boundary logic end to end, unlike the
 * rest of this file's `switchSessionModel` tests, which intentionally stub
 * `checkBoundary` to isolate the reconcile/relaunch pipeline instead.
 */
describe('lib/model-switch — _defaultCheckBoundary self-request exception (#2598)', () => {
  let tmpDir;
  let projectPath;
  let project;

  const target = () => ({
    getEngineProfile: () => ({
      id: 'claude', name: 'Claude',
      models: { flag: '--model', offered: ['claude-sonnet-5'], roster: { source: 'codex-models-cache' } }
    }),
    readFile: () => JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: 'claude-sonnet-5', display_name: 'Sonnet' }] })
  });

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-self-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-switch-self-project-'));
    project = store.projects.create({ name: `self-${Date.now()}-${Math.random().toString(36).slice(2)}`, path: projectPath });
  });

  function safeReceiptRow({ sessionId, launchId, state = 'complete', clearance = 'safe-to-clear' }) {
    return {
      project_id: project.id, session_id: sessionId, launch_id: launchId, assignment_id: null, seq: 1, state,
      clearance, summary: 's', wait_kind: null, wait_detail: null, refs_json: '{}', branch: null,
      head_sha: null, source: 'tc-cli', received_at: new Date().toISOString()
    };
  }

  // Stubs the three `workloadFleet.laneFor` store reads so `_defaultCheckBoundary`
  // (run for real, unstubbed) composes the exact lane this case needs, plus the
  // `observer`/`execGit` seams `_defaultCheckBoundary` itself takes as `deps`.
  function realBoundaryDeps({ requester, activity, receiptRow, launchId = 'L-self', narrowingRow = null, controlState = null }) {
    const realGetBySession = store.launchSequences.getBySession;
    const realLatest = store.workloadReceipts.latestForLaunch;
    const realNarrow = store.workloadReceipts.activeNarrowing;
    const realOpen = store.control.getOpenForProject;
    store.launchSequences.getBySession = () => ({ launchId });
    store.workloadReceipts.latestForLaunch = () => receiptRow;
    store.workloadReceipts.activeNarrowing = () => narrowingRow;
    store.control.getOpenForProject = () => (controlState ? { state: controlState, assignment_id: null } : null);
    const restore = () => {
      store.launchSequences.getBySession = realGetBySession;
      store.workloadReceipts.latestForLaunch = realLatest;
      store.workloadReceipts.activeNarrowing = realNarrow;
      store.control.getOpenForProject = realOpen;
    };
    const deps = {
      ...target(),
      requester,
      observer: { get: () => ({ activity: activity.activity, reason: activity.reason, observedAt: null, ageSeconds: 0, provenance: 'engine-observed' }) },
      execGit: (args) => (args[0] === 'status' ? '' : '0'),
      reconcile: () => ({ ok: true, state: 'verified' }),
      setDesiredProfile: () => {},
      recordCheckpoint: () => {}
    };
    return { deps, restore };
  }

  it('self succeeds while its own turn is in flight, given a current safe receipt', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'turn-in-flight' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, true, JSON.stringify(result));
    } finally {
      restore();
    }
  });

  it('self succeeds while its own PTY is still writing, given a current safe receipt', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'pane-writing' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, true, JSON.stringify(result));
    } finally {
      restore();
    }
  });

  it('self refuses to discount "agents-running" busy activity', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'agents-running' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
      assert.ok(result.blockers.some((b) => b.includes('may not discount engine activity "agents-running"')), JSON.stringify(result.blockers));
    } finally {
      restore();
    }
  });

  it('self refuses to discount an unrecognized busy reason', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'mystery-reason' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
      assert.ok(result.blockers.some((b) => b.includes('may not discount engine activity "mystery-reason"')), JSON.stringify(result.blockers));
    } finally {
      restore();
    }
  });

  it('self refuses without a current receipt (a stale provenance from a different live launch)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'turn-in-flight' },
      // The receipt's own launch_id does not match the session's live
      // launch_id ('L-self'), so `launchLive` is false and provenance comes
      // back 'stale', not 'explicit-receipt'.
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-OTHER' }),
      launchId: 'L-self'
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
      assert.ok(result.blockers.some((b) => b.includes('requires a current explicit complete/safe receipt')), JSON.stringify(result.blockers));
    } finally {
      restore();
    }
  });

  it('self refuses when the receipt is not in a complete/safe-to-clear state', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'turn-in-flight' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self', state: 'working', clearance: 'do-not-clear' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
      assert.ok(result.blockers.some((b) => b.includes('requires a current explicit complete/safe receipt')), JSON.stringify(result.blockers));
    } finally {
      restore();
    }
  });

  it('an active HOLD still blocks a self switch, even with a safe receipt and a discountable busy reason', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'turn-in-flight' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' }),
      controlState: 'held'
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
      assert.ok(result.blockers.some((b) => b.includes('blocked by HOLD, STOP, or operator narrowing')), JSON.stringify(result.blockers));
    } finally {
      restore();
    }
  });

  it('an active operator narrowing still blocks a self switch, even with a safe receipt and a discountable busy reason', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'busy', reason: 'turn-in-flight' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' }),
      narrowingRow: { cap_clearance: 1, force_unknown: 0, reason: 'operator narrowed', created_at: new Date().toISOString() }
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
      assert.ok(result.blockers.some((b) => b.includes('blocked by HOLD, STOP, or operator narrowing')), JSON.stringify(result.blockers));
    } finally {
      restore();
    }
  });

  it('a non-self (external) caller is still refused by a busy pane despite the target\'s own safe receipt', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      // A different project/session entirely — not the self-exception path.
      requester: { kind: 'project', projectId: project.id + 999, sessionId: session.id + 999 },
      activity: { activity: 'busy', reason: 'pane-writing' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
      // Still the GENERIC clearance blocker, never the self-exception path's
      // own messages — an external caller gets no activity discount at all.
      assert.ok(result.blockers.some((b) => b.includes('clearance is "do-not-clear"')), JSON.stringify(result.blockers));
    } finally {
      restore();
    }
  });

  it('a non-self (coordinator/delegate-shaped) caller succeeds once the engine reaches at-rest, with all other safe-boundary gates passing (#3455 req 3, Architect Ruling A683-3455-2) — accepts it only when every normal gate passes, mirroring the busy-refusal case above', async () => {
    // #3455's own "How" assumed idleMarker:null (Grok's real profile) blocks
    // boundary-switch detection outright. Disproven directly against the
    // real engine profile and the real assessSessionIdle function:
    // test/medusa-wake.test.js's "Grok's opening home screen no longer
    // deadlocks on a missing idleMarker (#3389)" describe block already
    // proves `assessSessionIdle` reaches `{idle: true, reason: 'at-rest'}`
    // for Grok's exact shipped profile (idleMarker: null) on its opening
    // home screen -- #3389 already fixed the real gap req 3 describes, so
    // no production code changes here, only the still-missing regression:
    // this is the one case that pairing didn't yet cover -- a NON-self
    // caller (the shape a verified #3335 Fleet Coordinator or a #2824
    // delegate's own boundary-switch request takes once admitted by the
    // route) reaching the boundary once the activity observer reports
    // exactly that same `{activity: 'at-rest', reason: 'at-rest'}` verdict.
    // `_defaultCheckBoundary` itself has no notion of "coordinator" or
    // "delegate" -- it only ever sees `selfRequest` true/false plus the
    // composed lane -- so this proves the real boundary-check gate accepts
    // a non-self requester exactly when activity/receipt/git/control all
    // agree, the same way the test directly above it proves it refuses one
    // when activity is busy despite an otherwise-safe receipt.
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      // A different project/session entirely — the same non-self shape the
      // busy-refusal test above uses.
      requester: { kind: 'project', projectId: project.id + 999, sessionId: session.id + 999 },
      activity: { activity: 'at-rest', reason: 'at-rest' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, true, JSON.stringify(result));
    } finally {
      restore();
    }
  });

  it('self still succeeds the ordinary way while idle with an already-safe receipt (no regression)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'x', primePrompt: null });
    const { deps, restore } = realBoundaryDeps({
      requester: { kind: 'project', projectId: project.id, sessionId: session.id },
      activity: { activity: 'at-rest', reason: 'at-rest' },
      receiptRow: safeReceiptRow({ sessionId: session.id, launchId: 'L-self' })
    });
    try {
      const result = await modelSwitch.switchSessionModel(project.name, { engine: 'claude', model: 'claude-sonnet-5' }, deps);
      assert.equal(result.ok, true, JSON.stringify(result));
    } finally {
      restore();
    }
  });
});

describe('lib/model-switch — attemptModelRetirementRecovery (#3440 PRR-A/PRR-B R-Gate BLOCKING 3)', () => {
  let tmpDir;
  let projectPath;
  let project;

  const AGY_PROFILE = {
    id: 'antigravity', name: 'Antigravity',
    models: { flag: '--model', offered: ['gemini-4-neon-high', 'gemini-4-hydrogen-low'], roster: { source: 'agy-models-cli' } },
    effort: { mode: 'flag', flag: '--effort', offered: ['low', 'medium', 'high', 'xhigh', 'max'] },
    defaults: { minimum: 'gemini-4-hydrogen-low' },
    migrations: { argon: { replaceWith: 'gemini-4-neon-high', retiredOn: '2026-12-01' } }
  };

  const liveRoster = async () => 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-retire-recovery-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-model-retire-recovery-project-'));
    project = store.projects.create({ name: `retire-recovery-${Date.now()}-${Math.random().toString(36).slice(2)}`, path: projectPath, engine: 'antigravity' });
  });

  /** A fake activity observer reporting the given retirement signal for every session id. */
  function fakeObserver(signal) {
    return { get: () => signal };
  }

  it('refuses SESSION_NOT_FOUND when the project has no live session', async () => {
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, { observer: fakeObserver({ modelRetirementSuspected: true }) });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SESSION_NOT_FOUND');
  });

  it('refuses NO_RETIREMENT_SIGNAL when nothing has actually been observed', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, { observer: fakeObserver({ modelRetirementSuspected: false }) });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NO_RETIREMENT_SIGNAL');
  });

  it('refuses ENGINE_UNKNOWN when the engine profile cannot be resolved', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }), getEngineProfile: () => null
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ENGINE_UNKNOWN');
  });

  it('resolves the current model\'s migration entry, confirms it live, and remap-relaunches through the REAL registered Antigravity adapter (#3440 PRR-A R3 BLOCKING 1) — never issueModel/issueEffortMode, a real successor launch instead', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let launchArgs = null;
    let killed = false;
    // Deliberately no `getAdapter`/`reconcile`/`setDesiredProfile` fakes:
    // the REAL registered ANTIGRAVITY_ADAPTER (observation-only — see
    // lib/profile-reconciler.js) is used by not overriding it. If
    // switchSessionModel ever mistakenly took the same-provider live-switch
    // path for this recovery, the real adapter's issueModel/issueEffortMode
    // would throw ("observation only") and this test would fail — passing
    // cleanly through the fakes below IS the proof neither was ever called.
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: (name, launchOpts) => { launchArgs = { name, launchOpts }; return { error: null }; }
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.from, 'argon');
    assert.equal(result.to, 'gemini-4-neon-high');
    assert.equal(result.retiredOn, '2026-12-01');
    assert.equal(result.mode, 'boundary');
    assert.equal(killed, true, 'the old session must be terminated as part of the governed relaunch');
    assert.equal(launchArgs.name, project.name);
    assert.equal(launchArgs.launchOpts.engineOverride, 'antigravity', 'the successor launches on the SAME engine — this is a same-provider recovery, not an engine change');
    assert.equal(store.projectConfig.load(projectPath).model, 'gemini-4-neon-high');
  });

  it('falls back to the \'minimum\' seat-tier default when the current model has no explicit migration entry', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'some-model-not-in-migrations' });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      killSession: () => ({ error: null }),
      launchSession: () => ({ error: null })
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.to, 'gemini-4-hydrogen-low', 'defaults.minimum, not the migrations map');
  });

  it('takes the replacement the profile names even when the CLI hides it by now, but not from an old list (#4265)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    const recover = (fetchedAt) => modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => ({ ...AGY_PROFILE, models: { ...AGY_PROFILE.models, roster: { source: 'codex-models-cache', maxAgeHours: 168 } } }),
      readFile: () => JSON.stringify({ fetched_at: new Date(fetchedAt).toISOString(), models: [{ slug: 'gemini-4-neon-high', visibility: 'hide' }] }),
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      killSession: () => ({ error: null }),
      launchSession: () => ({ error: null })
    });
    assert.equal((await recover(Date.now() - 8 * 24 * 3600000)).code, 'REPLACEMENT_UNCONFIRMED');
    const result = await recover(Date.now());
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.to, 'gemini-4-neon-high');
  });

  it('refuses NO_REPLACEMENT_AVAILABLE when the engine has neither a migration entry nor a minimum default', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'some-model-not-in-migrations' });
    const bareProfile = { ...AGY_PROFILE, defaults: {}, migrations: {} };
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => bareProfile,
      runAgyModels: liveRoster
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NO_REPLACEMENT_AVAILABLE');
  });

  it('refuses REPLACEMENT_UNCONFIRMED when the live roster does not actually list the computed replacement', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: async () => 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n' // no longer lists gemini-4-neon-high
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'REPLACEMENT_UNCONFIRMED');
  });

  it('propagates switchSessionModel\'s own refusal when the boundary check finds blockers', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: false, blockers: ['git worktree is not clean'], details: {} })
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SESSION_NOT_AT_BOUNDARY');
  });

  it('rolls back the persisted replacement model when the governed wrap fails mid-relaunch (#3440 PRR-A R3 BLOCKING 1) — propagates the error, never terminates or launches a successor, and restores the EXACT pre-recovery project config', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    const configBefore = fs.readFileSync(path.join(projectPath, '.tangleclaw', 'project.json'), 'utf8');
    let killed = false;
    let launched = false;
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: false, error: 'wrap step "test" failed' }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'WRAP_FAILED');
    assert.match(result.error, /wrap step "test" failed/, 'the wrap\'s own error must be propagated, not swallowed');
    assert.equal(killed, false, 'a session must never be terminated once the governed wrap itself already failed');
    assert.equal(launched, false, 'no successor may be launched when there is nothing safe to hand off to it');
    const configAfter = fs.readFileSync(path.join(projectPath, '.tangleclaw', 'project.json'), 'utf8');
    assert.equal(configAfter, configBefore, 'project.json must be byte-identical to its pre-recovery state, not merely report the same model field');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the retired model must be restored, not left on the replacement a failed relaunch never actually delivered');
    // #3440 PRR-A R4 BLOCKING 1: _writeContinuity runs BEFORE triggerWrap,
    // so by the time the wrap fails, the handoff + continuity index already
    // named the REPLACEMENT model as applied. Neither existed before this
    // recovery attempt — both must be cleaned up, not left for a later
    // launch's continuity read to consume as if the switch had happened.
    assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json')), false,
      'a failed wrap must not leave a stale handoff naming the replacement model as applied');
    assert.equal(continuity.readIndex(projectPath), null,
      'a failed wrap must not leave a stale continuity index a later launch could read back as this switch having happened');
  });

  it('rolls back the persisted replacement model AND continuity artifacts when the successor launch itself fails after a successful wrap (#3440 PRR-A R4 BLOCKING 1)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      killSession: () => ({ error: null }),
      launchSession: () => ({ error: 'engine binary not found on PATH' })
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'LAUNCH_FAILED');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'a failed successor launch must still roll the config back to the pre-recovery model');
    assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json')), false,
      'a failed successor launch must not leave a stale handoff naming the replacement model as applied');
    assert.equal(continuity.readIndex(projectPath), null,
      'a failed successor launch must not leave a stale continuity index a later launch could read back as this switch having happened');
  });

  it('restores a PRE-EXISTING continuity index to its exact prior bytes, rather than deleting it, when the recovery relaunch fails (#3440 PRR-A R4 BLOCKING 1)', async () => {
    // A real prior wrap's index — this recovery attempt's own failed
    // _writeContinuity must not leave this clobbered OR wiped.
    continuity.writeIndex(projectPath, {
      currentState: 'A real prior session state, unrelated to this recovery attempt.',
      nextAction: 'Resume the prior plan.',
      freshness: { sha: 'abc123', branch: 'feat/prior-work', writtenAt: new Date().toISOString(), tier: 'wrap' }
    });
    const indexBefore = fs.readFileSync(continuity.indexPath(projectPath), 'utf8');
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: false, error: 'wrap step "test" failed' })
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    const indexAfter = fs.readFileSync(continuity.indexPath(projectPath), 'utf8');
    assert.equal(indexAfter, indexBefore, 'a pre-existing index must be restored byte-for-byte, not wiped to null nor left on the failed recovery\'s own overwrite');
  });

  it('restores a PRE-EXISTING handoff JSON to its exact prior bytes, rather than deleting it, when the recovery relaunch fails (#3440 PRR-B R5 addendum)', async () => {
    const handoffPath = path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json');
    fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
    // A real prior handoff — e.g. an earlier, unrelated switch's own record
    // — this recovery attempt's own failed `_writeContinuity` must not
    // leave this clobbered OR wiped.
    const handoffBefore = JSON.stringify({ project: project.name, mode: 'boundary', appliedEngine: 'claude', appliedModel: 'claude-sonnet-5', writtenAt: new Date().toISOString() }, null, 2) + '\n';
    fs.writeFileSync(handoffPath, handoffBefore);
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: false, error: 'wrap step "test" failed' })
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(fs.readFileSync(handoffPath, 'utf8'), handoffBefore,
      'a pre-existing handoff must be restored byte-for-byte, not wiped to absent nor left on this failed recovery\'s own overwrite');
  });

  it('rolls back the persisted replacement model AND continuity artifacts when the wrap pipeline succeeds but the session it claimed was superseded (#3440 PRR-B R5 addendum)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let killed = false;
    let launched = false;
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      // The pipeline reports success, but bound to a DIFFERENT session id
      // than the one this recovery attempt actually started with.
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id + 1 }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'SESSION_SUPERSEDED');
    assert.equal(killed, false, 'a superseded session must never be terminated by a switch that did not start it');
    assert.equal(launched, false, 'no successor may be launched once this switch no longer owns the session it was protecting');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the retired model must be restored when the wrap\'s own claimed session does not match');
    assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json')), false,
      'a superseded session must not leave a stale handoff naming the replacement model as applied');
    assert.equal(continuity.readIndex(projectPath), null,
      'a superseded session must not leave a stale continuity index a later launch could read back as this switch having happened');
  });

  it('rolls back the persisted replacement model AND continuity artifacts when terminating the old session fails after a successful wrap (#3440 PRR-B R5 addendum)', async () => {
    const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let launched = false;
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      killSession: () => ({ error: 'tmux kill-session refused: no such session' }),
      launchSession: () => { launched = true; return { error: null }; }
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'KILL_FAILED');
    assert.equal(launched, false, 'no successor may be launched once the old session could not be confirmed terminated');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the retired model must be restored when the old session cannot be terminated');
    assert.equal(fs.existsSync(path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json')), false,
      'a failed termination must not leave a stale handoff naming the replacement model as applied');
    assert.equal(continuity.readIndex(projectPath), null,
      'a failed termination must not leave a stale continuity index a later launch could read back as this switch having happened');
  });

  it('fails closed with CONTINUITY_SNAPSHOT_FAILED when the pre-existing handoff file exists but cannot be read for the rollback snapshot (#3440 PRR-A R5 BLOCKING 1) — never calls _writeContinuity/triggerWrap, and leaves the real pre-existing handoff bytes untouched', async () => {
    const handoffPath = path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json');
    fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
    const handoffBefore = '{"real": "pre-existing handoff this attempt must never touch"}';
    fs.writeFileSync(handoffPath, handoffBefore);
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let wrapCalled = false;
    const fakeFs = {
      lstatSync: (p) => (p === handoffPath ? { isFile: () => true } : fs.lstatSync(p)),
      readFileSync: (p, enc) => {
        if (p === handoffPath) throw new Error('EACCES: permission denied, open (simulated unreadable-but-present file)');
        return fs.readFileSync(p, enc);
      },
      writeFileSync: (p, data) => fs.writeFileSync(p, data),
      rmSync: (p, opts) => fs.rmSync(p, opts),
      mkdirSync: (p, opts) => fs.mkdirSync(p, opts)
    };
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => { wrapCalled = true; return { ok: true, lifecycleCompleted: true, sessionId: 1 }; },
      fs: fakeFs
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'CONTINUITY_SNAPSHOT_FAILED');
    assert.equal(wrapCalled, false, 'the governed wrap must never run once the continuity snapshot itself could not be taken safely');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the project config must never be mutated in the first place — the snapshot is taken BEFORE _applyToProjectConfig runs, so there is nothing to roll back');
    assert.equal(fs.readFileSync(handoffPath, 'utf8'), handoffBefore,
      'the real pre-existing handoff file must be completely untouched — never overwritten by _writeContinuity, never deleted by a rollback that misread it as absent');
  });

  it('fails closed with CONTINUITY_SNAPSHOT_FAILED when the handoff LOOKUP itself fails with a non-ENOENT error (#3440 PRR-A R6 BLOCKING 1) — existsSync-style boolean swallowing of EACCES/EIO/etc. must not read as confirmed-absent', async () => {
    const handoffPath = path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json');
    fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
    const handoffBefore = '{"real": "pre-existing handoff this attempt must never touch"}';
    fs.writeFileSync(handoffPath, handoffBefore);
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let wrapCalled = false;
    const fakeFs = {
      lstatSync: (p) => {
        if (p === handoffPath) {
          const err = new Error('EACCES: permission denied, lstat (simulated lookup failure, NOT ENOENT)');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      },
      readFileSync: (p, enc) => fs.readFileSync(p, enc),
      writeFileSync: (p, data) => fs.writeFileSync(p, data),
      rmSync: (p, opts) => fs.rmSync(p, opts),
      mkdirSync: (p, opts) => fs.mkdirSync(p, opts)
    };
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => { wrapCalled = true; return { ok: true, lifecycleCompleted: true, sessionId: 1 }; },
      fs: fakeFs
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'CONTINUITY_SNAPSHOT_FAILED');
    assert.equal(wrapCalled, false, 'a non-ENOENT lookup failure must never be treated as confirmed-absent, so the wrap must never run');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the project config must never be mutated at all');
    assert.equal(fs.readFileSync(handoffPath, 'utf8'), handoffBefore,
      'the real pre-existing handoff file must be completely untouched');
  });

  it('fails closed with CONTINUITY_SNAPSHOT_FAILED when the handoff path is a BROKEN SYMLINK (#3440 PRR-A R6 follow-up) — lstatSync, not statSync, since statSync following the link would read a real path entry as ENOENT/confirmed-absent', async () => {
    const handoffPath = path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json');
    fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let wrapCalled = false;
    let rmCalled = false;
    // lstatSync on a broken symlink succeeds (the link entry itself exists)
    // and reports isFile() === false — unlike statSync, which would FOLLOW
    // the link to its missing target and throw ENOENT, misreading a real
    // path entry as confirmed-absent.
    const fakeFs = {
      lstatSync: (p) => (p === handoffPath ? { isFile: () => false, isSymbolicLink: () => true } : fs.lstatSync(p)),
      readFileSync: (p, enc) => fs.readFileSync(p, enc),
      writeFileSync: (p, data) => fs.writeFileSync(p, data),
      rmSync: (p, opts) => { rmCalled = true; return fs.rmSync(p, opts); },
      mkdirSync: (p, opts) => fs.mkdirSync(p, opts)
    };
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => { wrapCalled = true; return { ok: true, lifecycleCompleted: true, sessionId: 1 }; },
      fs: fakeFs
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'CONTINUITY_SNAPSHOT_FAILED');
    assert.equal(wrapCalled, false, 'a non-regular path entry (a symlink) must never be treated as confirmed-absent, so the wrap must never run');
    assert.equal(rmCalled, false, 'a broken symlink misread as absent is exactly what a later rollback would rmSync — this must never be reached');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the project config must never be mutated at all');
  });

  it('fails closed with CONTINUITY_SNAPSHOT_FAILED against a REAL broken symlink on disk, exercising the real fs.lstatSync/isFile behavior end to end, not a stub (#3440 PRR-A R7 — PRR-B B0/W1/N0: the synthetic test above cannot catch a regression back to statSync, since a canned {isFile:()=>false} stub would still pass unchanged)', async () => {
    const handoffPath = path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json');
    fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
    // A genuine broken symlink: the target never exists. statSync would
    // FOLLOW it and throw ENOENT (misreading this real path entry as
    // confirmed-absent); lstatSync — the real one, not a fake — sees the
    // link itself and reports isFile() === false / isSymbolicLink() === true.
    fs.symlinkSync(path.join(projectPath, '.tangleclaw', 'this-target-never-exists.json'), handoffPath);
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let wrapCalled = false;
    let killCalled = false;
    let launchCalled = false;
    // Deliberately NO `fs` override: this exercises the module's own
    // default `fsImpl = deps.fs || fs` branch against the REAL filesystem
    // and the REAL Node lstatSync, the only way to actually prove which
    // function the production code calls.
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => { wrapCalled = true; return { ok: true, lifecycleCompleted: true, sessionId: 1 }; },
      killSession: () => { killCalled = true; return { error: null }; },
      launchSession: () => { launchCalled = true; return { error: null }; }
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'CONTINUITY_SNAPSHOT_FAILED');
    assert.equal(wrapCalled, false, 'a real broken symlink must never be treated as confirmed-absent, so the wrap must never run');
    assert.equal(killCalled, false, 'no termination may follow once the continuity snapshot itself could not be taken safely');
    assert.equal(launchCalled, false, 'no successor may be launched once the continuity snapshot itself could not be taken safely');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the project config must never be mutated at all');
    const statsAfter = fs.lstatSync(handoffPath);
    assert.equal(statsAfter.isSymbolicLink(), true, 'the real symlink entry must survive completely untouched — never rmSync\'d by a rollback that misread it as absent');
  });

  it('fails closed with CONTINUITY_SNAPSHOT_FAILED when the pre-existing continuity index exists but cannot be read for the rollback snapshot (#3440 PRR-A R5 BLOCKING 1) — leaves the real pre-existing index bytes untouched', async () => {
    continuity.writeIndex(projectPath, {
      currentState: 'A real prior session state this attempt must never touch.',
      nextAction: 'Resume the prior plan.',
      freshness: { sha: 'def456', branch: 'feat/prior-work-2', writtenAt: new Date().toISOString(), tier: 'wrap' }
    });
    const indexPath = continuity.indexPath(projectPath);
    const indexBefore = fs.readFileSync(indexPath, 'utf8');
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let wrapCalled = false;
    const fakeFs = {
      lstatSync: (p) => (p === indexPath ? { isFile: () => true } : fs.lstatSync(p)),
      readFileSync: (p, enc) => {
        if (p === indexPath) throw new Error('EACCES: permission denied, open (simulated unreadable-but-present file)');
        return fs.readFileSync(p, enc);
      },
      writeFileSync: (p, data) => fs.writeFileSync(p, data),
      rmSync: (p, opts) => fs.rmSync(p, opts),
      mkdirSync: (p, opts) => fs.mkdirSync(p, opts)
    };
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => { wrapCalled = true; return { ok: true, lifecycleCompleted: true, sessionId: 1 }; },
      fs: fakeFs
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'CONTINUITY_SNAPSHOT_FAILED');
    assert.equal(wrapCalled, false, 'the governed wrap must never run once the continuity snapshot itself could not be taken safely');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the project config must never be mutated in the first place — the snapshot is taken BEFORE _applyToProjectConfig runs, so there is nothing to roll back');
    assert.equal(fs.readFileSync(indexPath, 'utf8'), indexBefore,
      'the real pre-existing continuity index must be completely untouched — never overwritten by _writeContinuity, never deleted by a rollback that misread it as absent');
  });

  it('fails closed with CONTINUITY_SNAPSHOT_FAILED when the continuity-index LOOKUP itself fails with a non-ENOENT error (#3440 PRR-A R6 BLOCKING 1) — existsSync-style boolean swallowing of EACCES/EIO/etc. must not read as confirmed-absent', async () => {
    continuity.writeIndex(projectPath, {
      currentState: 'A real prior session state this attempt must never touch.',
      nextAction: 'Resume the prior plan.',
      freshness: { sha: 'ghi789', branch: 'feat/prior-work-3', writtenAt: new Date().toISOString(), tier: 'wrap' }
    });
    const indexPath = continuity.indexPath(projectPath);
    const indexBefore = fs.readFileSync(indexPath, 'utf8');
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let wrapCalled = false;
    const fakeFs = {
      lstatSync: (p) => {
        if (p === indexPath) {
          const err = new Error('EIO: i/o error, lstat (simulated lookup failure, NOT ENOENT)');
          err.code = 'EIO';
          throw err;
        }
        return fs.lstatSync(p);
      },
      readFileSync: (p, enc) => fs.readFileSync(p, enc),
      writeFileSync: (p, data) => fs.writeFileSync(p, data),
      rmSync: (p, opts) => fs.rmSync(p, opts),
      mkdirSync: (p, opts) => fs.mkdirSync(p, opts)
    };
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => { wrapCalled = true; return { ok: true, lifecycleCompleted: true, sessionId: 1 }; },
      fs: fakeFs
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'CONTINUITY_SNAPSHOT_FAILED');
    assert.equal(wrapCalled, false, 'a non-ENOENT lookup failure must never be treated as confirmed-absent, so the wrap must never run');
    assert.equal(store.projectConfig.load(projectPath).model, 'argon', 'the project config must never be mutated at all');
    assert.equal(fs.readFileSync(indexPath, 'utf8'), indexBefore,
      'the real pre-existing continuity index must be completely untouched');
  });

  it('a genuine ENOENT lstat on BOTH artifacts is confirmed-absent, not a capture error — the relaunch proceeds normally (#3440 PRR-A R6 explicit ENOENT coverage)', async () => {
    const handoffPath = path.join(projectPath, '.tangleclaw', 'model-switch-handoff.json');
    const indexPath = continuity.indexPath(projectPath);
    const session = store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let statCalls = 0;
    // An injected lstatSync that throws a REAL Node-shaped ENOENT for both
    // artifact paths (neither exists in this fresh project) — proving the
    // ENOENT branch is reached and correctly treated as legitimate absence,
    // not folded into the lookup-error refusal the tests above exercise.
    const fakeFs = {
      lstatSync: (p) => {
        if (p === handoffPath || p === indexPath) {
          statCalls += 1;
          const err = new Error(`ENOENT: no such file or directory, lstat '${p}'`);
          err.code = 'ENOENT';
          throw err;
        }
        return fs.lstatSync(p);
      },
      readFileSync: (p, enc) => fs.readFileSync(p, enc),
      writeFileSync: (p, data) => fs.writeFileSync(p, data),
      rmSync: (p, opts) => fs.rmSync(p, opts),
      mkdirSync: (p, opts) => fs.mkdirSync(p, opts)
    };
    let killed = false;
    let launched = false;
    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: liveRoster,
      checkBoundary: () => ({ atBoundary: true, blockers: [], details: {} }),
      triggerWrap: () => ({ ok: true, lifecycleCompleted: true, sessionId: session.id }),
      killSession: () => { killed = true; return { error: null }; },
      launchSession: (name, launchOpts) => { launched = true; return { error: null, launchOpts }; },
      fs: fakeFs
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(statCalls, 2, 'both artifacts must actually be looked up via the real ENOENT path, not skipped');
    assert.equal(killed, true);
    assert.equal(launched, true);
  });

  it('refuses REPLACEMENT_UNCONFIRMED when the replacement was dropped from the live roster AFTER an earlier read primed the cache (#3440 PRR-B R2 BLOCKING 1) — never confirms from a stale cached hit', async () => {
    store.sessions.start({ projectId: project.id, engineId: 'antigravity', tmuxSession: 'x', primePrompt: null });
    store.projectConfig.save(projectPath, { model: 'argon' });
    let calls = 0;
    const driftingRoster = async () => {
      calls += 1;
      // First read (priming the cache): the replacement is live. Every read
      // after that: the live roster has since dropped it.
      return calls === 1
        ? 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n'
        : 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';
    };
    // Prime the cache with a roster that lists the replacement, inside the TTL window.
    await engineModels.checkSelectionAsync(AGY_PROFILE, 'gemini-4-neon-high', { runAgyModels: driftingRoster });
    assert.equal(calls, 1);

    const result = await modelSwitch.attemptModelRetirementRecovery(project.name, {
      observer: fakeObserver({ modelRetirementSuspected: true }),
      getEngineProfile: () => AGY_PROFILE,
      runAgyModels: driftingRoster
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'REPLACEMENT_UNCONFIRMED');
    assert.ok(calls > 1, 'recovery must re-invoke the roster reader rather than answer from the cache primed above');
  });
});

describe('lib/model-switch — checkDeciderOutageEscalation', () => {
  it('does not escalate a decider that is merely slow but healthy', () => {
    const result = modelSwitch.checkDeciderOutageEscalation({
      deciderName: 'TC-Lane-PM', deciderRole: 'PM', lastDeliveryAt: 0, timeoutMs: 1000, health: 'healthy'
    }, { now: () => 5000 });
    assert.equal(result.shouldEscalate, false);
    assert.equal(result.payload, null);
  });

  it('does not escalate a degraded decider still inside its timeout', () => {
    const result = modelSwitch.checkDeciderOutageEscalation({
      deciderName: 'TC-Lane-PM', deciderRole: 'PM', lastDeliveryAt: 4500, timeoutMs: 1000, health: 'degraded'
    }, { now: () => 5000 });
    assert.equal(result.shouldEscalate, false);
  });

  it('escalates once a degraded decider has been silent past its timeout, with a structured payload', () => {
    const result = modelSwitch.checkDeciderOutageEscalation({
      deciderName: 'TC-Lane-Arc', deciderRole: 'Architect', lastDeliveryAt: 0, timeoutMs: 1000, health: 'degraded'
    }, { now: () => 5000 });
    assert.equal(result.shouldEscalate, true);
    assert.equal(result.payload.kind, 'operator-action-required');
    assert.match(result.payload.text, /TC-Lane-Arc/);
    assert.match(result.payload.text, /degraded/);
    assert.deepEqual(result.payload.receipts, []);
  });
});

// #3514 (Arc Gate-0 ruling): when a governed coordinator may outage-takeover a
// sibling lane. assessTakeoverEligibility is pure, so every threshold is pinned
// at its exact edge here; the route's use of it is in sessions-switch-model.
describe('assessTakeoverEligibility (#3514)', () => {
  const NOW = Date.parse('2026-12-03T12:00:00Z');
  const MIN = 60 * 1000;
  const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
  const S = modelSwitch.TAKEOVER_STARTUP_NOT_READY_MS;
  const R = modelSwitch.TAKEOVER_RECEIPT_STALE_MS;
  const F = modelSwitch.TAKEOVER_OBSERVATION_FRESH_MS;
  const I = modelSwitch.TAKEOVER_IDLE_MS;

  /** A READY launch with a current receipt and a fresh at-rest observation (healthy). */
  function ev(over = {}) {
    return {
      nowMs: NOW,
      readinessState: 'ready',
      notReadySince: null,
      launchStartedAt: iso(60 * MIN),
      receipt: { current: true, staleSince: null },
      observation: { activity: 'at-rest', observedAt: iso(10 * 1000), ageSeconds: 10, activitySince: iso(1 * MIN), modelRetirementSuspected: false },
      ...over
    };
  }
  const stale = (msAgo) => ({ current: false, staleSince: iso(msAgo) });
  const obs = (activity, ageMs, sinceMs, extra = {}) => ({
    activity, observedAt: iso(ageMs), ageSeconds: Math.round(ageMs / 1000), activitySince: sinceMs === null ? null : iso(sinceMs), modelRetirementSuspected: false, ...extra
  });

  it('pins the ruled thresholds as named constants', () => {
    assert.equal(S, 5 * MIN);
    assert.equal(R, 15 * MIN);
    assert.equal(F, 2 * MIN);
    assert.equal(I, 15 * MIN);
  });

  it('a READY lane with a current receipt and no terminal marker is healthy', () => {
    const r = modelSwitch.assessTakeoverEligibility(ev());
    assert.equal(r.eligible, false);
    assert.equal(r.healthy, true);
  });

  describe('path 1: explicit terminal error-loop marker', () => {
    it('is eligible even on a healthy-looking lane, and even while busy', () => {
      for (const activity of ['busy', 'not-at-rest', 'at-rest']) {
        const r = modelSwitch.assessTakeoverEligibility(ev({ observation: obs(activity, 10 * 1000, 0, { modelRetirementSuspected: true }) }));
        assert.equal(r.eligible, true, activity);
        assert.equal(r.path, 'terminal-error-loop');
      }
    });

    it('needs a FRESH observation: a marker on an observation older than 2 minutes does not count', () => {
      const r = modelSwitch.assessTakeoverEligibility(ev({ observation: obs('busy', F + 1000, 0, { modelRetirementSuspected: true }) }));
      assert.notEqual(r.path, 'terminal-error-loop');
      const edge = modelSwitch.assessTakeoverEligibility(ev({ observation: obs('busy', F, 0, { modelRetirementSuspected: true }) }));
      assert.equal(edge.path, 'terminal-error-loop', 'exactly 2 minutes old is still fresh');
    });
  });

  describe('path 2: startup-not-ready for at least 5 minutes', () => {
    const notReady = (forMs, observation) => ev({
      readinessState: 'starting', notReadySince: iso(forMs), receipt: { current: false, staleSince: iso(forMs) },
      observation: observation || obs('at-rest', 10 * 1000, 1 * MIN)
    });
    it('is eligible at exactly 5 minutes, not one second before', () => {
      assert.equal(modelSwitch.assessTakeoverEligibility(notReady(S)).path, 'startup-not-ready');
      const under = modelSwitch.assessTakeoverEligibility(notReady(S - 1000));
      assert.equal(under.eligible, false);
      assert.match(under.reasons.join(' '), /under 300s/);
    });
    it('a fresh working observation vetoes it', () => {
      for (const activity of ['busy', 'not-at-rest']) {
        const r = modelSwitch.assessTakeoverEligibility(notReady(30 * MIN, obs(activity, 10 * 1000, 0)));
        assert.equal(r.eligible, false, activity);
        assert.match(r.reasons.join(' '), /fresh engine observation is working/);
      }
    });
    it('a stale working observation does not veto it', () => {
      const r = modelSwitch.assessTakeoverEligibility(notReady(30 * MIN, obs('unknown', F + 60 * 1000, null)));
      assert.equal(r.path, 'startup-not-ready');
    });
  });

  describe('path 3: receipt absent/expired >= 15 min AND engine idle/unknown >= 15 min', () => {
    it('a stale receipt ALONE is refused (engine freshly at rest only 1 minute)', () => {
      const r = modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('at-rest', 10 * 1000, 1 * MIN) }));
      assert.equal(r.eligible, false);
      assert.equal(r.healthy, false);
      assert.match(r.reasons.join(' '), /no 900s idle or unknown evidence/);
    });

    it('receipt stale exactly 15 min plus fresh at-rest for exactly 15 min is eligible; one second less of either is not', () => {
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(R), observation: obs('at-rest', 10 * 1000, I) })).path, 'stale-receipt-idle');
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(R - 1000), observation: obs('at-rest', 10 * 1000, I) })).eligible, false);
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(R), observation: obs('at-rest', 10 * 1000, I - 1000) })).eligible, false);
    });

    it('an at-rest observation older than 2 minutes is not fresh evidence of rest', () => {
      const r = modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('at-rest', F + 1000, 60 * MIN) }));
      assert.notEqual(r.path, 'stale-receipt-idle');
    });

    it('unknown/unobserved qualifies only once it has persisted 15 minutes', () => {
      // A stale observation is unknown only from the moment the observer stopped
      // reporting it (observedAt + its FRESH_MS) — never crediting the time
      // before it as unknown (PR #3529 R-Gate).
      const OF = require('../lib/activity-observer').FRESH_MS;
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('unknown', I + OF, null) })).path, 'stale-receipt-idle');
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('unknown', I + OF - 1000, null) })).eligible, false);
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('unknown', I, null) })).eligible, false,
        'observed exactly 900s ago is 900s minus FRESH_MS of unknown');
      // A record whose own class is unknown carries its persisted onset.
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('unknown', 5 * 1000, I) })).path, 'stale-receipt-idle');
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('unknown', 5 * 1000, I - 1000) })).eligible, false);
      const neverObserved = { activity: 'unknown', observedAt: null, ageSeconds: null, activitySince: null };
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), launchStartedAt: iso(I), observation: neverObserved })).path, 'stale-receipt-idle');
      assert.equal(modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), launchStartedAt: iso(I - 1000), observation: neverObserved })).eligible, false);
    });

    it('a fresh working observation vetoes it however stale the receipt', () => {
      for (const activity of ['busy', 'not-at-rest']) {
        const r = modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(120 * MIN), observation: obs(activity, 10 * 1000, 120 * MIN) }));
        assert.equal(r.eligible, false, activity);
      }
    });

    it('without activitySince (an observer that does not report it), fresh at-rest never qualifies', () => {
      const r = modelSwitch.assessTakeoverEligibility(ev({ receipt: stale(60 * MIN), observation: obs('at-rest', 10 * 1000, null) }));
      assert.equal(r.eligible, false);
    });
  });

  describe('_notReadyOnset: the persisted onset that matches the current not-READY state (Arc path-2 safety ruling)', () => {
    const session = { startedAt: '2026-12-03 11:00:00' };
    const seq = (over = {}) => ({ createdAt: '2026-12-03 10:00:00', readyAt: null, unreadyAt: null, ...over });
    it('READY has no onset', () => {
      assert.deepEqual(modelSwitch._notReadyOnset({ state: 'ready', blocker: null }, seq(), session), { since: null, basis: 'ready' });
    });
    it('missing-launch-sequence is measured from the active session start', () => {
      assert.deepEqual(modelSwitch._notReadyOnset({ state: 'needs-attention', blocker: 'missing-launch-sequence' }, null, session), { since: session.startedAt, basis: 'session-start' });
    });
    const UNREADY = { state: 'needs-attention', blocker: 'unready' };
    const NO_ONSET = { since: null, basis: 'no-persisted-onset' };
    /** Judge a launch by the onset its row really yields, with a fresh at-rest observation. */
    const judge = (readiness, sequence) => {
      const onset = modelSwitch._notReadyOnset(readiness, sequence, session);
      const verdict = modelSwitch.assessTakeoverEligibility(ev({
        readinessState: readiness.state, readinessBlocker: readiness.blocker, readyAt: sequence.readyAt,
        notReadySince: onset.since, notReadyBasis: onset.basis, receipt: stale(1 * MIN)
      }));
      return { onset, verdict };
    };

    it('a never-READY launch is refused at 4 minutes and eligible from 5 on, with no gap when its unready window passes at 10 (#3864)', () => {
      const at = (minutes) => {
        const passed = minutes >= 10;
        return judge(passed ? UNREADY : { state: 'starting', blocker: null },
          { createdAt: iso(minutes * MIN), readyAt: null, unreadyAt: passed ? iso((minutes - 10) * MIN) : null });
      };
      assert.equal(at(4).verdict.eligible, false);
      for (const minutes of [5, 9, 10, 12, 14.9, 15, 20]) {
        const { onset, verdict } = at(minutes);
        assert.deepEqual(onset, { since: iso(minutes * MIN), basis: 'launch-created' }, `${minutes} min`);
        assert.equal(verdict.path, 'startup-not-ready', `${minutes} min: ${verdict.reasons.join('; ')}`);
      }
    });
    it('a never-READY launch is never older than its creation: an unreadyAt before it is bad data and is not used (#3864)', () => {
      for (const readyAt of [null, undefined]) {
        const { onset, verdict } = judge(UNREADY, { createdAt: iso(4 * MIN), readyAt, unreadyAt: iso(30 * MIN) });
        assert.deepEqual(onset, { since: iso(4 * MIN), basis: 'launch-created' }, String(readyAt));
        assert.equal(verdict.eligible, false, String(readyAt));
      }
    });
    it('a never-READY unready launch falls back to unreadyAt only without a readable creation time, and has no onset without either', () => {
      const unusable = [null, undefined, '', 'not a time'];
      for (const createdAt of unusable) {
        assert.deepEqual(modelSwitch._notReadyOnset(UNREADY, seq({ createdAt, unreadyAt: '2026-12-03 11:58:00' }), session), { since: '2026-12-03 11:58:00', basis: 'unready-at' }, String(createdAt));
        for (const unreadyAt of unusable) {
          assert.deepEqual(modelSwitch._notReadyOnset(UNREADY, seq({ createdAt, unreadyAt }), session), NO_ONSET, `${createdAt} / ${unreadyAt}`);
        }
      }
    });
    it('a launch that was READY and is blocked as unready is measured from unreadyAt, never from its creation (#3514)', () => {
      const regressed = (unreadyAt) => judge(UNREADY, { createdAt: iso(120 * MIN), readyAt: iso(119 * MIN), unreadyAt });
      for (const [forMs, eligible] of [[4 * MIN, false], [S - 1000, false], [S, true], [10 * MIN, true]]) {
        const { onset, verdict } = regressed(iso(forMs));
        assert.deepEqual(onset, { since: iso(forMs), basis: 'unready-at' });
        assert.equal(verdict.eligible, eligible, `${forMs / 1000}s`);
      }
      const { onset, verdict } = regressed(null);
      assert.deepEqual(onset, NO_ONSET);
      assert.equal(verdict.eligible, false);
    });
    it('a never-READY starting launch (and launch-frozen) is measured from its creation', () => {
      for (const r of [{ state: 'starting', blocker: null }, { state: 'starting', blocker: 'model-verification-pending' }, { state: 'needs-attention', blocker: 'launch-frozen' }]) {
        assert.deepEqual(modelSwitch._notReadyOnset(r, seq(), session), { since: '2026-12-03 10:00:00', basis: 'launch-created' }, JSON.stringify(r));
      }
    });
    it('a launch that was READY once and regressed for a dynamic reason has NO onset: path 2 is unavailable', () => {
      for (const blocker of ['model-unverified', 'recovery-required', 'crash-recovery']) {
        const onset = modelSwitch._notReadyOnset({ state: 'needs-attention', blocker }, seq({ readyAt: '2026-12-03 10:01:00' }), session);
        assert.deepEqual(onset, { since: null, basis: 'regressed-without-onset' }, blocker);
        const r = modelSwitch.assessTakeoverEligibility(ev({ readinessState: 'needs-attention', notReadySince: onset.since, notReadyBasis: onset.basis, receipt: { current: false, staleSince: iso(1 * MIN) } }));
        assert.equal(r.eligible, false);
        assert.match(r.reasons.join(' '), /no persisted onset \(regressed-without-onset\), so startup-not-ready cannot apply/);
      }
    });
    it('a dynamic blocker on a never-READY launch also has no onset', () => {
      assert.deepEqual(modelSwitch._notReadyOnset({ state: 'needs-attention', blocker: 'model-unverified' }, seq(), session), { since: null, basis: 'no-persisted-onset' });
    });
  });

  // PR #3529 R-Gate, with the REAL observer's own output: a busy engine that
  // then goes unobserved is unknown only from when the observer stopped
  // reporting it (observedAt + FRESH_MS), so 900s of unknown is reached exactly
  // FRESH_MS + 900s after the last busy capture — never at 900s.
  describe('real observer output: busy, then unobserved (#3514)', () => {
    const { createObserver } = require('../lib/activity-observer');
    function busyThenSilent() {
      const clock = { t: Date.parse('2026-12-03T12:00:00Z') };
      let sessions = [{ id: 7, engineId: 'claude', tmuxSession: 's7', sessionMode: 'tmux' }];
      const observer = createObserver({
        listSessions: () => sessions,
        profileFor: () => ({ busyMarker: 'esc to interrupt' }),
        now: () => clock.t,
        capture: async () => ({ lines: ['working'], cursor: null }),
        assess: () => ({ idle: false, reason: 'pane-writing', digest: 'x', idleTicks: 0 })
      });
      return { observer, clock, silence: () => { /* no more ticks */ } };
    }
    const judge = (observer, nowMs) => modelSwitch.assessTakeoverEligibility({
      nowMs, readinessState: 'ready', notReadySince: null, launchStartedAt: new Date(nowMs - 3 * 3600 * 1000).toISOString(),
      receipt: { current: false, staleSince: new Date(nowMs - 3600 * 1000).toISOString() },
      observation: observer.get(7, nowMs)
    });

    it('one second before observedAt + FRESH_MS + 900s it is not eligible; exactly then it is', async () => {
      const { observer, clock } = busyThenSilent();
      await observer.tick();
      const lastBusy = clock.t;
      assert.equal(observer.get(7, lastBusy).activity, 'busy');
      const threshold = lastBusy + require('../lib/activity-observer').FRESH_MS + modelSwitch.TAKEOVER_IDLE_MS;
      const before = judge(observer, threshold - 1000);
      assert.equal(before.eligible, false, before.reasons.join('; '));
      const at = judge(observer, threshold);
      assert.equal(at.eligible, true, at.reasons.join('; '));
      assert.equal(at.path, 'stale-receipt-idle');
    });

    it('900s after the last busy capture is NOT enough: the busy interval is never credited as unknown', async () => {
      const { observer, clock } = busyThenSilent();
      await observer.tick();
      const r = judge(observer, clock.t + modelSwitch.TAKEOVER_IDLE_MS);
      assert.equal(r.eligible, false);
    });
  });

  // PR #3529 R-Gate (PRR-B): an observation gap breaks rest continuity, so a
  // stale-receipt takeover needs a FRESH continuous 900s at rest after it.
  describe('real observer output: at rest, a gap, then at rest again (#3514)', () => {
    const { createObserver, FRESH_MS } = require('../lib/activity-observer');
    it('is refused until 900s of continuous rest after the gap, eligible exactly then', async () => {
      const clock = { t: Date.parse('2026-12-03T12:00:00Z') };
      const observer = createObserver({
        listSessions: () => [{ id: 9, engineId: 'claude', tmuxSession: 's9', sessionMode: 'tmux' }],
        profileFor: () => ({ busyMarker: 'esc to interrupt' }),
        now: () => clock.t,
        capture: async () => ({ lines: ['>'], cursor: null }),
        assess: () => ({ idle: true, reason: 'at-prompt', digest: 'd', idleTicks: 2 })
      });
      const judge = () => modelSwitch.assessTakeoverEligibility({
        nowMs: clock.t, readinessState: 'ready', notReadySince: null, launchStartedAt: new Date(clock.t - 3 * 3600 * 1000).toISOString(),
        receipt: { current: false, staleSince: new Date(clock.t - 3600 * 1000).toISOString() },
        observation: observer.get(9, clock.t)
      });
      // Long at rest before the gap…
      for (let k = 0; k <= 120; k++) { await observer.tick(); clock.t += 10000; }
      // …then no capture for longer than FRESH_MS.
      clock.t += FRESH_MS + 1000;
      await observer.tick();
      const resumedAt = clock.t;
      assert.equal(observer.get(9, clock.t).activityForSeconds, 0, 'the gap restarted the onset');
      while (clock.t < resumedAt + modelSwitch.TAKEOVER_IDLE_MS - 10000) { clock.t += 10000; await observer.tick(); }
      assert.equal(judge().eligible, false, '890s of continuous rest is not enough');
      clock.t = resumedAt + modelSwitch.TAKEOVER_IDLE_MS;
      await observer.tick();
      const at = judge();
      assert.equal(at.eligible, true, at.reasons.join('; '));
      assert.equal(at.path, 'stale-receipt-idle');
    });
  });

  // #3845: a launch stuck at an engine startup dialog is waiting on a person,
  // not working, so the fresh-working veto must not hold its lane.
  describe('a starting launch held at a confirmed startup dialog (#3845)', () => {
    const heldFor = (forMs, { activity = 'not-at-rest', code = 'trust_required', state = 'starting', ageMs = 5 * 1000, extra = {} } = {}) => ev({
      readinessState: state, notReadySince: iso(forMs), receipt: stale(forMs),
      observation: obs(activity, ageMs, forMs, { reason: 'startup-dialog', startupDialogCode: code, ...extra })
    });

    it('is eligible at exactly 300s, not one second before', () => {
      const at = modelSwitch.assessTakeoverEligibility(heldFor(S));
      assert.equal(at.eligible, true, at.reasons.join('; '));
      assert.equal(at.path, 'startup-not-ready');
      assert.match(at.reasons[0], /for 300s, held at a startup dialog \(trust_required\)/);
      const under = modelSwitch.assessTakeoverEligibility(heldFor(S - 1000));
      assert.equal(under.eligible, false);
      assert.match(under.reasons.join(' '), /under 300s/);
    });

    it('covers every dialog the classifier declares, by code', () => {
      assert.equal(modelSwitch.assessTakeoverEligibility(heldFor(S, { code: 'bypass_permissions_confirm' })).path, 'startup-not-ready');
    });

    it('busy is still vetoed, even if the observation names a dialog', () => {
      const r = modelSwitch.assessTakeoverEligibility(heldFor(60 * MIN, { activity: 'busy' }));
      assert.equal(r.eligible, false);
      assert.match(r.reasons.join(' '), /working \(busy/);
    });

    it('not-at-rest without a confirmed dialog is still vetoed, whatever its reason says', () => {
      for (const code of [null, '', true]) {
        const r = modelSwitch.assessTakeoverEligibility(heldFor(60 * MIN, { code }));
        assert.equal(r.eligible, false, String(code));
        assert.match(r.reasons.join(' '), /working \(not-at-rest/);
      }
    });

    it('any readiness but starting is still vetoed', () => {
      for (const state of ['ready', 'needs-attention']) {
        const r = modelSwitch.assessTakeoverEligibility(heldFor(60 * MIN, { state }));
        assert.equal(r.eligible, false, state);
        assert.match(r.reasons.join(' '), /working \(not-at-rest/, state);
      }
    });

    /** A never-READY launch created `forMs` ago whose unready window has passed, still at the dialog. */
    const unreadyFor = (forMs, over = {}) => ({
      ...heldFor(forMs, { state: 'needs-attention' }), readinessBlocker: 'unready', readyAt: null, notReadyBasis: 'launch-created', ...over
    });

    it('needs-attention/unready is eligible at exactly 300s past its onset, not one second before', () => {
      const at = modelSwitch.assessTakeoverEligibility(unreadyFor(S));
      assert.equal(at.eligible, true, at.reasons.join('; '));
      assert.equal(at.path, 'startup-not-ready');
      assert.match(at.reasons[0], /needs-attention\) for 300s, held at a startup dialog/);
      const under = modelSwitch.assessTakeoverEligibility(unreadyFor(S - 1000));
      assert.equal(under.eligible, false);
      assert.match(under.reasons.join(' '), /under 300s/);
    });

    it('unready is still vetoed while busy, or with no confirmed dialog', () => {
      const base = unreadyFor(60 * MIN);
      for (const change of [{ activity: 'busy' }, { startupDialogCode: null }]) {
        const r = modelSwitch.assessTakeoverEligibility({ ...base, observation: { ...base.observation, ...change } });
        assert.equal(r.eligible, false, JSON.stringify(change));
        assert.match(r.reasons.join(' '), /observation is working/);
      }
    });

    it('needs-attention for any other blocker stays vetoed at a dialog', () => {
      for (const readinessBlocker of ['recovery-required', 'model-unverified', 'launch-frozen', 'missing-launch-sequence', 'handoff-damaged', null]) {
        const r = modelSwitch.assessTakeoverEligibility(unreadyFor(60 * MIN, { readinessBlocker }));
        assert.equal(r.eligible, false, String(readinessBlocker));
        assert.match(r.reasons.join(' '), /working \(not-at-rest/, String(readinessBlocker));
      }
    });

    it('a launch that was READY, or whose readyAt is not stated, stays vetoed even when unready', () => {
      for (const readyAt of [iso(90 * MIN), undefined]) {
        const r = modelSwitch.assessTakeoverEligibility(unreadyFor(60 * MIN, { readyAt }));
        assert.equal(r.eligible, false, String(readyAt));
        assert.match(r.reasons.join(' '), /working \(not-at-rest/);
      }
    });

    it('the stored launchBlocker never lifts the veto', () => {
      const evidence = heldFor(60 * MIN, { code: null });
      evidence.launchBlocker = { code: 'trust_required' };
      evidence.observation.launchBlocker = { code: 'trust_required' };
      assert.equal(modelSwitch.assessTakeoverEligibility(evidence).eligible, false);
    });

    it('a starting launch with no persisted onset does not qualify through the dialog', () => {
      const evidence = { ...heldFor(60 * MIN), notReadySince: null, notReadyBasis: 'regressed-without-onset' };
      assert.equal(modelSwitch.assessTakeoverEligibility(evidence).eligible, false);
    });
  });

  // The whole path #3845 broke on: a pane capture, through the real observer,
  // assessment, classifier and evidence gathering, to the verdict.
  describe('pane capture to verdict, with the real observer and evidence (#3845)', () => {
    const { createObserver } = require('../lib/activity-observer');
    const launchSequence = require('../lib/launch-sequence');
    let dir;
    let project;
    let session;

    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-takeover-dialog-'));
      store._setBasePath(dir);
      store.init();
      const projectPath = path.join(dir, 'lane');
      fs.mkdirSync(projectPath);
      project = store.projects.create({ name: 'takeover-dialog-lane', path: projectPath, engine: 'claude' });
      const launch = launchSequence.buildSnapshot({
        launchId: launchSequence.mintLaunchId(), project, engineProfile: store.engines.get('claude'),
        applicability: { applicable: true, reason: null }, rules: [],
        rendered: Object.fromEntries(store.LAUNCH_STEP_IDS.map((id) => [id, id])),
        preflight: { verdict: 'ok', reason: 'nothing was left behind', requiresRecovery: false, requiresReconciliation: false, worktreeDirty: false, evaluationFailed: false, evaluationMissing: false }
      });
      session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'takeover-dialog', launchSequence: launch });
    });
    after(() => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const FULL = [' Trust this folder?', ' /tmp/lane', ' Files here can run code without asking. Learn more', ' ❯ No, exit', '   Yes, I trust this folder'];

    /** Judge the lane `forMs` after its launch began, with this frame on its pane. */
    async function judge(lines, forMs) {
      const createdAt = Date.parse(`${store.launchSequences.getBySession(session.id).createdAt.replace(' ', 'T')}Z`);
      const clock = { t: createdAt + forMs - 20000 };
      const observer = createObserver({
        listSessions: () => [session], now: () => clock.t, checkRuleReceipts: async () => {},
        capture: async () => ({ lines, cursor: null })
      });
      for (let k = 0; k < 3; k++) { await observer.tick(); if (k < 2) clock.t += 10000; }
      const evidence = modelSwitch.gatherTakeoverEvidence(project, session, { observer, nowMs: clock.t });
      return { evidence, verdict: modelSwitch.assessTakeoverEligibility(evidence) };
    }

    it('Claude\'s folder-trust dialog is takeover-eligible at 300s while starting', async () => {
      const { evidence, verdict } = await judge(FULL, S);
      assert.equal(evidence.readinessState, 'starting');
      assert.equal(evidence.observation.activity, 'not-at-rest');
      assert.equal(evidence.observation.reason, 'startup-dialog');
      assert.equal(evidence.observation.startupDialogCode, 'trust_required');
      assert.equal(verdict.eligible, true, verdict.reasons.join('; '));
      assert.equal(verdict.path, 'startup-not-ready');
    });

    it('the same dialog one second earlier is refused', async () => {
      const { verdict } = await judge(FULL, S - 1000);
      assert.equal(verdict.eligible, false);
    });

    it('a partial frame is refused however long the launch has been starting', async () => {
      const { evidence, verdict } = await judge(FULL.slice(0, 4), 60 * MIN);
      assert.equal(evidence.observation.activity, 'not-at-rest');
      assert.equal(evidence.observation.startupDialogCode, null);
      assert.equal(verdict.eligible, false);
      assert.match(verdict.reasons.join(' '), /working \(not-at-rest/);
    });

    /** Run `fn` with the launch's row changed, then put the row back. */
    async function withRow(changes, fn) {
      const db = store.getDb();
      const { id } = store.launchSequences.getBySession(session.id);
      const cols = Object.keys(changes);
      const before = db.prepare(`SELECT ${cols.join(', ')} FROM launch_sequences WHERE id = ?`).get(id);
      const write = (row) => db.prepare(`UPDATE launch_sequences SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => row[c]), id);
      write(changes);
      try { return await fn(); } finally { write(before); }
    }
    /** A SQLite timestamp `ms` after the launch began. */
    const afterLaunch = (ms) => {
      const createdAt = Date.parse(`${store.launchSequences.getBySession(session.id).createdAt.replace(' ', 'T')}Z`);
      return new Date(createdAt + ms).toISOString().replace('T', ' ').slice(0, 19);
    };

    it('the dialog stays eligible when the unready window passes: the clock runs from the launch and does not restart (#3864)', async () => {
      for (const [minutes, state, blocker] of [[9, 'starting', null], [10, 'needs-attention', 'unready'], [12, 'needs-attention', 'unready'], [14.9, 'needs-attention', 'unready'], [20, 'needs-attention', 'unready']]) {
        await withRow({ unready_at: blocker ? afterLaunch(10 * MIN) : null }, async () => {
          const { evidence, verdict } = await judge(FULL, minutes * MIN);
          assert.deepEqual([evidence.readinessState, evidence.readinessBlocker, evidence.readyAt], [state, blocker, null], `${minutes} min`);
          assert.deepEqual([evidence.notReadySince, evidence.notReadyBasis], [evidence.launchStartedAt, 'launch-created'], `${minutes} min`);
          assert.equal(verdict.path, 'startup-not-ready', `${minutes} min: ${verdict.reasons.join('; ')}`);
        });
      }
    });

    it('a launch held for recovery stays vetoed at the dialog, even past its unready window', async () => {
      // The hold takes effect at the task step; before it, the launch reads as any other.
      const cursor = store.LAUNCH_STEP_IDS.indexOf('task');
      await withRow({ recovery: 'required', cursor, unready_at: afterLaunch(10 * MIN) }, async () => {
        const { evidence, verdict } = await judge(FULL, 60 * MIN);
        assert.equal(evidence.readinessBlocker, 'recovery-required');
        assert.equal(evidence.observation.startupDialogCode, 'trust_required');
        assert.equal(verdict.eligible, false);
        assert.match(verdict.reasons.join(' '), /working \(not-at-rest/);
      });
    });

    it('a lane that was READY stays vetoed with the dialog on its pane, even past its unready window', async () => {
      await withRow({ ready_at: afterLaunch(1 * MIN), unready_at: afterLaunch(10 * MIN) }, async () => {
        const { evidence, verdict } = await judge(FULL, 60 * MIN);
        assert.ok(evidence.readyAt, 'the evidence carries when it was READY');
        assert.equal(evidence.observation.startupDialogCode, 'trust_required');
        assert.equal(verdict.eligible, false);
        assert.match(verdict.reasons.join(' '), /working \(not-at-rest/);
      });
    });
  });

  it('reads SQLite datetime("now") timestamps as UTC, whatever the host timezone', () => {
    const sqlite = new Date(NOW - S).toISOString().replace('T', ' ').slice(0, 19);
    const r = modelSwitch.assessTakeoverEligibility(ev({ readinessState: 'starting', notReadySince: sqlite, receipt: { current: false, staleSince: sqlite } }));
    assert.equal(r.path, 'startup-not-ready');
    assert.match(r.reasons[0], /for 300s/);
  });
});
