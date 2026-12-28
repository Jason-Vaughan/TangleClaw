'use strict';

/*
 * #4424 — the session-start hook that says whether the rule files match. It is
 * run here as the engine runs it, against servers that answer in every way one
 * can. Whatever comes back it must end with 0 in under three seconds and print
 * one complete payload, and only the server's own whole answer may make it say
 * "matched". Then where it is registered and where not, and a real launch whose
 * hook asks at the earliest moment there is.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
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
const engines = require('../lib/engines');
const refresh = require('../lib/session-rules-refresh');
const { checkRuleFiles } = require('../lib/rules-check');

require('./_tmux-guard').installTmuxGuard();
// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();

const ROOT = path.join(__dirname, '..');
const NAME = 'sessionstart-verify-rules-claude.sh';
const HOOK = path.join(ROOT, 'data', 'hooks', NAME);
const EVENTS = Object.freeze(['startup', 'clear', 'compact']);
const LIMIT_MS = 3000;
const ACT = 'Run `tc rules` before you act.';
const DIGEST = '9fc59e76ee69';
const GOOD = `tc-rules-check 1 match 04:36:10 2 272,553 ${DIGEST} end`;

/**
 * Run a hook command as the engine does: through a shell, with the event on stdin.
 * @param {string} command
 * @param {Record<string, string>} env - The whole environment.
 * @param {string} [source] - Why the engine fired it.
 * @returns {Promise<{code: number, out: string, ms: number}>}
 */
function run(command, env, source = 'startup') {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const child = spawn('/bin/sh', ['-c', command], { env });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.resume();
    child.on('error', reject);
    child.stdin.on('error', () => { /* the hook does not read it and may be gone already */ });
    child.on('close', (code) => resolve({ code, out, ms: Number(process.hrtime.bigint() - started) / 1e6 }));
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', source }));
  });
}

/**
 * What a pane TangleClaw started carries.
 * @param {string} api
 * @returns {Record<string, string>}
 */
function pane(api) {
  return { PATH: process.env.PATH, TANGLECLAW_API: api, TANGLECLAW_PROJECT_ID: '112', TANGLECLAW_LAUNCH_ID: 'Ab_9-launch' };
}

/**
 * Hold a run to what every run promises, and give its text.
 * @param {{code: number, out: string, ms: number}} result
 * @param {string} [label]
 * @returns {string}
 */
function textOf(result, label) {
  assert.equal(result.code, 0, label);
  assert.ok(result.ms < LIMIT_MS, `${label}: took ${result.ms} ms`);
  assert.match(result.out, /^[^\n]+\n$/, `${label}: exactly one line`);
  const payload = JSON.parse(result.out);
  assert.deepEqual(Object.keys(payload), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(payload.hookSpecificOutput), ['hookEventName', 'additionalContext']);
  assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
  const text = payload.hookSpecificOutput.additionalContext;
  assert.ok(text.length <= 1000, `${label}: ${text.length} characters`);
  return text;
}

/**
 * Hold a run to "unknown", with the way to the rules in it.
 * @param {{code: number, out: string, ms: number}} result
 * @param {string} label
 * @returns {string}
 */
function unknown(result, label) {
  const text = textOf(result, label);
  assert.ok(text.startsWith('Rule files check: unknown. '), `${label}: ${text}`);
  assert.ok(text.endsWith(ACT), `${label}: ${text}`);
  assert.doesNotMatch(text, /matched/, label);
  return text;
}

/**
 * Serve while `work` runs.
 * @param {net.Server} server
 * @param {function(string): Promise<any>} work - Given the address.
 * @returns {Promise<any>}
 */
