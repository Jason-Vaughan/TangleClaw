'use strict';

/*
 * #3436 — the Aider local-host / dual-model settings card in the project
 * settings modal (`public/ui.js`).
 *
 * The card's functions are RUN here in a vm with the shared mini DOM, not
 * matched as source text: a render that throws, mis-escapes a value, or
 * reads a field the server would refuse is only visible by running it. The
 * presets and the save patch are also fed through the server's own
 * validator (`lib/project-config.js`), so the card cannot offer a value the
 * PATCH route then refuses. The route's save-and-reload round trip itself is
 * covered in `test/api-projects.test.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeDocument } = require('./_mini-dom');
const { liftDeclaration } = require('./helpers/lift');
const projectConfig = require('../lib/project-config');

const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

const CARD_FIELDS = [
  'settingsAiderCard', 'settingsAiderApiBase', 'settingsAiderArchitect', 'settingsAiderModel',
  'settingsAiderModelLabel', 'settingsAiderEditorFields', 'settingsAiderEditorModel',
  'settingsAiderEditorEditFormat', 'settingsAiderNumCtx', 'settingsAiderAgenticShim'
];

const FULL = {
  apiBase: 'http://monad:11434',
  model: 'ollama_chat/deepseek-r1:32b',
  editorModel: 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0',
  editorEditFormat: 'editor-diff',
  architect: true,
  numCtx: 65536,
  agenticShim: true
};

/**
 * The constants block the card's functions close over: everything from the
 * presets table up to the render function. Sliced rather than lifted one by
 * one, so a constant added to the block is never missing here.
 * @returns {string} Source of the constants
 */
function constantsSource() {
  const start = UI_SRC.indexOf('const AIDER_PRESETS = ');
  const end = UI_SRC.indexOf('function renderAiderSettingsHtml');
  assert.ok(start > -1 && end > start, 'the Aider constants must sit directly before renderAiderSettingsHtml');
  return UI_SRC.slice(start, end);
}

/**
 * A vm context holding the card's functions over a mini DOM.
 * @param {string[]} [ids] - Element ids to pre-create (the card's inputs)
 * @returns {{ctx: object, doc: object}}
 */
function load(ids = []) {
  const { doc } = makeDocument(['settingsAiderContainer', ...ids]);
  const ctx = {
    document: doc,
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  };
  vm.createContext(ctx);
  // `const` declarations stay script-scoped in a vm, so the functions are
  // evaluated in the same script as the constants they read.
  const fns = [
    'function renderAiderSettingsHtml', 'function readAiderSettingsForm', 'function normalizeAiderForm(',
    'function aiderFormFromSettings(', 'function aiderSettingsPatch(',
    'function applyAiderPreset', 'function syncAiderEditorFields', 'function renderAiderSettings('
  ].map((d) => liftDeclaration(UI_SRC, d)).join('\n');
  vm.runInContext(`${constantsSource()}\n${fns}\n
    this.AIDER_PRESETS = AIDER_PRESETS;
    this.renderAiderSettingsHtml = renderAiderSettingsHtml;
    this.readAiderSettingsForm = readAiderSettingsForm;
    this.aiderSettingsPatch = aiderSettingsPatch;
    this.aiderFormFromSettings = aiderFormFromSettings;
    this.applyAiderPreset = applyAiderPreset;
    this.renderAiderSettings = renderAiderSettings;`, ctx);
  return { ctx, doc };
}

/**
 * Set the card's inputs to `values`, as a rendered card would hold them.
 * @param {object} doc - Mini document
 * @param {object} values - Settings-shaped values; null reads as blank
 * @returns {void}
 */
