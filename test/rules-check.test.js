'use strict';

/*
 * #4424 — do the rule files on disk hold the rules in force? A session acts on
 * the answer, so the cases here hold it to one thing above all: it says "match"
 * only when every file a registered hook prints holds exactly the rules in
 * force, and says "unknown" where it cannot judge. The files are made by the
 * functions the launch and the refresh use. The route is asked over HTTP on the
 * real server by callers with real launch bindings.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

/**
 * The tmux every part of the product finds in this process: it writes each call
 * down and refuses. It is there before the product is loaded, so not even a
 * question at load time reaches the real one.
 */
const REFUSED = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4424-tmux-'));
fs.writeFileSync(path.join(REFUSED, 'calls'), '');
fs.writeFileSync(path.join(REFUSED, 'tmux'), `#!/bin/sh\necho "$*" >> '${REFUSED}/calls'\nexit 1\n`);
fs.chmodSync(path.join(REFUSED, 'tmux'), 0o755);
process.env.PATH = `${REFUSED}:${process.env.PATH}`;
// It stays first in PATH until the process ends: what a failed test left running may still ask after the last
// clean-up. Every such late call is shown before the folder goes.
let callsBefore = 0;
after(() => { callsBefore = refusedCalls().length; });
process.on('exit', () => {
  for (const call of refusedCalls().slice(callsBefore)) fs.writeSync(2, `late tmux call, refused: ${call}\n`);
  fs.rmSync(REFUSED, { recursive: true, force: true });
});

/** @returns {string[]} The calls the refusing tmux wrote down. */
function refusedCalls() {
  return fs.readFileSync(path.join(REFUSED, 'calls'), 'utf8').split('\n').filter(Boolean);
}

const store = require('../lib/store');
const tmux = require('../lib/tmux');
const advisor = require('../lib/advisor');
const engines = require('../lib/engines');
const channel = require('../lib/session-rules-channel');
const refresh = require('../lib/session-rules-refresh');
const guard = require('../lib/launch-binding-guard');
const master = require('../lib/master');
const { ruleSetDigest } = require('../lib/rule-label');
const { checkRuleFiles, answerLine } = require('../lib/rules-check');
const { createServer } = require('../server');
const { bindProject, sendAs } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

const NOW = new Date('2026-12-28T04:36:10.123Z');
const EARLIER = new Date('2026-12-27T10:00:00.000Z');
const LATER = new Date('2026-12-27T11:00:00.500Z');
/** What a mismatch says when nothing of a kind differs. */
const NOTHING = Object.freeze({ result: 'mismatch', at: '04:36:10', missing: [], changed: [], stale: [], omitted: [], files: [], mixed: false });

let tmpBase;
let budget;
let project;
let seq = 0;
const realInstallRoot = engines._internal.canonicalInstallRoot;

before(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4424-'));
  store._setBasePath(path.join(tmpBase, 'store'));
  store.init();
  engines._internal.canonicalInstallRoot = () => path.join(tmpBase, 'install');
  budget = channel.resolveChannelBudget(store.engines.get('claude'));
});
after(() => {
  engines._internal.canonicalInstallRoot = realInstallRoot;
  store.close();
  fs.rmSync(tmpBase, { recursive: true, force: true });
});
beforeEach(() => { project = makeProject(); });

/** @returns {object} The row of a fresh Claude project with its own directory. */
function makeProject() {
  seq += 1;
  const dir = path.join(tmpBase, `proj-${seq}`);
  fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
  return store.projects.create({ name: `rules-check-${seq}`, path: dir, engine: 'claude' });
}

/**
 * Put a startup rule in force, as the operator does.
 * @param {string} content
 * @returns {number} Its id.
 */
function addRule(content) {
  return store.sessionRules.create({ content, projectId: project.id }).id;
}

/** @returns {object[]} The project's rules in force. */
function inForce() {
  return store.sessionRules.listActiveForProject(project.id);
}

/** The project's two settings files: the one the hook sync writes, and the one it shares with everybody. */
const LOCAL = 'settings.local.json';
const SHARED = 'settings.json';

/**
 * @param {string} name - LOCAL or SHARED.
 * @returns {string} Its path.
 */
function settingsFile(name) {
  return path.join(project.path, '.claude', name);
}

/**
 * @param {string} name - LOCAL or SHARED.
 * @param {any} settings - What it says.
 */
function writeSettings(name, settings) {
  fs.mkdirSync(path.join(project.path, '.claude'), { recursive: true });
  fs.writeFileSync(settingsFile(name), JSON.stringify(settings));
}

/**
 * The command of a hook, as the sync writes it for this file's install.
 * @param {string} script - What follows the folder of the hooks.
 * @returns {string}
 */
function command(script) {
  return `'${path.join(tmpBase, 'install')}'/data/hooks/${script}`;
}

/**
 * An entry with one hook, as the sync writes it.
 * @param {string} text - The command.
 * @param {object} [hook] - Other fields for the hook.
 * @param {object} [entry] - Other fields for the entry.
 * @returns {object}
 */
function entryOf(text, hook = {}, entry = {}) {
  return { matcher: 'startup|clear|compact', hooks: [{ type: 'command', command: text, statusMessage: 'Working...', ...hook }], ...entry };
}

/**
 * Register entries between the hooks that are always there and print no rules.
 * @param {object[]} entries
 */