async function serving(server, work) {
  const open = new Set();
  server.on('connection', (socket) => { open.add(socket); socket.on('error', () => {}); socket.on('close', () => open.delete(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await work(`http://127.0.0.1:${server.address().port}`);
  } finally {
    for (const socket of open) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * Run the hook against a server that gives one answer.
 * @param {string|Buffer} body
 * @param {number} [status]
 * @param {object[]} [seen] - Receives the requests.
 * @param {string} [source]
 * @param {Record<string, string>} [more] - More environment.
 * @returns {Promise<{code: number, out: string, ms: number}>}
 */
function answered(body, status = 200, seen = [], source = 'startup', more = {}) {
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(status, { 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  return serving(server, (api) => run(`'${HOOK}'`, { ...pane(api), ...more }, source));
}

describe('the hook turns a whole answer into its own sentences (#4424)', () => {
  it('says a match on every event, asking once and as nobody but this launch', async () => {
    for (const source of EVENTS) {
      const seen = [];
      const text = textOf(await answered(GOOD, 200, seen, source), source);
      assert.equal(text, 'Rule files check: at 04:36:10Z the rule files on disk matched the rules in force. '
        + `Rules: 2 (#272, #553), set digest ${DIGEST}. This compares files only, not what was printed or read.`);
      assert.deepEqual(seen.map((r) => [r.method, r.url]), [['GET', '/api/tc/rules-check']]);
      assert.equal(seen[0].headers['x-tangleclaw-project-id'], '112');
      assert.equal(seen[0].headers['x-tangleclaw-launch-id'], 'Ab_9-launch');
      assert.equal(seen[0].headers['x-tangleclaw-cli'], undefined, 'the server would record a use of tc');
    }
  });

  it('says a match with no rule in force', async () => {
    assert.equal(textOf(await answered(`tc-rules-check 1 match 04:36:10 0 - ${DIGEST} end`)),
      `Rule files check: at 04:36:10Z no rule was in force, and the rule files on disk matched that, set digest ${DIGEST}. `
      + 'This compares files only, not what was printed or read.');
  });

  it('names every kind of difference and points at tc rules', async () => {
    const start = 'Rule files check: at 04:36:10Z the rule files on disk did not match the rules in force.';
    assert.equal(textOf(await answered('tc-rules-check 1 mismatch 04:36:10 2:4,30 1:5 1:7 1:6 1:2 mixed end')),
      `${start} Not in the files: #4, #30. Different text: #5. In the files but no longer in force: #7. `
      + `Named in the files as not carried: #6. Files not there: 2. The files are part new and part old. ${ACT}`);
    assert.equal(textOf(await answered('tc-rules-check 1 mismatch 04:36:10 - - 1:7 - - whole end')),
      `${start} In the files but no longer in force: #7. ${ACT}`);
    assert.equal(textOf(await answered('tc-rules-check 1 mismatch 04:36:10 9:1,2,3,4,5,6,7,8 - - - - whole end')),
      `${start} Not in the files: #1, #2, #3, #4, #5, #6, #7, #8 and 1 more. ${ACT}`);
  });

  it('stays within 1,000 characters with the most and the longest numbers', async () => {
    const ids = (n) => Array.from({ length: n }, (_, i) => 9999999900 + i).join(',');
    const list = `999999:${ids(8)}`;
    assert.match(textOf(await answered(`tc-rules-check 1 match 04:36:10 999999 ${ids(40)} ${DIGEST} end`)), / and 999959 more\)/);
    assert.match(textOf(await answered(`tc-rules-check 1 mismatch 04:36:10 ${list} ${list} ${list} ${list} ${list} mixed end`)), /part old\. Run/);
  });

  it('gives a reason of its own for each thing the server could not judge', async () => {
    const texts = new Set();
    for (const reason of ['profile', 'settings', 'hooks', 'file', 'layout', 'size']) {
      texts.add(unknown(await answered(`tc-rules-check 1 unknown ${reason} end`), reason));
    }
    texts.add(unknown(await answered('{"error":"no","code":"LAUNCH_BINDING_INVALID"}', 403), '403'));
    texts.add(unknown(await answered('{"error":"no","code":"RULES_CHECK_UNAVAILABLE"}', 503), '503'));
    texts.add(unknown(await answered('{"error":"no"}', 500), '500'));
    assert.equal(texts.size, 9, 'no two say the same');
  });
});

describe('anything else is unknown (#4424)', () => {
  const MISMATCH = 'tc-rules-check 1 mismatch 04:36:10 1:4 - - - - whole end';

  it('an answer that is not exactly one line of the fixed form', async () => {
    const cases = {
      nothing: '', rubbish: '<html>login</html>', 'JSON': '{"result":"match"}',
      'a second line': `${GOOD}\n${GOOD}`, 'a line before it': `\n${GOOD}`, 'a line end': `${GOOD}\n`, 'a carriage return': `${GOOD}\r`,
      'a line inside': GOOD.replace(' 272', '\n272'), 'no end': GOOD.slice(0, -4), 'cut in the digest': GOOD.slice(0, -10),
      'more behind it': `${GOOD} end`, 'foreign text between': GOOD.replace(DIGEST, `${DIGEST} "}} rm`),
      'a quote for a digest': GOOD.replace(DIGEST, '"9fc59e76ee6'), 'a short digest': GOOD.replace(DIGEST, '9fc5'),
      'another version': GOOD.replace('check 1', 'check 2'), 'two spaces': GOOD.replace(' match', '  match'), 'capitals': GOOD.toUpperCase(),
      'fewer rules than it says': GOOD.replace(' 2 ', ' 3 '), 'more rules than it says': GOOD.replace(' 2 ', ' 1 '),
      'none but one named': GOOD.replace(' 2 272,553', ' 0 272'), 'some but none named': GOOD.replace('272,553', '-'),
      'a rule twice': GOOD.replace('272,553', '272,272'), 'falling numbers': GOOD.replace('272,553', '553,272'),
      'a number from zero': GOOD.replace('272', '0272'), 'a missing number': GOOD.replace('272,553', '272,'),
      'no time': GOOD.replace('04:36:10', '99:99:99'),
      'a difference without one': MISMATCH.replace('1:4', '-'), 'a list that does not add up': MISMATCH.replace('1:4', '2:4'),
      'a field too few': MISMATCH.replace(' - -', ' -'), 'a field too many': MISMATCH.replace(' - -', ' - - -'),
      'neither whole nor mixed': MISMATCH.replace('whole', 'half'), 'another reason': 'tc-rules-check 1 unknown because end',
      'another result': GOOD.replace('match', 'fine'), 'a byte a shell drops': GOOD.replace('match', 'ma\0tch'),
      'far too much': `${GOOD}${' '.repeat(5000)}`
    };
    for (const [label, body] of Object.entries(cases)) {
      assert.ok(body !== GOOD && body !== MISMATCH, `${label}: the case must change something`);
      unknown(await answered(body), label);
    }
  });

  it('a time of day there is not, for a match and for a difference', async () => {
    for (const line of [GOOD, MISMATCH]) {
      for (const time of ['00:00:00', '19:59:59', '23:59:59']) {
        const text = textOf(await answered(line.replace('04:36:10', time)), time);
        assert.ok(text.startsWith(`Rule files check: at ${time}Z the rule files on disk `), `control: ${text}`);
      }
      for (const time of ['24:00:00', '24:36:10', '29:36:10', '30:36:10', '23:60:10', '23:36:60', '4:36:10']) {
        unknown(await answered(line.replace('04:36:10', time)), `${time} in ${line}`);
      }
    }
  });

  it('a good line with another status', async () => {
    for (const status of [201, 204, 302, 401, 403, 404, 500, 502, 503]) unknown(await answered(GOOD, status), String(status));
  });

  it('a server that stalls, breaks off, drips or never stops', async () => {
    const head = (length) => `HTTP/1.1 200 OK\r\nContent-Length: ${length}\r\n\r\n`;
    const cases = {
      silent: () => {},
      'half an answer': (socket) => { socket.end(head(GOOD.length + 1) + GOOD); },
      'head only': (socket) => { socket.write(head(GOOD.length)); },
      'byte by byte': (socket) => {
        const all = head(GOOD.length) + GOOD;
        let i = 0;
        const timer = setInterval(() => (i < all.length ? socket.write(all[i++]) : clearInterval(timer)), 100);
        socket.on('close', () => clearInterval(timer));
      },
      endless: (socket) => {
        socket.write('HTTP/1.1 200 OK\r\n\r\n');
        const more = () => { while (!socket.destroyed && socket.write(`${GOOD}\n`.repeat(500))); };
        socket.on('drain', more);
        more();
      },
      'no HTTP': (socket) => { socket.end(GOOD); }
    };
    for (const [label, behave] of Object.entries(cases)) {
      let connections = 0;
      const server = net.createServer((socket) => { connections += 1; socket.once('data', () => behave(socket)); });
      unknown(await serving(server, (api) => run(`'${HOOK}'`, pane(api))), label);
      assert.equal(connections, 1, `${label}: asked once, never again`);
    }
  });

  it('no server, no curl and no environment of a launched pane', async () => {
    const gone = await serving(net.createServer(), async (api) => api);
    unknown(await run(`'${HOOK}'`, pane(gone)), 'nobody listens');
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4424-bare-'));
    try {
      const head = execFileSync('/usr/bin/which', ['head'], { encoding: 'utf8' }).trim();
      fs.symlinkSync(head, path.join(bare, 'head'));
      unknown(await run(`'${HOOK}'`, { ...pane(gone), PATH: bare }), 'no curl');
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
    const seen = [];
    const server = http.createServer((req, res) => { seen.push(req.url); res.end(GOOD); });
    await serving(server, async (api) => {
      const full = pane(api);
      for (const key of ['TANGLECLAW_API', 'TANGLECLAW_PROJECT_ID', 'TANGLECLAW_LAUNCH_ID']) {
        const { [key]: _gone, ...rest } = full;
        unknown(await run(`'${HOOK}'`, rest), `without ${key}`);
        for (const odd of ['', `x"y`, `${full[key]}\nx-more: 1`, '-o/tmp/x']) unknown(await run(`'${HOOK}'`, { ...full, [key]: odd }), `${key}=${odd}`);
      }
    });
    assert.deepEqual(seen, [], 'nothing is asked with half an identity');
  });

  it('the user\'s curl settings and proxies change nothing', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4424-home-'));
    try {
      fs.writeFileSync(path.join(home, '.curlrc'), 'url = "http://127.0.0.1:1/other"\ninclude\n');
      const proxies = { http_proxy: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1' };
      const seen = [];
      assert.match(textOf(await answered(GOOD, 200, seen, 'startup', { HOME: home, ...proxies })), / matched /);
      assert.equal(seen.length, 1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('where the hook is registered (#4424)', () => {
  const profileOf = (id) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'engines', `${id}.json`), 'utf8'));
  const claude = profileOf('claude');
  const commands = (hooks) => (hooks.SessionStart || []).map((entry) => entry.hooks[0].command);
  let base;
  let prevBase;
  let project;
  const realInstallRoot = engines._internal.canonicalInstallRoot;

  before(() => {
    prevBase = store._getBasePath();
    store.close();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4424-reg-'));
    store._setBasePath(path.join(base, 'store'));
    store.init();
    // A space and a quote, as an operator's folder may have.
    engines._internal.canonicalInstallRoot = () => path.join(base, "it's an install");
    const dir = path.join(base, 'project');
    fs.mkdirSync(dir);
    project = store.projects.create({ name: 'verify-hook', path: dir, engine: 'claude' });
  });
  after(() => {
    engines._internal.canonicalInstallRoot = realInstallRoot;
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('once, last, on the three events that drop the context and no other', () => {
    for (const count of [0, 3]) {
      const entries = engines._buildBaselineHooks({ silentPrime: true }, claude, count).SessionStart;
      assert.equal(entries.length, count + 2);
      assert.equal(entries.filter((entry) => entry.hooks[0].command.includes(NAME)).length, 1);
      const last = entries[entries.length - 1];
      assert.equal(last.hooks[0].command, `{{TANGLECLAW_DIR}}/data/hooks/${NAME}`);
      assert.deepEqual(last.matcher.split('|').sort(), [...EVENTS].sort());
    }
  });

  it('not with silent prime off, not for another engine, and not by default', () => {
    assert.deepEqual(engines._buildBaselineHooks({ silentPrime: false }, claude, 2), {});
    const others = fs.readdirSync(path.join(ROOT, 'data', 'engines')).map((name) => path.basename(name, '.json')).filter((id) => id !== 'claude');
    assert.ok(others.length >= 4, 'precondition');
    for (const id of others) {
      const profile = profileOf(id);
      assert.equal(profile.silentRulesCheckScript, undefined, id);
      assert.ok(!commands(engines._buildBaselineHooks({ silentPrime: true }, profile, 2)).some((command) => command.includes(NAME)), id);
    }
    const undecided = { id: 'new', capabilities: { supportsSilentPrime: true } };
    assert.equal(commands(engines._buildBaselineHooks({ silentPrime: true }, undecided, 1)).length, 2, 'the prime and one rules hook');
  });

  it('in a real project: written, runnable, counted as no rule file, and removed again', async () => {
    const settings = path.join(project.path, '.claude', 'settings.local.json');
    const read = () => JSON.parse(fs.readFileSync(settings, 'utf8')).hooks || {};
    const mine = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo mine' }] };
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [mine] } }));
    store.projectConfig.save(project.path, { engine: 'claude', silentPrime: true });
    store.sessionRules.create({ content: 'be kind', projectId: project.id });

    engines.syncEngineHooks(project.path);
    engines.syncEngineHooks(project.path);
    const written = commands(read());
    assert.equal(written.length, 4, 'the operator\'s, the prime, one rules file, and the check once');
    assert.equal(written[0], 'echo mine');
    assert.ok(written[3].endsWith(NAME) || written[3].includes(NAME));
    assert.equal(refresh.registeredSlots(project.path), 1);
    assert.equal(refresh.refreshProjectRules(project.id).status, 'refreshed');
    assert.equal(checkRuleFiles(project).result, 'match', 'the check knows the hooks the sync really wrote, beside the operator\'s');
    for (let i = 0; i < 5; i += 1) store.sessionRules.create({ content: `long rule ${i} ${'y'.repeat(3000)}`, projectId: project.id });
    assert.equal(refresh.refreshProjectRules(project.id).hooksGrown, true);
    assert.ok(refresh.registeredSlots(project.path) > 1, 'precondition: several rules hooks');
    assert.equal(checkRuleFiles(project).result, 'match', 'and those for several files');
    unknown(await run(written[3], { PATH: process.env.PATH }), 'as written');

    store.projectConfig.save(project.path, { engine: 'claude', silentPrime: false });
    engines.syncEngineHooks(project.path);
    assert.deepEqual(read().SessionStart, [mine]);
  });
});

describe('a real launch is answered at the earliest moment its hook can ask (#4424)', () => {
  let base;
  let prevBase;
  let server;
  let sessions;
  let project = null;
  const real = {};

  before(async () => {
    prevBase = store._getBasePath();
    store.close();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4424-launch-'));
    store._setBasePath(path.join(base, 'store'));
    store.init();
    const projectsDir = path.join(base, 'projects');
    fs.mkdirSync(projectsDir);
    store.config.save({ ...store.config.load(), projectsDir, authEnabled: false });
    real.root = engines._internal.canonicalInstallRoot;
    engines._internal.canonicalInstallRoot = () => path.join(base, 'install');
    sessions = require('../lib/sessions');
    server = require('../server').createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  beforeEach(() => {
    Object.assign(real, { create: tmux.createSession, has: tmux.hasSession, keys: tmux.sendKeys, read: tmux.readSessionEnv, detect: engines.detectEngine });
    // Every request with a launch id makes the server ask whether it is the live Advisor's. There is none here.
    tmux.readSessionEnv = () => ({ value: null, answered: true, cause: null });
    tmux.hasSession = () => false;
    tmux.sendKeys = () => true;
    engines.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
  });
  afterEach(() => {
    // A test that failed half-way leaves its launch active: end it while the stand-ins are still in place.
    const left = project && store.sessions.getActive(project.id);
    if (left) store.sessions.kill(left.id, 'test');
    tmux.createSession = real.create;
    tmux.hasSession = real.has;
    tmux.sendKeys = real.keys;
    tmux.readSessionEnv = real.read;
    engines.detectEngine = real.detect;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    engines._internal.canonicalInstallRoot = real.root;
    store.close();
    store._setBasePath(prevBase);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('with a match, from the hooks the launch registered, and again after a clear and a compaction', async () => {
    const dir = path.join(base, 'projects', 'launched');
    fs.mkdirSync(dir);
    project = store.projects.create({ name: 'launched', path: dir, engine: 'claude' });
    store.projectConfig.save(dir, { engine: 'claude', silentPrime: true });
    const ids = ['be kind', 'be brief'].map((content) => store.sessionRules.create({ content, projectId: project.id }).id);

    let env;
    let first;
    const registered = () => JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8'))
      .hooks.SessionStart.map((entry) => entry.hooks[0].command).filter((command) => command.includes(NAME));
    tmux.createSession = (_name, opts) => {
      env = { ...opts.env, PATH: process.env.PATH, TANGLECLAW_API: `http://127.0.0.1:${server.address().port}` };
      assert.equal(store.sessions.getActive(project.id), null, 'precondition: the launch is not on record yet');
      // The engine starts here. Its hook runs while the launch is still going on.
      first = run(registered()[0], env);
      return true;
    };
    const launched = sessions.launchSession('launched');
    assert.equal(launched.error, null);
    assert.equal(registered().length, 1);
    assert.ok(env.TANGLECLAW_LAUNCH_ID && env.TANGLECLAW_PROJECT_ID === String(project.id), 'the launch gave the pane its identity');

    const matched = new RegExp(`matched the rules in force\\. Rules: 2 \\(#${ids[0]}, #${ids[1]}\\)`);
    assert.match(textOf(await first, 'startup'), matched);
    for (const source of ['clear', 'compact']) assert.match(textOf(await run(registered()[0], env, source), source), matched);

    const late = store.sessionRules.create({ content: 'be late', projectId: project.id }).id;
    assert.match(textOf(await run(registered()[0], env, 'compact')), new RegExp(`Not in the files: #${late}\\. ${ACT.replace(/[.]/g, '\\.')}$`));
    refresh.refreshProjectRules(project.id);
    assert.match(textOf(await run(registered()[0], env, 'clear')), /matched the rules in force\. Rules: 3 /);

    store.sessions.kill(launched.session.id, 'test');
    assert.match(unknown(await run(registered()[0], env), 'ended'), /did not verify this launch/);
  });
});