function fillForm(doc, values) {
  const v = (x) => (x === null || x === undefined ? '' : String(x));
  doc.getElementById('settingsAiderApiBase').value = v(values.apiBase);
  doc.getElementById('settingsAiderModel').value = v(values.model);
  doc.getElementById('settingsAiderEditorModel').value = v(values.editorModel);
  doc.getElementById('settingsAiderEditorEditFormat').value = v(values.editorEditFormat);
  doc.getElementById('settingsAiderNumCtx').value = v(values.numCtx);
  doc.getElementById('settingsAiderArchitect').checked = values.architect === true;
  doc.getElementById('settingsAiderAgenticShim').checked = values.agenticShim !== false;
}

describe('Aider settings card markup (#3436)', () => {
  it('renders an unconfigured project with architect off, agent on, editor fields hidden and every preset', () => {
    const { ctx } = load();
    const html = ctx.renderAiderSettingsHtml(null);
    assert.match(html, /id="settingsAiderArchitect" aria-describedby="settingsAiderArchitectHint">/,
      'architect mode starts unchecked');
    assert.match(html, /id="settingsAiderEditorEditFormat" aria-describedby="settingsAiderEditorEditFormatHint" disabled>/,
      'with no editor model the edit format is disabled');
    assert.match(html, /id="settingsAiderAgenticShim" checked>/);
    assert.match(html, /id="settingsAiderEditorFields" hidden>/);
    assert.match(html, /Primary model/);
    // The endpoint is a general API base, used for Ollama only on an Ollama
    // model or port — not described as OLLAMA_API_BASE everywhere.
    assert.match(html, /API base \(local \/ LAN model host\)/);
    assert.doesNotMatch(html, /OLLAMA_API_BASE/);
    assert.match(html, /<code>ollama\/<\/code> or <code>ollama_chat\/<\/code>, or the endpoint uses port 11434/);
    assert.match(html, /explicit <code>ollamaApiBase<\/code>[^<]*is the authoritative separate Ollama route/);
    for (const p of ctx.AIDER_PRESETS) {
      assert.ok(html.includes(`data-aider-preset="${p.id}"`), p.id);
    }
    assert.equal(ctx.AIDER_PRESETS.length, 4);
    assert.doesNotMatch(html, /selected/, 'no format or context window is chosen until the operator chooses one');
  });

  it('renders saved settings back into every field', () => {
    const { ctx } = load();
    const html = ctx.renderAiderSettingsHtml(FULL);
    assert.match(html, /id="settingsAiderApiBase"[^>]*value="http:\/\/monad:11434"/);
    assert.match(html, /id="settingsAiderModel"[^>]*value="ollama_chat\/deepseek-r1:32b"/);
    assert.match(html, /id="settingsAiderEditorModel"[^>]*value="ollama_chat\/qwen2.5-coder:32b-instruct-q8_0"/);
    assert.match(html, /<option value="editor-diff" selected>/);
    assert.match(html, /<option value="65536" selected>/);
    assert.match(html, /id="settingsAiderArchitect" checked aria-describedby="settingsAiderArchitectHint">/);
    assert.match(html, /id="settingsAiderEditorEditFormat" aria-describedby="settingsAiderEditorEditFormatHint">/,
      'with an editor model the edit format is enabled');
    assert.match(html, /id="settingsAiderEditorFields">/, 'architect on shows the editor fields');
    assert.match(html, /Architect model/);
  });

  it('escapes every text value, so a hand-edited model or host renders as text', () => {
    const { ctx } = load();
    const hostile = '"><img src=x onerror=alert(1)>';
    const html = ctx.renderAiderSettingsHtml({ apiBase: hostile, model: hostile, editorModel: hostile });
    assert.doesNotMatch(html, /<img/);
    assert.equal((html.match(/&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/g) || []).length, 3);
  });

  it('keeps a saved context window the list does not offer, selected, so saving never changes it', () => {
    const { ctx } = load();
    const html = ctx.renderAiderSettingsHtml({ numCtx: 16384 });
    assert.match(html, /<option value="16384" selected>16,384 tokens<\/option>/);
  });

  it('offers exactly the edit formats the server accepts', () => {
    const { ctx } = load();
    const html = ctx.renderAiderSettingsHtml(null);
    const offered = [...html.matchAll(/<option value="(editor-[a-z]+|udiff)"/g)].map((m) => m[1]);
    assert.deepEqual(offered, [...projectConfig.AIDER_EDITOR_EDIT_FORMATS]);
  });
});