function registerEntries(entries) {
  writeSettings(LOCAL, { hooks: { SessionStart: [
    entryOf(command('sessionstart-prime-claude.sh')), entryOf('echo operator-hook 7'), ...entries, entryOf(command('sessionstart-verify-rules-claude.sh'))
  ] } });
}

/**
 * Register rules hooks with the given numbers.
 * @param {number[]} numbers
 */
function registerHooks(numbers) {
  registerEntries(numbers.map((n) => entryOf(command(`sessionstart-rules-claude.sh ${n}`))));
}

/**
 * @param {number} count
 * @returns {number[]} 1 to count.
 */
function upTo(count) {
  return Array.from({ length: count }, (_, i) => i + 1);
}

/**
 * Write the files a launch writes for the rules in force, with one hook each.
 * @returns {number} How many files.
 */
function launchFiles() {
  const rules = inForce();
  const shards = channel.buildShards(rules, budget);
  channel.writeShards(project.path, shards, rules.length);
  registerHooks(upTo(shards.length));
  return shards.length;
}

/**
 * Rewrite the files as a rule change does.
 * @param {Date} now
 */
function refreshFiles(now) {
  assert.equal(refresh.refreshProjectRules(project.id, { now }).status, 'refreshed');
}

/**
 * @param {number} n - File number.
 * @returns {string} Its path.
 */
function file(n) {
  return channel.shardPath(project.path, n);
}

/**
 * Change the block inside a rule file and wrap it again, so that only the block differs.
 * @param {number} n - File number.
 * @param {function(string): string} change
 */
function changeBlock(n, change) {
  const text = JSON.parse(fs.readFileSync(file(n), 'utf8')).hookSpecificOutput.additionalContext;
  const changed = change(text);
  assert.notEqual(changed, text, 'the change must reach the block');
  fs.writeFileSync(file(n), channel.renderShardPayload(changed));
}

/** @returns {object} What the check says now. */
function check() {
  return checkRuleFiles(project, NOW);
}

/** @returns {object} What a match says for the rules in force. */
function matchOfAll() {
  const rules = inForce();
  return {
    result: 'match', at: '04:36:10', ruleIds: rules.map((r) => r.id).sort((a, b) => a - b),
    digest: ruleSetDigest(rules.map((r) => r.content)).slice(0, 12)
  };
}

/**
 * Run something while TangleClaw ships other engine profiles than the installed
 * ones, as after an update no profile was read since. Both folders are put back.
 * @param {function(string, string): any} work - Given the installed and the
 *   shipped Claude profile, as paths. The shipped one takes 1,000 characters fewer.
 * @returns {Promise<void>}
 */
async function afterAnUpdate(work) {
  const installed = path.join(store._getBasePath(), 'engines', 'claude.json');
  const folder = fs.mkdtempSync(path.join(tmpBase, 'shipped-'));
  fs.cpSync(path.join(__dirname, '..', 'data', 'engines'), folder, { recursive: true });
  const shipped = path.join(folder, 'claude.json');
  const profile = JSON.parse(fs.readFileSync(shipped, 'utf8'));
  profile.capabilities.startupInjection.maxChars -= 1000;
  fs.writeFileSync(shipped, JSON.stringify(profile));
  store.engines._setBundledEnginesDirForTesting(folder);
  try {
    await work(installed, shipped);
  } finally {
    store.engines._resetBundledEnginesDirForTesting();
    fs.rmSync(installed, { recursive: true, force: true });
    store.engines.syncBundled();
  }
}

/** Texts that JSON, a shell or a line-based reader could trip over. */
const AWKWARD = Object.freeze([
  'Two lines.\n\nAnd "a quote", a back\\slash, `code` and $HOME.',
  'Größe — über 100 €, 規則, 🦀',
  '- a list\n- in a rule\n**Rules in force: 99. Not carried in this block: Rule #1.**'
]);

/** Add six rules that need more than one file. @returns {number[]} Their ids. */
function addLongRules() {
  return upTo(6).map((i) => addRule(`long rule ${i} ${'y'.repeat(3000)}`));
}

