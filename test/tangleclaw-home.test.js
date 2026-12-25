'use strict';

// #828 — TangleClaw's base directory had two derivations, one from
// `process.env.HOME` and one from `os.homedir()`. They agree when `$HOME` is
// set (Node's `os.homedir()` prefers it) and disagree when it is NOT: the env
// read yields `''` while `os.homedir()` falls back to the passwd entry, so the
// store wrote its database to `/.tangleclaw/` while master state and git
// templates kept writing to the operator's real home. A half-relocated install
// is worse than an un-relocated one because it looks like it worked.
//
// The behaviour that matters here is a PROPERTY of the whole install, not of
// one module, so the second suite drives every derivation site at once: any new
// site that re-derives the base independently makes it fail.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const tangleclawHome = require('../lib/tangleclaw-home');

const REPO_ROOT = path.join(__dirname, '..');

// The derivation sites (#828): each used to derive the base for itself. Every
// expression is evaluated in a child process so the environment is in place
// before any module loads. The acceptance criterion for #828 is that an
// override relocates ALL of them or none; #3943 adds that the test runner's
// temporary base relocates all of them too.
const SITES = [
  ['store (database)', 'require("./lib/store")._getBasePath()', ''],
  ['memory backups', 'require("./lib/backup").defaultBackupsRoot()', 'backups/memory'],
  ['merge-role-guard wrapper, when PATH names none', 'require("./lib/tmux")._tccSafeWrapperDir(null)', 'merge-role-guard-wrapper'],
  ['managed workspaces', 'require("./lib/wrap-steps/learnings-coverage")._managedFallbackPath("/checkouts/p", "l.md", { projectName: "p" })', 'workspaces/p/l.md'],
  ['master state', 'require("./lib/master").masterHome()', 'master'],
  ['git template', 'require("./lib/git-template").templateDir()', 'git-template'],
  ['ttyd attach script', 'require("./lib/ttyd-attach").attachScriptPath()', 'deploy/ttyd-attach.sh'],
  ['advisor root', 'require("./lib/v6/g4-external-advisor").DEFAULT_ADVISOR_ROOT', 'advisor']
];

/**
 * Every regular file under `root`, as sorted root-relative paths.
 * @param {string} root
 * @returns {string[]}
 */
function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