describe('Aider settings card visibility (#3436)', () => {
  it('shows the card only while the engine dropdown is Aider, and empties it on a switch away', () => {
    const { ctx, doc } = load();
    const container = doc.getElementById('settingsAiderContainer');
    ctx.renderAiderSettings('aider', FULL);
    assert.match(container.innerHTML, /id="settingsAiderCard"/);
    assert.equal(typeof container.onclick, 'function');
    ctx.renderAiderSettings('claude', FULL);
    assert.equal(container.innerHTML, '');
    assert.equal(container.onclick, null);
    ctx.renderAiderSettings('aider', null);
    assert.match(container.innerHTML, /id="settingsAiderCard"/);
  });

  it('toggles the editor fields with the architect checkbox', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    ctx.renderAiderSettings('aider', null);
    const container = doc.getElementById('settingsAiderContainer');
    const architect = doc.getElementById('settingsAiderArchitect');
    architect.checked = true;
    container.onchange({ target: architect });
    assert.equal(doc.getElementById('settingsAiderEditorFields').hidden, false);
    assert.match(doc.getElementById('settingsAiderModelLabel').innerHTML, /Architect model/);
    architect.checked = false;
    container.onchange({ target: architect });
    assert.equal(doc.getElementById('settingsAiderEditorFields').hidden, true);
    assert.match(doc.getElementById('settingsAiderModelLabel').innerHTML, /Primary model/);
  });
});