describe('rule files that hold the rules in force match (#4424)', () => {
  it('as a launch writes them, one file and several', () => {
    addRule('be kind');
    addRule('be brief');
    assert.equal(launchFiles(), 1);
    assert.deepEqual(check(), matchOfAll());
    addLongRules();
    assert.ok(launchFiles() > 1, 'precondition: the set needs several files');
    assert.deepEqual(check(), matchOfAll());
  });

  it('as a rule change rewrites them, one file and several, whenever that was', () => {
    addRule('be kind');
    launchFiles();
    addRule('be brief');
    for (const now of [EARLIER, LATER]) {
      refreshFiles(now);
      assert.deepEqual(check(), matchOfAll());
    }
    addLongRules();
    registerHooks(upTo(channel.shardCount(inForce(), budget) + 1));
    for (const now of [EARLIER, LATER]) {
      refreshFiles(now);
      assert.ok(fs.existsSync(file(2)), 'precondition: several files');
      assert.deepEqual(check(), matchOfAll());
    }
  });

  it('with line breaks, quotes, backslashes and other scripts in the rules', () => {
    AWKWARD.forEach(addRule);
    launchFiles();
    assert.deepEqual(check(), matchOfAll());
    refreshFiles(LATER);
    assert.deepEqual(check(), matchOfAll());
  });

  it('with more hooks than the set needs, as after rules were retired', () => {
    addRule('stays');
    const gone = addLongRules();
    launchFiles();
    gone.forEach((id) => store.sessionRules.delete(id));
    refreshFiles(LATER);
    assert.equal(fs.existsSync(file(2)), false, 'precondition: a hook without a file');
    assert.deepEqual(check(), matchOfAll());
  });

  it('whatever a file says that no hook prints', () => {
    addRule('be kind');
    launchFiles();
    fs.writeFileSync(file(2), 'left over');
    assert.deepEqual(check(), matchOfAll());
  });

  it('with no rule in force: neither file nor hook, or the block that says so', () => {
    assert.deepEqual(check(), { ...matchOfAll(), ruleIds: [] });
    const id = addRule('goes away');
    launchFiles();
    store.sessionRules.delete(id);
    refreshFiles(LATER);
    assert.deepEqual(check(), { ...matchOfAll(), ruleIds: [] });
  });

  it('with no rule in force and the hooks a launch registers then', () => {
    registerHooks([]);
    assert.deepEqual(check(), { ...matchOfAll(), ruleIds: [] });
  });

  it('beside hooks of others in both settings files, whatever they do', () => {
    addRule('be kind');
    launchFiles();
    const others = {
      SessionStart: [
        { hooks: [{ type: 'command', command: 'cat notes.md', timeout: 5, async: true }, { type: 'command', command: 'node', args: ['x.js', '1'] }] },
        { matcher: 'resume', hooks: [{ type: 'prompt', prompt: 'Say hello.' }, { type: 'http', url: 'http://127.0.0.1:1/' }] },
        { matcher: '', hooks: [], description: 'none yet' }
      ],
      Stop: 'another shape in another event'
    };
    const local = JSON.parse(fs.readFileSync(settingsFile(LOCAL), 'utf8'));
    local.hooks = { ...others, SessionStart: [...others.SessionStart, ...local.hooks.SessionStart, ...others.SessionStart] };
    writeSettings(LOCAL, local);
    assert.deepEqual(check(), matchOfAll(), 'in the local file');
    writeSettings(SHARED, { permissions: {}, hooks: others });
    assert.deepEqual(check(), matchOfAll(), 'in both');
    writeSettings(SHARED, { permissions: {} });
    assert.deepEqual(check(), matchOfAll(), 'a shared file without hooks');
  });
});

describe('what differs is named (#4424)', () => {
  it('a rule that is missing, that no longer governs, and one with a new number', () => {
    const first = addRule('first');
    const second = addRule('second');
    launchFiles();
    const third = addRule('third');
    assert.deepEqual(check(), { ...NOTHING, missing: [third] });
    store.sessionRules.delete(third);
    store.sessionRules.update(first, { enabled: false });
    assert.deepEqual(check(), { ...NOTHING, stale: [first] });
    store.sessionRules.update(first, { enabled: true });
    store.sessionRules.delete(first);
    const again = addRule('first');
    assert.ok(again > second, 'precondition: the same text under a new number');
    assert.deepEqual(check(), { ...NOTHING, missing: [again], stale: [first] });
  });

  it('a rule whose text differs by one character, or was shortened to its first line', () => {
    addRule('first');
    const id = addRule('always ask');
    launchFiles();
    changeBlock(1, (text) => text.replace('always ask', 'always  ask'));
    assert.deepEqual(check(), { ...NOTHING, changed: [id] });
    launchFiles();
    changeBlock(1, (text) => text.replace('always ask', 'always ask\nand wait'));
    assert.deepEqual(check(), { ...NOTHING, changed: [id] }, 'the longer, older text must not pass for the rule in force');
    refreshFiles(LATER);
    changeBlock(1, (text) => text.replace('always ask', 'always ask\nand wait'));
    assert.deepEqual(check(), { ...NOTHING, changed: [id] });
  });

  it('the rules a rewritten set names as not carried, though the files are equal', () => {
    addRule('small');
    const big = addRule('z'.repeat(budget));
    registerHooks([1]);
    const packed = channel.packFixedSlots(inForce(), budget, 1, { writtenAt: LATER.toISOString() });
    assert.deepEqual(packed.map((slot) => slot.omittedIds), [[big]], 'precondition');
    fs.writeFileSync(file(1), channel.renderShardPayload(packed[0].text));
    assert.deepEqual(check(), { ...NOTHING, omitted: [big] });
  });

  it('the rules of a file no hook prints', () => {
    addLongRules();
    const count = launchFiles();
    const last = channel.buildShards(inForce(), budget)[count - 1].ruleIds;
    registerHooks(upTo(count - 1));
    assert.deepEqual(check(), { ...NOTHING, missing: last });
    registerHooks([]);
    assert.deepEqual(check(), { ...NOTHING, missing: inForce().map((r) => r.id) });
  });

  it('a file a hook prints that belongs to an older, larger set', () => {
    const first = addRule('first');
    launchFiles();
    registerHooks([1, 2]);
    fs.writeFileSync(file(2), channel.renderShardPayload(channel.renderShardText(
      { index: 2, total: 2, ruleIds: [first + 1000], body: `- Rule #${first + 1000} — old` }, 2)));
    assert.deepEqual(check(), { ...NOTHING, stale: [first + 1000] });
  });

  it('a file that is not there, a link to nothing included', () => {
    addLongRules();
    launchFiles();
    const second = channel.buildShards(inForce(), budget)[1].ruleIds;
    fs.rmSync(file(2));
    assert.deepEqual(check(), { ...NOTHING, missing: second, files: [2] });
    fs.symlinkSync(path.join(tmpBase, 'nowhere'), file(2));
    assert.deepEqual(check(), { ...NOTHING, missing: second, files: [2] });
  });

  it('a hook whose only file is not there, with no rule in force too', () => {
    registerHooks([1]);
    assert.deepEqual(check(), { ...NOTHING, files: [1] });
  });

  it('files left over when no rule is in force', () => {
    const id = addRule('gone');
    launchFiles();
    store.sessionRules.delete(id);
    assert.deepEqual(check(), { ...NOTHING, stale: [id] });
  });

  it('files written at different times, though every rule is there', () => {
    addLongRules();
    const count = launchFiles();
    registerHooks(upTo(count + 1));
    refreshFiles(EARLIER);
    const old = fs.readFileSync(file(1));
    refreshFiles(LATER);
    assert.equal(check().result, 'match', 'precondition');
    fs.writeFileSync(file(1), old);
    assert.deepEqual(check(), { ...NOTHING, mixed: true });
  });
});