describe('lib/tangleclaw-home', () => {
  let savedOverride, savedHome;

  beforeEach(() => {
    savedOverride = process.env[tangleclawHome.HOME_ENV];
    savedHome = process.env.HOME;
  });

  afterEach(() => {
    if (savedOverride === undefined) delete process.env[tangleclawHome.HOME_ENV];
    else process.env[tangleclawHome.HOME_ENV] = savedOverride;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  describe('baseDir', () => {
    it('the canonical derivation is the home directory plus .tangleclaw', () => {
      // Under the test runner `baseDir()` itself answers a temporary base
      // (#3943, below); the derivation an ordinary install gets is this one.
      assert.equal(tangleclawHome.canonicalBaseDir(), path.join(tangleclawHome.userHome(), '.tangleclaw'));
    });

    it('TANGLECLAW_HOME names the base directory itself, with no .tangleclaw appended', () => {
      process.env[tangleclawHome.HOME_ENV] = '/tmp/tc-scratch';
      assert.equal(tangleclawHome.baseDir(), '/tmp/tc-scratch');
    });

    it('resolves a relative override to absolute, so no consumer resolves it against its own cwd', () => {
      process.env[tangleclawHome.HOME_ENV] = 'rel/scratch';
      assert.equal(tangleclawHome.baseDir(), path.resolve('rel/scratch'));
    });

    it('ignores a blank override rather than treating cwd as the base directory', () => {
      // `path.resolve('')` is the cwd, so a variable exported empty by a shell
      // script would silently move every install onto whatever directory the
      // process happened to start in.
      for (const blank of ['', '   ']) {
        delete process.env[tangleclawHome.HOME_ENV];
        const unset = tangleclawHome.baseDir();
        process.env[tangleclawHome.HOME_ENV] = blank;
        assert.equal(tangleclawHome.baseDir(), unset, 'blank must read exactly as unset');
      }
    });

    it('is read at call time, so an override set after this module loaded is honoured', () => {
      delete process.env[tangleclawHome.HOME_ENV];
      const before = tangleclawHome.baseDir();
      process.env[tangleclawHome.HOME_ENV] = '/tmp/tc-late';
      assert.notEqual(tangleclawHome.baseDir(), before);
      assert.equal(tangleclawHome.baseDir(), '/tmp/tc-late');
    });
  });

  describe('an unresolvable home is named, not papered over', () => {
    it('throws instead of composing a cwd-relative base directory', () => {
      // `path.join('', '.tangleclaw')` drops the empty segment and yields the
      // RELATIVE `.tangleclaw`, so the store would seed a config and open an
      // empty database under the process's working directory and report a
      // healthy boot. Driven through a child with both home sources removed,
      // because `os.homedir()` cannot be stubbed in-process.
      const childEnv = { ...process.env };
      delete childEnv.HOME;
      delete childEnv[tangleclawHome.HOME_ENV];
      // Production semantics: under the test runner the default is a
      // temporary base (#3943), and this is about the canonical one.
      delete childEnv.NODE_TEST_CONTEXT;
      childEnv.USERPROFILE = '';
      const r = require('node:child_process').spawnSync(process.execPath, [
        '-e',
        // Force the failure the way the real one arrives: no home resolves.
        'const m = require("./lib/tangleclaw-home");'
        + 'const os = require("node:os"); os.homedir = () => "";'
        + 'delete process.env.HOME;'
        + 'try { process.stdout.write("RETURNED:" + m.baseDir()); }'
        + 'catch (e) { process.stdout.write("THREW:" + e.message); }'
      ], { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8' });
      assert.match(r.stdout, /^THREW:/, `expected a named error, got ${r.stdout}`);
      assert.match(r.stdout, new RegExp(tangleclawHome.HOME_ENV),
        'the error must name the override that fixes it');
    });
  });

  describe('userHome', () => {
    it('answers even with HOME unset — the case the two old derivations disagreed on', () => {
      // The env-read derivation returned `''` here and put the database at
      // `/.tangleclaw`. Asserted in a child process because deleting HOME in
      // this one would not change `os.homedir()`'s already-cached answer for
      // other suites sharing the process.
      //
      // The child reports whether HOME actually reached it unset, because
      // `env: {...}` silently keeping HOME would leave this passing for the
      // wrong reason — the guard would read as caution while testing nothing.
      const childEnv = { ...process.env };
      delete childEnv.HOME;
      const out = execFileSync(process.execPath, [
        '-e',
        'process.stdout.write(JSON.stringify({ home: require("./lib/tangleclaw-home").userHome(), envHome: process.env.HOME ?? null }))'
      ], { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8' });
      const got = JSON.parse(out);
      assert.equal(got.envHome, null, 'HOME reached the child still set — this case was never exercised');
      assert.notEqual(got.home, '');
      assert.ok(path.isAbsolute(got.home), `expected an absolute home, got ${got.home}`);

      // And the old env-only derivation is what fails here — stated as an
      // assertion rather than a comment, so the premise stays checked.
      const oldWay = execFileSync(process.execPath, [
        '-e',
        'process.stdout.write(JSON.stringify(process.env.HOME || ""))'
      ], { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8' });
      assert.equal(JSON.parse(oldWay), '', 'the derivation this replaced no longer diverges — re-check whether #828 still holds');
    });
  });
});

describe('#3943: under the test runner, an un-overridden base directory is a temporary one', () => {
  // Node sets NODE_TEST_CONTEXT in every test-file process; the redirect keys
  // on it, so these tests state that precondition instead of assuming it.
  const TMP_ROOT = fs.realpathSync(os.tmpdir());
  let savedOverride;

  beforeEach(() => {
    assert.ok(process.env.NODE_TEST_CONTEXT, 'this file runs under node --test, which sets NODE_TEST_CONTEXT');
    savedOverride = process.env[tangleclawHome.HOME_ENV];
  });

  afterEach(() => {
    if (savedOverride === undefined) delete process.env[tangleclawHome.HOME_ENV];
    else process.env[tangleclawHome.HOME_ENV] = savedOverride;
  });

  /**
   * @param {string} p
   * @param {string} root
   * @returns {boolean} Whether `p` is `root` or lies beneath it.
   */
  function under(p, root) {
    return p === root || p.startsWith(root + path.sep);
  }

  it('(1) answers one directory under the system temp dir, never under the home, and writes it back to TANGLECLAW_HOME', () => {
    delete process.env[tangleclawHome.HOME_ENV];
    const got = tangleclawHome.baseDir();
    assert.ok(under(got, TMP_ROOT), `${got} is not under ${TMP_ROOT}`);
    assert.ok(!under(got, tangleclawHome.userHome()), `${got} is under the real home`);
    assert.match(path.basename(got), /^tc-test-home-/);
    assert.ok(fs.statSync(got).isDirectory(), 'the test base exists');
    assert.equal(tangleclawHome.baseDir(), got, 'a second call answers the same directory');
    assert.equal(process.env[tangleclawHome.HOME_ENV], got, 'the directory was written back for children to inherit');
  });

  it('(2) a child spawned with this process\'s env derives the same base: the write-back is what reaches it', () => {
    delete process.env[tangleclawHome.HOME_ENV];
    const got = tangleclawHome.baseDir();
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(require("./lib/tangleclaw-home").baseDir())'],
      { cwd: REPO_ROOT, env: { ...process.env }, encoding: 'utf8' });
    assert.equal(out, got);
  });

  it('(3) a child with neither NODE_TEST_CONTEXT nor TANGLECLAW_HOME derives the canonical base: production is unchanged', () => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv[tangleclawHome.HOME_ENV];
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(require("./lib/tangleclaw-home").baseDir())'],
      { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8' });
    assert.equal(out, tangleclawHome.canonicalBaseDir());
    assert.equal(out, path.join(tangleclawHome.userHome(), '.tangleclaw'));
  });

  it('(4) every derivation site lands under the one temporary base, none under the home', () => {
    const childEnv = { ...process.env };
    delete childEnv[tangleclawHome.HOME_ENV];
    // One child for all the sites: the first derivation makes the base and
    // writes it back, and every later module must land under the same root.
    const script = 'const r = {}; '
      + SITES.map(([label, expr]) => `r[${JSON.stringify(label)}] = String(${expr});`).join(' ')
      + ' r.base = require("./lib/tangleclaw-home").baseDir(); process.stdout.write(JSON.stringify(r));';
    const got = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8' }));
    assert.ok(under(got.base, TMP_ROOT), `${got.base} is not under ${TMP_ROOT}`);
    for (const [label] of SITES) {
      assert.ok(under(got[label], got.base), `${label} resolved to ${got[label]}, outside the test base ${got.base}`);
      assert.ok(!under(got[label], tangleclawHome.userHome()), `${label} resolved under the real home: ${got[label]}`);
    }
  });

  it('(5) the #3943 repro: test/default-engine-wiring.test.js run in a throwaway HOME leaves it exactly as seeded', () => {
    // That one file exercises all three write classes the issue names: the
    // hook scripts (syncAllProjects), the commit-msg template and
    // init.templateDir (createProject/attachProject). A plain `node --test`,
    // no --require, as a developer would run it.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3943-home-'));
    try {
      const hooks = path.join(home, '.tangleclaw', 'data', 'hooks');
      fs.mkdirSync(hooks, { recursive: true });
      const marker = path.join(hooks, 'sessionstart-prime-claude.sh');
      const seeded = '# the live version\n';
      fs.writeFileSync(marker, seeded);
      const childEnv = { ...process.env, HOME: home };
      delete childEnv[tangleclawHome.HOME_ENV];
      delete childEnv.GIT_CONFIG_GLOBAL;
      delete childEnv.NODE_TEST_CONTEXT; // a shell has none; the inner runner sets its own
      const r = spawnSync(process.execPath, ['--test', 'test/default-engine-wiring.test.js'],
        { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8', timeout: 180000 });
      assert.equal(r.status, 0, `the inner run must pass, since a crashing run proves nothing:\n${String(r.stdout || '').slice(-1500)}\n${String(r.stderr || '').slice(-1500)}`);
      assert.equal(fs.readFileSync(marker, 'utf8'), seeded, 'the live hook script was replaced');
      assert.equal(fs.existsSync(path.join(home, '.gitconfig')), false, 'init.templateDir was written to ~/.gitconfig');
      assert.equal(fs.existsSync(path.join(home, '.tangleclaw', 'git-template')), false, 'the commit-msg template was written to the real base');
      assert.equal(fs.existsSync(path.join(home, '.tangleclaw', 'master')), false, 'the Project Master folder was written to the real base');
      assert.deepEqual(listFiles(home), [path.relative(home, marker)], 'something other than the seeded marker is under the throwaway HOME');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // (6) and (7) are in test/git-template.test.js.

  it('(8) hostBaseDir() answers the host\'s own base even after baseDir() has put the temporary one in TANGLECLAW_HOME', () => {
    delete process.env[tangleclawHome.HOME_ENV];
    const testBase = tangleclawHome.baseDir();
    assert.equal(process.env[tangleclawHome.HOME_ENV], testBase, 'premise: the write-back happened, so the variable names the temporary base');
    assert.equal(tangleclawHome.hostBaseDir(), tangleclawHome.canonicalBaseDir());
    assert.notEqual(tangleclawHome.hostBaseDir(), testBase);
    process.env[tangleclawHome.HOME_ENV] = '   ';
    assert.equal(tangleclawHome.hostBaseDir(), tangleclawHome.canonicalBaseDir(), 'a blank override must read exactly as unset');
  });

  it('(9) hostBaseDir() follows a TANGLECLAW_HOME that names another install', () => {
    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3943-second-install-'));
    try {
      process.env[tangleclawHome.HOME_ENV] = second;
      assert.equal(tangleclawHome.hostBaseDir(), path.resolve(second));
      assert.notEqual(tangleclawHome.hostBaseDir(), tangleclawHome.canonicalBaseDir());
    } finally {
      fs.rmSync(second, { recursive: true, force: true });
    }
  });
});

describe('paneEnv: what a pane is told about the base directory (#4010)', () => {
  /**
   * `paneEnv()` as a process with this `TANGLECLAW_HOME`, outside the test runner, answers it.
   * @param {string|undefined} override - `TANGLECLAW_HOME`, or undefined to leave it unset.
   * @param {object} [extra] - Further environment entries.
   * @returns {{pane: object, base: string}}
   */
  function paneEnvWith(override, extra = {}) {
    const env = { ...process.env, ...extra };
    delete env[tangleclawHome.HOME_ENV];
    if (!('NODE_TEST_CONTEXT' in extra)) delete env.NODE_TEST_CONTEXT;
    if (override !== undefined) env[tangleclawHome.HOME_ENV] = override;
    const script = 'const h = require("./lib/tangleclaw-home"); process.stdout.write(JSON.stringify({ pane: h.paneEnv(), base: h.baseDir() }));';
    return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, env, encoding: 'utf8' }));
  }

  it('names the overridden base, made absolute because a pane has its own working directory', () => {
    assert.deepEqual(paneEnvWith('/tmp/tc-scratch').pane, { TANGLECLAW_HOME: '/tmp/tc-scratch' });
    assert.deepEqual(paneEnvWith('scratch-base').pane, { TANGLECLAW_HOME: path.join(REPO_ROOT, 'scratch-base') });
  });

  it('is empty, not missing, without an override, so tmux cannot hand the pane another install\'s base', () => {
    for (const none of [undefined, '', '  ']) {
      const got = paneEnvWith(none);
      assert.deepEqual(got.pane, { TANGLECLAW_HOME: '' });
      assert.equal(got.base, tangleclawHome.canonicalBaseDir(), 'and the pane then derives the same base as this process');
    }
  });

  it('names the temporary base under the test runner, so a pane opened by a test never uses the real one', () => {
    const got = paneEnvWith(undefined, { NODE_TEST_CONTEXT: 'child-v8' });
    assert.deepEqual(got.pane, { TANGLECLAW_HOME: got.base });
    assert.notEqual(got.base, tangleclawHome.canonicalBaseDir());
  });
});

describe('one base directory across every derivation site (#828)', () => {
  /**
   * Evaluate an expression in a fresh node process with the base-directory
   * override set, returning its trimmed stdout.
   *
   * @param {string} expr - Expression whose value is a path
   * @param {string} base - Value for `TANGLECLAW_HOME`
   * @returns {string}
   */
  function resolveIn(expr, base) {
    return execFileSync(process.execPath, ['-e', `process.stdout.write(String(${expr}))`], {
      cwd: REPO_ROOT,
      env: { ...process.env, [tangleclawHome.HOME_ENV]: base },
      encoding: 'utf8'
    }).trim();
  }

  let scratch;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-base-'));
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  for (const [label, expr, suffix] of SITES) {
    it(`${label} relocates with the override`, () => {
      const got = resolveIn(expr, scratch);
      assert.equal(got, suffix ? path.join(scratch, ...suffix.split('/')) : scratch,
        `${label} did not follow TANGLECLAW_HOME — it derives the base directory independently`);
    });
  }

  it('no site is left behind: every site lands under the same root', () => {
    const roots = SITES.map(([, expr]) => resolveIn(expr, scratch));
    for (const got of roots) {
      assert.ok(got === scratch || got.startsWith(scratch + path.sep),
        `${got} is outside the overridden base ${scratch}`);
    }
    assert.equal(new Set(roots).size, roots.length,
      'two sites resolved to the same path — the fixture is not distinguishing them');
  });

  it('the PID file lands in the overridden base — checked by writing one, not by asking', () => {
    // `pidfile` exposes no path accessor, and inventing one for the test would
    // assert the derivation rather than the behaviour it drives. Drive the real
    // producer instead: `write()` with no argument is exactly what the server
    // calls at boot.
    execFileSync(process.execPath, ['-e', 'require("./lib/pidfile").write()'], {
      cwd: REPO_ROOT,
      env: { ...process.env, [tangleclawHome.HOME_ENV]: scratch },
      encoding: 'utf8'
    });
    assert.ok(fs.existsSync(path.join(scratch, 'tangleclaw.pid')),
      'pidfile wrote outside the overridden base — it derives the base directory independently');
  });
});
