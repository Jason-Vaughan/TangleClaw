'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wake = require('../lib/medusa-wake');
const codex = require('../lib/startup-control-codex');
const startupControl = require('../lib/startup-control');
const startupPrompt = require('../lib/startup-prompt');
const paneWitness = require('../lib/pane-witness');

/**
 * What an exact Codex version draws at rest, declared in the profile
 * (`restRows.<version>`: the rule below the composer, the status row, the
 * footer), read by the launch's pane witness and by the wake's pane gate.
 * Judged on whole captures of codex-cli 0.180.0 (#4269).
 */

const CODEX = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'codex.json'), 'utf8'));
const PROFILE = wake._buildWakeProfiles([CODEX]).codex;
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-rest-rows', 'codex-0.180.0.json'), 'utf8'));
const { _restScreen, _statusRowPattern, _unmeasuredLook } = codex._internal;

/** The panes an empty composer at rest was captured on, and the model each thread reported. */
const AT_REST = {
  idleInteractive: 'gpt-6.3-astra', idleFullAuto: 'gpt-6.3-astra', idleDefaultLayout: 'gpt-6.3-astra', idleOneWarning: 'gpt-6.3-astra',
  idleTwoWarnings: 'gpt-6.3-astra', idleLuna: 'gpt-6-luna', idleSol: 'gpt-6.2-sol', idleAfterResume: 'gpt-6.3-astra',
  idleAfterTurn: 'gpt-6.3-astra', idleAfterInterrupt: 'gpt-6.3-astra', idleTrustedFolder: 'gpt-6.3-astra', idleUntrustedFolder: 'gpt-6.3-astra'
};
/** Every other captured pane, and what the witness says of it. */
const NOT_ROWS = /^something other than the declared composer border, one status row and then the declared footer row is drawn below the composer$/;
const NOT_AT_REST = {
  startScreen: NOT_ROWS, resumingScreen: NOT_ROWS, approvalUnknown: NOT_ROWS, starting: NOT_ROWS, readyNoWeekly: NOT_ROWS,
  persistent: NOT_ROWS, workingFirst: NOT_ROWS, workingAnswer: NOT_ROWS, narrowTwoRows: NOT_ROWS, narrowFooter: NOT_ROWS,
  typing: /^no empty composer row is on screen$/
};

/**
 * What a launch on one version is read by: the adapter's own choice.
 * @param {string} version - The proved version.
 * @returns {object}
 */
function restOf(version) {
  const real = codex._seams.wakeProfile;
  codex._seams.wakeProfile = () => PROFILE;
  try {
    return _restScreen({ initResult: { userAgent: `tangleclaw/${version} (x)` } }, { engineId: 'codex', adapterState: { engineVersion: version } });
  } finally {
    codex._seams.wakeProfile = real;
  }
}

/**
 * Ask the pane witness about one pane, by the rules of one version.
 * @param {{height: number, x: number, y: number, rows: string[]}} visible - The pane.
 * @param {object} rules - The witness options that say what may be below the composer.
 * @returns {Promise<object>}
 */
function witness(visible, rules) {
  return paneWitness.composerShownOnce({
    tmuxName: 't', paneId: '%1', paneServer: 's', engineProfile: CODEX, wakeProfile: PROFILE,
    headerRe: PROFILE.headerRe, startingRe: PROFILE.startingRe, keyHintRe: /^(enter|return|esc|escape|tab|space|arrows?|[↑↓←→]+)$/i, ...rules
  }, { pin: () => '%1', read: () => ({ paneId: '%1', ...visible }) });
}

/**
 * The witness options of a version for a thread on one model.
 * @param {string} version - The version.
 * @param {string} model - The thread's model.
 * @returns {object}
 */
function rulesOf(version, model) {
  const rest = restOf(version);
  return { statusRe: _statusRowPattern(model, rest.statusRow), footerRe: rest.footerRe, borderRe: rest.borderRe };
}

/**
 * A captured pane with some of its rows below the composer replaced.
 * @param {string} name - The pane.
 * @param {(below: string[]) => string[]} change - Gets the non-blank rows below the composer, as text.
 * @returns {object}
 */
