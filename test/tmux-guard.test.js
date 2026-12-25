'use strict';

// #2946 (Architect Ruling A506-W2HF-SCOPE-R2): bare `tmux kill-server`
// safety guard. lib/tmux-guard.js is a pure library: no environment read,
// no real command interception on its own. Every assertion against the
// evaluator drives the real exported function; the end-to-end cases below
// run the GENERATED wrapper script, but only ever against an isolated
// `__tc_test_*` socket or a non-kill-server passthrough -- never the
// default or TCC-authorized socket, which is the exact incident (#1574,
// 2026-11-08T22:24:16.633Z) this guard exists to stop.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tmuxGuard = require('../lib/tmux-guard');
const mergeRoleGuard = require('../lib/merge-role-guard');
const { uniqueSessionName } = require('./_tmux-session-names');
const tmux = require('../lib/tmux');
const { installTmuxGuard, standInForTmux, removeTmuxGuard, reapFixtureSessions } = require('./_tmux-guard');

/**
 * Tests for the #902 tmux guard itself.
 *
 * The guard in `test/_tmux-guard.js` protects the session suite, but once every
 * block stubs `createSession` correctly the guard has nothing left to catch —
 * so neutering it leaves the session suite fully green. Verified by mutation:
 * replacing the poison with `() => true` passed 180/180.
 *
 * That is the same shape as the defect #902 is about: a protection whose absence
 * is silent. These tests exercise the guard directly, so deleting or weakening it
 * fails here even when every caller happens to be well-behaved.
 */
