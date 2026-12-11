'use strict';

/**
 * `lib/project-config.js`'s `replyGuidance` and `suppressNonActionableWakes`
 * settings (#2402): a project whose fleet answers by session-to-session
 * direct input instead of `tc message send` overrides the "how to reply"
 * text baked into every carrier, and may opt a `shared_doc_updated`-only
 * inbox out of waking the session. Also covers `load`'s refusal boundary
 * (#1289) — when it returns defaults silently versus calling `onError`.
 *
 * No store — `lib/project-config.js` touches nothing but `node:fs` and
 * `node:path` by design (it runs in the dashboard's forked scanner child).
 * The refusal-boundary tests use a real temp directory because the
 * distinction under test (missing file vs. present-but-unreadable) is a
 * filesystem fact a stub cannot stand in for.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const projectConfig = require('../lib/project-config');

describe('project-config — replyGuidance (#2402)', () => {
  it('defaults to null, meaning every carrier keeps its own built-in text', () => {
    assert.equal(projectConfig.DEFAULT_PROJECT_CONFIG.replyGuidance, null);
    assert.deepEqual(projectConfig.resolveReplyGuidance({}), { text: null, source: 'default', warnings: [] });
    assert.deepEqual(projectConfig.resolveReplyGuidance(null), { text: null, source: 'default', warnings: [] });
    assert.deepEqual(projectConfig.resolveReplyGuidance(undefined), { text: null, source: 'default', warnings: [] });
  });

  it('takes a valid one-line override', () => {
    const r = projectConfig.resolveReplyGuidance({ replyGuidance: 'Answer by direct input: POST /api/sessions/<project>/command' });
    assert.equal(r.text, 'Answer by direct input: POST /api/sessions/<project>/command');
    assert.equal(r.source, 'replyGuidance');
    assert.deepEqual(r.warnings, []);
  });

  it('falls back to the default and warns on a multi-line value', () => {
    const r = projectConfig.resolveReplyGuidance({ replyGuidance: 'line one\nline two' });
    assert.equal(r.text, null);
    assert.equal(r.source, 'invalid');
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /replyGuidance/);
  });

  it('falls back to the default and warns on a non-string value', () => {
    const r = projectConfig.resolveReplyGuidance({ replyGuidance: 42 });
    assert.equal(r.text, null);
    assert.equal(r.source, 'invalid');
    assert.match(r.warnings[0], /replyGuidance \(42\)/);
  });

  it('falls back to the default and warns on text with no visible character', () => {
    const r = projectConfig.resolveReplyGuidance({ replyGuidance: '   ' });
    assert.equal(r.text, null);
    assert.equal(r.source, 'invalid');
  });

  it('falls back to the default and warns past the length cap', () => {
    const tooLong = 'a'.repeat(projectConfig.REPLY_GUIDANCE_TEXT_MAX + 1);
    const r = projectConfig.resolveReplyGuidance({ replyGuidance: tooLong });
    assert.equal(r.text, null);
    assert.equal(r.source, 'invalid');
  });

  it('accepts a line exactly at the length cap', () => {
    const exact = 'a'.repeat(projectConfig.REPLY_GUIDANCE_TEXT_MAX);
    const r = projectConfig.resolveReplyGuidance({ replyGuidance: exact });
    assert.equal(r.text, exact);
    assert.equal(r.source, 'replyGuidance');
  });

  describe('replyGuidanceProblem', () => {
    it('accepts null', () => {
      assert.equal(projectConfig.replyGuidanceProblem(null), null);
    });

    it('accepts a safe one-line string', () => {
      assert.equal(projectConfig.replyGuidanceProblem('Answer by direct input'), null);
    });

    it('names the reason for every unsafe shape', () => {
      assert.match(projectConfig.replyGuidanceProblem('two\nlines'), /one line/);
      assert.match(projectConfig.replyGuidanceProblem(42), /one line/);
      assert.match(projectConfig.replyGuidanceProblem(''), /one line/);
    });
  });
});

describe('project-config — suppressNonActionableWakes (#2402)', () => {
  it('defaults to false, preserving today\'s behavior', () => {
    assert.equal(projectConfig.DEFAULT_PROJECT_CONFIG.suppressNonActionableWakes, false);
  });
});

/*
 * `load`'s refusal boundary (#1289): a missing `project.json` is the only
 * silent case — an unreadable or malformed one must call `onError` so a
 * write-path caller (`lib/projects.js#loadConfigForWrite`) can refuse rather
 * than save over it.
 */