describe('Aider settings card form and save patch (#3436, PRR-A selective patch)', () => {
  /**
   * The modal-open baseline for a project whose settings read `saved`, as
   * openSettings records it.
   * @param {object} ctx - Loaded card context
   * @param {object|null} saved - The project's aiderSettings
   * @returns {object} The baseline
   */
  const baseline = (ctx, saved) => ctx.aiderFormFromSettings(saved);
  const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  it('reads nothing when the card is not rendered, so a non-Aider save sends no Aider block', () => {
    const { ctx } = load();
    assert.equal(ctx.readAiderSettingsForm(), null);
    assert.equal(ctx.aiderSettingsPatch(baseline(ctx, FULL), null), undefined);
  });

  it('reads the inputs back as typed settings, blanks as null', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { ...FULL, editorModel: '   ', editorEditFormat: '' });
    doc.getElementById('settingsAiderApiBase').value = '  http://monad:11434  ';
    assert.deepEqual({ ...ctx.readAiderSettingsForm() }, { ...FULL, editorModel: null, editorEditFormat: null });
  });

  it('sends nothing for an untouched card, configured or not', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { architect: false, agenticShim: true });
    assert.equal(ctx.aiderSettingsPatch(null, ctx.readAiderSettingsForm()), undefined,
      'opening and saving an unconfigured Aider project writes no block');
    fillForm(doc, FULL);
    assert.equal(ctx.aiderSettingsPatch(baseline(ctx, FULL), ctx.readAiderSettingsForm()), undefined,
      'an unrelated save on a configured project omits the Aider block entirely');
  });

  it('REGRESSION: a stale modal never overwrites fresher saved settings (cached M1, persisted M2, unrelated save)', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    const m1 = { ...FULL, model: 'ollama_chat/m1:1' };
    const m2 = { ...FULL, model: 'ollama_chat/m2:1', numCtx: 131072 };
    // The modal opens from a cached list still holding M1 (the server has M2),
    // and the operator changes only a tag, so the card reads exactly as M1.
    fillForm(doc, m1);
    const patch = ctx.aiderSettingsPatch(baseline(ctx, m1), ctx.readAiderSettingsForm());
    assert.equal(patch, undefined, 'no Aider block is sent, so nothing stale is written');
    assert.deepEqual(projectConfig.mergeAiderSettings(m2, {}), m2, 'the stored M2 survives the save');
  });

  it('a stale modal sends only the one setting the operator changed, so the rest of the fresher block survives', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    const m1 = { ...FULL, model: 'ollama_chat/m1:1' };
    const m2 = { ...FULL, model: 'ollama_chat/m2:1', numCtx: 131072, apiBase: 'http://m2-host:11434' };
    fillForm(doc, { ...m1, editorModel: 'ollama_chat/new-editor:1' });
    const patch = plain(ctx.aiderSettingsPatch(baseline(ctx, m1), ctx.readAiderSettingsForm()));
    assert.deepEqual(patch, { editorModel: 'ollama_chat/new-editor:1' });
    assert.deepEqual(projectConfig.mergeAiderSettings(m2, patch), { ...m2, editorModel: 'ollama_chat/new-editor:1' });
  });

  it('sends each single-field change on its own, with null for a cleared one', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    for (const [field, value] of [['apiBase', 'http://other:11434'], ['model', 'ollama_chat/qwen2.5:72b'],
      ['numCtx', null], ['numCtx', 32768], ['agenticShim', false], ['apiBase', null]]) {
      fillForm(doc, { ...FULL, [field]: value });
      assert.deepEqual(plain(ctx.aiderSettingsPatch(baseline(ctx, FULL), ctx.readAiderSettingsForm())),
        { [field]: value }, `${field} -> ${value}`);
    }
  });

  it('turning architect mode off clears the editor model and format even when the baseline already had them unset', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    // The baseline has architect on but no editor settings (the stored block
    // may still carry some); turning it off must clear them explicitly.
    const base = { ...FULL, editorModel: null, editorEditFormat: null };
    fillForm(doc, { ...base, architect: false });
    assert.deepEqual(plain(ctx.aiderSettingsPatch(baseline(ctx, base), ctx.readAiderSettingsForm())),
      { architect: false, editorModel: null, editorEditFormat: null });
  });

  it('turning architect mode on from unset sends it with the editor settings typed', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { architect: true, editorModel: 'ollama_chat/e:1', editorEditFormat: 'udiff' });
    assert.deepEqual(plain(ctx.aiderSettingsPatch(null, ctx.readAiderSettingsForm())),
      { architect: true, editorModel: 'ollama_chat/e:1', editorEditFormat: 'udiff' });
  });

  it('clearing the editor model also clears the format, even when the baseline format was already unset', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    const base = { ...FULL, editorEditFormat: null };
    fillForm(doc, { ...base, editorModel: null });
    assert.deepEqual(plain(ctx.aiderSettingsPatch(baseline(ctx, base), ctx.readAiderSettingsForm())),
      { editorModel: null, editorEditFormat: null });
  });

  it('clears saved settings when the operator resets the card to its defaults', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { architect: false, agenticShim: true });
    const patch = plain(ctx.aiderSettingsPatch(baseline(ctx, FULL), ctx.readAiderSettingsForm()));
    assert.deepEqual(projectConfig.mergeAiderSettings(FULL, patch), { architect: false, agenticShim: true });
  });

  it('builds a patch the server validator accepts, and that merges back to what the form shows', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, FULL);
    const patch = plain(ctx.aiderSettingsPatch(null, ctx.readAiderSettingsForm()));
    assert.equal(projectConfig.aiderSettingsProblem(patch), null);
    // The agent toggle is on by default, so leaving it on is not a change.
    const { agenticShim, ...written } = FULL;
    assert.equal(agenticShim, true);
    assert.deepEqual(projectConfig.mergeAiderSettings(null, patch), written);
    // A hand-edited key the card does not show survives the save.
    assert.deepEqual(projectConfig.mergeAiderSettings({ weakModel: 'w' }, patch), { weakModel: 'w', ...written });
  });

  it('the baseline reads saved settings as the card renders them (trimmed, defaults applied, rules normalized)', () => {
    const { ctx } = load();
    assert.deepEqual({ ...ctx.aiderFormFromSettings(null) }, {
      apiBase: null, model: null, editorModel: null, editorEditFormat: null,
      architect: false, numCtx: null, agenticShim: true
    });
    assert.deepEqual({ ...ctx.aiderFormFromSettings({ architect: false, editorModel: 'e', editorEditFormat: 'udiff' }) }.editorModel,
      null, 'editor settings under architect off are not part of the baseline');
  });
});