describe('what cannot be judged is unknown, never a match (#4424)', () => {
  /** @param {string} reason @param {string} [message] */
  const isUnknown = (reason, message) => assert.deepEqual(check(), { result: 'unknown', reason }, message);

  beforeEach(() => { addRule('be kind'); launchFiles(); });

  it('a file that is no rule file this server writes', () => {
    const good = fs.readFileSync(file(1), 'utf8');
    const other = JSON.parse(good);
    other.hookSpecificOutput.more = 1;
    const cases = {
      'no JSON': 'nonsense', empty: '', 'cut off': good.slice(0, -20), 'without its line end': good.trimEnd(),
      'with something behind it': `${good}\n`, 'another field': `${JSON.stringify(other)}\n`, 'no block': '{"hookSpecificOutput":{}}\n',
      'not text': '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":7}}\n', null: 'null\n'
    };
    for (const [name, content] of Object.entries(cases)) {
      fs.writeFileSync(file(1), content);
      isUnknown('file', name);
    }
    fs.writeFileSync(file(1), Buffer.concat([Buffer.from(good.slice(0, -10)), Buffer.from([0xff]), Buffer.from(good.slice(-10))]));
    isUnknown('file', 'bytes that are no UTF-8');
    fs.writeFileSync(file(1), channel.renderShardPayload('x'.repeat(1024 * 1024)));
    isUnknown('file', 'too large to read');
    fs.rmSync(file(1));
    fs.mkdirSync(file(1));
    isUnknown('file', 'a folder');
  });

  it('settings that cannot be read, and hooks with a gap in their numbers', () => {
    fs.writeFileSync(path.join(project.path, '.claude', 'settings.local.json'), '{');
    isUnknown('settings');
    for (const numbers of [[1, 3], [2], [0, 1]]) {
      registerHooks(numbers);
      isUnknown('hooks', numbers.join());
    }
  });

  /** Retire the only rule and leave its file: whoever still prints the file prints a rule that is not in force. */
  const retire = () => {
    inForce().forEach((rule) => store.sessionRules.delete(rule.id));
    assert.ok(fs.existsSync(file(1)), 'precondition: the old file is there');
  };

  /** Every way a rules hook can differ from the ones TangleClaw writes. None of them may be judged. */
  const judgeStrangeHooks = () => {
    const script = 'sessionstart-rules-claude.sh';
    const one = command(`${script} 1`);
    const cases = {
      'no number, which prints file 1': [entryOf(command(script))],
      'a number from zero': [entryOf(command(`${script} 01`))],
      'a quoted number': [entryOf(command(`${script} "1"`))],
      'the same number twice': [entryOf(one), entryOf(one)],
      'after a start only': [entryOf(one, {}, { matcher: 'startup' })],
      'on another event too': [entryOf(one, {}, { matcher: 'startup|resume|clear|compact' })],
      'without a matcher': [{ hooks: [{ type: 'command', command: one }] }],
      'of another install': [entryOf(`'/opt/tc'/data/hooks/${script} 1`)],
      'behind a condition': [entryOf(`test -n "$CI" || ${one}`)],
      'with more behind it': [entryOf(`${one} | head -c 100`)],
      'in the background': [entryOf(one, { async: true })],
      'with a time limit': [entryOf(one, { timeout: 1 })],
      'with its number in a list': [entryOf(command(script), { args: ['1'] })],
      'two in one entry': [{ matcher: 'startup|clear|compact', hooks: [...entryOf(one).hooks, ...entryOf('echo hello').hooks] }],
      'the retired script': [entryOf(command('sessionstart-rules.sh 1'))],
      'the script of another engine': [entryOf(command('sessionstart-rules-codex.sh 1'))],
      'in a hook of another type': [{ matcher: 'startup|clear|compact', hooks: [{ type: 'prompt', prompt: `Run ${one}` }] }],
      'a second one beside the right one': [entryOf(one), entryOf(command(script))]
    };
    for (const [name, entries] of Object.entries(cases)) {
      registerEntries(entries);
      isUnknown('hooks', name);
    }
  };

  it('a rules hook that is not exactly the one TangleClaw writes', () => {
    assert.equal(check().result, 'match', 'precondition');
    judgeStrangeHooks();
  });

  it('such a hook with no rule in force, where it may still print the file of an old rule', () => {
    retire();
    judgeStrangeHooks();
    registerHooks([]);
    assert.equal(check().result, 'match', 'control: the old file counts for nothing once no hook prints it');
  });

  it('a rules hook in the shared settings, whatever the local ones say', () => {
    const one = entryOf(command('sessionstart-rules-claude.sh 1'));
    writeSettings(SHARED, { hooks: { SessionStart: [one] } });
    isUnknown('hooks', 'in both');
    registerHooks([]);
    isUnknown('hooks', 'in the shared file only');
    retire();
    isUnknown('hooks', 'with no rule in force');
    fs.rmSync(settingsFile(LOCAL));
    isUnknown('hooks', 'without a local file');
  });

  it('settings of a shape the engine does not document, in either file', () => {
    const start = (entries) => ({ hooks: { SessionStart: entries } });
    const shapes = {
      null: null, 'a list': [], 'a text': 'hooks', 'hooks that are null': { hooks: null }, 'hooks in a list': { hooks: [] },
      'entries that are null': start(null), 'entries that are no list': start({ 0: entryOf('echo hello') }),
      'an entry that is null': start([null]), 'an entry that is a text': start(['echo hello']), 'an entry without hooks': start([{ matcher: 'startup' }]),
      'hooks of an entry in no list': start([{ hooks: { type: 'command', command: 'echo hello' } }]), 'a matcher that is no text': start([{ matcher: ['startup'], hooks: [] }]),
      'a hook that is a text': start([{ hooks: ['echo hello'] }]), 'a hook without a type': start([{ hooks: [{ command: 'echo hello' }] }]),
      'a command that is no text': start([{ hooks: [{ type: 'command', command: ['echo', 'hello'] }] }])
    };
    retire();
    for (const name of [LOCAL, SHARED]) {
      registerHooks([]);
      assert.equal(check().result, 'match', 'precondition');
      for (const [shape, settings] of Object.entries(shapes)) {
        writeSettings(name, settings);
        isUnknown('settings', `${shape}, in ${name}`);
      }
    }
  });

  it('settings that are there and cannot be read, unlike settings that are not there', () => {
    retire();
    const folder = path.join(project.path, '.claude');
    for (const name of [LOCAL, SHARED]) {
      fs.rmSync(folder, { recursive: true, force: true });
      assert.equal(check().result, 'match', 'control: no settings, no hook');
      fs.mkdirSync(settingsFile(name), { recursive: true });
      isUnknown('settings', `a folder for ${name}`);
      fs.rmdirSync(settingsFile(name));
      fs.symlinkSync(name, settingsFile(name));
      isUnknown('settings', `a link to itself for ${name}`);
      fs.unlinkSync(settingsFile(name));
      fs.writeFileSync(settingsFile(name), `{}${' '.repeat(1024 * 1024)}`);
      isUnknown('settings', `too large to read, ${name}`);
      fs.writeFileSync(settingsFile(name), '{}');
      assert.equal(check().result, 'match', 'control: settings without a hook');
    }
    fs.rmSync(folder, { recursive: true, force: true });
    fs.writeFileSync(folder, 'no folder');
    isUnknown('settings', 'a file where their folder should be');
  });

  it('every rule there, but another text around them', () => {
    changeBlock(1, (text) => text.replace('They apply for the whole', 'They hold for the whole'));
    isUnknown('layout');
    refreshFiles(LATER);
    changeBlock(1, (text) => text.replace(LATER.toISOString(), 'yesterday'));
    isUnknown('layout', 'a time that is none');
    refreshFiles(LATER);
    changeBlock(1, (text) => text.replace(LATER.toISOString(), '2026-12-27'));
    isUnknown('layout', 'a time in another form');
  });

  it('an installed engine profile that is not the shipped one, missing or broken, and none is repaired', async () => {
    assert.equal(check().result, 'match', 'precondition');
    await afterAnUpdate((installed, shipped) => {
      const good = fs.readFileSync(installed);
      isUnknown('profile', 'another profile is shipped');
      assert.deepEqual(fs.readFileSync(installed), good, 'the installed copy stays');
      fs.writeFileSync(shipped, '{');
      isUnknown('profile', 'the shipped copy is broken');
      fs.rmSync(shipped);
      isUnknown('profile', 'no copy is shipped');
      fs.writeFileSync(shipped, good);
      assert.equal(check().result, 'match', 'the shipped profile is the installed one again');
      fs.writeFileSync(installed, '{');
      isUnknown('profile', 'the installed copy is broken');
      assert.equal(fs.readFileSync(installed, 'utf8'), '{');
      fs.rmSync(installed);
      isUnknown('profile', 'no copy is installed');
      assert.equal(fs.existsSync(installed), false);
    });
    assert.equal(check().result, 'match', 'and it matches again afterwards');
  });

  it('a file longer than the engine takes from one hook', () => {
    addRule('z'.repeat(budget));
    launchFiles();
    isUnknown('size');
  });

  /** @returns {{text: string, payload: string}} The block in file 1, and the whole file, as the hook prints it. */
  const first = () => {
    const payload = fs.readFileSync(file(1), 'utf8');
    return { text: JSON.parse(payload).hookSpecificOutput.additionalContext, payload };
  };

  it('a file whose text the engine would take, but which is longer as the hook prints it', () => {
    retire();
    for (const [name, char] of Object.entries({ quotes: '"', backslashes: '\\', 'line breaks': '\n' })) {
      const id = addRule(`from${char.repeat(budget * 0.6)}to`);
      assert.equal(launchFiles(), 1, name);
      const { text, payload } = first();
      assert.ok(text.length <= budget, `${name}: precondition, the text is short enough: ${text.length}`);
      assert.ok(payload.length > budget, `${name}: precondition, the file is not: ${payload.length}`);
      isUnknown('size', name);
      assert.equal(answerLine(check()), 'tc-rules-check 1 unknown size end', name);
      store.sessionRules.delete(id);
    }
  });

  it('and a file exactly as long as the engine takes is still judged', () => {
    retire();
    const quotes = '"'.repeat(200);
    const id = addRule(quotes);
    launchFiles();
    const room = budget - first().payload.length;
    for (const [more, result] of [[room, 'match'], [room + 1, 'unknown']]) {
      store.sessionRules.update(id, { content: quotes + 'z'.repeat(more), verifiedOperator: true });
      launchFiles();
      assert.equal(first().payload.length, budget + more - room, 'precondition');
      assert.equal(check().result, result, `${more - room} over`);
    }
  });
});

