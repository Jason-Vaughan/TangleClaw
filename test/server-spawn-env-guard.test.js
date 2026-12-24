'use strict';

// #3945 — since #3943 (PR #3946) `lib/tangleclaw-home.js#baseDir()` writes its
// per-process test base back to `process.env.TANGLECLAW_HOME`, so a child that
// inherits this process's env (no `env` option, or `{ ...process.env, … }`) is
// redirected with it. A child spawned with a HAND-BUILT env that neither
// spreads `process.env` nor sets `TANGLECLAW_HOME` still derives the real
// `~/.tangleclaw` and writes there. This scan finds every spawn of `server.js`
// under `test/` and refuses that shape (Arc A6822-LA-WAVE8, W1). Modeled on
// `test/tmux-session-names.test.js`; the sanctioned map follows the
// `VERIFIED_SAFE` shape in `test/tmux-guard.test.js`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Blank out comments, keeping every newline so reported lines stay right: a
 * spawn quoted in prose is never counted.
 * @param {string} src
 * @returns {string}
 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/^\s*\/\/.*$/gm, '');
}

/** The `child_process` calls that start a process; `exec`/`execSync` take a command string. */
const SPAWNERS = /\b(spawn|spawnSync|execFile|execFileSync|fork|exec|execSync)\s*\(/g;
/** `server.js` as a path segment: `'server.js'`, `../server.js`, never `with-scratch-server.js`. */
const SERVER_JS = /(?<![\w.-])server\.js\b/;
/** The whole token `process.env`, never a single key such as `process.env.PATH`. */
const INHERITS = /\bprocess\.env\b(?!\.)/;
const SETS_HOME = /\bTANGLECLAW_HOME\s*:/;
const VIA_HELPER = /\b(?:outsidePane|sanitizeEnv)\(\s*process\.env\s*\)/;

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
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(openAt + 1, i);
  }
  return src.slice(openAt + 1);
}

/**
 * Identifiers the file declares as a path to `server.js` (W1 rule b):
 * `path.join(…, 'server.js')`, `path.resolve(…, 'server.js')`, or a string
 * literal ending `/server.js`.
 * @param {string} src
 * @returns {string[]}
 */
function serverPathIdents(src) {
  const decl = /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:path\.(?:join|resolve)\([^;]*?'server\.js'\)|'[^'\n]*\/server\.js'|"[^"\n]*\/server\.js")/g;
  return [...src.matchAll(decl)].map((m) => m[1]);
}

/**
 * The declaration of `ident` in `src`, one hop, or '' when it has none.
 * @param {string} src
 * @param {string} ident
 * @returns {string}
 */
function declarationOf(src, ident) {
  const m = new RegExp(`\\b(?:const|let|var)\\s+${ident}\\s*=([\\s\\S]{0,600})`).exec(src);
  return m ? m[1] : '';
}

/**
 * Judge one call's `env` option (W1 rule 3, first match wins). The env text
 * runs from the `env` key to the end of the call: the predicates name tokens
 * no other option carries, so the over-reach costs nothing.
 * @param {string} call - The call's text, from {@link callText}
 * @param {string} src - The whole file, for resolving an identifier once
 * @returns {{verdict: 'accepted'|'flagged', reason: string}}
 */
function judgeEnv(call, src) {
  const envAt = call.search(/(^|[{,\s])env\s*[:,}]/);
  if (envAt === -1) return { verdict: 'accepted', reason: 'no env option, so the child inherits process.env' };
  const envText = call.slice(envAt);
  if (INHERITS.test(envText)) return { verdict: 'accepted', reason: 'spreads process.env' };
  if (SETS_HOME.test(envText)) return { verdict: 'accepted', reason: 'sets TANGLECLAW_HOME' };
  const named = /\benv\s*:\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*[,}]/.exec(envText);
  const ident = named ? named[1] : (/^[{,\s]*env\s*[,}]/.test(envText) ? 'env' : null);
  if (ident) {
    const decl = declarationOf(src, ident);
    if (INHERITS.test(decl) || VIA_HELPER.test(decl)) return { verdict: 'accepted', reason: `env identifier ${ident} derives from process.env` };
    if (SETS_HOME.test(decl)) return { verdict: 'accepted', reason: `env identifier ${ident} sets TANGLECLAW_HOME` };
  }
  return { verdict: 'flagged', reason: 'hand-built env: neither spreads process.env nor sets TANGLECLAW_HOME' };
}

