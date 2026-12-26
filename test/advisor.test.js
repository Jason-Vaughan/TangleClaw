'use strict';

// #2819 — the persistent Morpheus 🕶️ Advisor role. Mirrors
// test/master.test.js's own style for the launch lifecycle (a tmux/engines
// stub injected via options, the REAL lib/sessions.js module monkey-patched
// for the isolation-refusal branches), scaled to the Advisor's much smaller
// surface: no access-level tiers, no Medusa/bridge wiring. It DOES have a
// guard hook (R1: PRR-B found the sandbox's cwd confinement alone was not
// a real filesystem boundary) -- a read-confinement allowlist, not the
// Master's write-confinement denylist.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const http = require('node:http');
const store = require('../lib/store');
const advisor = require('../lib/advisor');
const { createServer } = require('../server');
const { operatorHeaders } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

/**
 * One JSON request against a listening test server.
 * @param {import('node:http').Server} server
 * @param {string} method
 * @param {string} urlPath
 * @param {object|null} body
 * @param {Record<string, string>} [headers]
 * @returns {Promise<{status: number, data: object|null}>}
 */
function send(server, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const r = http.request({
      hostname: '127.0.0.1', port: server.address().port, path: urlPath, method,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(raw); } catch { data = null; }
        resolve({ status: res.statusCode, data });
      });
    });
    r.on('error', reject);
    r.end(payload);
  });
}

/**
 * A tmux-shaped stub, same probe/create/kill/readSessionEnv shape
 * `lib/tmux.js` exposes. Modelled on test/master.test.js's `fakeTmux`.
 * @param {object} [opts]
 * @param {boolean} [opts.alive] - Whether probeSession reports a live session
 * @param {boolean} [opts.answered] - Whether tmux answered at all
 * @param {Function} [opts.createSession] - Override creation (return false, throw)
 * @param {Function} [opts.killSession] - Override kill confirmation
 * @param {string|null} [opts.launchId] - What readSessionEnv answers for TANGLECLAW_LAUNCH_ID
 * @returns {object}
 */
function fakeTmux({ alive = false, answered = true, createSession, killSession, launchId = null } = {}) {
  const calls = [];
  const probeSession = () => ({
    live: answered ? alive : false,
    answered,
    cause: answered ? null : 'read-timed-out'
  });
  return {
    calls,
    probeSession,
    createSession: (name, opts) => {
      calls.push({ name, opts });
      return createSession ? createSession(name, opts) : true;
    },
    killSession: (name) => (killSession ? killSession(name) : true),
    readSessionEnv: (name, key) => ({
      value: answered ? launchId : null,
      answered,
      cause: answered ? null : 'read-timed-out'
    })
  };
}

/** An engines stub that reports `claude` installed and available, nothing else. */
const availableEngines = {
  detect: () => [{ id: 'claude', available: true, path: '/usr/bin/claude' }],
  detectEngine: () => ({ available: true, path: '/usr/bin/claude' })
};

/** An engines stub that reports nothing installed. */
const noEngines = {
  detect: () => [],
  detectEngine: () => ({ available: false, path: null })
};