describe('store.engines.peek reads a profile and changes nothing (#4424)', () => {
  it('leaves the copy that get() replaces', async () => {
    assert.deepEqual(store.engines.peek('claude'), { profile: store.engines.get('claude'), matchesBundled: true });
    await afterAnUpdate((installed) => {
      const before = fs.readFileSync(installed);
      const { profile, matchesBundled } = store.engines.peek('claude');
      assert.deepEqual([profile, matchesBundled], [JSON.parse(before), false]);
      assert.deepEqual(fs.readFileSync(installed), before);
      assert.equal(store.engines.get('claude').capabilities.startupInjection.maxChars, budget - 1000, 'control: get() took the shipped one over');
      assert.notDeepEqual(fs.readFileSync(installed), before);
      assert.equal(store.engines.peek('claude').matchesBundled, true);
    });
  });

  it('does not mind the order of the keys, and tells an absent copy from one it cannot read', async () => {
    await afterAnUpdate((installed, shipped) => {
      const profile = JSON.parse(fs.readFileSync(installed, 'utf8'));
      fs.writeFileSync(shipped, JSON.stringify(Object.fromEntries(Object.entries(profile).reverse()), null, 7));
      assert.equal(store.engines.peek('claude').matchesBundled, true);
      for (const file of [shipped, installed]) {
        const good = fs.readFileSync(file);
        fs.writeFileSync(file, '{');
        assert.throws(() => store.engines.peek('claude'), SyntaxError);
        fs.rmSync(file);
        fs.mkdirSync(file);
        assert.throws(() => store.engines.peek('claude'), { code: 'EISDIR' });
        fs.rmdirSync(file);
        fs.writeFileSync(file, good);
      }
      fs.rmSync(shipped);
      assert.equal(store.engines.peek('claude').matchesBundled, false);
      fs.rmSync(installed);
      assert.equal(store.engines.peek('claude'), null);
    });
  });

  it('answers for a retired engine without removing it', () => {
    const file = path.join(store._getBasePath(), 'engines', 'gemini.json');
    fs.writeFileSync(file, '{"id":"gemini"}');
    assert.deepEqual(store.engines.peek('gemini'), { profile: { id: 'gemini' }, matchesBundled: false });
    assert.equal(fs.existsSync(file), true);
    store.engines.get('claude');
    assert.equal(fs.existsSync(file), false, 'control: get() removes it');
  });
});

