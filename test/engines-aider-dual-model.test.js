'use strict';

// #3435 — Aider dual-model Architect + Editor settings in `.aider.conf.yml`,
// the Ollama pane environment, and the #3434 agentic-interpreter launch
// resolution (`engines.resolveAiderLaunch` / `applyAiderLaunchOverlay`).
// The real-launch wiring through `launchSession` is pinned in
// test/sessions.test.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
const engines = require('../lib/engines');
const { firstWord } = require('../lib/shell-word');

/** A project config with the given `extensions.aider` settings. */
function withAider(aider, extra = {}) {
  return { ...extra, rules: { extensions: { aider } } };
}

/** The YAML setting lines (non-comment, non-blank) of a generated conf. */
function settingLines(conf) {
  return conf.split('\n').filter((l) => l && !l.startsWith('#'));
}

/** Resolve with the interpreter script reported present. */
function resolvePresent(cfg, profile, mode, root = '/opt/tangleclaw') {
  return engines.resolveAiderLaunch(cfg, profile, mode, { tangleclawRoot: root, exists: () => true });
}

describe('aider dual-model config and launch (#3435)', () => {
  let tempDir;
  let aider;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tangleclaw-aider-dual-'));
    store._setBasePath(tempDir);
    store.init();
    aider = store.engines.get('aider');
    assert.ok(aider && aider.launchModes && aider.launchModes.yesAlways, 'bundled aider profile must offer yesAlways');
  });

  after(() => {
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('_generateAiderConf', () => {
    it('writes no new key for a project with no aider settings (back-compat)', () => {
      assert.deepEqual(settingLines(engines._generateAiderConf({})), [
        'read:', '  - .tangleclaw/aider-conventions.md', 'gitignore: false', 'detect-urls: false'
      ]);
    });

    it('keeps the pre-#3435 keys exactly as they were', () => {
      const conf = engines._generateAiderConf(withAider({
        model: 'm', weakModel: 'w', editFormat: 'diff', apiBase: 'http://h:1/v1'
      }));
      assert.deepEqual(settingLines(conf).slice(4), [
        'model: "m"', 'weak-model: "w"', 'edit-format: "diff"', 'openai-api-base: "http://h:1/v1"'
      ]);
    });

    it('emits architect, editor-model and editor-edit-format when set', () => {
      const conf = engines._generateAiderConf(withAider({
        architect: true,
        model: 'ollama_chat/deepseek-r1:32b',
        editorModel: 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0',
        editorEditFormat: 'editor-diff'
      }));
      const lines = settingLines(conf);
      assert.ok(lines.includes('architect: true'));
      assert.ok(lines.includes('model: "ollama_chat/deepseek-r1:32b"'));
      assert.ok(lines.includes('editor-model: "ollama_chat/qwen2.5-coder:32b-instruct-q8_0"'));
      assert.ok(lines.includes('editor-edit-format: "editor-diff"'));
    });

    it('omits architect unless it is exactly true', () => {
      for (const architect of [false, 'true', 1, undefined]) {
        const conf = engines._generateAiderConf(withAider({ architect, model: 'm' }));
        assert.ok(!/^architect:/m.test(conf), `architect: ${String(architect)} must not be written`);
      }
    });

    it('omits editor keys when they are unset', () => {
      const conf = engines._generateAiderConf(withAider({ model: 'm' }));
      assert.ok(!/^editor-/m.test(conf));
    });

    it('writes yes-always only for the explicit yesAlways setting', () => {
      assert.ok(settingLines(engines._generateAiderConf(withAider({ yesAlways: true }))).includes('yes-always: true'));
      for (const yesAlways of [false, 'true', undefined]) {
        assert.ok(!/^yes-always:/m.test(engines._generateAiderConf(withAider({ yesAlways }))));
      }
    });

    it('JSON-quotes values, so YAML-significant characters cannot break the file', () => {
      const conf = engines._generateAiderConf(withAider({ editorModel: 'a": b\n#x' }));
      assert.ok(conf.includes('editor-model: "a\\": b\\n#x"'));
    });

    it('reads a top-level aider object as a fallback; extensions.aider wins key by key', () => {
      const conf = engines._generateAiderConf({
        aider: { model: 'top-model', editorModel: 'top-editor' },
        rules: { extensions: { aider: { model: 'ext-model' } } }
      });
      const lines = settingLines(conf);
      assert.ok(lines.includes('model: "ext-model"'));
      assert.ok(lines.includes('editor-model: "top-editor"'));
      assert.ok(!lines.includes('model: "top-model"'));
    });

    it('a top-level aider object alone is read', () => {
      const conf = engines._generateAiderConf({ aider: { architect: true, model: 'm' } });
      assert.ok(settingLines(conf).includes('architect: true'));
    });

    it('keeps every dual-model key across regeneration through writeEngineConfig', () => {
      const projectPath = fs.mkdtempSync(path.join(tempDir, 'regen-'));
      const cfg = withAider({
        architect: true, model: 'ollama_chat/a', editorModel: 'ollama_chat/e', editorEditFormat: 'editor-diff'
      });
      engines.writeEngineConfig('aider', projectPath, cfg, aider);
      const confPath = path.join(projectPath, '.aider.conf.yml');
      const first = fs.readFileSync(confPath, 'utf8');
      fs.writeFileSync(confPath, 'model: "hand-edited"\n');
      engines.writeEngineConfig('aider', projectPath, cfg, aider);
      const second = fs.readFileSync(confPath, 'utf8');
      assert.equal(second, first, 'the conf is rebuilt from project settings, so nothing is lost on relaunch');
      for (const key of ['architect: true', 'editor-model: "ollama_chat/e"', 'editor-edit-format: "editor-diff"']) {
        assert.ok(second.includes(key), `${key} survives regeneration`);
      }
    });
  });

  describe('resolveAiderLaunch: environment', () => {
    it('does not apply to another engine', () => {
      const r = engines.resolveAiderLaunch(withAider({ apiBase: 'http://h:11434' }), store.engines.get('claude'), 'yesAlways');
      assert.equal(r.applies, false);
      assert.deepEqual(r.env, {});
      assert.equal(r.interpreter, null);
    });

    it('exports nothing with no aider settings', () => {
      const r = engines.resolveAiderLaunch({}, aider, 'default');
      assert.equal(r.applies, true);
      assert.deepEqual(r.env, {});
    });

    it('exports OLLAMA_API_BASE and the default AIDER_NUM_CTX for an Ollama port', () => {
      const r = engines.resolveAiderLaunch(withAider({ apiBase: 'http://monad.local:11434' }), aider, 'default');
      assert.deepEqual(r.env, { OLLAMA_API_BASE: 'http://monad.local:11434', AIDER_NUM_CTX: String(engines.AIDER_DEFAULT_NUM_CTX) });
      assert.equal(engines.AIDER_DEFAULT_NUM_CTX, 65536);
    });

    it('reads an ollama/ or ollama_chat/ model as an Ollama base on any port', () => {
      for (const settings of [{ model: 'ollama/llama3' }, { editorModel: 'ollama_chat/qwen' }]) {
        const r = engines.resolveAiderLaunch(withAider({ apiBase: 'http://gpu:8080', ...settings }), aider, 'default');
        assert.equal(r.env.OLLAMA_API_BASE, 'http://gpu:8080');
      }
    });

    it('does not export for a non-Ollama OpenAI-compatible base', () => {
      const r = engines.resolveAiderLaunch(withAider({ apiBase: 'http://litellm:4000/v1', model: 'deepseek-v3' }), aider, 'default');
      assert.deepEqual(r.env, {});
    });

    it('exports ollamaApiBase, the issue-named key, on any port and with any model', () => {
      const r = engines.resolveAiderLaunch(withAider({ ollamaApiBase: 'http://gpu:8080', model: 'deepseek-v3' }), aider, 'default');
      assert.deepEqual(r.env, { OLLAMA_API_BASE: 'http://gpu:8080', AIDER_NUM_CTX: '65536' });
    });

    it('prefers ollamaApiBase over an Ollama apiBase', () => {
      const r = engines.resolveAiderLaunch(withAider({ ollamaApiBase: 'http://a:9000', apiBase: 'http://b:11434' }), aider);
      assert.equal(r.env.OLLAMA_API_BASE, 'http://a:9000');
    });

    it('an unusable ollamaApiBase exports nothing rather than falling back to apiBase', () => {
      for (const ollamaApiBase of ['not a url', 'ftp://a:11434', 'http://a\n', 42]) {
        const r = engines.resolveAiderLaunch(withAider({ ollamaApiBase, apiBase: 'http://b:11434' }), aider);
        assert.deepEqual(r.env, {}, JSON.stringify(ollamaApiBase));
      }
    });

    it('uses numCtx only when it is a positive integer', () => {
      const base = { apiBase: 'http://h:11434' };
      assert.equal(engines.resolveAiderLaunch(withAider({ ...base, numCtx: 32768 }), aider).env.AIDER_NUM_CTX, '32768');
      for (const numCtx of [0, -1, 1.5, '32768', null]) {
        assert.equal(engines.resolveAiderLaunch(withAider({ ...base, numCtx }), aider).env.AIDER_NUM_CTX, '65536',
          `numCtx ${JSON.stringify(numCtx)} falls back to the default`);
      }
    });

    it('ignores an apiBase that is not an http(s) URL or carries a control character', () => {
      for (const apiBase of ['not a url', 'file:///tmp/x:11434', 'http://h:11434\nX=1', '']) {
        assert.deepEqual(engines.resolveAiderLaunch(withAider({ apiBase }), aider).env, {}, JSON.stringify(apiBase));
      }
    });
  });

  // Provider-aware apiBase mapping. Verified against installed aider 0.86.2 /
  // litellm 1.81.10: `openai-api-base` only sets OPENAI_API_BASE
  // (aider/main.py), and litellm's `ollama` / `ollama_chat` providers resolve
  // their base from a per-call api_base or OLLAMA_API_BASE, never
  // OPENAI_API_BASE (litellm/main.py). So for Ollama models the env is the
  // live route and the #2439 `openai-api-base` line is inert; a project mixing
  // an Ollama-native base with an OpenAI-compatible `/v1` one uses
  // `ollamaApiBase` and `apiBase` separately.
  describe('apiBase provider mapping', () => {
    it('an all-Ollama apiBase is both the OLLAMA_API_BASE env and the unchanged #2439 conf line', () => {
      const cfg = withAider({ model: 'ollama_chat/a', editorModel: 'ollama_chat/e', apiBase: 'http://monad:11434' });
      assert.equal(engines.resolveAiderLaunch(cfg, aider).env.OLLAMA_API_BASE, 'http://monad:11434');
      assert.ok(settingLines(engines._generateAiderConf(cfg)).includes('openai-api-base: "http://monad:11434"'));
    });

    it('ollamaApiBase and an OpenAI-compatible apiBase stay two distinct routes', () => {
      const cfg = withAider({ model: 'ollama_chat/a', weakModel: 'openai/small', ollamaApiBase: 'http://monad:11434', apiBase: 'http://monad:11434/v1' });
      assert.equal(engines.resolveAiderLaunch(cfg, aider).env.OLLAMA_API_BASE, 'http://monad:11434');
      const lines = settingLines(engines._generateAiderConf(cfg));
      assert.ok(lines.includes('openai-api-base: "http://monad:11434/v1"'));
      assert.ok(!lines.some((l) => l.includes('ollamaApiBase') || l.startsWith('ollama')), 'ollamaApiBase is env-only, never a conf key');
    });

    it('numCtx is a runtime env value only, never an Aider config key or CLI flag', () => {
      const cfg = withAider({ model: 'ollama_chat/a', apiBase: 'http://h:11434', numCtx: 32768 });
      assert.ok(!/num.?ctx/i.test(engines._generateAiderConf(cfg)));
      const r = resolvePresent(cfg, aider, 'yesAlways');
      assert.equal(r.env.AIDER_NUM_CTX, '32768');
      assert.ok(!r.interpreter.args.some((a) => /num.?ctx/i.test(a)));
    });
  });

  describe('resolveAiderLaunch: interpreter', () => {
    const dual = { model: 'ollama_chat/deepseek-r1:32b', editorModel: 'ollama_chat/qwen', editorEditFormat: 'editor-diff' };

    it('selects the interpreter for yesAlways with the #3434 argv contract', () => {
      const r = resolvePresent(withAider(dual), aider, 'yesAlways');
      assert.equal(r.reason, null);
      assert.equal(r.interpreter.shellCommand, 'python3');
      assert.equal(r.interpreter.scriptPath, path.join('/opt/tangleclaw', 'scripts', 'tc-aider-agent.py'));
      assert.deepEqual(r.interpreter.args, [
        "'/opt/tangleclaw/scripts/tc-aider-agent.py'",
        '--model', "'ollama_chat/deepseek-r1:32b'",
        '--editor-model', "'ollama_chat/qwen'",
        '--editor-edit-format', "'editor-diff'"
      ]);
    });

    it('adds --architect only when architect is exactly true, and never --yes-always', () => {
      const r = resolvePresent(withAider({ ...dual, architect: true, yesAlways: true }), aider, 'yesAlways');
      assert.deepEqual(r.interpreter.args.slice(1, 4), ['--model', "'ollama_chat/deepseek-r1:32b'", '--architect']);
      const flags = r.interpreter.args.filter((a) => a.startsWith('--'));
      assert.deepEqual(flags, ['--model', '--architect', '--editor-model', '--editor-edit-format']);
      for (const architect of [false, 'true', 1]) {
        const plain = resolvePresent(withAider({ ...dual, architect }), aider, 'yesAlways');
        assert.ok(!plain.interpreter.args.includes('--architect'), `architect ${JSON.stringify(architect)}`);
      }
    });

    it('omits editor flags that are unset', () => {
      const r = resolvePresent(withAider({ model: 'm' }), aider, 'yesAlways');
      assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'m'"]);
    });

    it('never selects the interpreter for Interactive or an unset mode', () => {
      for (const mode of ['default', undefined, null]) {
        const r = resolvePresent(withAider(dual), aider, mode);
        assert.equal(r.interpreter, null);
        assert.equal(r.reason, null);
      }
    });

    it('does not read bypassPermissions as yesAlways (aider has no such mode)', () => {
      assert.equal(engines.honorsLaunchMode(aider, 'bypassPermissions'), false);
      assert.equal(resolvePresent(withAider(dual), aider, 'bypassPermissions').interpreter, null);
    });

    it('does not select it when the profile has yesAlways disabled', () => {
      const disabled = { ...aider, launchModes: { ...aider.launchModes, yesAlways: { ...aider.launchModes.yesAlways, disabled: true } } };
      assert.equal(resolvePresent(withAider(dual), disabled, 'yesAlways').interpreter, null);
    });

    it('agenticShim: false opts out', () => {
      const r = resolvePresent(withAider({ ...dual, agenticShim: false }), aider, 'yesAlways');
      assert.equal(r.interpreter, null);
      assert.match(r.reason, /turned off/);
    });

    it('only an explicit agenticShim: false opts out', () => {
      for (const agenticShim of [true, undefined, 'false', 0]) {
        assert.ok(resolvePresent(withAider({ ...dual, agenticShim }), aider, 'yesAlways').interpreter,
          `agenticShim ${JSON.stringify(agenticShim)} keeps the interpreter`);
      }
    });

    it('agenticShim is the one key: a non-canonical agentInterpreter: false is not read', () => {
      assert.ok(resolvePresent(withAider({ ...dual, agentInterpreter: false }), aider, 'yesAlways').interpreter);
    });

    it('falls back to plain Aider with a reason when no model is configured', () => {
      const r = resolvePresent(withAider({ editorModel: 'e' }), aider, 'yesAlways');
      assert.equal(r.interpreter, null);
      assert.match(r.reason, /needs an Aider model/);
    });

    it('falls back to plain Aider with a reason when the script is absent', () => {
      const r = engines.resolveAiderLaunch(withAider(dual), aider, 'yesAlways', { tangleclawRoot: '/opt/tangleclaw', exists: () => false });
      assert.equal(r.interpreter, null);
      assert.match(r.reason, /not installed at \/opt\/tangleclaw\/scripts\/tc-aider-agent\.py/);
    });

    it('defaults the script to this install and checks it on disk', () => {
      const seen = [];
      engines.resolveAiderLaunch(withAider(dual), aider, 'yesAlways', { exists: (p) => { seen.push(p); return false; } });
      assert.deepEqual(seen, [path.join(__dirname, '..', 'scripts', 'tc-aider-agent.py')]);
    });

    it('quotes hostile characters as one shell word each', () => {
      const root = "/Apps/Tangle Claw/it's $HOME `id`";
      const model = "ollama_chat/m'; rm -rf / #";
      const r = resolvePresent(withAider({ model, editorModel: '$(id)' }), aider, 'yesAlways', root);
      assert.equal(firstWord(r.interpreter.args[0]), path.join(root, 'scripts', 'tc-aider-agent.py'));
      assert.equal(firstWord(r.interpreter.args[2]), model);
      assert.equal(firstWord(r.interpreter.args[4]), '$(id)');
      for (const arg of r.interpreter.args.filter((a) => !a.startsWith('--'))) {
        assert.match(arg, /^'.*'$/s, `${arg} is single-quoted`);
      }
    });

    it('refuses the interpreter when a model value carries a control character', () => {
      const bad = resolvePresent(withAider({ model: 'm\nrm -rf /' }), aider, 'yesAlways');
      assert.equal(bad.interpreter, null);
      const badEditor = resolvePresent(withAider({ model: 'm', editorModel: 'e\u0000' }), aider, 'yesAlways');
      assert.equal(badEditor.interpreter, null);
      assert.match(badEditor.reason, /--editor-model carries an unsafe value/);
    });
  });

  describe('applyAiderLaunchOverlay', () => {
    it('returns the same profile object when nothing applies', () => {
      assert.equal(engines.applyAiderLaunchOverlay(aider, {}, 'yesAlways', { exists: () => false }).profile, aider);
      const claude = store.engines.get('claude');
      assert.equal(engines.applyAiderLaunchOverlay(claude, withAider({ apiBase: 'http://h:11434' }), 'yesAlways').profile, claude);
    });

    it('layers the Ollama env under the profile\'s own launch.env, without mutating it', () => {
      const profile = { ...aider, launch: { ...aider.launch, env: { AIDER_NUM_CTX: '4096' } } };
      const { profile: out } = engines.applyAiderLaunchOverlay(profile, withAider({ apiBase: 'http://h:11434' }), 'default');
      assert.deepEqual(out.launch.env, { OLLAMA_API_BASE: 'http://h:11434', AIDER_NUM_CTX: '4096' });
      assert.deepEqual(profile.launch.env, { AIDER_NUM_CTX: '4096' }, 'the input profile is untouched');
      assert.equal(out.launch.shellCommand, 'aider', 'no interpreter in Interactive mode');
    });

    it('swaps the command for the interpreter and clears only yesAlways\'s --yes-always', () => {
      const { profile: out } = engines.applyAiderLaunchOverlay(aider, withAider({ model: 'm' }), 'yesAlways', {
        tangleclawRoot: '/opt/tc', exists: () => true
      });
      assert.equal(out.launch.shellCommand, 'python3');
      assert.deepEqual(out.launch.args, ["'/opt/tc/scripts/tc-aider-agent.py'", '--model', "'m'"]);
      assert.deepEqual(out.launchModes.yesAlways.args, []);
      assert.equal(engines.honorsLaunchMode(out, 'yesAlways'), true, 'the mode is still honored');
      assert.deepEqual(aider.launchModes.yesAlways.args, ['--yes-always'], 'the bundled profile is untouched');
      assert.equal(aider.launch.shellCommand, 'aider');
    });
  });
});