describe('Aider hardware presets (#3436)', () => {
  it('fills the model fields and context window, and leaves the host and agent toggle alone', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { apiBase: 'http://monad:11434', agenticShim: false });
    assert.equal(ctx.applyAiderPreset('dual-architect'), true);
    const form = ctx.readAiderSettingsForm();
    assert.equal(form.architect, true);
    assert.equal(form.model, 'ollama_chat/deepseek-r1:32b');
    assert.equal(form.editorModel, 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0');
    assert.equal(form.editorEditFormat, 'editor-diff');
    assert.equal(form.numCtx, 65536);
    assert.equal(form.apiBase, 'http://monad:11434');
    assert.equal(form.agenticShim, false);
    assert.equal(doc.getElementById('settingsAiderEditorFields').hidden, false);
  });

  it('clears the editor model when a single-model preset follows the dual-model one', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, {});
    ctx.applyAiderPreset('dual-architect');
    ctx.applyAiderPreset('agentic');
    const form = ctx.readAiderSettingsForm();
    assert.equal(form.architect, false);
    assert.equal(form.editorModel, null);
    assert.equal(form.editorEditFormat, null);
    assert.equal(form.numCtx, 131072);
    assert.equal(doc.getElementById('settingsAiderEditorFields').hidden, true);
  });

  it('applies on a click anywhere inside a preset button, and ignores an unknown id', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, {});
    ctx.renderAiderSettings('aider', null);
    const container = doc.getElementById('settingsAiderContainer');
    const btn = { getAttribute: () => 'heavy-dense' };
    container.onclick({ target: { closest: (sel) => (sel === '[data-aider-preset]' ? btn : null) } });
    assert.equal(ctx.readAiderSettingsForm().model, 'ollama_chat/qwen2.5:72b-instruct-q6_K');
    assert.equal(ctx.applyAiderPreset('no-such-preset'), false);
  });

  it('every preset produces settings the server accepts', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    for (const p of ctx.AIDER_PRESETS) {
      fillForm(doc, { apiBase: 'http://localhost:11434' });
      ctx.applyAiderPreset(p.id);
      const plain = JSON.parse(JSON.stringify(ctx.readAiderSettingsForm()));
      assert.equal(projectConfig.aiderSettingsProblem(plain), null, p.id);
      assert.match(plain.model, /^ollama_chat\//, `${p.id} uses Aider's Ollama chat prefix`);
    }
  });
});

describe('Aider settings card wiring in the settings modal (#3436)', () => {
  it('places the card in the engine section, renders it on open, and re-renders on an engine switch', () => {
    const open = liftDeclaration(UI_SRC, 'function openSettings');
    assert.match(open, /<div id="settingsAiderContainer"><\/div>/);
    assert.match(open, /settingsAiderBaseline = aiderFormFromSettings\(aiderFormNow\);\s*renderAiderSettings\(initialSelection\.engine, aiderFormNow\)/,
      'the baseline is recorded once, when the modal opens');
    assert.doesNotMatch(liftDeclaration(UI_SRC, 'function renderAiderSettings('), /settingsAiderBaseline/,
      'an engine-switch re-render never moves the baseline');
    assert.match(liftDeclaration(UI_SRC, 'function closeSettings'), /settingsAiderBaseline = null;/);
    assert.match(open, /aiderFormNow = readAiderSettingsForm\(\) \|\| aiderFormNow;\s*renderAiderSettings\(e\.target\.value, aiderFormNow\)/);
  });

  it('sends the patch under rules.extensions.aider through the save', () => {
    const save = liftDeclaration(UI_SRC, 'async function doSaveSettings');
    assert.match(save, /aiderSettingsPatch\(settingsAiderBaseline, readAiderSettingsForm\(\)\)/);
    assert.match(save, /body\.rules = \{ extensions: \{ aider: aiderPatch \} \}/);
  });
});