describe('project-config — load refusal boundary (#1289)', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-project-config-load-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * A fresh project directory with no `.tangleclaw/project.json`.
   * @returns {string} The project path.
   */
  function freshProjectDir() {
    const projPath = fs.mkdtempSync(path.join(tmpDir, 'proj-'));
    return projPath;
  }

  /**
   * Write `.tangleclaw/project.json` with raw content under a project dir.
   * @param {string} projPath
   * @param {string} raw
   */
  function writeConfig(projPath, raw) {
    const dir = path.join(projPath, '.tangleclaw');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'project.json'), raw);
  }

  it('returns defaults and does NOT call onError for a missing file', () => {
    const projPath = freshProjectDir();
    let called = false;
    const result = projectConfig.load(projPath, { onError: () => { called = true; } });
    assert.deepEqual(result, projectConfig.DEFAULT_PROJECT_CONFIG);
    assert.equal(called, false);
  });

  for (const [label, raw] of [
    ['an array', '[1,2,3]'],
    ['a string', '"just a string"'],
    ['a number', '42'],
    ['null', 'null']
  ]) {
    it(`returns defaults but DOES call onError when project.json parses to ${label}`, () => {
      const projPath = freshProjectDir();
      writeConfig(projPath, raw);
      let caught = null;
      const result = projectConfig.load(projPath, { onError: (err) => { caught = err; } });
      assert.deepEqual(result, projectConfig.DEFAULT_PROJECT_CONFIG);
      assert.ok(caught instanceof Error, `onError should have been called for ${label}`);
    });
  }

  it('returns defaults but DOES call onError for malformed JSON', () => {
    const projPath = freshProjectDir();
    writeConfig(projPath, '{ not valid json');
    let caught = null;
    const result = projectConfig.load(projPath, { onError: (err) => { caught = err; } });
    assert.deepEqual(result, projectConfig.DEFAULT_PROJECT_CONFIG);
    assert.ok(caught instanceof Error);
  });

  it('merges normally and does not call onError for a valid object', () => {
    const projPath = freshProjectDir();
    writeConfig(projPath, JSON.stringify({ silentPrime: false }));
    let called = false;
    const result = projectConfig.load(projPath, { onError: () => { called = true; } });
    assert.equal(result.silentPrime, false);
    assert.equal(called, false);
  });
});