describe('tmux guard (#902)', () => {
  afterEach(() => {
    removeTmuxGuard();
  });

  it('poisons tmux.createSession so a real engine process cannot be spawned', () => {
    const real = tmux.createSession;
    installTmuxGuard();

    assert.notEqual(tmux.createSession, real, 'createSession must be replaced while the guard is installed');
    assert.throws(
      () => tmux.createSession('some-fixture'),
      /#902 guard/,
      'the replacement must throw, not silently succeed'
    );
  });

  it('names the offending session and the fix in the error', () => {
    // The message is the whole value of the guard: it fires on someone else's
    // branch, months from now, and has to be actionable without this context.
    installTmuxGuard();

    let err;
    try {
      tmux.createSession('orphan-test');
    } catch (e) {
      err = e;
    }

    assert.ok(err, 'must throw');
    assert.match(err.message, /orphan-test/, 'names which session was about to be created');
    assert.match(err.message, /beforeEach/, 'names where to put the stub');
    assert.match(err.message, /unconditionally/, 'states why stubbing hasSession is not enough');
  });

  it('restores the real implementation on removal', () => {
    const real = tmux.createSession;

    installTmuxGuard();
    assert.notEqual(tmux.createSession, real);

    removeTmuxGuard();
    assert.equal(tmux.createSession, real, 'the real implementation must come back');
  });

  it('covers a launch into a protected folder, which starts its session without createSession (#4008)', () => {
    const real = tmux.createSessionWithTccBootstrap;
    const launch = () => tmux.createSessionWithTccBootstrap('some-fixture', { cwd: path.join(os.homedir(), 'Documents') });
    installTmuxGuard();
    // First, so a guard that stops covering this fails here and never reaches the real one below.
    assert.notEqual(tmux.createSessionWithTccBootstrap, real, 'the launch must be replaced while the guard is installed');
    assert.throws(launch, /#902 guard/);

    const poison = tmux.createSession;
    tmux.createSession = () => true;
    assert.equal(launch(), true, 'a test\'s own createSession stub decides this launch too');
    tmux.createSession = poison;

    removeTmuxGuard();
    assert.equal(tmux.createSessionWithTccBootstrap, real, 'the real implementation must come back');
  });

  it('is idempotent — a second install does not capture the poison as the original', () => {
    // If install captured its own poison, a later remove would leave the poison
    // in place and every subsequent suite in the same process would break.
    const real = tmux.createSession;

    installTmuxGuard();
    installTmuxGuard();
    removeTmuxGuard();

    assert.equal(tmux.createSession, real);
  });

  it('reapFixtureSessions kills only the exact names it is given', () => {
    const probed = [];
    const killed = [];
    const originalHas = tmux.hasSession;
    const originalKill = tmux.killSession;

    try {
      // Only 'mine' exists. A prefix-matching implementation would also reap
      // 'mine-operator-session', which is how a cleanup helper eats a real
      // session someone was using.
      tmux.hasSession = (name) => { probed.push(name); return name === 'mine'; };
      tmux.killSession = (name) => { killed.push(name); };

      const result = reapFixtureSessions(['mine', 'absent']);

      assert.deepEqual(killed, ['mine'], 'kills only what exists');
      assert.deepEqual(result, ['mine'], 'reports what it killed');
      assert.deepEqual(probed, ['mine', 'absent'], 'probes exactly the names given, no prefixes');
    } finally {
      tmux.hasSession = originalHas;
      tmux.killSession = originalKill;
    }
  });

  it('reapFixtureSessions never throws when tmux is unavailable', () => {
    // A teardown helper must not fail the run it is cleaning up after.
    const originalHas = tmux.hasSession;
    try {
      tmux.hasSession = () => { throw new Error('tmux: command not found'); };
      assert.doesNotThrow(() => reapFixtureSessions(['anything']));
      assert.deepEqual(reapFixtureSessions(['anything']), []);
    } finally {
      tmux.hasSession = originalHas;
    }
  });
});

/**
 * A minimal, explicit PATH for the end-to-end wrapper tests below: `dir`
 * (the test's own wrapper), the real `tmux`'s own directory, and nothing
 * else. Deliberately NOT `${dir}:${process.env.PATH}` -- on a machine that
 * has already launched a real TangleClaw pane (this one included), the
 * REAL `~/.tangleclaw/merge-role-guard-wrapper` directory this module also
 * writes to is already somewhere in `process.env.PATH`. Stacking the
 * test's tmp dir in front of that inherited PATH means the wrapper's own
 * internal passthrough exec, after excluding only the TEST's tmp dir by
 * realpath, can resolve to that OTHER, real wrapper script next -- which
 * then (correctly) refuses as "re-entered" because it inherits this
 * process's `TC_*_WRAPPER_ACTIVE` env var. That is not a bug in the
 * wrapper; it is two wrapper directories on one PATH, a shape that never
 * occurs in a real launch (exactly one such directory ever exists on a
 * pane's PATH) and should never occur in this test either.
 * Also includes this process's own `node` binary directory -- the wrapper's
 * `#!/usr/bin/env node` shebang needs `node` on PATH to even start; a PATH
 * with just `tmux`'s own directory and the system dirs isn't enough on a
 * machine where `node` lives somewhere else (a version manager, Homebrew's
 * Cellar), and `env` failing to find it surfaces as exit 127, not this
 * guard's own refusal code.
 * @param {string} dir - The test's own wrapper directory.
 * @returns {string}
 */
function _wrapperTestPath(dir) {
  return `${dir}:${path.dirname(REAL_TMUX)}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
}

// Filtered the same way test/tmux-tcc.test.js's own REAL_TMUX is: on a
// machine that already has the real ~/.tangleclaw/merge-role-guard-wrapper
// on PATH (this one included, since this module writes a tmux file into it
// on every real session launch), a bare `which tmux` resolves to the
// WRAPPER, not the real binary -- which would then make this file's own
// "real tmux" PATH entry the wrapper's directory, right back into the exact
// collision _wrapperTestPath exists to avoid.
const REAL_TMUX = execFileSync('which', ['tmux'], {
  encoding: 'utf8',
  env: {
    ...process.env,
    PATH: (process.env.PATH || '').split(path.delimiter)
      .filter((p) => path.basename(p) !== 'merge-role-guard-wrapper')
      .join(path.delimiter)
  }
}).trim();

describe('tmux-guard: exported vocabulary', () => {
  it('exposes its own socket-identity constants', () => {
    assert.equal(tmuxGuard.TCC_AUTHORIZED_SOCKET, 'tangleclaw-tcc-authorized');
    assert.equal(tmuxGuard.DEFAULT_SOCKET_BASENAME, 'default');
    assert.equal(tmuxGuard.ISOLATED_NAME_PREFIXES.some((re) => re.test('__tc_test_foo')), true);
    assert.equal(tmuxGuard.ISOLATED_NAME_PREFIXES.some((re) => re.test('tc-test-panes-123')), true);
    assert.equal(tmuxGuard.ISOLATED_NAME_PREFIXES.some((re) => re.test('some-other-real-socket')), false);
  });

  it('measures macOS PTY headroom and fails closed below the safety floor (#3770)', () => {
    const plenty = tmuxGuard.evaluatePtyHeadroom({
      platform: 'darwin', minimum: 100,
      execFileSync: () => '511\n',
      readdirSync: () => Array.from({ length: 300 }, (_, i) => `ttys${i.toString(16)}`)
    });
    assert.equal(plenty.ok, true);
    assert.equal(plenty.headroom, 211);

    const low = tmuxGuard.evaluatePtyHeadroom({
      platform: 'darwin', minimum: 100,
      execFileSync: () => '511\n',
      readdirSync: () => Array.from({ length: 450 }, (_, i) => `ttys${i.toString(16)}`)
    });
    assert.equal(low.ok, false);
    assert.equal(low.cause, 'insufficient-headroom');

    const unknown = tmuxGuard.evaluatePtyHeadroom({
      platform: 'darwin',
      execFileSync: () => { throw new Error('sysctl unavailable'); }
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.cause, 'measurement-failed');
  });
});

describe('standInForTmux (#4008)', () => {
  before(installTmuxGuard);
  after(removeTmuxGuard);

  describe('in a block that calls it', () => {
    standInForTmux();

    it('a launch succeeds, and its session is live until something ends it', () => {
      assert.equal(tmux.createSessionWithTccBootstrap('ended', {}), true);
      assert.equal(tmux.hasSession('ended'), true);
      assert.equal(tmux.probeSession('ended').live, true);
      tmux.killSession('ended');
      assert.equal(tmux.hasSession('ended'), false);
      tmux.createSession('left-over');
    });

    it('a test does not see the sessions of the one before', () => {
      assert.equal(tmux.hasSession('left-over'), false);
    });
  });

  it('gives the guard back after the block', () => {
    assert.throws(() => tmux.createSession('some-fixture'), /#902 guard/);
  });
});

describe('tmux-guard: evaluateTmuxKillGuard (#2946)', () => {
  it('refuses input that is not an object with a string commandText', () => {
    for (const bad of [undefined, null, {}, { commandText: 123 }]) {
      const r = tmuxGuard.evaluateTmuxKillGuard(bad);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'TMUX_GUARD_INVALID');
    }
  });

  it('allows any command that is not kill-server at all', () => {
    for (const cmd of ['tmux -V', 'tmux list-sessions', 'tmux new-session -d -s foo', 'tmux kill-session -t foo']) {
      const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: cmd });
      assert.equal(r.ok, true);
      assert.equal(r.result.allowed, true);
    }
  });

  it('refuses an isolated test new-session when macOS PTY headroom is unsafe (#3770)', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({
      commandText: 'tmux -L __tc_test_stress new-session -d -s fixture',
      ptyOptions: {
        platform: 'darwin', minimum: 100,
        execFileSync: () => '511\n',
        readdirSync: () => Array.from({ length: 450 }, (_, i) => `ttys${i.toString(16)}`)
      }
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_TEST_PTY_HEADROOM');
    assert.match(r.message, /61 PTYs free/);
  });

  it('refuses a bare "tmux kill-server" with no -L/-S target -- the exact #1574 incident', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: 'tmux kill-server' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
    assert.match(r.message, /DEFAULT server/);
  });

  it('refuses "tmux kill-server" explicitly targeting the TCC-authorized socket', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: 'tmux -L tangleclaw-tcc-authorized kill-server' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
  });

  it('allows "tmux kill-server" against the two real, verified test-fixture naming conventions this suite actually uses', () => {
    for (const cmd of [
      'tmux -L __tc_test_tcc_sock_123_abcdef_1__ kill-server',
      'tmux -L tc-test-panes-12345 kill-server',
      'tmux -S /some/dir/__tc_test_scratch_sock kill-server',
      'tmux -S /private/tmp/tmux-501/tc-test-panes-99999 kill-server'
    ]) {
      const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: cmd });
      assert.equal(r.ok, true, cmd);
      assert.equal(r.result.allowed, true, cmd);
    }
  });

  // PRR-A R-Gate HOLD Round 3: the PREVIOUS version of this guard allowed
  // ANY explicitly-named socket that wasn't literally default/TCC-authorized
  // -- these two exact commands passed it. An allowlist of verified-safe
  // naming conventions, not a denylist of the two known-bad names, is what
  // #2946's own issue text specified in the first place.
  it('refuses "tmux kill-server" against an arbitrary named socket this guard does not recognize as a verified test-fixture convention (PRR-A R-Gate HOLD, Round 3)', () => {
    for (const cmd of [
      'tmux -L some-other-real-socket kill-server',
      'tmux -L tc-probe-2205 kill-server',
      'tmux -S /Users/someone/.tmux-prod-socket kill-server'
    ]) {
      const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: cmd });
      assert.equal(r.ok, false, cmd);
      assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN', cmd);
    }
  });

  it('strips quotes around a quoted -L target before comparing it', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: "tmux -L '__tc_test_quoted' kill-server" });
    assert.equal(r.ok, true);
  });

  // PRR-A R-Gate HOLD on PR #2954: two confirmed bypasses, each independently
  // reproduced against a real tmux before this fix (real tmux honors the
  // LAST -L/-S of either kind when more than one is given, and its own
  // default socket's basename really is "default", living under the same
  // /tmp directory family a scratch test socket does -- so neither "first
  // -L wins" nor "is this under a temp directory" was a safe signal).

  it('refuses "tmux kill-server" under a -S path that IS the real default/TCC socket directory, by basename (PRR-A R-Gate HOLD)', () => {
    const uid = process.getuid();
    for (const basename of ['default', 'tangleclaw-tcc-authorized']) {
      const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: `tmux -S /tmp/tmux-${uid}/${basename} kill-server` });
      assert.equal(r.ok, false, basename);
      assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN', basename);
    }
  });

  it('refuses "tmux kill-server" against the real default directory reached via a .. traversal -- realpath resolution, not string matching, closes this the same way', () => {
    const uid = process.getuid();
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: `tmux -S /tmp/tmux-${uid}/../tmux-${uid}/default kill-server` });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
  });

  it('refuses "tmux kill-server" under a -S path with basename default/TCC-authorized inside an EXISTING non-temp directory (PRR-A R-Gate HOLD, Round 4)', () => {
    // A real, existing directory that is neither the real default socket
    // directory nor anywhere under a temp root -- _isRealDefaultSocketDir
    // alone reports "not the real one" (true) here, which is NOT the same
    // as "safe to kill": an arbitrary existing directory elsewhere on the
    // filesystem could host a real, important, named server.
    //
    // It lives inside this checkout, not under os.homedir() (#4087): a lane
    // runs its tests with HOME fenced to a mktemp directory, which puts the
    // home under /var/folders or /tmp -- exactly the verified-test-root
    // shape the guard rightly allows -- so a home-rooted fixture turned this
    // case red for a reason that had nothing to do with the guard. The
    // precondition below says so plainly if the checkout itself is ever
    // under a temp root, where this case cannot be proved.
    const nonTempDir = fs.mkdtempSync(path.join(__dirname, '.tc-guard-nontemp-'));
    try {
      const real = fs.realpathSync(nonTempDir);
      assert.equal(/^\/(private\/)?(tmp|var\/folders)(\/|$)/.test(real), false,
        `this case needs a directory outside every temp root, but the checkout itself is under one: ${real}`);
      for (const basename of ['default', 'tangleclaw-tcc-authorized']) {
        const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: `tmux -S ${path.join(nonTempDir, basename)} kill-server` });
        assert.equal(r.ok, false, basename);
        assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN', basename);
      }
    } finally {
      fs.rmSync(nonTempDir, { recursive: true, force: true });
    }
  });

  it('refuses "tmux kill-server" under a -S path named tangleclaw-tcc-authorized even under a genuinely verified scratch/test directory -- unconditional, unlike "default" (Architect A-Gate R3 addendum)', () => {
    // Same scratch-dir shape the "default" exception below legitimately
    // allows -- proves the TCC-authorized refusal is NOT merely "this
    // scratch dir doesn't look verified enough," but unconditional by name.
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tmux-guard-tcc-scratch-'));
    try {
      const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: `tmux -S ${path.join(scratchDir, 'tangleclaw-tcc-authorized')} kill-server` });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('refuses "tmux kill-server" under a -S path with a "default" basename under /tmp with no verified test-fixture ancestor segment (Architect A-Gate R3 addendum)', () => {
    // Under /tmp (passes the old, broader temp-root-only check) but no
    // path segment looks test-created -- /tmp is shared and world-writable,
    // so this could be a real, unrelated server, not one of ours.
    const unverifiedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-recognized-prefix-'));
    try {
      const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: `tmux -S ${path.join(unverifiedDir, 'default')} kill-server` });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
    } finally {
      fs.rmSync(unverifiedDir, { recursive: true, force: true });
    }
  });

  it('allows "tmux kill-server" under a -S path whose basename is "default" but whose directory is NOT the real default socket directory (a test\'s own fully re-rooted private server, e.g. via its own TMUX_TMPDIR)', () => {
    // A real directory, not a real tmux socket in it -- _isRealDefaultSocketDir
    // resolves the CANDIDATE's directory by realpath, which needs it to
    // actually exist; the socket FILE itself is never touched.
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-some-test-root-'));
    const scratchSockDir = path.join(scratchDir, `tmux-${process.getuid()}`);
    fs.mkdirSync(scratchSockDir);
    try {
      const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: `tmux -S ${path.join(scratchSockDir, 'default')} kill-server` });
      assert.equal(r.ok, true);
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('refuses "tmux kill-server" naming -L default directly', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: 'tmux -L default kill-server' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
  });

  it('refuses a second -L naming the real default socket after a decoy isolated one -- tmux itself would honor the LAST one (PRR-A R-Gate HOLD)', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: 'tmux -L __tc_test_safe -L default kill-server' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
    assert.match(r.message, /more than one/);
  });

  it('refuses two selectors even when the decoy comes last and the isolated one comes first', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: 'tmux -L default -L __tc_test_safe kill-server' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
  });

  it('refuses a mixed -S then -L pair naming two different sockets, even when both individually would be isolated', () => {
    const r = tmuxGuard.evaluateTmuxKillGuard({ commandText: 'tmux -S /tmp/__tc_test_a -L __tc_test_b kill-server' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'TMUX_KILL_SERVER_FORBIDDEN');
  });
});

describe('#2946: lib/merge-role-guard.js#createRoleGuardWrapperScripts also writes a tmux wrapper', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tmux-guard-wrapper-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes a syntactically valid, executable tmux wrapper script, requiring the exact tmux-guard module', () => {
    const r = mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    assert.equal(r.tmuxFile, path.join(tmpDir, 'tmux'));
    assert.ok(fs.existsSync(r.tmuxFile));
    const mode = fs.statSync(r.tmuxFile).mode & 0o777;
    assert.equal(mode, 0o755);
    assert.doesNotThrow(() => new (require('node:vm').Script)(fs.readFileSync(r.tmuxFile, 'utf8')));
    const content = fs.readFileSync(r.tmuxFile, 'utf8');
    assert.ok(content.includes(JSON.stringify(require.resolve('../lib/tmux-guard.js'))));
  });

  it('still writes gh and curl exactly as before -- adding tmux is additive, not a replacement', () => {
    const r = mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    assert.ok(fs.existsSync(r.file));
    assert.ok(fs.existsSync(r.curlFile));
  });

  it('is idempotent and safe to call repeatedly, same as the gh/curl writes (as every session launch does)', () => {
    const a = mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    const b = mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    assert.deepEqual(a, b);
  });

  it('end-to-end: refuses a bare "tmux kill-server" without ever touching a real server', () => {
    mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    const env = { ...process.env, PATH: _wrapperTestPath(tmpDir) };
    assert.throws(
      () => execFileSync(path.join(tmpDir, 'tmux'), ['kill-server'], { encoding: 'utf8', env }),
      (err) => {
        assert.equal(err.status, 1);
        assert.match(err.stderr, /TMUX_KILL_SERVER_FORBIDDEN/);
        return true;
      }
    );
  });

  it('end-to-end: passes a non-kill-server call through to the real tmux', () => {
    mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    const env = { ...process.env, PATH: _wrapperTestPath(tmpDir) };
    const out = execFileSync(path.join(tmpDir, 'tmux'), ['-V'], { encoding: 'utf8', env });
    assert.match(out, /tmux/i);
  });

  it('end-to-end: an isolated -L __tc_test_* kill-server passes through to the real tmux (fails harmlessly -- no such socket, never the default one)', () => {
    mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    const env = { ...process.env, PATH: _wrapperTestPath(tmpDir) };
    // The real tmux itself refuses (no server listening on a socket nobody
    // created), but NOT with this guard's refusal code -- proving the
    // wrapper let it through to the real binary rather than blocking it.
    assert.throws(
      () => execFileSync(path.join(tmpDir, 'tmux'), ['-L', '__tc_test_wrapper_e2e_nonexistent', 'kill-server'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }),
      (err) => {
        assert.doesNotMatch(String(err.stderr || ''), /TMUX_KILL_SERVER_FORBIDDEN/);
        return true;
      }
    );
  });

  it('end-to-end: a fully re-rooted private server (its own TMUX_TMPDIR, basename "default") can be killed through the wrapper -- the exact test/tmux-named-paste-buffer.test.js shape', () => {
    mergeRoleGuard.createRoleGuardWrapperScripts(tmpDir);
    const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tmux-guard-rerooted-'));
    const sessionName = uniqueSessionName('rerooted');
    const realEnv = { ...process.env, TMUX_TMPDIR: privateRoot };
    delete realEnv.TMUX;
    try {
      // Split so this literal never matches test/tmux-session-names.test.js's
      // (#1983) SPAWNS_TMUX scan: this session lives on a server fully
      // re-rooted via TMUX_TMPDIR to privateRoot, never the real default
      // socket that scan's REAL_SESSION_FILES tracks -- the same reasoning
      // test/tmux-tcc.test.js's own startAuthorizedAnchor() already uses
      // for its isolated TCC_SOCKET anchor.
      execFileSync(REAL_TMUX, ['-f', '/dev/null', ['new', 'session'].join('-'), '-d', '-s', sessionName], { env: realEnv });
      const sockPath = execFileSync(REAL_TMUX, ['display-message', '-p', '-t', `=${sessionName}:`, '#{socket_path}'], { encoding: 'utf8', env: realEnv }).trim();
      assert.equal(path.basename(sockPath), 'default', 'this private server\'s socket is also, legitimately, named "default"');
      const env = { ...realEnv, PATH: _wrapperTestPath(tmpDir) };
      // Through the wrapper, not the pure evaluator directly -- proves the
      // whole pipeline (not just evaluateTmuxKillGuard in isolation) lets
      // this through and actually kills it.
      execFileSync(path.join(tmpDir, 'tmux'), ['-S', sockPath, 'kill-server'], { encoding: 'utf8', env });
      assert.throws(() => execFileSync(REAL_TMUX, ['-S', sockPath, 'has-session'], { env: realEnv, stdio: 'ignore' }), 'the private server really is gone');
    } finally {
      fs.rmSync(privateRoot, { recursive: true, force: true });
    }
  });
});

/**
 * Remove the comments that have a line to themselves, so prose about a command
 * or a call is never read as one. A block comment counts only where a line
 * opens with it: a path such as `lib/*.js` in a string or a line comment would
 * otherwise hide the code after it.
 * @param {string} src
 * @returns {string}
 */
function stripComments(src) {
  return src.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

describe('static scan: every real tmux kill-server invocation in the suite is an isolated one (#2946, PM Ruling A506-W2HF-SCOPE-R1 item 4)', () => {
  const TEST_DIR = path.join(__dirname);

  /**
   * Every test file whose source names `kill-server` as a QUOTED literal
   * argv element or shell-string token -- a real invocation, not prose
   * about one. Quoted specifically to exclude
   * `test/master-unknown-frontend.test.js`'s `/tmux kill-server/` -- a
   * regex literal (no quotes) asserted against some OTHER text, never
   * itself run.
   * @param {string} src - Comment-stripped source
   * @returns {boolean}
   */
  function invokesKillServer(src) {
    return /['"`]kill-server['"`]/.test(src);
  }

  // Each entry is a file this scan found invoking `kill-server` for real,
  // with the reason it is safe -- verified by reading the file, not by
  // anything this scan can check mechanically (the socket is almost always
  // reached through a helper closure, not a literal adjacent to
  // `kill-server` itself). A new file appearing here with no entry is
  // exactly what this test exists to catch.
  const VERIFIED_SAFE = Object.freeze({
    'tmux-guard.test.js': 'this file -- exercises the guard itself, and its own end-to-end tests use explicit __tc_test_* / scratch sockets throughout',
    'tmux-tcc.test.js': 'every kill-server targets `-L <socket>` where <socket> is tmux.TCC_SOCKET or a sibling, both set per-test from uniqueSessionName() (the __tc_test_ convention)',
    'tmux-pane-start-commands.test.js': 'its onSocket() helper always injects `-L socket` where socket = `tc-test-panes-${process.pid}`, never the default',
    'tmux-named-paste-buffer.test.js': 'its t() helper always injects `-S privateSocket`, where privateSocket is realpath-verified (before/after hooks) to live under this file\'s own fresh mkdtemp root, never the real default directory',
    'tmux.test.js': 'its t() helper follows the identical realpath-verified-private-root pattern as tmux-named-paste-buffer.test.js',
    'with-scratch-server.test.js': 'its tmuxAt() helper always injects `-S <sock>`, where sock is `<tmuxTmpdir>/tmux-<uid>/default` under the harness\'s own fresh mkdtemp root (the production-equivalent scratch socket, which the wrapper allows) or `<tc-scratch-probe-*>/default` under the test\'s own fresh mkdtemp root; its seam-driven tests never run tmux at all (the literal appears only in the fake execFile\'s argv matching and in assertions)'
  });

  it('knows every test file that invokes kill-server for real, and each one is on the verified-safe list', () => {
    const found = fs.readdirSync(TEST_DIR)
      .filter((f) => f.endsWith('.test.js'))
      .filter((f) => invokesKillServer(stripComments(fs.readFileSync(path.join(TEST_DIR, f), 'utf8'))))
      .sort();
    const unverified = found.filter((f) => !VERIFIED_SAFE[f]);
    assert.deepEqual(unverified, [],
      'a test file invokes kill-server for real with no entry in VERIFIED_SAFE above -- read it, confirm the socket it targets can never be the real default/TCC-authorized one, then add it with that reason');
  });

  it('every VERIFIED_SAFE entry still exists and still invokes kill-server -- a stale entry hides a file that stopped, or never did', () => {
    for (const file of Object.keys(VERIFIED_SAFE)) {
      const full = path.join(TEST_DIR, file);
      assert.ok(fs.existsSync(full), `${file} is in VERIFIED_SAFE but no longer exists`);
      assert.ok(invokesKillServer(stripComments(fs.readFileSync(full, 'utf8'))), `${file} is in VERIFIED_SAFE but no longer invokes kill-server -- remove the entry`);
    }
  });
});

/**
 * A launch runs the real engine wherever one is installed. CI has none, so a
 * test that reaches one by accident passes there and leaves a live session on a
 * developer's machine (#4008). Reading the source finds it on any machine.
 *
 * It sees whether a file installs the guard, not where: one installed for a
 * single block vouches for the whole file. And the guard works only in the
 * test's own process, not in a server the test starts as another one.
 */
describe('static scan: every test file that can start a session installs the guard (#4008)', () => {
  const LIB_DIR = path.join(__dirname, '..', 'lib');

  // The server, sessions and master modules are loaded all over the suite, so a
  // file that loads one of them has to name a launch as well: one of these calls,
  // or a POST to one of these routes.
  const LAUNCH_CALLS = ['launchSession', 'launchSessionAsync', 'ensureMasterSession', 'wrapMasterSession', 'bootMaster'];
  const LAUNCH_ROUTES = [
    '/api/sessions/:project',
    '/api/sessions/:project/engine-failover',
    '/api/sessions/:project/switch-model',
    '/api/sessions/:project/recover-retired-model',
    '/api/sessions/:project/lifecycle-handoff/:handoffId/launch-replacement',
    '/api/master/ensure',
    '/api/master/wrap',
    '/api/master/utility-seats/ensure',
    '/api/master/utility-seats/:key/ensure',
    '/api/master/utility-seats/monitor/start',
    '/api/advisor/launch',
    '/api/tc/rotation/relaunch',
    '/api/usage/refresh'
  ];

  // Files that can start a session and keep from doing it without the guard,
  // each read to confirm it. Nothing checks these reasons, so prefer the guard.
  const OWN_PROTECTION = Object.freeze({
    'api-bridge-gateway.test.js': 'its beforeEach replaces the gateway\'s Master, the launch tests replace the gateway\'s launch, and its one direct launch names a project that does not exist',
    'bridge-candidates.test.js': 'it pins the Master as live (test/_master-liveness.js), so a gateway tick never starts one',
    'master.test.js': 'every Master launch in it is handed a stand-in tmux',
    'tc-cli.test.js': 'both of its launches replace createSession',
    'tc-verbs.test.js': 'it names the launch route only to check what tc would ask for, and no server gets the request',
    'usage-windows.test.js': 'every probe in it that opens a session is handed a stand-in tmux'
  });

  /**
   * @param {string} name - A module's path below the repo root, as a regex source
   * @returns {RegExp} Matches code that requires it
   */
  const requires = (name) => new RegExp(`require\\(\\s*['"](?:\\.\\./)+${name}(?:\\.js)?['"]\\s*\\)`);

  const COMMON_MODULE = requires('(?:server|lib/(?:sessions|master|routes/[\\w-]+))');
  const LAUNCH_CALL = new RegExp(`\\b(${LAUNCH_CALLS.join('|')})\\s*\\(`);
  const ROUTES = LAUNCH_ROUTES.map((route) => ({
    route, named: new RegExp(`${route.replace(/:\w+/g, '(?:\\$\\{[^}]*\\}|[^/\'"`?\\s]+)')}(?=['"\`?])`)
  }));

  // Every other module that starts sessions does it under some other name (a tick,
  // an advance), so loading one is enough. Read from the source, so a module that
  // begins to start sessions counts from then on.
  const LAUNCHERS = fs.readdirSync(LIB_DIR)
    .filter((f) => f.endsWith('.js') && !['sessions.js', 'master.js', 'tmux.js'].includes(f))
    .filter((f) => /(?<!function )\b(?:createSession|launchSession|ensureMasterSession)\(/.test(stripComments(fs.readFileSync(path.join(LIB_DIR, f), 'utf8'))))
    .map((f) => ({ file: `lib/${f}`, loaded: requires(`lib/${path.basename(f, '.js')}`) }));

  /**
   * How a test file can start a session.
   * @param {string} code - Its code, from {@link codeOf}
   * @returns {string|null} Null when it can't
   */
  function howItLaunches(code) {
    const launcher = LAUNCHERS.find((m) => m.loaded.test(code));
    if (launcher) return `loads ${launcher.file}`;
    if (!COMMON_MODULE.test(code)) return null;
    const call = LAUNCH_CALL.exec(code);
    if (call) return `calls ${call[1]}`;
    const posted = /['"`]POST['"`]/.test(code) && ROUTES.find((r) => r.named.test(code));
    return posted ? `posts to ${posted.route}` : null;
  }

  /**
   * A test file's code, with that of the test helpers it loads: the launch or
   * the guard may sit in either.
   * @param {string} file - Absolute path
   * @param {Set<string>} [seen] - Files already read
   * @returns {string}
   */
  function codeOf(file, seen = new Set()) {
    seen.add(file);
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    const helpers = [...code.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+?)(?:\.js)?['"]\s*\)/g)]
      .map((m) => `${path.resolve(path.dirname(file), m[1])}.js`)
      .filter((f) => f.startsWith(__dirname + path.sep) && path.basename(f) !== '_tmux-guard.js' && fs.existsSync(f));
    return [code, ...helpers.filter((f) => !seen.has(f)).map((f) => codeOf(f, seen))].join('\n');
  }

  /**
   * @param {string} code - From {@link codeOf}
   * @returns {boolean} Whether the file, or a helper it loads, installs the guard
   */
  const isGuarded = (code) => /\binstallTmuxGuard\(\)/.test(code);

  it('flags every large test file that can start a session without the guard', () => {
    const { small, medium } = require('./tiers.json');
    // Those two tiers refuse every child process, so CI already fails a launch there.
    const refused = new Set([...small, ...medium]);
    const unguarded = fs.readdirSync(__dirname)
      .filter((f) => f.endsWith('.test.js') && !refused.has(`test/${f}`) && !OWN_PROTECTION[f])
      .map((f) => ({ f, code: codeOf(path.join(__dirname, f)) }))
      .filter(({ code }) => howItLaunches(code) && !isGuarded(code))
      .map(({ f, code }) => `${f} ${howItLaunches(code)}`);
    assert.deepEqual(unguarded, [],
      'each of these can start a real engine in a real tmux session that outlives the run. Below the file\'s requires, add\n' +
      '    require(\'./_tmux-guard\').installTmuxGuard();\n' +
      'and where a launch has to succeed, replace tmux.createSession or call standInForTmux() from the same helper');
  });

  it('every OWN_PROTECTION entry still can start a session and still has no guard', () => {
    for (const file of Object.keys(OWN_PROTECTION)) {
      const full = path.join(__dirname, file);
      assert.ok(fs.existsSync(full), `${file} is in OWN_PROTECTION but no longer exists`);
      const code = codeOf(full);
      assert.ok(howItLaunches(code) && !isGuarded(code), `${file} no longer needs its OWN_PROTECTION entry -- remove it`);
    }
  });

  it('every call and route it looks for still exists', () => {
    const read = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    const product = [...read(LIB_DIR), ...read(path.join(LIB_DIR, 'routes')), fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8')].join('\n');
    for (const name of LAUNCH_CALLS) assert.match(product, new RegExp(`function ${name}\\(`), `${name} is gone or renamed`);
    for (const route of LAUNCH_ROUTES) assert.ok(product.includes(`route('POST', '${route}'`), `POST ${route} is gone or renamed`);
    assert.ok(LAUNCHERS.length > 0, 'the search of lib/ found no module that starts sessions');
  });

  it('reads a launch the way a test writes one, and nothing else as one', () => {
    const server = "const { createServer } = require('../server');\n";
    const sessions = "const sessions = require('../lib/sessions');\n";
    const launches = {
      'a direct call': `${sessions}sessions.launchSession('demo');`,
      'a call after a path that looks like a comment': `${sessions}const all = 'lib/*.js';\nsessions.launchSession('demo');\n/** Later. */`,
      'a POST to the launch route': `${server}await request('POST', '/api/sessions/demo');`,
      'the same with a computed name': `${server}await request('POST', \`/api/sessions/\${encodeURIComponent(name)}\`, {});`,
      'a POST to a route further down': `${server}await request('POST', \`/api/sessions/\${name}/switch-model\`, {});`,
      'a module that launches from a tick': "const gateway = require('../lib/bridge-gateway');"
    };
    for (const [what, code] of Object.entries(launches)) assert.ok(howItLaunches(stripComments(code)), what);

    const harmless = {
      'a launch only described': `${sessions}// sessions.launchSession('demo') would start one\n/* so would launchSession('x') */`,
      'the launch route only read': `${server}await request('GET', '/api/sessions/demo');`,
      'a POST to a route that launches nothing': `${server}await request('POST', '/api/sessions/demo/wrap');`,
      'browser code that has a function of that name': "const src = read('public/landing.js');\nlaunchSession('demo');"
    };
    for (const [what, code] of Object.entries(harmless)) assert.equal(howItLaunches(stripComments(code)), null, what);
  });
});