describe('the line the hook reads (#4424)', () => {
  it('has one fixed form per result', () => {
    assert.equal(answerLine({ result: 'match', at: '04:36:10', ruleIds: [272, 553], digest: '9fc59e76ee69' }),
      'tc-rules-check 1 match 04:36:10 2 272,553 9fc59e76ee69 end');
    assert.equal(answerLine({ result: 'match', at: '04:36:10', ruleIds: [], digest: 'e3b0c44298fc' }),
      'tc-rules-check 1 match 04:36:10 0 - e3b0c44298fc end');
    assert.equal(answerLine({ ...NOTHING, missing: [30, 4], stale: [7], files: [2], mixed: true }),
      'tc-rules-check 1 mismatch 04:36:10 2:4,30 - 1:7 - 1:2 mixed end');
    assert.equal(answerLine({ ...NOTHING, changed: [5], omitted: [6] }),
      'tc-rules-check 1 mismatch 04:36:10 - 1:5 - 1:6 - whole end');
    assert.equal(answerLine({ result: 'unknown', reason: 'layout' }), 'tc-rules-check 1 unknown layout end');
  });

  it('names the first of many and still says how many there are', () => {
    assert.equal(answerLine({ result: 'match', at: '04:36:10', ruleIds: upTo(41), digest: '9fc59e76ee69' }),
      `tc-rules-check 1 match 04:36:10 41 ${upTo(40).join(',')} 9fc59e76ee69 end`);
    assert.equal(answerLine({ ...NOTHING, missing: upTo(9) }),
      'tc-rules-check 1 mismatch 04:36:10 9:1,2,3,4,5,6,7,8 - - - - whole end');
  });
});