function redrawn(name, change) {
  const { visible, lines } = FIXTURE.panes[name];
  const below = change(lines.slice(visible.y + 1).filter((row) => row !== ''));
  const rows = [...visible.rows.slice(0, visible.y + 1), ...below];
  return { ...visible, height: rows.length, rows };
}

describe('codex-cli 0.180.0 at rest, on whole captures (#4269)', () => {
  it('every captured pane is judged by one of the two lists', () => {
    assert.deepEqual([...Object.keys(AT_REST), ...Object.keys(NOT_AT_REST)].sort(), Object.keys(FIXTURE.panes).sort());
  });

  for (const [name, model] of Object.entries(AT_REST)) {
    it(`${name}: a launch may start here`, async () => {
      assert.deepEqual(await witness(FIXTURE.panes[name].visible, rulesOf('0.180.0', model)), { shown: true });
      const other = await witness(FIXTURE.panes[name].visible, rulesOf('0.180.0', 'gpt-5.6-terra'));
      assert.equal(other.shown, false, 'a row that names another model is not this thread\'s');
    });
  }

  for (const [name, why] of Object.entries(NOT_AT_REST)) {
    it(`${name}: not a composer at rest`, async () => {
      const answer = await witness(FIXTURE.panes[name].visible, rulesOf('0.180.0', 'gpt-6.3-astra'));
      assert.equal(answer.shown, false);
      assert.match(answer.why, why);
    });
  }

  it('the warning counter is taken only in its measured form, at the end of the footer', async () => {
    const rules = rulesOf('0.180.0', 'gpt-6.3-astra');
    const footer = '  ← for agents · ? for shortcuts';
    const shown = async (row) => (await witness(redrawn('idleFullAuto', ([border, status]) => [border, status, row]), rules)).shown;
    for (const tail of ['', '  ⚠ 1 warning · f2 to view', '      ⚠ 2 warnings · f2 to view', '  ⚠ 12 warnings · f2 to view']) assert.equal(await shown(footer + tail), true, tail);
    for (const tail of [' ⚠ 1 warning · f2 to view', '  ⚠ 0 warnings · f2 to view', '  ⚠ warning · f2 to view', '  1 warning · f2 to view', '  ⚠ 1 warning', '  ⚠ 1 error · f2 to view',
      '  ⚠ 1 warning · f2 to view · enter', '  ∞ Persistent · ⚠ 1 warning · f2 to view', '  continue']) assert.equal(await shown(footer + tail), false, tail);
  });

  it('hands on the status row it does not know when that row is the only fault, and no row otherwise (#4317)', async () => {
    const rules = rulesOf('0.180.0', 'gpt-6.3-astra');
    const odd = '  GPT-6.3 Astra medium · Ready · Some new word · Context 100% left · weekly 42% left';
    assert.equal((await witness(redrawn('idleFullAuto', ([border, , footer]) => [border, odd, footer]), rules)).row, odd);
    for (const change of [([, , footer]) => ['  not a rule', odd, footer], ([border]) => [border, odd, '  another footer'], ([border, , footer]) => [border, odd, odd, footer]]) {
      const seen = await witness(redrawn('idleFullAuto', change), rules);
      assert.deepEqual([seen.shown, 'row' in seen], [false, false], String(change));
    }
  });

  it('a missing, doubled, reordered or altered row is refused', async () => {
    const rules = rulesOf('0.180.0', 'gpt-6.3-astra');
    const changes = [
      ([, status, footer]) => [status, footer], ([border, status]) => [border, status], ([border, , footer]) => [border, footer],
      ([border, status, footer]) => [border, footer, status], ([border, status, footer]) => [border, status, status, footer],
      ([border, status, footer]) => [border, status, footer, '  more'], ([border, status, footer]) => [`${border} x`, status, footer]
    ];
    for (const change of changes) assert.equal((await witness(redrawn('idleFullAuto', change), rules)).shown, false, String(change));
  });
});

