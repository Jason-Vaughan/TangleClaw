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
      const conf = engines._generateAiderConf(withAider({ architect: true, editorModel: 'a": b\n#x' }));
      assert.ok(conf.includes('editor-model: "a\\": b\\n#x"'));
    });

    it('reads a top-level aider object as a fallback; extensions.aider wins key by key', () => {
      const conf = engines._generateAiderConf({
        aider: { model: 'top-model', editorModel: 'top-editor' },
        rules: { extensions: { aider: { architect: true, model: 'ext-model' } } }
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

  // #3521 PRR-B B1 (Arc correction): editor fields belong to architect mode
  // only. With architect false, unset or any non-true value, a project's saved
  // editor fields must leave NO trace on any surface. Settings are filtered
  // once in _aiderSettings, which every consumer reads.
  describe('stale editor fields outside architect mode', () => {
    const stale = { model: 'deepseek-v3', editorModel: 'ollama_chat/e', editorEditFormat: 'editor-diff' };
    const NON_TRUE = [false, undefined, null, 'true', 1, 'yes'];

    for (const architect of NON_TRUE) {
      const label = `architect ${JSON.stringify(architect)}`;
      const cfg = withAider({ ...stale, architect });

      it(`${label}: the generated conf has no editor keys`, () => {
        const conf = engines._generateAiderConf(cfg);
        assert.ok(!/^editor-/m.test(conf), conf);
        assert.ok(!/^architect:/m.test(conf));
      });

      it(`${label}: the model-settings carrier has no editor entry (and none at all here)`, () => {
        assert.equal(engines._generateAiderModelSettings(cfg), null);
        assert.ok(!/model-settings-file/.test(engines._generateAiderConf(cfg)));
      });

      it(`${label}: an Ollama editor model does not route an apiBase to OLLAMA_API_BASE`, () => {
        const r = engines.resolveAiderLaunch(withAider({ ...stale, architect, apiBase: 'http://gpu:8080' }), aider, 'default');
        assert.deepEqual(r.env, {});
      });

      it(`${label}: the interpreter gets neither editor args nor an editor-derived AIDER_NUM_CTX`, () => {
        const r = resolvePresent(withAider({ ...stale, architect, numCtx: 16384, apiBase: 'http://router:4000/v1' }), aider, 'yesAlways');
        assert.ok(r.interpreter);
        assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'deepseek-v3'", '--api-base', "'http://router:4000/v1'"]);
        assert.deepEqual(r.env, {});
      });
    }

    it('with an Ollama main model, routing and num_ctx come from the main model alone', () => {
      const cfg = withAider({ architect: false, model: 'ollama_chat/a', editorModel: 'ollama_chat/e', numCtx: 8192, apiBase: 'http://gpu:8080' });
      assert.deepEqual(engines.resolveAiderLaunch(cfg, aider, 'default').env, { OLLAMA_API_BASE: 'http://gpu:8080' });
      const text = engines._generateAiderModelSettings(cfg);
      assert.ok(text.includes('- name: "ollama_chat/a"'));
      assert.ok(!text.includes('ollama_chat/e'), 'no carrier entry for the stale editor model');
    });

    it('a stale editor field in the top-level fallback is dropped the same way', () => {
      const conf = engines._generateAiderConf({ aider: { editorModel: 'ollama_chat/e' }, rules: { extensions: { aider: { model: 'm' } } } });
      assert.ok(!/^editor-model:/m.test(conf));
    });

    it('architect true keeps every surface: conf keys, carrier entry, routing, interpreter args and env', () => {
      const cfg = withAider({ ...stale, architect: true, apiBase: 'http://gpu:8080', numCtx: 16384 });
      const conf = settingLines(engines._generateAiderConf(cfg));
      assert.ok(conf.includes('architect: true'));
      assert.ok(conf.includes('editor-model: "ollama_chat/e"'));
      assert.ok(conf.includes('editor-edit-format: "editor-diff"'));
      assert.ok(engines._generateAiderModelSettings(cfg).includes('- name: "ollama_chat/e"'));
      const r = resolvePresent(cfg, aider, 'yesAlways');
      assert.deepEqual(r.env, { OLLAMA_API_BASE: 'http://gpu:8080', AIDER_NUM_CTX: '16384' });
      assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'deepseek-v3'", '--editor-model', "'ollama_chat/e'", '--editor-edit-format', "'editor-diff'"]);
    });

    it('writeEngineConfig leaves no editor trace on disk when architect is off', () => {
      const projectPath = fs.mkdtempSync(path.join(tempDir, 'stale-'));
      engines.writeEngineConfig('aider', projectPath, withAider({ ...stale, model: 'ollama_chat/a', architect: false }), aider);
      const conf = fs.readFileSync(path.join(projectPath, '.aider.conf.yml'), 'utf8');
      assert.ok(!/editor/.test(conf));
      const carrier = fs.readFileSync(path.join(projectPath, ...engines.AIDER_MODEL_SETTINGS_RELPATH.split('/')), 'utf8');
      assert.ok(!carrier.includes('ollama_chat/e'));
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

    it('exports OLLAMA_API_BASE alone to plain Aider for an Ollama port (no AIDER_NUM_CTX: Aider has no such option)', () => {
      const r = engines.resolveAiderLaunch(withAider({ apiBase: 'http://monad.local:11434', numCtx: 32768 }), aider, 'default');
      assert.deepEqual(r.env, { OLLAMA_API_BASE: 'http://monad.local:11434' });
      assert.equal(engines.AIDER_DEFAULT_NUM_CTX, 65536);
    });

    it('reads an ollama/ or ollama_chat/ model as an Ollama base on any port', () => {
      for (const settings of [{ model: 'ollama/llama3' }, { architect: true, editorModel: 'ollama_chat/qwen' }]) {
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
      assert.deepEqual(r.env, { OLLAMA_API_BASE: 'http://gpu:8080' });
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

    it('gives the interpreter AIDER_NUM_CTX, using numCtx only when it is a positive integer', () => {
      const base = { apiBase: 'http://h:11434', model: 'ollama_chat/a' };
      assert.equal(resolvePresent(withAider({ ...base, numCtx: 32768 }), aider, 'yesAlways').env.AIDER_NUM_CTX, '32768');
      for (const numCtx of [0, -1, 1.5, '32768', null]) {
        assert.equal(resolvePresent(withAider({ ...base, numCtx }), aider, 'yesAlways').env.AIDER_NUM_CTX, '65536',
          `numCtx ${JSON.stringify(numCtx)} falls back to the default`);
      }
    });

    // PRR-B round 2 + Arc decision on #3521: an active Ollama main model with no
    // configured base keeps the interpreter on Ollama's default endpoint, handed
    // over explicitly as --ollama-api-base (the interpreter has no default of its
    // own; #3520 line 710 exits without one). Never synthesized otherwise.
    describe('no configured endpoint', () => {
      for (const [label, settings, numCtx] of [
        ['ollama_chat main, numCtx override', { model: 'ollama_chat/a', numCtx: 32768 }, '32768'],
        ['ollama/ main, default numCtx', { model: 'ollama/a' }, '65536'],
        ['Ollama main with stale editor fields', { model: 'ollama_chat/a', editorModel: 'deepseek-v3', editorEditFormat: 'diff' }, '65536']
      ]) {
        it(`${label}: canonical local endpoint + interpreter + AIDER_NUM_CTX`, () => {
          const r = resolvePresent(withAider(settings), aider, 'yesAlways');
          assert.ok(r.interpreter, r.reason);
          assert.deepEqual(r.interpreter.args.slice(-2), ['--ollama-api-base', "'http://localhost:11434'"]);
          assert.ok(!r.interpreter.args.includes('--api-base'));
          assert.ok(!r.interpreter.args.includes('--editor-model'));
          assert.deepEqual(r.env, { AIDER_NUM_CTX: numCtx }, 'OLLAMA_API_BASE stays explicit-only; the default goes as argv');
        });
      }

      it('is never synthesized for a non-Ollama main model: plain Aider with a reason', () => {
        for (const settings of [{ model: 'deepseek-v3' }, { architect: true, model: 'deepseek-v3', editorModel: 'ollama_chat/e' }]) {
          const r = resolvePresent(withAider(settings), aider, 'yesAlways');
          assert.equal(r.interpreter, null, JSON.stringify(settings));
          assert.match(r.reason, /needs a model endpoint: set ollamaApiBase .* or apiBase/);
          assert.equal(r.env.AIDER_NUM_CTX, undefined);
        }
      });

      it('never replaces a configured base that failed its check', () => {
        for (const settings of [
          { model: 'ollama_chat/a', ollamaApiBase: 'not a url' },
          { model: 'ollama_chat/a', apiBase: 'router:4000' },
          { model: 'ollama_chat/a', apiBase: 'http://u:p@gpu:11434' }
        ]) {
          const r = resolvePresent(withAider(settings), aider, 'yesAlways');
          assert.equal(r.interpreter, null, JSON.stringify(settings));
          assert.ok(!/localhost/.test(r.reason || ''));
        }
      });

      it('a configured apiBase supplies the route: no default Ollama base', () => {
        // With an Ollama main model, apiBase is the Ollama route (accepted interop mapping).
        const r = resolvePresent(withAider({ model: 'ollama_chat/a', apiBase: 'http://router:4000' }), aider, 'yesAlways');
        assert.equal(r.env.OLLAMA_API_BASE, 'http://router:4000');
        assert.ok(!r.interpreter.args.includes('--ollama-api-base'));
        assert.ok(!r.interpreter.args.includes('--api-base'));
      });

      it('plain Aider never gets AIDER_NUM_CTX, even for an Ollama model', () => {
        assert.deepEqual(engines.resolveAiderLaunch(withAider({ model: 'ollama_chat/a', numCtx: 32768 }), aider, 'default').env, {});
      });
    });

    describe('interpreter AIDER_NUM_CTX with an Ollama base', () => {
      const base = { ollamaApiBase: 'http://gpu:11434' };
      it('exports the numCtx override, or the 65536 default', () => {
        assert.equal(resolvePresent(withAider({ ...base, model: 'ollama_chat/a', numCtx: 32768 }), aider, 'yesAlways').env.AIDER_NUM_CTX, '32768');
        assert.equal(resolvePresent(withAider({ ...base, model: 'ollama/a' }), aider, 'yesAlways').env.AIDER_NUM_CTX, '65536');
      });

      it('counts an Ollama editor model only when architect sends it', () => {
        const on = resolvePresent(withAider({ apiBase: 'http://router:4000/v1', architect: true, model: 'deepseek-v3', editorModel: 'ollama_chat/e', numCtx: 16384 }), aider, 'yesAlways');
        assert.equal(on.env.AIDER_NUM_CTX, '16384');
        const off = resolvePresent(withAider({ apiBase: 'http://router:4000/v1', model: 'deepseek-v3', editorModel: 'ollama_chat/e', numCtx: 16384 }), aider, 'yesAlways');
        assert.ok(off.interpreter);
        assert.deepEqual(off.env, {});
      });

      it('applies the interpreter\'s 2048..1048576 range', () => {
        for (const [numCtx, re] of [[1024, /below the interpreter's minimum of 2048/], [1048577, /above the interpreter's maximum of 1048576/]]) {
          const r = resolvePresent(withAider({ ...base, model: 'ollama_chat/a', numCtx }), aider, 'yesAlways');
          assert.equal(r.interpreter, null);
          assert.match(r.reason, re);
        }
        for (const numCtx of [2048, 1048576]) {
          assert.ok(resolvePresent(withAider({ ...base, model: 'ollama_chat/a', numCtx }), aider, 'yesAlways').interpreter, String(numCtx));
        }
      });

      it('exports nothing for an all-non-Ollama launch', () => {
        const r = resolvePresent(withAider({ apiBase: 'http://router:4000/v1', model: 'deepseek-v3', numCtx: 32768 }), aider, 'yesAlways');
        assert.ok(r.interpreter);
        assert.deepEqual(r.env, {});
      });
    });

    // #3521 PRR-B cross-car (Arc): the interpreter's endpoint handoff.
    describe('interpreter endpoint handoff (#3520 contract)', () => {
      it('an Ollama base reaches it as OLLAMA_API_BASE, with no --api-base', () => {
        const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', model: 'ollama_chat/a' }), aider, 'yesAlways');
        assert.deepEqual(r.env, { OLLAMA_API_BASE: 'http://gpu:11434', AIDER_NUM_CTX: '65536' });
        assert.ok(!r.interpreter.args.includes('--api-base'));
      });

      it('an Ollama-routed apiBase is the Ollama base, not also --api-base', () => {
        const r = resolvePresent(withAider({ apiBase: 'http://gpu:11434', model: 'ollama_chat/a' }), aider, 'yesAlways');
        assert.equal(r.env.OLLAMA_API_BASE, 'http://gpu:11434');
        assert.ok(!r.interpreter.args.includes('--api-base'));
      });

      it('a generic OpenAI-compatible apiBase is passed as one quoted --api-base', () => {
        const r = resolvePresent(withAider({ apiBase: 'http://router:4000/v1', model: 'deepseek-v3' }), aider, 'yesAlways');
        assert.deepEqual(r.env, {});
        assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'deepseek-v3'", '--api-base', "'http://router:4000/v1'"]);
      });

      it('ollamaApiBase plus a separate generic apiBase gives both routes', () => {
        const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', apiBase: 'http://gpu:11434/v1', model: 'ollama_chat/a' }), aider, 'yesAlways');
        assert.equal(r.env.OLLAMA_API_BASE, 'http://gpu:11434');
        assert.deepEqual(r.interpreter.args.slice(-2), ['--api-base', "'http://gpu:11434/v1'"]);
      });

      it('architect true sends the editor before --api-base; stale editor fields never change the endpoint', () => {
        const on = resolvePresent(withAider({ apiBase: 'http://router:4000/v1', architect: true, model: 'm', editorModel: 'e' }), aider, 'yesAlways');
        assert.deepEqual(on.interpreter.args.slice(1), ['--model', "'m'", '--editor-model', "'e'", '--api-base', "'http://router:4000/v1'"]);
        for (const architect of [false, undefined, 'true']) {
          const r = resolvePresent(withAider({ apiBase: 'http://gpu:8080', architect, model: 'deepseek-v3', editorModel: 'ollama_chat/e' }), aider, 'yesAlways');
          assert.deepEqual(r.env, {}, 'a stale Ollama editor model does not turn apiBase into OLLAMA_API_BASE');
          assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'deepseek-v3'", '--api-base', "'http://gpu:8080'"]);
        }
      });

      for (const [label, settings, re] of [
        ['credentials in apiBase', { apiBase: 'http://u:p@router:4000/v1', model: 'm' }, /apiBase must not embed credentials/],
        ['credentials in the Ollama base', { ollamaApiBase: 'http://u:p@gpu:11434', model: 'ollama_chat/a' }, /Ollama base must not embed credentials/],
        ['a non-http apiBase', { apiBase: 'ftp://router/v1', model: 'm' }, /apiBase is not an absolute http\(s\) URL/],
        ['a relative apiBase', { apiBase: 'router:4000', model: 'm' }, /apiBase is not an absolute http\(s\) URL/],
        ['an unusable explicit ollamaApiBase', { ollamaApiBase: 'not a url', apiBase: 'http://router:4000/v1', model: 'm' }, /ollamaApiBase is set but is not a usable/]
      ]) {
        it(`fails closed to plain Aider for ${label}`, () => {
          const r = resolvePresent(withAider(settings), aider, 'yesAlways');
          assert.equal(r.interpreter, null);
          assert.match(r.reason, re);
        });
      }

      it('quotes a hostile-looking apiBase as one shell word', () => {
        const r = resolvePresent(withAider({ apiBase: "http://router:4000/v1?x=$(id)&y='z'", model: 'm' }), aider, 'yesAlways');
        assert.equal(firstWord(r.interpreter.args[r.interpreter.args.length - 1]), "http://router:4000/v1?x=$(id)&y='z'");
      });
    });

    it('never exports AIDER_NUM_CTX when the interpreter falls back to plain Aider', () => {
      const r = engines.resolveAiderLaunch(withAider({ apiBase: 'http://h:11434', model: 'ollama_chat/a' }), aider, 'yesAlways', { exists: () => false });
      assert.equal(r.interpreter, null);
      assert.deepEqual(r.env, { OLLAMA_API_BASE: 'http://h:11434' });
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

    it('numCtx is never an Aider config key or CLI flag', () => {
      const cfg = withAider({ model: 'ollama_chat/a', apiBase: 'http://h:11434', numCtx: 32768 });
      assert.ok(!/num.?ctx/i.test(engines._generateAiderConf(cfg)));
      const r = resolvePresent(cfg, aider, 'yesAlways');
      assert.ok(!r.interpreter.args.some((a) => /num.?ctx/i.test(a)));
    });
  });

  // PRR-B B1 on #3521: Aider reads a fixed Ollama context only from a
  // model-settings file's `extra_params.num_ctx`, so plain Aider gets one
  // TangleClaw generates, referenced from `.aider.conf.yml`. Verified against
  // installed aider 0.86.2: its own parser reads `model-settings-file` from the
  // generated conf, and its `register_models` + `Model` load the generated file
  // as `extra_params == {num_ctx: N}` for each model.
  describe('model-settings carrier (plain Aider num_ctx)', () => {
    const MS = engines.AIDER_MODEL_SETTINGS_RELPATH;

    /** Parse the generated YAML list into [{name, numCtx}] (the shape is fixed). */
    function parseEntries(text) {
      const out = [];
      const re = /^- name: (".*")\n {2}extra_params:\n {4}num_ctx: (\d+)$/gm;
      let m;
      while ((m = re.exec(text))) out.push({ name: JSON.parse(m[1]), numCtx: Number(m[2]) });
      return out;
    }

    it('lives under .tangleclaw, never at Aider\'s own .aider.model.settings.yml', () => {
      assert.equal(MS, '.tangleclaw/aider-model-settings.yml');
    });

    it('has one entry per Ollama primary and editor model, with the default num_ctx', () => {
      const text = engines._generateAiderModelSettings(withAider({ architect: true, model: 'ollama_chat/a', editorModel: 'ollama/e' }));
      assert.deepEqual(parseEntries(text), [{ name: 'ollama_chat/a', numCtx: 65536 }, { name: 'ollama/e', numCtx: 65536 }]);
      assert.match(text, /^# Generated by TangleClaw/);
    });

    it('uses a positive-integer numCtx and ignores anything else', () => {
      assert.deepEqual(parseEntries(engines._generateAiderModelSettings(withAider({ model: 'ollama_chat/a', numCtx: 32768 }))),
        [{ name: 'ollama_chat/a', numCtx: 32768 }]);
      for (const numCtx of [0, -1, 1.5, '32768', null]) {
        assert.equal(parseEntries(engines._generateAiderModelSettings(withAider({ model: 'ollama_chat/a', numCtx })))[0].numCtx, 65536);
      }
    });

    it('deduplicates a model used as both primary and editor', () => {
      const text = engines._generateAiderModelSettings(withAider({ architect: true, model: 'ollama_chat/a', editorModel: 'ollama_chat/a' }));
      assert.equal(parseEntries(text).length, 1);
    });

    it('excludes non-Ollama models, and writes nothing when none is Ollama', () => {
      const mixed = engines._generateAiderModelSettings(withAider({ architect: true, model: 'deepseek-v3', editorModel: 'ollama_chat/e', weakModel: 'ollama_chat/w' }));
      assert.deepEqual(parseEntries(mixed).map((e) => e.name), ['ollama_chat/e'], 'weak model and non-Ollama primary get no entry');
      const none = withAider({ model: 'deepseek-v3', editorModel: 'openai/x', apiBase: 'http://h:11434', numCtx: 4096 });
      assert.equal(engines._generateAiderModelSettings(none), null);
      assert.ok(!/model-settings-file/.test(engines._generateAiderConf(none)));
    });

    it('quotes model names so YAML cannot misread them', () => {
      const text = engines._generateAiderModelSettings(withAider({ model: 'ollama_chat/a: b # c' }));
      assert.ok(text.includes('- name: "ollama_chat/a: b # c"'));
    });

    it('the conf references the carrier only when it has entries', () => {
      const lines = settingLines(engines._generateAiderConf(withAider({ model: 'ollama_chat/a' })));
      assert.ok(lines.includes(`model-settings-file: "${MS}"`));
    });

    it('writeEngineConfig writes the carrier the conf points at, and regenerates it', () => {
      const projectPath = fs.mkdtempSync(path.join(tempDir, 'ms-'));
      const cfg = withAider({ architect: true, model: 'ollama_chat/a', editorModel: 'ollama_chat/e', numCtx: 8192 });
      const result = engines.writeEngineConfig('aider', projectPath, cfg, aider);
      assert.equal(result.error, null);
      const conf = fs.readFileSync(path.join(projectPath, '.aider.conf.yml'), 'utf8');
      const ref = JSON.parse(conf.match(/^model-settings-file: (".*")$/m)[1]);
      const carrier = path.join(projectPath, ref);
      assert.deepEqual(parseEntries(fs.readFileSync(carrier, 'utf8')),
        [{ name: 'ollama_chat/a', numCtx: 8192 }, { name: 'ollama_chat/e', numCtx: 8192 }]);
      fs.writeFileSync(carrier, '- name: "hand-edited"\n');
      engines.writeEngineConfig('aider', projectPath, withAider({ model: 'ollama_chat/a', numCtx: 4096 }), aider);
      assert.deepEqual(parseEntries(fs.readFileSync(carrier, 'utf8')), [{ name: 'ollama_chat/a', numCtx: 4096 }]);
    });

    it('never touches the operator\'s own .aider.model.settings.yml', () => {
      const projectPath = fs.mkdtempSync(path.join(tempDir, 'ms-own-'));
      const own = path.join(projectPath, '.aider.model.settings.yml');
      fs.writeFileSync(own, '- name: "ollama_chat/a"\n  edit_format: whole\n');
      engines.writeEngineConfig('aider', projectPath, withAider({ model: 'ollama_chat/a' }), aider);
      assert.equal(fs.readFileSync(own, 'utf8'), '- name: "ollama_chat/a"\n  edit_format: whole\n');
    });

    it('a failed carrier write stops before .aider.conf.yml is written', () => {
      const projectPath = fs.mkdtempSync(path.join(tempDir, 'ms-fail-'));
      // A directory where the carrier file must go: the atomic rename cannot land.
      fs.mkdirSync(path.join(projectPath, ...MS.split('/')), { recursive: true });
      const result = engines.writeEngineConfig('aider', projectPath, withAider({ model: 'ollama_chat/a' }), aider);
      assert.equal(result.written, false);
      assert.equal(result.skipped, false);
      assert.match(result.error, /aider-model-settings\.yml/);
      assert.ok(!fs.existsSync(path.join(projectPath, '.aider.conf.yml')), 'no conf may point at a carrier that failed to write');
    });

    it('a project with no Ollama model writes no carrier', () => {
      const projectPath = fs.mkdtempSync(path.join(tempDir, 'ms-none-'));
      engines.writeEngineConfig('aider', projectPath, withAider({ model: 'deepseek-v3' }), aider);
      assert.ok(!fs.existsSync(path.join(projectPath, ...MS.split('/'))));
    });
  });

  describe('resolveAiderLaunch: interpreter', () => {
    const dual = { ollamaApiBase: 'http://gpu:11434', architect: true, model: 'ollama_chat/deepseek-r1:32b', editorModel: 'ollama_chat/qwen', editorEditFormat: 'editor-diff' };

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

    // PRR-A B1, round 2: the #3434 interpreter (PR #3520) defines no
    // --architect; it runs architect mode exactly when it gets --editor-model.
    it('never passes --architect or --yes-always; architect: true with an editorModel is honored by --editor-model', () => {
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...dual, architect: true, yesAlways: true }), aider, 'yesAlways');
      const flags = r.interpreter.args.filter((a) => a.startsWith('--'));
      assert.deepEqual(flags, ['--model', '--editor-model', '--editor-edit-format']);
    });

    it('architect: true with no editorModel keeps plain Aider, which honors it through the conf', () => {
      const cfg = withAider({ ollamaApiBase: 'http://gpu:11434', model: 'ollama_chat/a', architect: true });
      const r = resolvePresent(cfg, aider, 'yesAlways');
      assert.equal(r.interpreter, null);
      assert.match(r.reason, /architect mode needs an editorModel/);
      assert.ok(settingLines(engines._generateAiderConf(cfg)).includes('architect: true'));
    });

    // #3519 PRR-A W1 (Arc cross-car contract): architect off must keep the
    // interpreter single-model even when editor fields are still saved.
    it('architect false or unset omits saved editorModel and editorEditFormat', () => {
      for (const architect of [false, undefined, 'true', 1]) {
        const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', architect, model: 'ollama_chat/a', editorModel: 'ollama_chat/e', editorEditFormat: 'editor-diff' }), aider, 'yesAlways');
        assert.ok(r.interpreter, `architect ${JSON.stringify(architect)} keeps the interpreter`);
        assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'ollama_chat/a'"], `architect ${JSON.stringify(architect)} sends no editor field`);
      }
    });

    it('architect off does not send, so does not refuse, an invalid saved editor field', () => {
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', architect: false, model: 'ollama_chat/a', editorModel: '--help', editorEditFormat: '-x' }), aider, 'yesAlways');
      assert.ok(r.interpreter);
      assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'ollama_chat/a'"]);
    });

    it('architect true keeps the validated dual-model path', () => {
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', architect: true, model: 'ollama_chat/a', editorModel: 'ollama_chat/e', editorEditFormat: 'editor-whole' }), aider, 'yesAlways');
      assert.deepEqual(r.interpreter.args.slice(1), ['--model', "'ollama_chat/a'", '--editor-model', "'ollama_chat/e'", '--editor-edit-format', "'editor-whole'"]);
    });

    it('architect other than true never refuses the interpreter', () => {
      for (const architect of [false, 'true', 1]) {
        assert.ok(resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', model: 'm', architect }), aider, 'yesAlways').interpreter, JSON.stringify(architect));
      }
    });

    it('refuses an edit format outside the interpreter\'s choices, or one with no editorModel', () => {
      const bad = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...dual, editorEditFormat: 'architect' }), aider, 'yesAlways');
      assert.equal(bad.interpreter, null);
      assert.match(bad.reason, /--editor-edit-format must be one of whole, diff, diff-fenced, udiff, editor-diff, editor-whole/);
      const lonely = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', architect: true, model: 'm', editorEditFormat: 'editor-diff' }), aider, 'yesAlways');
      assert.equal(lonely.interpreter, null);
      assert.match(lonely.reason, /architect mode needs an editorModel/);
      for (const fmt of ['whole', 'diff', 'diff-fenced', 'udiff', 'editor-diff', 'editor-whole']) {
        assert.ok(resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...dual, editorEditFormat: fmt }), aider, 'yesAlways').interpreter, fmt);
      }
    });

    it('refuses the interpreter when the exported AIDER_NUM_CTX is below its 2048 floor', () => {
      const cfg = { apiBase: 'http://h:11434', model: 'ollama_chat/a' };
      const low = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...cfg, numCtx: 1024 }), aider, 'yesAlways');
      assert.equal(low.interpreter, null);
      assert.match(low.reason, /numCtx is below the interpreter's minimum of 2048/);
      assert.equal(low.env.AIDER_NUM_CTX, undefined);
      assert.ok(resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...cfg, numCtx: 2048 }), aider, 'yesAlways').interpreter);
    });

    it('omits editor flags that are unset', () => {
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', model: 'm' }), aider, 'yesAlways');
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
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...dual, agenticShim: false }), aider, 'yesAlways');
      assert.equal(r.interpreter, null);
      assert.match(r.reason, /turned off/);
    });

    it('only an explicit agenticShim: false opts out', () => {
      for (const agenticShim of [true, undefined, 'false', 0]) {
        assert.ok(resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...dual, agenticShim }), aider, 'yesAlways').interpreter,
          `agenticShim ${JSON.stringify(agenticShim)} keeps the interpreter`);
      }
    });

    it('agenticShim is the one key: a non-canonical agentInterpreter: false is not read', () => {
      assert.ok(resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', ...dual, agentInterpreter: false }), aider, 'yesAlways').interpreter);
    });

    it('falls back to plain Aider with a reason when no model is configured', () => {
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', editorModel: 'e' }), aider, 'yesAlways');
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

    it('quotes the install path as one shell word, whatever it contains', () => {
      const root = "/Apps/Tangle Claw/it's $HOME `id`";
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', architect: true, model: 'ollama_chat/a', editorModel: 'ollama_chat/e' }), aider, 'yesAlways', root);
      assert.equal(firstWord(r.interpreter.args[0]), path.join(root, 'scripts', 'tc-aider-agent.py'));
      for (const arg of r.interpreter.args.filter((a) => !a.startsWith('--'))) {
        assert.match(arg, /^'.*'$/s, `${arg} is single-quoted`);
      }
    });

    it('refuses model ids outside the interpreter\'s rule: shell metacharacters, control characters', () => {
      for (const settings of [
        { model: "ollama_chat/m'; rm -rf / #" },
        { model: 'm\nrm -rf /' },
        { architect: true, model: 'm', editorModel: '$(id)' },
        { architect: true, model: 'm', editorModel: 'e\u0000' }
      ]) {
        const r = resolvePresent(withAider(settings), aider, 'yesAlways');
        assert.equal(r.interpreter, null, JSON.stringify(settings));
        assert.match(r.reason, /is not a model id the interpreter accepts/);
      }
    });

    // PRR-A B1 on #3521: quoting keeps `--help` one shell word, but the
    // interpreter's argparse reads a separate token that starts with `-` as an
    // option and exits before any fallback. Refused before the script is even
    // looked up, so nothing is spawned and the launch stays plain Aider.
    for (const [label, settings, why] of [
      ["model='--help'", { model: '--help' }, "--model is not a model id .*leading '-'"],
      ["editorModel='--help'", { architect: true, model: 'ollama_chat/a', editorModel: '--help' }, "--editor-model is not a model id .*leading '-'"],
      ["editorEditFormat='-x'", { architect: true, model: 'ollama_chat/a', editorModel: 'ollama_chat/e', editorEditFormat: '-x' }, '--editor-edit-format must be one of']
    ]) {
      it(`refuses the interpreter for a leading-dash value: ${label}`, () => {
        let looked = false;
        const opts = { tangleclawRoot: '/opt/tc', exists: () => { looked = true; return true; } };
        const r = engines.resolveAiderLaunch(withAider(settings), aider, 'yesAlways', opts);
        assert.equal(r.interpreter, null);
        assert.match(r.reason, new RegExp(`${why}.*plain Aider`));
        assert.equal(looked, false, 'refused before the script check: no interpreter command is built');
        const { profile } = engines.applyAiderLaunchOverlay(aider, withAider(settings), 'yesAlways', opts);
        assert.equal(profile.launch.shellCommand, 'aider');
        assert.deepEqual(profile.launchModes.yesAlways.args, ['--yes-always'], 'plain Aider keeps its own YOLO flag');
      });
    }

    it('still accepts a hyphen that is not leading', () => {
      const r = resolvePresent(withAider({ ollamaApiBase: 'http://gpu:11434', architect: true, model: 'ollama_chat/qwen2.5-coder', editorModel: 'ollama_chat/e-1', editorEditFormat: 'editor-diff' }), aider, 'yesAlways');
      assert.ok(r.interpreter);
    });

    it('mirrors PR #3520\'s MODEL_RE, EDIT_FORMATS and --num-ctx floor exactly', () => {
      const c = engines.AIDER_INTERPRETER_CONTRACT;
      assert.equal(c.modelRe.source, '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$');
      assert.deepEqual([...c.editFormats], ['whole', 'diff', 'diff-fenced', 'udiff', 'editor-diff', 'editor-whole']);
      assert.equal(c.minNumCtx, 2048);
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
      const { profile: out } = engines.applyAiderLaunchOverlay(aider, withAider({ model: 'm', apiBase: 'http://router:4000/v1' }), 'yesAlways', {
        tangleclawRoot: '/opt/tc', exists: () => true
      });
      assert.equal(out.launch.shellCommand, 'python3');
      assert.deepEqual(out.launch.args, ["'/opt/tc/scripts/tc-aider-agent.py'", '--model', "'m'", '--api-base', "'http://router:4000/v1'"]);
      assert.deepEqual(out.launchModes.yesAlways.args, []);
      assert.equal(engines.honorsLaunchMode(out, 'yesAlways'), true, 'the mode is still honored');
      assert.deepEqual(aider.launchModes.yesAlways.args, ['--yes-always'], 'the bundled profile is untouched');
      assert.equal(aider.launch.shellCommand, 'aider');
    });
  });
});