/**
 * Every spawn of `server.js` in one source, each with its verdict.
 * @param {string} rawSrc
 * @returns {Array<{line: number, name: string, verdict: string, reason: string}>}
 */
function serverSpawns(rawSrc) {
  const src = stripComments(rawSrc);
  const idents = serverPathIdents(src);
  const byIdent = idents.length ? new RegExp(`\\b(?:${idents.join('|')})\\b`) : null;
  const found = [];
  for (const m of src.matchAll(SPAWNERS)) {
    const call = callText(src, m.index + m[0].length - 1);
    const commandString = m[1] === 'exec' || m[1] === 'execSync';
    const names = SERVER_JS.test(call) || (!commandString && byIdent !== null && byIdent.test(call));
    if (!names) continue;
    const line = src.slice(0, m.index).split('\n').length;
    found.push({ line, name: m[1], ...judgeEnv(call, src) });
  }
  return found;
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
 * @returns {Array<{file: string, line: number, name: string, verdict: string, reason: string}>}
 */
function scanSuite() {
  const out = [];
  for (const file of scannedFiles()) {
    for (const s of serverSpawns(fs.readFileSync(path.join(__dirname, file), 'utf8'))) out.push({ file, ...s });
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
      "execSync('node server.js --once', { env: { FOO: '1' } });\nspawn(process.execPath, [path.join('scripts', 'with-scratch-server.js')], { env: { FOO: '1' } });", ['flagged']]
  ];
  for (const [label, src, verdicts] of CASES) {
    it(label, () => {
      assert.deepEqual(serverSpawns(src).map((s) => s.verdict), verdicts);
    });
  }

  it('reports the line of the spawn, after comments are blanked without moving lines', () => {
    const src = "/* a\n   comment */\n\nspawn(process.execPath, ['server.js'], { env: { FOO: '1' } });";
    assert.deepEqual(serverSpawns(src).map((s) => s.line), [4]);
  });
});

describe('no test spawns server.js with a hand-built env lacking TANGLECLAW_HOME (#3945)', () => {
  // A file may spawn `server.js` without the home only to test no-home
  // behaviour itself; each entry says so. Empty: nothing in the suite does.
  const SANCTIONED = Object.freeze({});

  it('every server.js spawn in the suite inherits process.env or names the home', () => {
    const offenders = scanSuite().filter((s) => s.verdict === 'flagged' && !SANCTIONED[s.file]);
    assert.deepEqual(offenders.map((o) => `${o.file}:${o.line} ${o.name}(…): ${o.reason}`), [],
      'a test spawns server.js with a hand-built env: spread process.env, set TANGLECLAW_HOME, or, for a test of no-home behaviour, add the file to SANCTIONED with the reason');
  });

  it('every SANCTIONED entry still exists and still trips the scan, so the list only ever shrinks', () => {
    for (const file of Object.keys(SANCTIONED)) {
      const full = path.join(__dirname, file);
      assert.ok(fs.existsSync(full), `${file} is in SANCTIONED but no longer exists`);
      assert.ok(serverSpawns(fs.readFileSync(full, 'utf8')).some((s) => s.verdict === 'flagged'),
        `${file} is in SANCTIONED but no longer spawns server.js with a hand-built env: remove the entry`);
    }
  });

  it('sees the suite\'s real server spawn, so an empty offender list is a finding and not a blind scan', () => {
    const seen = scanSuite();
    assert.ok(scannedFiles().includes('shared-docs-notice-routing.test.js'));
    assert.ok(scannedFiles().some((f) => f.startsWith('helpers' + path.sep)), 'helpers are scanned too');
    assert.ok(seen.some((s) => s.file === 'shared-docs-notice-routing.test.js' && s.verdict === 'accepted' && s.reason === 'spreads process.env'),
      `the boot-sweep test's spawn of server.js was not seen as an accepted spawn: ${JSON.stringify(seen)}`);
  });
});