describe('the status row a version declares', () => {
  const row = (model, effort, rest = 'Ready · never · Context 100% left · weekly 7% left') => `  ${model} ${effort} · ${rest}`;

  it('the model is matched as drawn: any case, a hyphen or ONE space for a hyphen, and nothing else', () => {
    const re = _statusRowPattern('gpt-6.3-astra', restOf('0.180.0').statusRow);
    for (const name of ['GPT-6.3 Astra', 'GPT-6.3-Astra', 'gpt-6.3-astra', 'GPT 6.3 Astra']) assert.ok(re.test(row(name, 'medium')), name);
    for (const name of ['GPT-6x3 Astra', 'GPT-6.3  Astra', 'GPT-6.3_Astra', 'GPT-6.3Astra', 'GPT-6.3 Astra Max', 'GPT-6 Astra']) assert.equal(re.test(row(name, 'medium')), false, name);
    assert.ok(_statusRowPattern('a+b(c)', restOf('0.180.0').statusRow).test(row('a+b(c)', 'low')), 'a model is text, not a pattern');
    for (const unusable of [undefined, null, '', 42, 'two words', 'x'.repeat(81)]) {
      assert.equal(_statusRowPattern(unusable, restOf('0.180.0').statusRow).test(row('GPT-6.3 Astra', 'medium')), false, JSON.stringify(unusable));
    }
  });

  it('only measured effort words, and each version has its own', () => {
    const accepted = (version) => ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'default', 'Medium', '']
      .filter((effort) => _statusRowPattern('gpt-6.3-astra', restOf(version).statusRow).test(row('GPT-6.3-Astra', effort)));
    assert.deepEqual(accepted('0.180.0'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    assert.deepEqual(accepted('0.178.0'), ['low', 'medium', 'high', 'xhigh']);
  });

  it('only measured states and approval modes, with a percentage from 0 to 100', () => {
    const accepted = (version, rest) => _statusRowPattern('gpt-6.3-astra', restOf(version).statusRow).test(row('GPT-6.3-Astra', 'medium', rest));
    const line = (mode, a = '50', b = '7') => `Ready · ${mode} · Context ${a}% left · weekly ${b}% left`;
    const modes = ['never', 'Ask for approval', 'Approve for me', 'untrusted'];
    assert.deepEqual(modes.map((mode) => accepted('0.180.0', line(mode))), [true, true, true, true]);
    assert.deepEqual(modes.map((mode) => accepted('0.178.0', line(mode))), [true, false, false, false], '0.178.0 was measured with `never` alone');
    for (const other of ['on-request', 'Approval mode unknown', 'Never', 'approve for me', 'Untrusted', 'trusted', 'Approve for me · untrusted']) assert.equal(accepted('0.180.0', line(other)), false, other);
    for (const [value, ok] of [['0', true], ['9', true], ['99', true], ['100', true], ['101', false], ['07', false], ['', false]]) {
      assert.equal(accepted('0.180.0', line('never', value)), ok, `context ${value}`);
      assert.equal(accepted('0.178.0', line('never', '1', value)), ok, `weekly ${value}`);
    }
    for (const rest of ['/private/tmp/a folder', '~/x', '/']) assert.deepEqual([accepted('0.180.0', rest), accepted('0.178.0', rest)], [true, false], rest);
    for (const rest of ['folder', '/x · Working', '/x  ⚠ 1 warning', 'Working · never · Context 1% left · weekly 7% left']) assert.equal(accepted('0.180.0', rest), false, rest);
  });

  it('a version reads its own entry: one with no such rows keeps the loose rule, one with no entry has none', () => {
    assert.equal(restOf('0.162.0').statusRow, undefined);
    assert.equal(restOf('0.162.0').borderRe, undefined);
    assert.deepEqual([restOf('0.180.1').footerRe, restOf('0.180.1').statusRow, restOf('0.180.1').borderRe], [null, undefined, undefined]);
  });

  it('0.178.0 takes the warning counter too, by its own entry', async () => {
    const rules = rulesOf('0.178.0', 'gpt-6.3-astra');
    assert.deepEqual(await witness(FIXTURE.panes.idleOneWarning.visible, rules), { shown: false, dialog: null, why: 'something other than the declared composer border, one status row and then the declared footer row is drawn below the composer',
      row: FIXTURE.panes.idleOneWarning.lines.find((row) => row.includes(' · Ready · ')) },
      'effort `max` is not one of its words');
    assert.deepEqual(await witness(FIXTURE.panes.idleTwoWarnings.visible, rules), { shown: true });
  });
});

describe('the profile check of a version\'s border and status row', () => {
  const entry = (over) => ({ ...JSON.parse(JSON.stringify(CODEX.capabilities.wake.restRows['0.180.0'])), ...over });
  /**
   * What the profile check says of the Codex block with one `restRows` entry.
   * @param {object} row - The entry.
   * @returns {string[]}
   */
  const errors = (row) => wake._wakeBlockErrors({ ...CODEX.capabilities.wake, restRows: { '0.180.0': row } });

  it('takes the shipped entry, and one without them', () => {
    assert.deepEqual(errors(entry()), []);
    assert.deepEqual(errors(entry({ borderPattern: undefined, statusPatterns: undefined, efforts: undefined })), []);
  });

  it('refuses a border that is not one whole row', () => {
    for (const borderPattern of [null, '', '─+', '^─+', '─+$', '^─*$', '^─+$|x', 7]) assert.match(errors(entry({ borderPattern })).join(' '), /restRows must be/, JSON.stringify(borderPattern));
  });

  it('refuses status patterns that do not name the model and the effort once each, leave a row open, or hold another placeholder', () => {
    const bad = ['^  {model} · Ready$', '^  {effort} · Ready$', '^  {model} {effort} {effort}$', '^  {model} {model} {effort}$', '  {model} {effort}$', '^  {model} {effort}', '^  {model} {effort}|x$',
      '^  {model} {effort} {mode}$', '^  {model} {effort} (unclosed$', null, 7, ''];
    for (const pattern of bad) {
      assert.match(errors(entry({ statusPatterns: ['^  {model} {effort}$', pattern] })).join(' '), /restRows must be/, JSON.stringify(pattern));
    }
    for (const statusPatterns of [[], null, '^  {model} {effort}$']) assert.match(errors(entry({ statusPatterns })).join(' '), /restRows must be/, JSON.stringify(statusPatterns));
  });

  it('refuses effort words that are not plain words, and either half without the other', () => {
    for (const efforts of [[], null, 'low', ['low', ''], ['low', 'x|y'], ['.*'], ['Low'], [7]]) assert.match(errors(entry({ efforts })).join(' '), /restRows must be/, JSON.stringify(efforts));
    assert.match(errors(entry({ efforts: undefined })).join(' '), /restRows must be/);
    assert.match(errors(entry({ statusPatterns: undefined })).join(' '), /restRows must be/);
  });

  it('is compiled frozen, so no reader can widen it', () => {
    const row = PROFILE.restRows['0.180.0'];
    assert.ok([row, row.statusPatterns, row.efforts].every(Object.isFrozen));
  });
});

describe('the wake\'s pane gate on 0.180.0 (#4269)', () => {
  /**
   * The gate's answer for a captured pane.
   * @param {string} name - The pane.
   * @param {string|null} version - The version the channel proved.
   * @returns {{idle: boolean, reason: string}}
   */
  const gate = (name, version) => {
    const { visible } = FIXTURE.panes[name];
    return wake._assessPane(visible.rows, PROFILE, { x: visible.x, y: visible.y, line: visible.rows[visible.y] }, true, version);
  };

  it('the rule with one row under it is a screen still opening or resuming, for the version that declares the rule', () => {
    for (const name of ['startScreen', 'resumingScreen']) {
      assert.deepEqual(gate(name, '0.180.0'), { idle: false, reason: 'engine-starting' }, name);
      assert.notEqual(gate(name, '0.162.0').reason, 'engine-starting', `${name} under another version's entry`);
      assert.notEqual(gate(name, null).reason, 'engine-starting', `${name} with no version proved`);
    }
  });

  it('every pane at rest may be typed into, and a running turn may not', () => {
    for (const name of Object.keys(AT_REST)) assert.equal(gate(name, '0.180.0').idle, true, name);
    for (const name of ['workingFirst', 'workingAnswer']) assert.equal(gate(name, '0.180.0').idle, false, name);
    assert.equal(gate('typing', '0.180.0').idle, false);
  });
});

describe('a version nobody measured (#4269)', () => {
  const channel = { id: 1, engineId: 'codex' };
  /**
   * A connection whose config holds one answer.
   * @param {object|Error} projects - `config.projects`, or a fault.
   * @returns {{call: Function}}
   */
  const conn = (projects) => ({ call: async () => { if (projects instanceof Error) throw projects; return { config: { projects } }; } });
  let real;
  let dir;
  before(() => {
    real = codex._seams.admitsRunning;
    codex._seams.admitsRunning = () => ({ supported: true, block: CODEX.capabilities.startupControl });
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rest-rows-')));
  });
  after(() => {
    codex._seams.admitsRunning = real;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the witness names rows below an empty composer as the reason only when nothing else is wrong', async () => {
    const loose = { statusRe: /^ {2}[^\s│╭╰╮╯›>].* · \S/, maxStatusRows: 1 };
    assert.equal((await witness(FIXTURE.panes.idleFullAuto.visible, loose)).why, paneWitness.UNCOVERED_ROWS);
    assert.equal((await witness(FIXTURE.panes.workingFirst.visible, loose)).why, 'a turn is running');
    const { visible } = FIXTURE.panes.idleFullAuto;
    assert.equal((await witness({ ...visible, x: 9 }, loose)).why === paneWitness.UNCOVERED_ROWS, false, 'a cursor past the composer\'s start is not an empty composer');
  });

  it('says so once, as a proof that could not be made, with the step that works for this folder', async () => {
    const seen = await _unmeasuredLook(conn({ [dir]: { trust_level: 'trusted' } }), channel, '0.181.0', dir);
    assert.deepEqual(seen, {
      ready: false, unavailable: true, lasting: false, unmeasured: true,
      observation: 'Codex 0.181.0 draws rows below its input line that TangleClaw has not measured',
      remedy: 'Press Fire startup prompt once the pane shows an empty composer.'
    });
    const TRUST = 'Add this folder under [projects] in Codex\'s config.toml with trust_level = "trusted", then press Fire startup prompt.';
    assert.equal((await _unmeasuredLook(conn(null), channel, '0.181.0', dir)).remedy, TRUST, 'a Fire alone would be refused there');
    assert.equal((await _unmeasuredLook(conn({ [dir]: { trust_level: 'untrusted' } }), channel, '0.181.0', dir)).remedy, TRUST);
    assert.equal((await _unmeasuredLook(conn(new Error('gone')), channel, '0.181.0', dir)).remedy, seen.remedy);
  });

  it('is not said of a version listed as verified, or when the profile cannot be read', async () => {
    for (const version of CODEX.capabilities.startupControl.verifiedVersions) assert.equal(await _unmeasuredLook(conn(null), channel, version, dir), null, version);
    codex._seams.admitsRunning = () => null;
    assert.equal(await _unmeasuredLook(conn(null), channel, '0.181.0', dir), null);
    codex._seams.admitsRunning = () => ({ supported: true, block: CODEX.capabilities.startupControl });
  });

  it('the launch gate waits the launch\'s window, or as long as its caller says: 0 is one look', async () => {
    const windows = [];
    const deps = {
      getSession: () => ({ id: 1, projectId: 2, engineId: 'codex' }), getProject: () => ({ path: dir }), getEngine: () => CODEX, launchWindowMs: 5,
      adapters: { codex: { awaitLaunchReady: async ({ windowMs }) => { windows.push(windowMs); return { ready: true }; } } }
    };
    for (const over of [{}, { windowMs: 0 }]) assert.deepEqual(await startupPrompt.launchGate({ sessionId: 1, sequenceId: 3, engineId: 'codex', ...over }, deps), { answer: 'ready' });
    assert.deepEqual(windows, [5, 0]);
  });

  it('the facade hands the mark on, and only when it was said', async () => {
    const answer = { ready: false, unavailable: true, unmeasured: true, observation: 'x', remedy: 'y' };
    const ask = (given) => startupControl.awaitLaunchReady({ engineId: 'codex', getProfile: () => CODEX, session: { id: 1 }, project: { path: dir }, windowMs: 0 }, { codex: { awaitLaunchReady: async () => given } });
    assert.deepEqual(await ask(answer), { answer: 'not-ready', unavailable: true, unmeasured: true, observation: 'x', remedy: 'y', whole: null });
    assert.equal('unmeasured' in await ask({ ...answer, unmeasured: undefined }), false);
  });
});