describe('Aider editor model, edit format and architect mode stay consistent (#3436, PRR-A B1/W1)', () => {
  it('names each rule in a hint the control points at, so assistive tech reads it with the control', () => {
    const { ctx } = load();
    const html = ctx.renderAiderSettingsHtml(null);
    assert.match(html, /id="settingsAiderArchitectHint">When off, Aider runs one model, and the editor model and format are hidden and not saved\.</);
    assert.match(html, /id="settingsAiderEditorEditFormatHint">[^<]*needs an editor model[^<]*disabled and not saved\.</);
  });

  it('never sends an edit format without an editor model, even when one is selected', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { ...FULL, editorModel: null, editorEditFormat: 'udiff' });
    const patch = JSON.parse(JSON.stringify(ctx.aiderSettingsPatch(ctx.aiderFormFromSettings(FULL), ctx.readAiderSettingsForm())));
    assert.equal(patch.editorModel, null);
    assert.equal(patch.editorEditFormat, null, 'a stale format is cleared, not submitted');
    assert.equal(projectConfig.aiderSettingsProblem(patch), null);
    assert.equal(projectConfig.aiderSettingsConsistencyProblem(projectConfig.mergeAiderSettings(FULL, patch)), null,
      'the server would accept what the card sends');
  });

  it('sends the editor model and format as cleared while architect mode is off, so a single-model save is never read as architect mode', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { ...FULL, architect: false });
    const patch = JSON.parse(JSON.stringify(ctx.aiderSettingsPatch(ctx.aiderFormFromSettings(FULL), ctx.readAiderSettingsForm())));
    assert.equal(patch.architect, false);
    assert.equal(patch.editorModel, null);
    assert.equal(patch.editorEditFormat, null);
    const saved = projectConfig.mergeAiderSettings(FULL, patch);
    assert.equal('editorModel' in saved || 'editorEditFormat' in saved, false,
      'the saved block carries no editor settings without architect mode');
  });

  it('a typed-but-unchecked architect draft on an unconfigured project still writes nothing', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, { architect: false, editorModel: 'ollama_chat/x:1', editorEditFormat: 'udiff' });
    assert.equal(ctx.aiderSettingsPatch(null, ctx.readAiderSettingsForm()), undefined);
  });

  it('enables the edit format only while an editor model is typed, live', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    ctx.renderAiderSettings('aider', null);
    const container = doc.getElementById('settingsAiderContainer');
    const editor = doc.getElementById('settingsAiderEditorModel');
    const format = doc.getElementById('settingsAiderEditorEditFormat');
    doc.getElementById('settingsAiderArchitect').checked = true;
    editor.value = 'ollama_chat/qwen2.5-coder:32b-instruct-q8_0';
    container.oninput({ target: editor });
    assert.equal(format.disabled, false);
    editor.value = '   ';
    container.oninput({ target: editor });
    assert.equal(format.disabled, true);
  });

  it('a preset with an editor model enables the format; one without disables it', () => {
    const { ctx, doc } = load(CARD_FIELDS);
    fillForm(doc, {});
    ctx.applyAiderPreset('dual-architect');
    assert.equal(doc.getElementById('settingsAiderEditorEditFormat').disabled, false);
    ctx.applyAiderPreset('single-fast');
    assert.equal(doc.getElementById('settingsAiderEditorEditFormat').disabled, true);
  });
});