describe('project-config — Aider settings block (#3436)', () => {
  const FULL = {
    apiBase: 'http://monad:11434',
    model: 'ollama_chat/deepseek-r1:32b',
    editorModel: 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0',
    editorEditFormat: 'editor-diff',
    architect: true,
    numCtx: 65536,
    agenticShim: true
  };

  it('accepts every documented key with a valid value, and null for the whole block or any key', () => {
    assert.equal(projectConfig.aiderSettingsProblem(FULL), null);
    assert.equal(projectConfig.aiderSettingsProblem(null), null);
    for (const key of projectConfig.AIDER_SETTINGS_KEYS) {
      assert.equal(projectConfig.aiderSettingsProblem({ [key]: null }), null, key);
    }
    assert.deepEqual([...projectConfig.AIDER_SETTINGS_KEYS].sort(), Object.keys(FULL).sort());
  });

  it('refuses a block that is not a plain object', () => {
    for (const bad of [[], 'x', 7, true]) {
      assert.match(projectConfig.aiderSettingsProblem(bad), /must be an object/);
    }
  });

  it('refuses unknown keys, including prototype-polluting ones as JSON.parse produces them', () => {
    assert.match(projectConfig.aiderSettingsProblem({ weakModel: 'x' }), /unknown setting "weakModel"/);
    // The agent toggle's interoperable name is agenticShim (the Aider engine
    // integration reads aiderSettings.agenticShim); no alias is accepted.
    assert.match(projectConfig.aiderSettingsProblem({ agentInterpreter: true }), /unknown setting "agentInterpreter"/);
    const proto = JSON.parse('{"__proto__": {"polluted": true}}');
    assert.match(projectConfig.aiderSettingsProblem(proto), /unknown setting "__proto__"/);
    assert.match(projectConfig.aiderSettingsProblem({ constructor: 'x' }), /unknown setting "constructor"/);
    assert.equal({}.polluted, undefined);
  });

  it('refuses a wrongly typed or out-of-range value for each key', () => {
    const cases = [
      ['apiBase', 'not a url'], ['apiBase', 'ftp://monad:11434'], ['apiBase', 'http://u:p@monad:11434'],
      ['apiBase', 'http://monad:11434\nx'], ['apiBase', ''],
      ['apiBase', ' http://monad:11434'], ['apiBase', 'http://monad:11434 '], ['apiBase', ' http://monad:11434 '],
      ['model', 'has space'], ['model', ''], ['model', 'a'.repeat(257)], ['model', 42],
      ['editorModel', 'line\nbreak'],
      ['editorEditFormat', 'whole'], ['editorEditFormat', true],
      ['architect', 'true'], ['agenticShim', 1],
      ['numCtx', 1024], ['numCtx', 2000000], ['numCtx', 65536.5], ['numCtx', '65536']
    ];
    for (const [key, value] of cases) {
      assert.ok(projectConfig.aiderSettingsProblem({ [key]: value }),
        `${key}=${JSON.stringify(value)} must be refused`);
    }
  });

  it('merges an update onto the stored block: named keys change, null removes, unnamed keys survive', () => {
    const stored = { model: 'old', weakModel: 'kept-by-hand', numCtx: 32768 };
    const merged = projectConfig.mergeAiderSettings(stored, { model: 'new', numCtx: null, architect: true });
    assert.deepEqual(merged, { model: 'new', weakModel: 'kept-by-hand', architect: true });
    assert.deepEqual(stored, { model: 'old', weakModel: 'kept-by-hand', numCtx: 32768 }, 'stored is not mutated');
  });

  it('returns null when the merge leaves nothing, or the update clears the block', () => {
    assert.equal(projectConfig.mergeAiderSettings({ model: 'x' }, { model: null }), null);
    assert.equal(projectConfig.mergeAiderSettings({ model: 'x' }, null), null);
    assert.deepEqual(projectConfig.mergeAiderSettings(undefined, { model: 'x' }), { model: 'x' });
    assert.deepEqual(projectConfig.mergeAiderSettings('garbage', { model: 'x' }), { model: 'x' });
  });

  it('reads back only known keys whose values still validate', () => {
    const config = { rules: { extensions: { aider: { ...FULL, weakModel: 'w', numCtx: 'bad' } } } };
    const expected = { ...FULL };
    delete expected.numCtx;
    assert.deepEqual(projectConfig.resolveAiderSettings(config), expected);
    assert.equal(projectConfig.resolveAiderSettings({ rules: { extensions: {} } }), null);
    assert.equal(projectConfig.resolveAiderSettings({ rules: { extensions: { aider: [] } } }), null);
    assert.equal(projectConfig.resolveAiderSettings(projectConfig.DEFAULT_PROJECT_CONFIG), null);
  });

  // #3525: `new URL()` trims before parsing, but a value saved exactly as
  // sent must be the value that was validated — a whitespace-padded apiBase
  // is refused, never silently normalized or stored.
  it('refuses a whitespace-padded apiBase rather than storing it unnormalized (#3525)', () => {
    for (const padded of [' http://monad:11434', 'http://monad:11434 ', ' http://monad:11434 ']) {
      assert.match(
        projectConfig.aiderSettingProblem('apiBase', padded),
        /must not have leading or trailing whitespace/,
        `apiBase=${JSON.stringify(padded)} must be refused`
      );
      assert.match(projectConfig.aiderSettingsProblem({ apiBase: padded }), /must not have leading or trailing whitespace/);
    }
    // The trimmed form is still a plain accepted URL.
    assert.equal(projectConfig.aiderSettingProblem('apiBase', 'http://monad:11434'), null);
  });

  it('excludes a hand-edited, already-padded apiBase from the read-back rather than showing it as saved (#3525)', () => {
    const config = { rules: { extensions: { aider: { apiBase: ' http://monad:11434 ' } } } };
    assert.equal(projectConfig.resolveAiderSettings(config), null);
  });

  it('has no default entry, so a project that never configured Aider carries no block', () => {
    assert.equal(Object.prototype.hasOwnProperty.call(
      projectConfig.DEFAULT_PROJECT_CONFIG.rules.extensions, projectConfig.AIDER_EXTENSION_KEY), false);
  });

  it('keeps a saved block across load(), which merges it over the defaults', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-aider-cfg-'));
    try {
      fs.mkdirSync(path.join(dir, '.tangleclaw'));
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'),
        JSON.stringify({ rules: { extensions: { docsParity: true, aider: FULL } } }));
      const loaded = projectConfig.load(dir);
      assert.deepEqual(loaded.rules.extensions.aider, FULL);
      assert.equal(loaded.rules.extensions.docsParity, true);
      assert.deepEqual(projectConfig.resolveAiderSettings(loaded), FULL);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('project-config — Aider block consistency (#3436, PRR-A B1)', () => {
  it('refuses an edit format with no editor model, and accepts it with one', () => {
    const p = projectConfig.aiderSettingsConsistencyProblem;
    assert.match(p({ editorEditFormat: 'udiff' }), /editorEditFormat needs an editorModel/);
    assert.match(p({ editorEditFormat: 'udiff', editorModel: null }), /needs an editorModel/);
    assert.match(p({ editorEditFormat: 'udiff', editorModel: '   ' }), /needs an editorModel/);
    assert.equal(p({ editorEditFormat: 'udiff', editorModel: 'ollama_chat/x:1' }), null);
    assert.equal(p({ editorModel: 'ollama_chat/x:1' }), null, 'an editor model alone is fine');
    assert.equal(p({ model: 'm' }), null);
    assert.equal(p(null), null, 'no block is consistent');
  });

  it('judges the merged result, so clearing the editor model under a stored format is caught', () => {
    const stored = { editorModel: 'ollama_chat/x:1', editorEditFormat: 'udiff' };
    const merged = projectConfig.mergeAiderSettings(stored, { editorModel: null });
    assert.match(projectConfig.aiderSettingsConsistencyProblem(merged), /needs an editorModel/);
    const both = projectConfig.mergeAiderSettings(stored, { editorModel: null, editorEditFormat: null });
    assert.equal(projectConfig.aiderSettingsConsistencyProblem(both), null);
  });
});

describe('project-config — lifecyclePolicy (#3604, Charter R2.8, Architect Ruling A3604-1)', () => {
  it('defaults to null, and carries no enabled key: the policy is default-enforced, never a per-project opt-out', () => {
    assert.equal(projectConfig.DEFAULT_PROJECT_CONFIG.lifecyclePolicy, null);
    assert.ok(!Object.prototype.hasOwnProperty.call(projectConfig.LIFECYCLE_POLICY_DEFAULTS, 'enabled'));
  });

  it('missing or null resolves to the enforced defaults with no warnings', () => {
    const missing = projectConfig.resolveLifecyclePolicy({});
    const nullBlock = projectConfig.resolveLifecyclePolicy({ lifecyclePolicy: null });
    const noConfigAtAll = projectConfig.resolveLifecyclePolicy(null);
    for (const out of [missing, nullBlock, noConfigAtAll]) {
      assert.equal(out.roleRefreshIntervalMinutes, 480);
      assert.equal(out.roleRefreshIntervalMs, 480 * 60_000);
      assert.equal(out.lowContextRemainingPct, 12);
      assert.equal(out.deferralMaxMinutes, 60);
      assert.equal(out.deferralMaxMs, 60 * 60_000);
      assert.deepEqual(out.warnings, []);
      assert.deepEqual(out.sources, {
        roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default'
      });
    }
  });

  it('accepts a valid override for every setting', () => {
    const out = projectConfig.resolveLifecyclePolicy({
      lifecyclePolicy: { roleRefreshIntervalMinutes: 120, lowContextRemainingPct: 20, deferralMaxMinutes: 30 }
    });
    assert.equal(out.roleRefreshIntervalMinutes, 120);
    assert.equal(out.roleRefreshIntervalMs, 120 * 60_000);
    assert.equal(out.lowContextRemainingPct, 20);
    assert.equal(out.deferralMaxMinutes, 30);
    assert.equal(out.deferralMaxMs, 30 * 60_000);
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.sources, {
      roleRefreshIntervalMinutes: 'lifecyclePolicy', lowContextRemainingPct: 'lifecyclePolicy', deferralMaxMinutes: 'lifecyclePolicy'
    });
  });

  it('a block that is not a plain object is ignored whole, falling back to every default', () => {
    for (const bad of ['nope', 42, true, ['array'], undefined]) {
      if (bad === undefined) continue; // undefined already covered by the missing-key case
      const out = projectConfig.resolveLifecyclePolicy({ lifecyclePolicy: bad });
      assert.equal(out.roleRefreshIntervalMinutes, 480);
      assert.equal(out.lowContextRemainingPct, 12);
      assert.equal(out.deferralMaxMinutes, 60);
      assert.equal(out.warnings.length, 1);
      assert.match(out.warnings[0], /is not an object; using the enforced defaults/);
    }
  });

  it('an out-of-range or wrong-type value for one setting falls back to that setting default only, never disabling the rest', () => {
    const out = projectConfig.resolveLifecyclePolicy({
      lifecyclePolicy: { roleRefreshIntervalMinutes: 999999, lowContextRemainingPct: 20, deferralMaxMinutes: 'soon' }
    });
    assert.equal(out.roleRefreshIntervalMinutes, 480, 'out of range falls back to default');
    assert.equal(out.sources.roleRefreshIntervalMinutes, 'invalid');
    assert.equal(out.lowContextRemainingPct, 20, 'the valid sibling setting is unaffected');
    assert.equal(out.deferralMaxMinutes, 60, 'wrong type falls back to default');
    assert.equal(out.sources.deferralMaxMinutes, 'invalid');
    assert.equal(out.warnings.length, 2);
    assert.match(out.warnings.join(' '), /999999/, 'a number is safe to show verbatim (no control characters)');
    assert.doesNotMatch(out.warnings.join(' '), /soon/, 'a string value is described, never quoted verbatim, since it may carry control characters');
  });

  it('an unknown key is ignored and warned about, without affecting any recognized setting', () => {
    const out = projectConfig.resolveLifecyclePolicy({
      lifecyclePolicy: { roleRefreshIntervalMinutes: 90, notARealSetting: true }
    });
    assert.equal(out.roleRefreshIntervalMinutes, 90);
    assert.ok(out.warnings.some((w) => /not a setting and is ignored/.test(w)));
  });

  it('a prototype-polluting shape resolves fail-safe to the enforced defaults and never touches Object.prototype', () => {
    const hostile = JSON.parse('{"lifecyclePolicy": {"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}}}');
    const out = projectConfig.resolveLifecyclePolicy(hostile);
    assert.equal(out.roleRefreshIntervalMinutes, 480);
    assert.equal(out.lowContextRemainingPct, 12);
    assert.equal(out.deferralMaxMinutes, 60);
    assert.equal(({}).polluted, undefined, 'Object.prototype must be untouched');
    assert.equal(Object.getPrototypeOf({}), Object.prototype, 'the global prototype chain must be untouched');
  });

  it('lifecyclePolicyProblem names each setting individually', () => {
    assert.equal(projectConfig.lifecyclePolicyProblem('roleRefreshIntervalMinutes', 480), null);
    assert.match(projectConfig.lifecyclePolicyProblem('roleRefreshIntervalMinutes', 0), /between 30 and 10080/);
    assert.equal(projectConfig.lifecyclePolicyProblem('lowContextRemainingPct', 12), null);
    assert.match(projectConfig.lifecyclePolicyProblem('lowContextRemainingPct', 99), /between 1 and 50/);
    assert.equal(projectConfig.lifecyclePolicyProblem('deferralMaxMinutes', 60), null);
    assert.match(projectConfig.lifecyclePolicyProblem('deferralMaxMinutes', 2), /between 5 and 1440/);
    assert.match(projectConfig.lifecyclePolicyProblem('somethingElse', 1), /is not a lifecyclePolicy setting/);
  });
});