describe('Advisor (#2819)', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-advisor-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // One store (and so one config.json) spans the whole file; without this,
  // saveAdvisorSettings calls in one describe block (e.g. a leftover
  // `model: 'opus'`) silently leak into another's ensureAdvisorSession
  // tests, which then refuse on a model-selection check nothing in THAT
  // test ever asked for.
  beforeEach(() => {
    const config = store.config.load();
    delete config.advisor;
    store.config.save(config);
    // isAdvisorRequest's module-level cache (TTL 2s) would otherwise leak a
    // cached live-launch-id answer from one test's fakeTmux into the next.
    advisor._resetAdvisorLaunchIdCacheForTesting();
  });

  describe('ensureAdvisorSandbox', () => {
    let home;
    beforeEach(() => { home = path.join(tmpDir, `sandbox-${Date.now()}-${Math.random().toString(36).slice(2)}`); });

    it('creates the home + knowledge dir and seeds curated files', () => {
      advisor.ensureAdvisorSandbox(home);
      assert.ok(fs.existsSync(path.join(home, 'README.md')));
      assert.ok(fs.existsSync(path.join(home, 'knowledge', 'architecture-overview.md')));
      assert.ok(fs.existsSync(path.join(home, 'knowledge', 'engineering-principles.md')));
    });

    it('is idempotent: calling it again overwrites rather than duplicating or erroring', () => {
      advisor.ensureAdvisorSandbox(home);
      fs.writeFileSync(path.join(home, 'README.md'), 'hand-edited');
      advisor.ensureAdvisorSandbox(home);
      assert.notEqual(fs.readFileSync(path.join(home, 'README.md'), 'utf8'), 'hand-edited');
    });

    it('also writes the structural guardrails: an empty Advisor-only MCP config and the read-confinement hook (#2819 PRR-B R1)', () => {
      advisor.ensureAdvisorSandbox(home);
      const mcpConfig = JSON.parse(fs.readFileSync(advisor.advisorMcpConfigPath(home), 'utf8'));
      assert.deepEqual(mcpConfig, { mcpServers: {} });
      assert.ok(fs.existsSync(advisor.advisorGuardScriptPath(home)));
      const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
      assert.equal(settings.hooks.PreToolUse[0].matcher, '', 'the catch-all matcher, not a Read/Glob/Grep-only one');
      assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /guard-reads\.js/);
    });
  });

  describe('buildAdvisorGuardScript (#2819 PRR-B R1 finding 1): the read-confinement PreToolUse hook', () => {
    let home;
    let scriptPath;

    beforeEach(() => {
      home = path.join(tmpDir, `guard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      fs.mkdirSync(path.join(home, 'knowledge'), { recursive: true });
      fs.writeFileSync(path.join(home, 'knowledge', 'a.md'), 'hi');
      scriptPath = path.join(home, 'guard.js');
      fs.writeFileSync(scriptPath, advisor.buildAdvisorGuardScript(home));
    });

    /**
     * Run the generated guard script against one tool-call shape, the same
     * way Claude Code's own PreToolUse harness would: JSON on stdin,
     * `hookSpecificOutput` parsed from stdout.
     * @param {object} input - `{tool_name, tool_input}`
     * @returns {{permissionDecision: string, permissionDecisionReason: string}}
     */
    function runGuard(input) {
      const { execFileSync } = require('node:child_process');
      const out = execFileSync(process.execPath, [scriptPath], { input: JSON.stringify(input) });
      return JSON.parse(out.toString()).hookSpecificOutput;
    }

    it('is valid, syntactically-standalone JavaScript', () => {
      assert.doesNotThrow(() => require('node:child_process').execFileSync(process.execPath, ['-c', scriptPath]));
    });

    it('allows Read inside the sandbox', () => {
      const r = runGuard({ tool_name: 'Read', tool_input: { file_path: path.join(home, 'knowledge', 'a.md') } });
      assert.equal(r.permissionDecision, 'allow');
    });

    it('denies Read outside the sandbox', () => {
      const r = runGuard({ tool_name: 'Read', tool_input: { file_path: '/etc/passwd' } });
      assert.equal(r.permissionDecision, 'deny');
    });

    it('denies Read via a relative traversal that climbs out of the sandbox', () => {
      const r = runGuard({ tool_name: 'Read', tool_input: { file_path: path.join(home, '..', '..', 'etc', 'passwd') } });
      assert.equal(r.permissionDecision, 'deny');
    });

    it('denies a Read with no file_path at all, rather than defaulting to allow', () => {
      const r = runGuard({ tool_name: 'Read', tool_input: {} });
      assert.equal(r.permissionDecision, 'deny');
    });

    it('allows Glob/Grep with no explicit path (defaults to the sandbox cwd)', () => {
      assert.equal(runGuard({ tool_name: 'Glob', tool_input: { pattern: '*.md' } }).permissionDecision, 'allow');
      assert.equal(runGuard({ tool_name: 'Grep', tool_input: { pattern: 'hi' } }).permissionDecision, 'allow');
    });

    it('denies Glob/Grep given an explicit path outside the sandbox', () => {
      assert.equal(runGuard({ tool_name: 'Glob', tool_input: { pattern: '*', path: '/etc' } }).permissionDecision, 'deny');
      assert.equal(runGuard({ tool_name: 'Grep', tool_input: { pattern: 'x', path: '/etc' } }).permissionDecision, 'deny');
    });

    it('denies a Glob/Grep pattern that embeds its own parent-directory traversal, independent of "path"', () => {
      const r = runGuard({ tool_name: 'Glob', tool_input: { pattern: '../../etc/*' } });
      assert.equal(r.permissionDecision, 'deny');
      assert.match(r.permissionDecisionReason, /parent directory/);
    });

    it('denies an ABSOLUTE Glob pattern even when "path" is in-sandbox -- an in-sandbox path does not make an out-of-sandbox pattern safe (PRR-B I-Gate R2)', () => {
      const withPath = runGuard({ tool_name: 'Glob', tool_input: { pattern: '/etc/*', path: home } });
      assert.equal(withPath.permissionDecision, 'deny');
      assert.match(withPath.permissionDecisionReason, /absolute/);
      const withoutPath = runGuard({ tool_name: 'Glob', tool_input: { pattern: '/etc/*' } });
      assert.equal(withoutPath.permissionDecision, 'deny');
    });

    it('does NOT deny a Grep pattern merely for starting with "/" -- Grep\'s pattern is a content regex, not a path', () => {
      const r = runGuard({ tool_name: 'Grep', tool_input: { pattern: '/usr/bin' } });
      assert.equal(r.permissionDecision, 'allow', 'a regex searching for the literal text "/usr/bin" is not a path escape');
    });

    it('denies every other tool by allowlist, not denylist -- including ones disallowedTools cannot name', () => {
      for (const name of ['Bash', 'Edit', 'Write', 'Task', 'WebFetch', 'mcp__claude-in-chrome__navigate', 'SomeFutureTool']) {
        const r = runGuard({ tool_name: name, tool_input: {} });
        assert.equal(r.permissionDecision, 'deny', `tool "${name}"`);
      }
    });

    it('fails closed on unparseable stdin', () => {
      const { execFileSync } = require('node:child_process');
      const out = execFileSync(process.execPath, [scriptPath], { input: 'not json' });
      assert.equal(JSON.parse(out.toString()).hookSpecificOutput.permissionDecision, 'deny');
    });
  });

  describe('advisorSettings / saveAdvisorSettings', () => {
    it('defaults to no engine, no model, no effort, autoStart false, from an empty or missing config', () => {
      assert.deepEqual(advisor.advisorSettings({}), { engine: null, model: null, effort: null, autoStart: false });
      assert.deepEqual(advisor.advisorSettings({ advisor: {} }), { engine: null, model: null, effort: null, autoStart: false });
    });

    it('a config with no "advisor" key does not share lib/store.js\'s DEFAULT_CONFIG object (no such key exists there)', () => {
      const config = store.config.load();
      assert.equal(Object.prototype.hasOwnProperty.call(config, 'advisor'), false);
    });

    it('saveAdvisorSettings merges a partial patch over what is stored, and persists it (#3441: now async, {ok, settings, warning})', async () => {
      // Fake deps: this test is about the merge/persist shape, not the
      // live engine-models roster (already exercised separately by the
      // "refuses an unselectable model" test below).
      const fakeDeps = {
        enginesLib: {
          detect: () => [{ id: 'claude', available: true, path: '/usr/bin/claude' }],
          resolveProfile: () => ({ id: 'claude' })
        },
        engineModelsLib: { checkSelectionAsync: async () => ({ ok: true }), checkEffortSelection: () => ({ ok: true }) }
      };
      const first = await advisor.saveAdvisorSettings({ engine: 'claude', model: 'opus' }, fakeDeps);
      assert.equal(first.ok, true);
      assert.deepEqual(first.settings, { engine: 'claude', model: 'opus', effort: null, autoStart: false });
      const second = await advisor.saveAdvisorSettings({ autoStart: true }, fakeDeps);
      assert.equal(second.ok, true);
      assert.deepEqual(second.settings, { engine: 'claude', model: 'opus', effort: null, autoStart: true });
      assert.deepEqual(advisor.advisorSettings(store.config.load()), second.settings);
    });

    it('says whether the model is a new choice (#4265)', async () => {
      const asked = [];
      const fakeDeps = {
        enginesLib: { detect: () => [{ id: 'claude', available: true, path: '/usr/bin/claude' }], resolveProfile: (id) => ({ id }) },
        engineModelsLib: { checkSelectionAsync: async (_p, id, deps) => { asked.push([id, deps.newChoice]); return { ok: true }; }, checkEffortSelection: () => ({ ok: true }) }
      };
      await advisor.saveAdvisorSettings({ engine: 'claude', model: 'new-one' }, fakeDeps);
      await advisor.saveAdvisorSettings({ model: 'new-one', effort: 'high' }, fakeDeps);
      assert.deepEqual(asked, [['new-one', true], ['new-one', false]]);
    });

    it('saves a model/effort pin while the Advisor\'s own engine is left at the default (#3441 PRR-B R-Gate FINAL B1)', async () => {
      // Regression for: a model/effort selected from the catalog the
      // settings card shows for an unpinned Advisor (resolved via
      // `_resolveAdvisorEngineId`'s installed-engine fallback, 'claude'
      // here) must validate against that SAME engine, not a null profile.
      const fakeDeps = {
        enginesLib: {
          detect: () => [{ id: 'claude', available: true, path: '/usr/bin/claude' }],
          resolveProfile: (id) => (id === 'claude' ? { id: 'claude' } : null)
        },
        engineModelsLib: { checkSelectionAsync: async () => ({ ok: true }), checkEffortSelection: () => ({ ok: true }) }
      };
      const result = await advisor.saveAdvisorSettings({ model: 'claude-opus-5-5', effort: 'high' }, fakeDeps);
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(result.settings, { engine: null, model: 'claude-opus-5-5', effort: 'high', autoStart: false });
    });

    it('saves a model/effort pin when the STORED engine is truthy but unsupported, falling back the same way a null engine does (#3441 PRR-A R-Gate re-review W1)', async () => {
      // 'codex' is truthy and genuinely installed, but not in the
      // Advisor's READ_ONLY_TOOL_FLAGS allowlist -- a configured-but-
      // unusable engine, same as the launch path already treats it, must
      // resolve to the SAME installed fallback ('claude') that GET
      // /api/advisor/settings's `resolvedEngine` and the settings card's
      // catalog fetch already use, not be validated against directly.
      const config = store.config.load();
      config.advisor = { engine: 'codex', model: null, effort: null, autoStart: false };
      store.config.save(config);
      const fakeDeps = {
        enginesLib: {
          detect: () => [{ id: 'claude', available: true, path: '/usr/bin/claude' }, { id: 'codex', available: true, path: '/usr/bin/codex' }],
          resolveProfile: (id) => (id === 'claude' ? { id: 'claude' } : { id })
        },
        engineModelsLib: {
          checkSelectionAsync: async (profile, modelId) => (profile && profile.id === 'claude' && modelId === 'claude-opus-5-5' ? { ok: true } : { ok: false, code: 'MODEL_NOT_OFFERED', reason: 'not offered for this profile' }),
          checkEffortSelection: () => ({ ok: true })
        }
      };
      const result = await advisor.saveAdvisorSettings({ model: 'claude-opus-5-5', effort: 'high' }, fakeDeps);
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(result.settings, { engine: 'codex', model: 'claude-opus-5-5', effort: 'high', autoStart: false });
    });
  });

  describe('_resolveAdvisorEngineId', () => {
    it('uses the configured engine when it has a verified read-only flag and is installed', () => {
      assert.equal(advisor._resolveAdvisorEngineId({ engine: 'claude' }, availableEngines), 'claude');
    });

    it('falls back to the first verified-and-installed engine when the configured one is not installed', () => {
      assert.equal(advisor._resolveAdvisorEngineId({ engine: 'codex' }, availableEngines), 'claude');
    });

    it('returns null when nothing installed has a verified read-only flag', () => {
      assert.equal(advisor._resolveAdvisorEngineId({ engine: 'claude' }, noEngines), null);
    });
  });

  describe('_toolStrippedLaunchCommand', () => {
    it('appends the verified --disallowedTools flag for claude', () => {
      const cmd = advisor._toolStrippedLaunchCommand('claude --model x', 'claude');
      assert.match(cmd, /^claude --model x --disallowedTools /);
      assert.match(cmd, /Bash/);
      assert.match(cmd, /Write/);
    });

    it('refuses (null) for an engine with no verified flag', () => {
      assert.equal(advisor._toolStrippedLaunchCommand('codex', 'codex'), null);
    });

    it('with no home given, appends no MCP isolation flags (the units that exercise tool-stripping alone)', () => {
      const cmd = advisor._toolStrippedLaunchCommand('claude --model x', 'claude');
      assert.doesNotMatch(cmd, /--mcp-config/);
      assert.doesNotMatch(cmd, /--strict-mcp-config/);
    });

    it('with a home given, also isolates MCP servers (#2819 PRR-B R1 finding 1): --mcp-config pointing at an empty, Advisor-only config, plus --strict-mcp-config', () => {
      const cmd = advisor._toolStrippedLaunchCommand('claude --model x', 'claude', '/tmp/some-advisor-home');
      assert.match(cmd, /--mcp-config '\/tmp\/some-advisor-home\/\.claude\/mcp-config\.json'|--mcp-config \/tmp\/some-advisor-home\/\.claude\/mcp-config\.json/);
      assert.match(cmd, /--strict-mcp-config/);
    });
  });

  describe('ensureAdvisorSession', () => {
    let home;
    beforeEach(() => { home = path.join(tmpDir, `home-${Date.now()}-${Math.random().toString(36).slice(2)}`); });

    it('creates the sandbox and launches when the session is absent', async () => {
      const t = fakeTmux({ alive: false });
      const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, true);
      assert.equal(r.tmuxSession, advisor.ADVISOR_TMUX_SESSION);
      assert.equal(r.error, undefined);
      assert.ok(fs.existsSync(path.join(home, 'knowledge')));
      assert.equal(t.calls.length, 1);
      assert.equal(t.calls[0].name, advisor.ADVISOR_TMUX_SESSION);
      assert.equal(t.calls[0].opts.cwd, home);
      assert.match(t.calls[0].opts.command, /--disallowedTools/);
    });

    it('the launch carries TANGLECLAW_ROLE=advisor and a fresh TANGLECLAW_LAUNCH_ID, never a project id', async () => {
      const t = fakeTmux({ alive: false });
      const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, true);
      const env = t.calls[0].opts.env;
      assert.equal(env.TANGLECLAW_ROLE, 'advisor');
      assert.equal(typeof env.TANGLECLAW_LAUNCH_ID, 'string');
      assert.ok(env.TANGLECLAW_LAUNCH_ID.length > 0);
      assert.equal(env.TANGLECLAW_PROJECT_ID, undefined);
      assert.equal(env.TANGLECLAW_HOME, require('../lib/tangleclaw-home').baseDir(), 'the pane uses this install\'s base directory (#4010)');
    });

    it('is a no-op (not created) when the session is already live', async () => {
      const t = fakeTmux({ alive: true });
      const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, false);
      assert.equal(t.calls.length, 0, 'never attempts a second tmux session over a live one');
    });

    it('refuses to start a second session when tmux liveness could not be established', async () => {
      const t = fakeTmux({ answered: false });
      const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, false);
      assert.deepEqual(r.incomplete, ['exists']);
      assert.match(r.error, /tmux did not answer/);
      assert.equal(t.calls.length, 0);
    });

    it('refuses when no engine with a verified read-only flag is installed', async () => {
      const t = fakeTmux({ alive: false });
      const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: noEngines });
      assert.equal(r.created, false);
      assert.match(r.error, /No engine with a verified read-only launch flag/);
      assert.equal(t.calls.length, 0);
    });

    it('refuses an unselectable model at save time (#3441: saveAdvisorSettings validates its own writes, so a bad model never reaches storage)', async () => {
      const result = await advisor.saveAdvisorSettings(
        { engine: 'claude', model: 'not-a-real-model-id' },
        { enginesLib: availableEngines }
      );
      assert.equal(result.ok, false);
      assert.match(result.error, /model:/);
    });

    it('a failed tmux session creation is reported, never silently swallowed', async () => {
      const t = fakeTmux({ alive: false, createSession: () => false });
      const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: availableEngines });
      assert.equal(r.created, false);
      assert.match(r.error, /Failed to create tmux session/);
    });
  });

  describe('killAdvisorSession', () => {
    it('is success (not killed, not running) when the session is already absent', () => {
      const r = advisor.killAdvisorSession({ tmuxLib: fakeTmux({ alive: false }) });
      assert.deepEqual(r, { tmuxSession: advisor.ADVISOR_TMUX_SESSION, incomplete: [], cause: null, killed: false, wasRunning: false });
    });

    it('kills a live session and confirms it', () => {
      const r = advisor.killAdvisorSession({ tmuxLib: fakeTmux({ alive: true, killSession: () => true }) });
      assert.equal(r.killed, true);
      assert.equal(r.wasRunning, true);
    });

    it('reports an unconfirmed kill distinctly from a confirmed one', () => {
      const r = advisor.killAdvisorSession({ tmuxLib: fakeTmux({ alive: true, killSession: () => false }) });
      assert.equal(r.killed, false);
      assert.equal(r.wasRunning, true, 'it WAS seen running a moment ago');
      assert.equal(r.cause, 'kill-unconfirmed');
    });

    it('refuses to report anything when tmux liveness could not be established', () => {
      const r = advisor.killAdvisorSession({ tmuxLib: fakeTmux({ answered: false }) });
      assert.equal(r.killed, false);
      assert.equal(r.wasRunning, false);
      assert.deepEqual(r.incomplete, ['exists']);
    });
  });

  describe('getAdvisorStatus', () => {
    it('reports exists:false for an absent session, with current settings', () => {
      advisor.saveAdvisorSettings({ engine: 'claude', model: null, autoStart: false });
      const r = advisor.getAdvisorStatus({ tmuxLib: fakeTmux({ alive: false }) });
      assert.equal(r.exists, false);
      assert.equal(r.tmuxSession, advisor.ADVISOR_TMUX_SESSION);
      assert.equal(r.settings.engine, 'claude');
    });

    it('reports exists:null (not false) when tmux did not answer — unknown is not "down"', () => {
      const r = advisor.getAdvisorStatus({ tmuxLib: fakeTmux({ answered: false }) });
      assert.equal(r.exists, null);
      assert.deepEqual(r.incomplete, ['exists']);
    });

    it('reports exists:true for a live session', () => {
      const r = advisor.getAdvisorStatus({ tmuxLib: fakeTmux({ alive: true }) });
      assert.equal(r.exists, true);
    });

    it('#3541 — carries resolvedEngine, from the exact same _resolveAdvisorEngineId GET /api/advisor/settings already exposes it through', () => {
      advisor.saveAdvisorSettings({ engine: 'claude', model: null, autoStart: false });
      const r = advisor.getAdvisorStatus({ tmuxLib: fakeTmux({ alive: false }), enginesLib: availableEngines });
      assert.equal(r.settings.engine, 'claude', 'the raw stored pin is unchanged');
      assert.equal(r.settings.resolvedEngine, 'claude');
    });

    it('#3541 — a pinned engine that is not installed resolves to the real fallback, never echoes the unusable pin as if it would run', () => {
      // THE MUTATION THIS CATCHES: `resolvedEngine: settings.engine` instead of
      // `_resolveAdvisorEngineId(settings, ...)` — the exact "unpinned/not
      // installed" case the real resolver already judges for the launch path
      // and for `GET /api/advisor/settings`; echoing the raw pin here would
      // show the seat badge an engine the Advisor cannot actually start with.
      advisor.saveAdvisorSettings({ engine: 'codex', model: null, autoStart: false });
      const r = advisor.getAdvisorStatus({ tmuxLib: fakeTmux({ alive: false }), enginesLib: availableEngines });
      assert.equal(r.settings.engine, 'codex');
      assert.equal(r.settings.resolvedEngine, 'claude',
        'must fall back to the one installed/read-only-capable engine, same as _resolveAdvisorEngineId\'s own other callers');
    });

    it('#3541 — resolvedEngine is null, never a guess, when nothing installed can satisfy it', () => {
      advisor.saveAdvisorSettings({ engine: 'claude', model: null, autoStart: false });
      const r = advisor.getAdvisorStatus({ tmuxLib: fakeTmux({ alive: false }), enginesLib: noEngines });
      assert.equal(r.settings.resolvedEngine, null);
    });
  });

  describe('bootAdvisor (#2819, Architect Ruling A2819 R1)', () => {
    it('server startup runs the Advisor boot sequence', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
      assert.match(src, /advisor\.bootAdvisor\(\)/, 'server startup must run the Advisor boot sequence');
    });

    it('honors advisor.autoStart, and a launch that throws is never fatal', () => {
      let launched = 0;
      const counting = () => { launched += 1; return { created: true }; };
      advisor.bootAdvisor({ config: { advisor: { autoStart: false } }, ensureAdvisorSession: counting });
      assert.equal(launched, 0, 'auto-start off launches nothing');
      const r = advisor.bootAdvisor({ config: { advisor: { autoStart: true } }, ensureAdvisorSession: counting });
      assert.equal(launched, 1, 'auto-start on launches the Advisor');
      assert.deepEqual(r, { attempted: true, created: true, error: null });

      // "Never fatal" needs a real catch: ensureAdvisorSession types tmux/
      // engine failures into result.error but can still throw on fs faults.
      const boot = advisor.bootAdvisor({
        config: { advisor: { autoStart: true } },
        ensureAdvisorSession: () => { throw new Error('home unwritable'); }
      });
      assert.match(boot.error, /home unwritable/, 'a throw is caught and reported');
      assert.equal(boot.attempted, true);
      assert.equal(boot.created, false);
    });

    it('reports attempted:false, created:false when auto-start is off', () => {
      const r = advisor.bootAdvisor({ config: { advisor: { autoStart: false } } });
      assert.deepEqual(r, { attempted: false, created: false, error: null });
    });

    it('reports a typed launch error from ensureAdvisorSession without throwing', () => {
      const r = advisor.bootAdvisor({
        config: { advisor: { autoStart: true } },
        ensureAdvisorSession: () => ({ created: false, error: 'no engine installed' })
      });
      assert.equal(r.attempted, true);
      assert.equal(r.created, false);
      assert.equal(r.error, 'no engine installed');
    });
  });

  describe('liveAdvisorLaunchId', () => {
    it('answers the launch id tmux reports for a live Advisor', () => {
      const r = advisor.liveAdvisorLaunchId({ tmuxLib: fakeTmux({ alive: true, launchId: 'launch-advisor-1' }) });
      assert.deepEqual(r, { launchId: 'launch-advisor-1', answered: true, cause: null });
    });

    it('answered:false when tmux does not reply, distinct from "no advisor running"', () => {
      const r = advisor.liveAdvisorLaunchId({ tmuxLib: fakeTmux({ answered: false }) });
      assert.equal(r.answered, false);
      assert.equal(r.launchId, null);
    });
  });

  describe('isAdvisorRequest (#2819; role header is no longer load-bearing, per PM dispatch closing PRR-B R1 finding 2)', () => {
    it('false with no headers at all', () => {
      assert.equal(advisor.isAdvisorRequest({ headers: {} }), false);
    });

    it('false with no launch-id header, even with the role header present', () => {
      assert.equal(advisor.isAdvisorRequest({ headers: { 'x-tangleclaw-role': 'advisor' } }), false);
    });

    it('false with the WRONG launch id (a forged claim)', () => {
      const req = { headers: { 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'not-the-real-one' } };
      assert.equal(advisor.isAdvisorRequest(req, { tmuxLib: fakeTmux({ alive: true, launchId: 'the-real-one' }) }), false);
    });

    it('false when tmux cannot confirm the live launch id at all', () => {
      const req = { headers: { 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'x' } };
      assert.equal(advisor.isAdvisorRequest(req, { tmuxLib: fakeTmux({ answered: false }) }), false);
    });

    it('true with the role header AND the matching live launch id', () => {
      const req = { headers: { 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'the-real-one' } };
      assert.equal(advisor.isAdvisorRequest(req, { tmuxLib: fakeTmux({ alive: true, launchId: 'the-real-one' }) }), true);
    });

    it('true for the matching live launch id even with NO role header at all -- the omitted-header case PRR-B R1 finding 2 named', () => {
      const req = { headers: { 'x-tangleclaw-launch-id': 'the-real-one' } };
      assert.equal(advisor.isAdvisorRequest(req, { tmuxLib: fakeTmux({ alive: true, launchId: 'the-real-one' }) }), true);
    });

    it('true for the matching live launch id even with a DIFFERENT role claimed -- the launch id alone is the signal', () => {
      const req = { headers: { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'the-real-one' } };
      assert.equal(advisor.isAdvisorRequest(req, { tmuxLib: fakeTmux({ alive: true, launchId: 'the-real-one' }) }), true);
    });

    describe('the live-launch-id cache (bounds a tmux probe on every /api/* request)', () => {
      it('is bypassed entirely when a caller passes its own tmuxLib -- every test above stays deterministic', () => {
        const calls = [];
        const countingTmux = fakeTmux({ alive: true, launchId: 'x' });
        const wrapped = { readSessionEnv: (...args) => { calls.push(args); return countingTmux.readSessionEnv(...args); } };
        const req = { headers: { 'x-tangleclaw-launch-id': 'x' } };
        advisor.isAdvisorRequest(req, { tmuxLib: wrapped });
        advisor.isAdvisorRequest(req, { tmuxLib: wrapped });
        assert.equal(calls.length, 2, 'an explicit tmuxLib must never be served from the cache');
      });

      it('serves a second call within the TTL from the cache, not a second tmux probe (no options -- the real production call shape)', () => {
        let calls = 0;
        const originalTmux = require('../lib/tmux');
        const originalRead = originalTmux.readSessionEnv;
        originalTmux.readSessionEnv = (...args) => { calls += 1; return { value: 'the-real-one', answered: true, cause: null }; };
        try {
          const req = { headers: { 'x-tangleclaw-launch-id': 'the-real-one' } };
          assert.equal(advisor.isAdvisorRequest(req), true);
          assert.equal(advisor.isAdvisorRequest(req), true);
          assert.equal(calls, 1, 'the second call within the TTL must be served from the cache');
        } finally {
          originalTmux.readSessionEnv = originalRead;
        }
      });
    });
  });

  describe('isolation refusals (real lib/sessions.js, monkey-patched for the one branch under test)', () => {
    let home;
    let sessionsLib;
    beforeEach(() => {
      home = path.join(tmpDir, `iso-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      sessionsLib = require('../lib/sessions');
    });

    it('refuses before launching anything when the engine executable is not admitted', async () => {
      const original = sessionsLib._admitEngineExecutable;
      sessionsLib._admitEngineExecutable = () => ({ allowed: false, reasonCode: 'TEST_REFUSAL', reason: 'test', recovery: null });
      try {
        const t = fakeTmux({ alive: false });
        const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: availableEngines });
        assert.equal(r.created, false);
        assert.equal(r.code, 'LAUNCH_ISOLATION_UNVERIFIED');
        assert.equal(t.calls.length, 0);
      } finally {
        sessionsLib._admitEngineExecutable = original;
      }
    });

    it('refuses when no launch command can be built for the engine', async () => {
      const original = sessionsLib._buildLaunchCommand;
      sessionsLib._buildLaunchCommand = () => undefined;
      try {
        const t = fakeTmux({ alive: false });
        const r = await advisor.ensureAdvisorSession({ home, tmuxLib: t, enginesLib: availableEngines });
        assert.equal(r.created, false);
        assert.match(r.error, /has no launch command/);
      } finally {
        sessionsLib._buildLaunchCommand = original;
      }
    });
  });

  describe('role-boundary enforcement: _requireSessionLifecycleCaller (#2819, Charter A496 section 3)', () => {
    const callers = require('../lib/routes/_callers');

    /** A minimal res that captures what errorResponse/jsonResponse write. */
    function fakeRes() {
      const res = { statusCode: null, headers: null, body: null };
      res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
      res.end = (body) => { res.body = body ? JSON.parse(body) : null; };
      return res;
    }

    it('refuses the Advisor outright, before anything else is resolved', () => {
      const original = advisor.isAdvisorRequest;
      advisor.isAdvisorRequest = () => true;
      try {
        const res = fakeRes();
        const result = callers._requireSessionLifecycleCaller({ headers: {} }, res, { action: 'launch' });
        assert.equal(result, null, 'refused: no caller is returned');
        assert.equal(res.statusCode, 403);
        assert.equal(res.body.code, 'ADVISOR_SCOPE_VIOLATION');
      } finally {
        advisor.isAdvisorRequest = original;
      }
    });

    it('does not refuse a caller isAdvisorRequest says is not the Advisor (falls through to the real access resolution)', () => {
      const original = advisor.isAdvisorRequest;
      advisor.isAdvisorRequest = () => false;
      try {
        const res = fakeRes();
        // No operator/master/project binding on this bare request either, so
        // it still ends refused -- but through the UNBOUND/launch-binding
        // path, never ADVISOR_SCOPE_VIOLATION, which is the one thing this
        // test is actually checking.
        callers._requireSessionLifecycleCaller({ headers: {} }, res, { action: 'launch' });
        assert.notEqual(res.body && res.body.code, 'ADVISOR_SCOPE_VIOLATION');
      } finally {
        advisor.isAdvisorRequest = original;
      }
    });
  });

  describe('READ_ONLY_TOOL_FLAGS (#3476)', () => {
    it('no longer names the retired MultiEdit tool, and still denies Edit and every write tool', () => {
      const denied = advisor.READ_ONLY_TOOL_FLAGS.claude[1].split(',');
      assert.equal(denied.includes('MultiEdit'), false);
      for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']) {
        assert.ok(denied.includes(tool), tool);
      }
    });
  });

  describe('peekAdvisor / sendToAdvisor (#3470)', () => {
    /**
     * A fake tmux that also records captures and sends.
     * @param {object} o
     * @returns {object}
     */
    function chatTmux(o = {}) {
      const t = fakeTmux(o);
      t.captures = [];
      t.sends = [];
      t.capturePane = (name, opts) => { t.captures.push({ name, opts }); return { lines: ['> hi', '⏺ hello'], alternateScreen: false }; };
      // The real one has no default, and answers nothing without a limit.
      t.probeSessionAsync = async (name, timeout) => (timeout > 0 ? t.probeSession(name) : { live: false, answered: false, cause: 'read-timed-out' });
      t.sendKeysAsync = async (name, text, opts) => {
        if (o.sendThrows) throw new Error('paste failed');
        t.sends.push({ name, text, opts });
      };
      return t;
    }

    it('peek reads the Advisor\'s own pane, 2000 lines by default and never more than 5000', () => {
      const t = chatTmux({ alive: true });
      const r = advisor.peekAdvisor({ tmuxLib: t });
      assert.equal(r.ok, true);
      assert.deepEqual(r.lines, ['> hi', '⏺ hello']);
      assert.equal(r.tmuxSession, advisor.ADVISOR_TMUX_SESSION);
      assert.deepEqual(t.captures[0], { name: advisor.ADVISOR_TMUX_SESSION, opts: { lines: 2000 } });
      advisor.peekAdvisor({ tmuxLib: t, lines: 99999 });
      assert.equal(t.captures[1].opts.lines, 5000);
      advisor.peekAdvisor({ tmuxLib: t, lines: 30 });
      assert.equal(t.captures[2].opts.lines, 30);
    });

    it('peek reports a stopped Advisor and an unreadable tmux as different codes, and reads nothing', () => {
      const down = chatTmux({ alive: false });
      assert.equal(advisor.peekAdvisor({ tmuxLib: down }).code, 'ADVISOR_NOT_RUNNING');
      const unknown = chatTmux({ answered: false });
      assert.equal(advisor.peekAdvisor({ tmuxLib: unknown }).code, 'ADVISOR_LIVENESS_UNKNOWN');
      assert.equal(down.captures.length + unknown.captures.length, 0);
    });

    it('send types the message into the Advisor pane with Enter, and nowhere else', async () => {
      const t = chatTmux({ alive: true });
      const r = await advisor.sendToAdvisor('what is pending?', { tmuxLib: t });
      assert.deepEqual(r, { ok: true, tmuxSession: advisor.ADVISOR_TMUX_SESSION });
      assert.equal(t.sends.length, 1);
      assert.equal(t.sends[0].name, advisor.ADVISOR_TMUX_SESSION);
      assert.equal(t.sends[0].text, 'what is pending?');
      assert.equal(t.sends[0].opts.enter, true);
    });

    it('send refuses an empty, non-text or oversized message before touching the pane', async () => {
      const t = chatTmux({ alive: true });
      for (const bad of ['', '   ', null, 42, 'x'.repeat(advisor.ADVISOR_CHAT_MESSAGE_MAX + 1)]) {
        assert.equal((await advisor.sendToAdvisor(bad, { tmuxLib: t })).code, 'BAD_REQUEST', JSON.stringify(bad).slice(0, 20));
      }
      assert.equal(t.sends.length, 0);
    });

    it('send reports a stopped Advisor, unreadable tmux, and a failed paste by their own codes', async () => {
      assert.equal((await advisor.sendToAdvisor('x', { tmuxLib: chatTmux({ alive: false }) })).code, 'ADVISOR_NOT_RUNNING');
      assert.equal((await advisor.sendToAdvisor('x', { tmuxLib: chatTmux({ answered: false }) })).code, 'ADVISOR_LIVENESS_UNKNOWN');
      const failed = await advisor.sendToAdvisor('x', { tmuxLib: chatTmux({ alive: true, sendThrows: true }) });
      assert.equal(failed.code, 'ADVISOR_SEND_FAILED');
      assert.match(failed.error, /paste failed/);
    });
  });

  describe('HTTP: the /api/advisor/* routes and the dispatch-floor refusal (#2819)', () => {
    // Reuses the outer describe's own store (its before()/after() already
    // span this block) -- a second store._setBasePath/init here would
    // re-point the shared store mid-file, same hazard as leaking config.advisor
    // across describes (see the top-level beforeEach above).
    let server;
    let op;

    before(async () => {
      server = createServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      op = operatorHeaders(server);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it('GET /api/advisor/status needs no auth, same as GET /api/master/status', async () => {
      const r = await send(server, 'GET', '/api/advisor/status', null);
      assert.equal(r.status, 200);
      assert.equal(r.data.tmuxSession, advisor.ADVISOR_TMUX_SESSION);
    });

    it('GET /api/advisor/settings is readable with no auth', async () => {
      const r = await send(server, 'GET', '/api/advisor/settings', null);
      assert.equal(r.status, 200);
      // #3441 PRR-B R-Gate FINAL B1: `resolvedEngine` is the same installed-
      // engine fallback `_resolveAdvisorEngineId` resolves (environment-
      // dependent, so checked as a shape rather than a hardcoded value).
      assert.equal(typeof r.data.resolvedEngine === 'string' || r.data.resolvedEngine === null, true);
      const { resolvedEngine, ...rest } = r.data;
      assert.deepEqual(rest, { engine: null, model: null, effort: null, autoStart: false });
    });

    it('POST /api/advisor/settings is operator-only', async () => {
      const refused = await send(server, 'POST', '/api/advisor/settings', { engine: 'claude' });
      assert.equal(refused.status, 403);
      const ok = await send(server, 'POST', '/api/advisor/settings', { engine: 'claude', model: null, autoStart: true }, op);
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.data, { engine: 'claude', model: null, effort: null, autoStart: true });
    });

    it('POST /api/advisor/settings rejects a malformed body before anything is saved', async () => {
      const r = await send(server, 'POST', '/api/advisor/settings', { autoStart: 'yes' }, op);
      assert.equal(r.status, 400);
      assert.equal(r.data.code, 'BAD_REQUEST');
    });

    it('POST /api/advisor/launch and /kill are operator-only', async () => {
      assert.equal((await send(server, 'POST', '/api/advisor/launch', null)).status, 403);
      assert.equal((await send(server, 'POST', '/api/advisor/kill', null)).status, 403);
    });

    it('POST /api/advisor/kill is idempotent success as the operator, with no Advisor running', async () => {
      const r = await send(server, 'POST', '/api/advisor/kill', null, op);
      assert.equal(r.status, 200);
      assert.equal(r.data.killed, false);
      assert.equal(r.data.wasRunning, false);
    });

    describe('GET /api/advisor/peek and POST /api/advisor/send (#3470)', () => {
      /**
       * Run `fn` with the module's peek/send replaced, restoring them after.
       * @param {object} stubs
       * @param {function(): Promise<void>} fn
       */
      async function withChatStubs(stubs, fn) {
        const original = { peekAdvisor: advisor.peekAdvisor, sendToAdvisor: advisor.sendToAdvisor };
        Object.assign(advisor, stubs);
        try { await fn(); } finally { Object.assign(advisor, original); }
      }

      it('both are operator-only', async () => {
        await withChatStubs({ peekAdvisor: () => assert.fail('must not read'), sendToAdvisor: () => assert.fail('must not send') }, async () => {
          assert.equal((await send(server, 'GET', '/api/advisor/peek', null)).status, 403);
          assert.equal((await send(server, 'POST', '/api/advisor/send', { text: 'x' })).status, 403);
        });
      });

      it('both refuse the Advisor\'s own request, so it never reads or types into its own chat', async () => {
        const original = advisor.isAdvisorRequest;
        advisor.isAdvisorRequest = (req) => req.headers['x-tangleclaw-role'] === 'advisor';
        try {
          await withChatStubs({ peekAdvisor: () => assert.fail('must not read'), sendToAdvisor: () => assert.fail('must not send') }, async () => {
            const h = { ...op, 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'x' };
            const peek = await send(server, 'GET', '/api/advisor/peek', null, h);
            assert.equal(peek.status, 403);
            assert.equal(peek.data.code, 'ADVISOR_SCOPE_VIOLATION');
            const sent = await send(server, 'POST', '/api/advisor/send', { text: 'x' }, h);
            assert.equal(sent.status, 403);
            assert.equal(sent.data.code, 'ADVISOR_SCOPE_VIOLATION');
          });
        } finally {
          advisor.isAdvisorRequest = original;
        }
      });

      it('peek answers the pane as the operator, passing the requested line count', async () => {
        let asked = null;
        await withChatStubs({
          peekAdvisor: (o) => { asked = o; return { ok: true, lines: ['> hi'], alternateScreen: false, engine: 'claude', tmuxSession: 'tangleclaw-advisor' }; }
        }, async () => {
          const r = await send(server, 'GET', '/api/advisor/peek?lines=300', null, op);
          assert.equal(r.status, 200);
          assert.deepEqual(r.data, { lines: ['> hi'], alternateScreen: false, engine: 'claude', tmuxSession: 'tangleclaw-advisor' });
          assert.equal(asked.lines, 300);
        });
      });

      it('send passes the message text through and answers ok', async () => {
        let got = null;
        await withChatStubs({ sendToAdvisor: (text) => { got = text; return { ok: true, tmuxSession: 'tangleclaw-advisor' }; } }, async () => {
          const r = await send(server, 'POST', '/api/advisor/send', { text: 'status?' }, op);
          assert.equal(r.status, 200);
          assert.deepEqual(r.data, { ok: true, tmuxSession: 'tangleclaw-advisor' });
          assert.equal(got, 'status?');
        });
      });

      it('map a bad message to 400, a stopped Advisor to 409, and an unknown or failed pane to 503', async () => {
        const cases = [
          ['BAD_REQUEST', 400], ['ADVISOR_NOT_RUNNING', 409], ['ADVISOR_LIVENESS_UNKNOWN', 503], ['ADVISOR_SEND_FAILED', 503]
        ];
        for (const [code, status] of cases) {
          await withChatStubs({ sendToAdvisor: () => ({ ok: false, code, error: code }) }, async () => {
            const r = await send(server, 'POST', '/api/advisor/send', { text: 'x' }, op);
            assert.equal(r.status, status, code);
            assert.equal(r.data.code, code);
          });
        }
        await withChatStubs({ peekAdvisor: () => ({ ok: false, code: 'ADVISOR_NOT_RUNNING', error: 'down' }) }, async () => {
          assert.equal((await send(server, 'GET', '/api/advisor/peek', null, op)).status, 409);
        });
      });
    });

    it('the dispatch floor refuses a verified Advisor-role request against an ordinary route outside /api/advisor/*', async () => {
      const original = advisor.isAdvisorRequest;
      advisor.isAdvisorRequest = (req) => req.headers['x-tangleclaw-role'] === 'advisor';
      try {
        const r = await send(server, 'GET', '/api/master/status', null, { 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'x' });
        assert.equal(r.status, 403);
        assert.equal(r.data.code, 'ADVISOR_SCOPE_VIOLATION');
      } finally {
        advisor.isAdvisorRequest = original;
      }
    });

    it('the dispatch floor refuses a MUTATING (POST) request from a verified Advisor before the mutating-only launch-binding floor ever runs (Architect Ruling A2819 R1)', async () => {
      // The bug this guards: sharedDocsAccess.resolveBinding has no concept
      // of an advisor caller, so a verified Advisor's own POST used to reach
      // launchBindingGuard.judge FIRST and get refused as a generic 403
      // LAUNCH_BINDING_INVALID/project-claim-missing -- never reaching this
      // route's own ADVISOR_SCOPE_VIOLATION message. Ordering, not logic, was
      // the defect: this check must run before binding.allowed, not after.
      const original = advisor.isAdvisorRequest;
      advisor.isAdvisorRequest = (req) => req.headers['x-tangleclaw-role'] === 'advisor';
      try {
        const r = await send(server, 'POST', '/api/master/kill', null, { 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'x' });
        assert.equal(r.status, 403);
        assert.equal(r.data.code, 'ADVISOR_SCOPE_VIOLATION');
        assert.notEqual(r.data.code, 'LAUNCH_BINDING_INVALID');
      } finally {
        advisor.isAdvisorRequest = original;
      }
    });

    it('the dispatch floor refuses a request isAdvisorRequest classifies by launch id ALONE, with no role header present (#2819 PM dispatch, PRR-B R1 finding 2)', async () => {
      // Stubbed to mirror the real implementation's new contract exactly:
      // launch id alone, role header irrelevant. End-to-end proof that the
      // floor enforces whatever isAdvisorRequest decides, not specifically
      // a role claim -- the real decision logic itself is unit-tested
      // directly in the "isAdvisorRequest" describe block above.
      const original = advisor.isAdvisorRequest;
      advisor.isAdvisorRequest = (req) => req.headers['x-tangleclaw-launch-id'] === 'the-real-advisor-launch-id';
      try {
        const r = await send(server, 'GET', '/api/master/status', null, { 'x-tangleclaw-launch-id': 'the-real-advisor-launch-id' });
        assert.equal(r.status, 403);
        assert.equal(r.data.code, 'ADVISOR_SCOPE_VIOLATION');
      } finally {
        advisor.isAdvisorRequest = original;
      }
    });

    it('a genuinely anonymous request (no headers at all, so no launch id to match) is NOT read as the Advisor -- it falls through to whatever the pre-existing floor already does for an unclaimed caller', async () => {
      // isAdvisorRequest is NOT stubbed: a request carrying no launch-id
      // header has nothing for the real check to match against (role alone
      // is no longer load-bearing -- see lib/advisor.js#isAdvisorRequest's
      // own docstring for the "launch id alone is the signal, even without
      // the role claim" redesign), and must not be treated as the Advisor.
      // This check must not be the thing standing between a TRULY anonymous
      // caller and /api/master/status -- that is the PRE-EXISTING launch-
      // binding/open-mode floor's job, unchanged by this car.
      const r = await send(server, 'GET', '/api/master/status', null, {});
      assert.notEqual(r.data && r.data.code, 'ADVISOR_SCOPE_VIOLATION');
    });

    it('the dispatch floor does NOT refuse the Advisor calling its own API', async () => {
      const original = advisor.isAdvisorRequest;
      advisor.isAdvisorRequest = (req) => req.headers['x-tangleclaw-role'] === 'advisor';
      try {
        const r = await send(server, 'GET', '/api/advisor/status', null, { 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'x' });
        assert.equal(r.status, 200);
      } finally {
        advisor.isAdvisorRequest = original;
      }
    });

    it('an unverified role claim (no matching live launch) is refused by the ordinary binding floor already in place, independent of this car\'s own check', async () => {
      // isAdvisorRequest is NOT stubbed here -- a bare role+launch-id header
      // with no live Advisor session behind it fails isAdvisorRequest's own
      // verification, so this exercises the PRE-EXISTING generic
      // launch-binding floor (lib/launch-binding-guard.js), not this car's
      // ADVISOR_SCOPE_VIOLATION check -- confirming the two layers compose
      // rather than one silently relying on the other.
      const r = await send(server, 'POST', '/api/master/kill', null, { 'x-tangleclaw-role': 'advisor', 'x-tangleclaw-launch-id': 'not-live' });
      assert.notEqual(r.status, 200);
      assert.notEqual(r.data && r.data.code, 'ADVISOR_SCOPE_VIOLATION');
    });
  });
});
