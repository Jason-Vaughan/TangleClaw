'use strict';

// #3945 — since #3943 (PR #3946) `lib/tangleclaw-home.js#baseDir()` writes its
// per-process test base back to `process.env.TANGLECLAW_HOME`, so a child that
// inherits this process's env (no `env` option, or `{ ...process.env, … }`) is
// redirected with it. A child spawned with a HAND-BUILT env that neither
// spreads `process.env` nor sets `TANGLECLAW_HOME` still derives the real
// `~/.tangleclaw` and writes there. This scan finds every spawn of `server.js`
// or `bin/tc` under `test/` and refuses that shape (Arc A6822-LA-WAVE8, W1).
// `bin/tc` counts because starting it is enough to write: it refreshes the
// staged copy of itself that live panes run (#3967). Modeled on
// `test/tmux-session-names.test.js`; the sanctioned map follows the
// `VERIFIED_SAFE` shape in `test/tmux-guard.test.js`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Blank out comments, keeping every newline so reported lines stay right: a
 * spawn quoted in prose is never counted, and a key named in prose never
 * vouches for one. Neither `'test/*.js'` nor `'http://…'` opens a comment.
 * @param {string} src
 * @returns {string}
 */
function stripComments(src) {
  return src
    .replace(/(^|[\s;,{(])\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/(^|[\s;,{(])\/\/.*$/gm, '$1');
}

/** The `child_process` calls that start a process; `exec`/`execSync` take a command string. */
const SPAWNERS = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync'];

/**
 * The programs that write under the base directory just by starting, and how a
 * test names each: in the call's own text, as a path or as the last arguments
 * of a `path.join`, or through an identifier declared as its path (W1 rule b).
 * Never as part of a longer name: `with-scratch-server.js`, `bin/tc-bridge-helper`.
 */
const PROGRAMS = ['server.js', 'bin/tc'].map((name) => {
  const asPath = name.replace(/[./]/g, '\\$&');
  const asArgs = name.split('/').map((part) => `'${part.replace('.', '\\.')}'`).join(',\\s*');
  return {
    name,
    inCall: new RegExp(`(?<![\\w.-])${asPath}(?![\\w./-])|${asArgs}`),
    declared: new RegExp(`\\b(?:const|let|var)\\s+(\\w+)\\s*=\\s*(?:path\\.(?:join|resolve)\\([^;]*?${asArgs}\\)|(['"])[^'"\\n]*\\/${asPath}\\2)`, 'g')
  };
});

/** The whole token `process.env`, never a single key such as `process.env.PATH` or `process.env['PATH']`. */
const INHERITS = /\bprocess\.env\b(?!\??[.[])/;
/** `TANGLECLAW_HOME` given a value of its own: one copied from `process.env` is unset in a file that never asked for the base directory. */
const SETS_HOME = /\bTANGLECLAW_HOME\s*:(?!\s*(?:undefined|process\.env)\b)/;
/** Node's test marker taken out of an env, by destructuring or by overwriting it. */
const DROPS_MARKER = /\bNODE_TEST_CONTEXT\s*[:,}]/;
const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * The end of the string that starts at `i`, or `i` itself when none does: a
 * bracket or a comma inside one is not code.
 * @param {string} src
 * @param {number} i
 * @returns {number} Index of its last character
 */
function skipText(src, i) {
  if (!'\'"`'.includes(src[i])) return i;
  let end = i + 1;
  while (end < src.length && src[end] !== src[i]) end += src[end] === '\\' ? 2 : 1;
  return end;
}

/**
 * The text of a call from its opening paren to the matching close, found by
 * paren depth (a parenthesis counter, not a brace matcher: see the inventory
 * rule in `test/lift-helper.test.js`).
 * @param {string} src
 * @param {number} openAt - Index of the opening paren
 * @returns {string}
 */
function callText(src, openAt) {
  let depth = 0;
  for (let i = openAt; i < src.length; i++) {
    i = skipText(src, i);
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(openAt + 1, i);
  }
  return src.slice(openAt + 1);
}

/**
 * Split a call's arguments, or an object literal's properties, at the commas
 * that belong to it and not to something nested inside.
 * @param {string} text - Without the brackets around it
 * @returns {string[]} Trimmed
 */
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    i = skipText(text, i);
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth--;
    else if (text[i] === ',' && depth === 0) { parts.push(text.slice(from, i)); from = i + 1; }
  }
  return [...parts, text.slice(from)].map((p) => p.trim());
}

/**
 * The file's own ways of starting a process, a call of which is a start like
 * any other: a promisified spawner, and a function that hands its first
 * parameter on as the command, as `run(cmd, args, opts)` does. Such a function
 * can also build the env itself, whatever its caller passes, so where its own
 * spawn stands is kept for {@link programStarts} to judge.
 * @param {string} src
 * @returns {Map<string, {name: string, at: number}|null>} By name: the spawner behind it and the index of its opening paren, null for a promisified one
 */
function localSpawners(src) {
  const found = new Map([...src.matchAll(new RegExp(`\\b(\\w+)\\s*=\\s*(?:\\w+\\.)?promisify\\((?:\\w+\\.)?(?:${SPAWNERS.join('|')})\\)`, 'g'))].map((m) => [m[1], null]));
  const defined = /\bfunction\s+(\w+)\s*\(\s*(\w+)[^()]*\)\s*\{|\b(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\(\s*(\w+)[^()]*\)\s*=>/g;
  for (const m of src.matchAll(defined)) {
    const body = m.index + m[0].length;
    const own = new RegExp(`\\b(${SPAWNERS.join('|')})\\s*(?=\\(\\s*${m[2] || m[4]}\\s*,)`).exec(src.slice(body, body + 400));
    if (own) found.set(m[1] || m[3], { name: own[1], at: body + own.index + own[0].length });
  }
  return found;
}

/**
 * What `ident` stands for at `at`: its nearest declaration above, or a
 * parameter of the function around it, whichever is nearer.
 * @param {string} src
 * @param {string} ident
 * @param {number} at
 * @returns {{text: string, at: number}|null} The declaration's text; null for a parameter, whose value only the caller knows, and for a name declared nowhere above
 */
function declarationOf(src, ident, at) {
  const above = src.slice(0, at);
  const last = (re) => [...above.matchAll(re)].pop();
  const declared = last(new RegExp(`\\b(?:const|let|var)\\s+(?:${ident}|\\{[^;=]*\\.\\.\\.${ident}\\s*\\})\\s*=`, 'g'));
  const parameter = last(new RegExp(`(?<!\\b(?:if|for|while|switch|catch)\\s*)\\((?:[^()]*[\\s,{])?${ident}(?:[\\s,=}][^()]*)?\\)\\s*(?:=>|\\{)`, 'g'));
  if (!declared || (parameter && parameter.index > declared.index)) return null;
  const end = /;\s*$/m.exec(src.slice(declared.index));
  return { text: src.slice(declared.index, end ? declared.index + end.index : undefined), at: declared.index };
}

/**
 * The options argument of a start, '' when it has none. A callback is not one.
 * @param {string} name - The function called
 * @param {string[]} args - From {@link splitTop}
 * @returns {string}
 */
function optionsOf(name, args) {
  const rest = args.slice(1).filter((a) => a !== '' && !/^(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>)/.test(a));
  if (name === 'exec' || name === 'execSync') return rest[0] || '';
  return rest[1] || (rest[0] && rest[0].startsWith('{') ? rest[0] : '');
}

/**
 * Judge an env (W1 rule 3), first match wins; an identifier, or the spread of
 * one, is followed to its declaration.
 *
 * Inheriting is enough because the child then has either this process's
 * `TANGLECLAW_HOME`, once anything here has asked for the base directory, or
 * Node's `NODE_TEST_CONTEXT`, under which it makes a temporary base of its own.
 * An env that drops the marker has only the first to rely on, so it must name
 * the home. A helper handed the whole of `process.env`, as `outsidePane` is, is
 * trusted to pass it on.
 * @param {string} env - The env's text: an object literal, an identifier or a declaration
 * @param {string} src - The whole file
 * @param {number} at - Where that text stands
 * @param {boolean} [dropped] - Whether an env built from this one drops the marker
 * @returns {{verdict: 'accepted'|'flagged', reason: string}}
 */
function judgeEnv(env, src, at, dropped = false) {
  const drops = dropped || DROPS_MARKER.test(env);
  if (INHERITS.test(env) && !drops) return { verdict: 'accepted', reason: 'spreads process.env' };
  if (SETS_HOME.test(env)) return { verdict: 'accepted', reason: 'sets TANGLECLAW_HOME' };
  const home = /\bHOME\s*:\s*([\w$]+)\s*(?:[,}]|$)/.exec(env);
  if (home && new RegExp(`\\b${home[1]}\\s*=\\s*fs\\.mkdtempSync\\(`).test(src)) return { verdict: 'accepted', reason: 'sets HOME to a folder the test made' };
  for (const ident of IDENT.test(env) ? [env] : [...env.matchAll(/\.\.\.([\w$]+)\s*(?=[,}])/g)].map((m) => m[1])) {
    const found = declarationOf(src, ident, at);
    if (!found) continue;
    const deleted = new RegExp(`\\bdelete\\s+${ident}(?:\\.|\\[['"])NODE_TEST_CONTEXT\\b`).test(src);
    const through = judgeEnv(found.text, src, found.at, drops || deleted);
    if (through.verdict === 'accepted') return { verdict: 'accepted', reason: `${through.reason}, through ${ident}` };
  }
  return { verdict: 'flagged', reason: 'hand-built env: neither spreads process.env whole nor sets TANGLECLAW_HOME' };
}

/**
 * The env among an options literal's properties, '' when it sets none.
 * @param {string[]} properties - From {@link splitTop}
 * @returns {string}
 */
function envOf(properties) {
  const env = properties.map((p) => /^env(?:\s*:\s*([\s\S]+))?$/.exec(p)).find(Boolean);
  return env ? env[1] || 'env' : '';
}

/**
 * Judge the options of a start. Options this scan cannot read are flagged, not
 * taken for none.
 * @param {string} options - From {@link optionsOf}
 * @param {string} src - The whole file
 * @param {number} at - Where the start stands
 * @returns {{verdict: 'accepted'|'flagged', reason: string}}
 */
function judgeOptions(options, src, at) {
  const inherits = { verdict: 'accepted', reason: 'no env option, so the child inherits process.env' };
  if (options === '') return inherits;
  if (IDENT.test(options)) {
    const found = declarationOf(src, options, at);
    if (!found) return { verdict: 'flagged', reason: `the options come in as ${options}: name the home where the program is started` };
    return judgeOptions(found.text.slice(found.text.indexOf('=') + 1).trim(), src, found.at);
  }
  if (!options.startsWith('{')) return { verdict: 'flagged', reason: 'the options are not written as a literal: name the home where the program is started' };
  const properties = splitTop(options.replace(/^\{|\}$/g, ''));
  const env = envOf(properties);
  if (env) return judgeEnv(env, src, at);
  const spreads = properties.filter((p) => p.startsWith('...')).map((p) => judgeOptions(p.slice(3), src, at));
  return spreads.find((s) => s.verdict === 'flagged') || spreads[0] || inherits;
}

/**
 * Every start of one of the {@link PROGRAMS} in one source, each with its verdict.
 * @param {string} rawSrc
 * @returns {Array<{program: string, line: number, name: string, verdict: string, reason: string}>}
 */
function programStarts(rawSrc) {
  const src = stripComments(rawSrc);
  const wrappers = localSpawners(src);
  const calls = [...src.matchAll(new RegExp(`(?<![\\w$])(${[...SPAWNERS, ...wrappers.keys()].join('|')})\\s*\\(`, 'g'))];
  /** The verdict on one call: on the env its wrapper builds itself, else on the options written at the call. */
  const judge = (m, args) => {
    const own = wrappers.get(m[1]);
    const options = own ? optionsOf(own.name, splitTop(callText(src, own.at))) : '';
    const env = options.startsWith('{') ? envOf(splitTop(options.slice(1, -1))) : '';
    return env ? judgeEnv(env, src, own.at) : judgeOptions(optionsOf(m[1], args), src, m.index);
  };
  const found = [];
  for (const program of PROGRAMS) {
    const idents = [...src.matchAll(program.declared)].map((m) => m[1]);
    const byIdent = idents.length ? new RegExp(`\\b(?:${idents.join('|')})\\b`) : null;
    for (const m of calls) {
      const call = callText(src, m.index + m[0].length - 1);
      if (!program.inCall.test(call) && !(byIdent && byIdent.test(call))) continue;
      const line = src.slice(0, m.index).split('\n').length;
      found.push({ program: program.name, line, name: m[1], ...judge(m, splitTop(call)) });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/**
 * The files the scan reads: every `test/*.js` (helpers `_*.js` included) and
 * `test/helpers/*.js`; `test/fixtures/**` is excluded (its trees hold
 * `server.js` stand-ins, not suite code), and so is this file, whose
 * synthetic cases below quote the shapes it refuses.
 * @returns {string[]} Paths relative to `test/`
 */
function scannedFiles() {
  const top = fs.readdirSync(__dirname).filter((f) => f.endsWith('.js') && f !== path.basename(__filename));
  const helpers = fs.readdirSync(path.join(__dirname, 'helpers')).filter((f) => f.endsWith('.js')).map((f) => path.join('helpers', f));
  return [...top, ...helpers].sort();
}

/**
 * Scan the suite.
 * @returns {Array<{file: string, program: string, line: number, name: string, verdict: string, reason: string}>}
 */
function scanSuite() {
  const out = [];
  for (const file of scannedFiles()) {
    for (const s of programStarts(fs.readFileSync(path.join(__dirname, file), 'utf8'))) out.push({ file, ...s });
  }
  return out;
}

describe('the detector reads the shapes W1 names (#3945)', () => {
  const CASES = [
    ['a hand-built literal without the home is flagged',
      "spawn(process.execPath, ['server.js'], { env: { PATH: '/usr/bin', FOO: '1' }, stdio: 'pipe' });", ['flagged']],
    ['spreading process.env is accepted',
      "spawn(process.execPath, ['server.js'], { env: { ...process.env, FOO: '1' } });", ['accepted']],
    ['an explicit TANGLECLAW_HOME is accepted, through a server-path identifier',
      "const SERVER = path.join(__dirname, '..', 'server.js');\nspawnSync(process.execPath, [SERVER], { env: { TANGLECLAW_HOME: home, PATH: '/usr/bin' } });", ['accepted']],
    ['no env option is accepted',
      "fork(path.resolve(__dirname, '../server.js'), [], { stdio: 'pipe' });", ['accepted']],
    ['copying PATH alone is flagged',
      "execFile(process.execPath, ['server.js'], { env: { PATH: process.env.PATH } });", ['flagged']],
    ['an env identifier declared from outsidePane(process.env) is accepted',
      "const childEnv = outsidePane(process.env);\nchildEnv.X = '1';\nspawn(process.execPath, ['server.js'], { env: childEnv });", ['accepted']],
    ['the same spawn inside a comment is not counted',
      "// spawn(process.execPath, ['server.js'], { env: { FOO: '1' } });\n/* spawnSync(process.execPath, ['server.js'],\n   { env: { FOO: '1' } }); */", []],
    ['an exec command string naming server.js is judged too, and a helper spawn whose name merely contains server.js is not',
      "execSync('node server.js --once', { env: { FOO: '1' } });\nspawn(process.execPath, [path.join('scripts', 'with-scratch-server.js')], { env: { FOO: '1' } });", ['flagged']],
    ['copying one key by index, or past an optional chain, is flagged like copying it by name',
      "execFile(process.execPath, ['server.js'], { env: { PATH: process.env['PATH'] } });\nexecFile(process.execPath, ['server.js'], { env: { PATH: process.env?.PATH } });", ['flagged', 'flagged']],
    ['tc with an empty env is flagged: it falls back to the account\'s own home (#3967)',
      "const TC = path.join(__dirname, '..', 'bin', 'tc');\nspawnSync(process.execPath, [TC, '--help'], { env: {}, encoding: 'utf8' });", ['flagged']],
    ['tc named inside the call, with the real HOME copied over, is flagged; a program whose name only starts like it is not tc',
      "execFile(path.join(__dirname, '..', 'bin', 'tc'), ['ports'], { env: { PATH: process.env.PATH, HOME: process.env.HOME } }, done);\nspawnSync('bin/tc-bridge-helper', [], { env: {} });", ['flagged']],
    ['a helper that passes on its caller\'s env is flagged, whatever another env in the file holds',
      "const env = { ...process.env };\nfunction runTc(args, env) {\n  return new Promise((resolve) => execFile('./bin/tc', args, { env, encoding: 'utf8' }, (err, out) => resolve(out)));\n}", ['flagged']],
    ['the same helper is accepted once it names the home itself',
      "function runTc(args, env) {\n  return new Promise((resolve) => execFile('./bin/tc', args, { env: { TANGLECLAW_HOME: baseDir(), ...env } }, (err, out) => resolve(out)));\n}", ['accepted']],
    ['options and envs declared beforehand are followed, not taken for none',
      "const opts = { cwd: dir, env: { X: '1' } };\nspawnSync('bin/tc', ['ports'], opts);\nconst quiet = { stdio: 'pipe' };\nspawnSync('bin/tc', ['ports'], { ...quiet, ...opts });\nconst base = { TANGLECLAW_HOME: baseDir() };\nspawnSync('bin/tc', ['ports'], { env: { ...base, X: '1' } });", ['flagged', 'flagged', 'accepted']],
    ['options this scan cannot read are flagged, not taken for none',
      "spawnSync('bin/tc', ['ports'], spawnOptions());", ['flagged']],
    ['a file\'s own wrapper around spawn starts a program too',
      "function run(cmd, args, opts) { return spawn(cmd, args, { ...opts, stdio: 'pipe' }); }\nrun(process.execPath, ['bin/tc'], { env: {} });", ['flagged']],
    ['a wrapper that builds the env itself is judged on that one, and a promisified spawner is one too',
      "const bare = (cmd, args) => spawnSync(cmd, args, { env: { PATH: '/x' } });\nbare('bin/tc', []);\nconst whole = (cmd, args, env) => spawnSync(cmd, args, { env: { ...process.env, ...env } });\nwhole('bin/tc', [], { X: '1' });\nconst run = util.promisify(execFile);\nrun('bin/tc', [], { env: {} });", ['flagged', 'accepted', 'flagged']],
    ['an inherited env that drops the runner\'s marker has to name the home',
      "const { NODE_TEST_CONTEXT: _drop, ...env } = process.env;\nspawnSync('bin/tc', [], { env });\nspawnSync('bin/tc', [], { env: { ...env, TANGLECLAW_HOME: baseDir() } });\nconst { NODE_TEST_CONTEXT, ...rest } = process.env;\nspawnSync('bin/tc', [], { env: rest });\nconst bare = { ...process.env };\ndelete bare.NODE_TEST_CONTEXT;\nspawnSync('bin/tc', [], { env: bare });\nconst byIndex = { ...process.env };\ndelete byIndex['NODE_TEST_CONTEXT'];\nspawnSync('bin/tc', [], { env: byIndex });", ['flagged', 'accepted', 'flagged', 'flagged', 'flagged']],
    ['TANGLECLAW_HOME copied from process.env is flagged: a file that never asked for the base directory copies nothing',
      "spawnSync('bin/tc', [], { env: { TANGLECLAW_HOME: process.env.TANGLECLAW_HOME } });", ['flagged']],
    ['a HOME the test made is accepted',
      "const home = fs.mkdtempSync(path.join(os.tmpdir(), 'h-'));\nspawnSync('bin/tc', [], { env: { HOME: home } });", ['accepted']],
    ['neither the callback nor a comment vouches for the child',
      "execFile('bin/tc', [], { env: {} }, () => done({ ...process.env }));\nexecFile('bin/tc', [], { env: { X: '1' } // not ...process.env\n}, done);", ['flagged', 'flagged']],
    ['a quoted glob opens no comment, so the start after it is seen',
      "const glob = 'test/*.test.js';\nspawnSync('bin/tc', [], { env: {} });\n/* the end of a real comment */", ['flagged']]
  ];
  for (const [label, src, verdicts] of CASES) {
    it(label, () => {
      assert.deepEqual(programStarts(src).map((s) => s.verdict), verdicts);
    });
  }

  it('reports the line of the spawn, after comments are blanked without moving lines', () => {
    const src = "/* a\n   comment */\n\nspawn(process.execPath, ['server.js'], { env: { FOO: '1' } });";
    assert.deepEqual(programStarts(src).map((s) => s.line), [4]);
  });
});

describe('no test spawns server.js or bin/tc with a hand-built env lacking TANGLECLAW_HOME (#3945, #3967)', () => {
  // A file may spawn one without the home only to test no-home behaviour
  // itself; each entry says so. Empty: nothing in the suite does.
  const SANCTIONED = Object.freeze({});
  const seen = scanSuite();

  it('every server.js or bin/tc spawn in the suite inherits process.env or names the home', () => {
    const offenders = seen.filter((s) => s.verdict === 'flagged' && !SANCTIONED[s.file]);
    assert.deepEqual(offenders.map((o) => `${o.file}:${o.line} ${o.name}(…) of ${o.program}: ${o.reason}`), [],
      'a test spawns server.js or bin/tc with a hand-built env: spread process.env, set TANGLECLAW_HOME (`baseDir()` from lib/tangleclaw-home.js), or, for a test of no-home behaviour, add the file to SANCTIONED with the reason');
  });

  it('every SANCTIONED entry still exists and still trips the scan, so the list only ever shrinks', () => {
    for (const file of Object.keys(SANCTIONED)) {
      const full = path.join(__dirname, file);
      assert.ok(fs.existsSync(full), `${file} is in SANCTIONED but no longer exists`);
      assert.ok(programStarts(fs.readFileSync(full, 'utf8')).some((s) => s.verdict === 'flagged'),
        `${file} is in SANCTIONED but no longer spawns either with a hand-built env: remove the entry`);
    }
  });

  it('sees the suite\'s real server spawn, so an empty offender list is a finding and not a blind scan', () => {
    assert.ok(scannedFiles().includes('shared-docs-notice-routing.test.js'));
    assert.ok(scannedFiles().some((f) => f.startsWith('helpers' + path.sep)), 'helpers are scanned too');
    assert.ok(seen.some((s) => s.file === 'shared-docs-notice-routing.test.js' && s.verdict === 'accepted' && s.reason === 'spreads process.env'),
      `the boot-sweep test's spawn of server.js was not seen as an accepted spawn: ${JSON.stringify(seen)}`);
  });

  it('sees a start of tc in every file that gives bin/tc\'s path a name, so a new way of starting it cannot slip past', () => {
    const { declared } = PROGRAMS.find((p) => p.name === 'bin/tc');
    const naming = scannedFiles().filter((f) => stripComments(fs.readFileSync(path.join(__dirname, f), 'utf8')).search(declared) !== -1);
    assert.ok(naming.includes('tc-cli.test.js'), 'the suite does name it');
    const started = new Set(seen.filter((s) => s.program === 'bin/tc').map((s) => s.file));
    assert.deepEqual(naming.filter((f) => !started.has(f)), []);
  });
});