describe('GET /api/tc/rules-check on the real server (#4424)', () => {
  /**
   * The one question to tmux on the way to any route: whether a caller with a
   * launch id is the live Advisor (`_admitApiRequest` in server.js).
   */
  const ADVISOR_READ = `${advisor.ADVISOR_TMUX_SESSION} TANGLECLAW_LAUNCH_ID`;
  const NO_ADVISOR = Object.freeze({ value: null, answered: true, cause: null });
  const realRead = tmux.readSessionEnv;
  /** What was asked of a tmux session's environment, and what the Advisor's answers. */
  const reads = [];
  let advisorAnswer = NO_ADVISOR;
  let server;
  before(async () => {
    tmux.readSessionEnv = (name, key) => { reads.push(`${name} ${key}`); return advisorAnswer; };
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    tmux.readSessionEnv = realRead;
    advisor._resetAdvisorLaunchIdCacheForTesting();
  });
  beforeEach(() => { advisorAnswer = NO_ADVISOR; advisor._resetAdvisorLaunchIdCacheForTesting(); });

  /**
   * @param {Record<string, string>} [headers]
   * @returns {Promise<{status: number, headers: object, data: any}>}
   */
  const ask = (headers) => sendAs(server, 'GET', '/api/tc/rules-check', undefined, headers);

  it('answers a verified, current launch about its own project', async () => {
    const id = addRule('be kind');
    launchFiles();
    const { headers } = bindProject(project);
    const res = await ask(headers);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/plain/);
    assert.match(res.data, new RegExp(`^tc-rules-check 1 match [0-9:]{8} 1 ${id} [0-9a-f]{12} end$`));
    const missing = addRule('new');
    assert.match((await ask(headers)).data, new RegExp(`^tc-rules-check 1 mismatch [0-9:]{8} 1:${missing} - - - - whole end$`));
  });

  it('refuses everybody else, and tells none of them about the files', async () => {
    addRule('be kind');
    launchFiles();
    const replaced = bindProject(project).headers;
    const current = bindProject(project);
    const other = bindProject(makeProject()).headers;
    const refused = async (headers, status, code, reason) => {
      const res = await ask(headers);
      assert.deepEqual([res.status, res.data.code, res.data.reason], [status, code, reason]);
      assert.doesNotMatch(JSON.stringify(res.data), /tc-rules-check/);
    };
    assert.equal((await ask(current.headers)).status, 200, 'precondition');
    await refused({}, 403, 'LAUNCH_BINDING_REQUIRED', 'unbound');
    await refused({ 'x-tangleclaw-project-id': String(project.id) }, 403, 'LAUNCH_BINDING_REQUIRED', 'unbound');
    await refused(replaced, 403, 'LAUNCH_BINDING_INVALID', 'session-not-current');
    await refused({ ...other, 'x-tangleclaw-project-id': String(project.id) }, 403, 'LAUNCH_BINDING_INVALID', 'project-mismatch');
    await refused({ 'x-tangleclaw-launch-id': current.launchId }, 403, 'LAUNCH_BINDING_INVALID', 'project-claim-missing');
    await refused({ ...current.headers, 'x-tangleclaw-launch-id': 'made-up' }, 503, 'RULES_CHECK_UNAVAILABLE', undefined);
    store.sessions.kill(current.sessionId, 'test');
    await refused(current.headers, 403, 'LAUNCH_BINDING_INVALID', 'session-not-active');
  });

  it('refuses whoever says it is the Admin-PM, before anything is looked up and without asking tmux', async () => {
    addRule('be kind');
    launchFiles();
    const { headers } = bindProject(project);
    const asked = [];
    const real = { describe: guard.describeBinding, live: master.liveMasterLaunchId };
    guard.describeBinding = (...args) => { asked.push('binding'); return real.describe(...args); };
    master.liveMasterLaunchId = () => { asked.push('tmux'); return { answered: true, launchId: 'made-up' }; };
    try {
      for (const launch of ['made-up', headers['x-tangleclaw-launch-id']]) {
        const res = await ask({ ...headers, 'x-tangleclaw-launch-id': launch, 'x-tangleclaw-role': 'master' });
        assert.deepEqual([res.status, res.data.code], [403, 'PROJECT_LAUNCH_REQUIRED']);
        assert.doesNotMatch(JSON.stringify(res.data), /tc-rules-check/);
      }
      assert.deepEqual(asked, []);
      assert.equal((await ask(headers)).status, 200);
      assert.deepEqual(asked, ['binding'], 'control: both stand-ins are the ones the route would reach');
    } finally {
      guard.describeBinding = real.describe;
      master.liveMasterLaunchId = real.live;
    }
  });

  it('leaves the server\'s Advisor check in force, and the refusing tmux is the one the product finds', async () => {
    addRule('be kind');
    launchFiles();
    const { headers, launchId } = bindProject(project);
    advisorAnswer = { value: launchId, answered: true, cause: null };
    const res = await ask(headers);
    assert.deepEqual([res.status, res.data.code], [403, 'ADVISOR_SCOPE_VIOLATION']);
    const refused = refusedCalls().length;
    assert.deepEqual(realRead('control-4424', 'TANGLECLAW_LAUNCH_ID'), NO_ADVISOR);
    assert.equal(refusedCalls().length, refused + 1, 'control: a real read ends at the stand-in, which wrote it down');
  });

  it('says so when it could not check, and never answers with a match', async () => {
    const { headers } = bindProject(project);
    const boom = () => { throw new Error('the store is gone'); };
    for (const [owner, name, stand] of [[guard, 'describeBinding', boom], [store.sessionRules, 'listActiveForProject', boom], [store.projects, 'get', () => null]]) {
      const real = owner[name];
      owner[name] = stand;
      try {
        const res = await ask(headers);
        assert.deepEqual([res.status, res.data.code], [503, 'RULES_CHECK_UNAVAILABLE'], name);
        assert.doesNotMatch(JSON.stringify(res.data), /store is gone/);
      } finally {
        owner[name] = real;
      }
    }
  });

  /**
   * Everything the check could have written to: how many rows this connection
   * ever changed, every table, and every file of the store, the projects and
   * the profiles with its time. The database's own files are covered by the
   * tables, and the log is not state.
   * @returns {string}
   */
  function everything() {
    const db = store.getDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name);
    const rows = tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
    const files = fs.readdirSync(tmpBase, { recursive: true }).sort().filter((name) => !/\.db(-wal|-shm)?$|(^|\/)logs(\/|$)/.test(name)).map((name) => {
      const full = path.join(tmpBase, name);
      const stat = fs.lstatSync(full);
      return [name, stat.mtimeMs, stat.mode, stat.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') : 'no file'];
    });
    return JSON.stringify([db.prepare('SELECT total_changes() AS n').get().n, rows, files]);
  }

  it('writes nothing, whatever it finds and whoever asks', async () => {
    addRule('be kind');
    launchFiles();
    const other = bindProject(makeProject()).headers;
    const replaced = bindProject(project).headers;
    const { headers, sessionId } = bindProject(project);
    const row = store.sessionRuleDeliveries.record({
      sessionId, projectId: project.id, engineId: 'claude', channel: 'rules-hook', outcome: 'written', ruleIds: [1], digest: 'd'.repeat(64)
    });
    channel.writeReceiptToken(project.path, { deliveryId: row.id, api: 'http://127.0.0.1:1' });
    /**
     * Ask, and compare everything before and after. The server's own Advisor
     * check is let run afresh each time, so that it is counted and told apart:
     * one read for a caller with a launch id, none for one without. Any other
     * question to tmux would be the route's.
     * @param {string} name
     * @param {Record<string, string>} caller
     * @param {number} status
     * @param {string} [result] - What a 200 says.
     */
    const quiet = async (name, caller, status, result) => {
      advisor._resetAdvisorLaunchIdCacheForTesting();
      reads.length = 0;
      const refused = refusedCalls();
      const before = everything();
      const res = await ask(caller);
      assert.equal(res.status, status, name);
      assert.deepEqual(reads, caller['x-tangleclaw-launch-id'] ? [ADVISOR_READ] : [], `${name}: what was asked of tmux`);
      assert.deepEqual(refusedCalls(), refused, `${name}: no other call to tmux`);
      if (result) assert.ok(res.data.startsWith(`tc-rules-check 1 ${result} `), `${name}: ${res.data}`);
      assert.equal(everything(), before, name);
    };

    await quiet('match', headers, 200, 'match');
    await quiet('no binding', {}, 403);
    await quiet('a replaced launch', replaced, 403);
    await quiet('another project', { ...other, 'x-tangleclaw-project-id': String(project.id) }, 403);
    await quiet('the Admin-PM', { ...headers, 'x-tangleclaw-role': 'master' }, 403);
    advisorAnswer = { value: headers['x-tangleclaw-launch-id'], answered: true, cause: null };
    await quiet('the live Advisor, refused by the server before the route', headers, 403);
    advisorAnswer = { value: null, answered: false, cause: 'read-timed-out' };
    await quiet('a tmux that does not answer the Advisor check', headers, 200, 'match');
    advisorAnswer = NO_ADVISOR;
    await quiet('a launch not on record', { ...headers, 'x-tangleclaw-launch-id': 'made-up' }, 503);
    const real = store.sessionRules.listActiveForProject;
    store.sessionRules.listActiveForProject = () => { throw new Error('the store is gone'); };
    try {
      await quiet('a failing store', headers, 503);
    } finally {
      store.sessionRules.listActiveForProject = real;
    }
    await afterAnUpdate(async (installed) => {
      await quiet('another profile shipped', headers, 200, 'unknown profile');
      fs.writeFileSync(installed, '{');
      await quiet('a broken profile', headers, 200, 'unknown profile');
      fs.rmSync(installed);
      await quiet('no profile', headers, 200, 'unknown profile');
    });
    addRule('new');
    await quiet('mismatch', headers, 200, 'mismatch');
    fs.writeFileSync(file(1), 'nonsense');
    await quiet('a broken rule file', headers, 200, 'unknown file');
    fs.writeFileSync(path.join(project.path, '.claude', 'settings.local.json'), '{');
    await quiet('broken settings', headers, 200, 'unknown settings');
    store.sessions.kill(sessionId, 'test');
    await quiet('an ended launch', headers, 403);
  });
});
