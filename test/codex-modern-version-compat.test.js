'use strict';

/*
 * #3583 — Codex was pinned to the exact string `0.156.1` across
 * `data/engines/codex.json`'s `startupControl.verifiedVersions` and
 * `lib/startup-control-codex.js`'s `NO_DAEMON_VERSIONS` / `RECOMMENDED_VERSION`
 * / `UPDATE_PROMPT_MEASURED_ON`, so every new Codex release needed its own
 * TangleClaw PR just to be let through the native-channel gate at all.
 *
 * `data/engines/codex.json` fixes this with exact-list-only admission:
 * `verifiedVersions` now names three independently, live-probed versions
 * (`0.156.1`, `0.174.0`, `0.175.0`), each confirmed with the same
 * `initialize`/`config/read`/`account/read` handshake against an isolated
 * install. An earlier version of this car instead declared a
 * `startupControl.verifiedRange` spanning `0.174.0`-`0.175.0`, reasoning
 * that nothing non-prerelease sat between those two probed endpoints — true
 * on the day it was written, but a range is a STANDING claim: it silently
 * admits any future release numerically inside its bounds, probed or not.
 * For a package still pre-1.0 (`0.y.z`), where SemVer 2.0 states the public
 * API may change at any time, that is exactly the version-ordering
 * inference `verifiedRange` exists to avoid (Architect Ruling A3583-1,
 * OPTION A). `lib/startup-control.js`'s generic `verifiedRange`/`excluding`/
 * canonical-SemVer machinery stays fully implemented and independently
 * unit-tested in `test/startup-control.test.js` for a future profile that
 * genuinely has a safe continuity story (e.g. a post-1.0 engine) — this
 * profile simply does not use it.
 *
 * `NO_DAEMON_VERSIONS` is a DIFFERENT claim (does the legacy, non-`--remote`
 * launch command's `--no-daemon` flag actually isolate one pane's Codex
 * process from another's) and is deliberately left unwidened — this file
 * does not claim otherwise.
 *
 * Section 1 below is host-independent (pure data/logic, always runs).
 * Section 2 is a live canary: necessarily host-dependent, like
 * `test/engine-launch-flags.test.js` (#731) — a Codex that is not installed
 * is skipped, not failed, because CI has no Codex. What it buys is that a
 * real protocol regression surfaces on any host that DOES have Codex,
 * instead of only on the day someone tries to use a newer one.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const sc = require('../lib/startup-control');
const codex = require('../lib/startup-control-codex');
const { AppServerConnection } = codex;

const PROFILE_PATH = path.join(__dirname, '..', 'data', 'engines', 'codex.json');

/**
 * Read the real, on-disk codex engine profile.
 * @returns {object}
 */
function readProfile() {
  return JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));
}

describe('codex.json\'s startupControl.verifiedRange is well-formed and matches its own evidence (#3583)', () => {
  it('declares no schema error', () => {
    const p = readProfile();
    assert.deepEqual(sc.blockErrors(p.capabilities.startupControl), []);
  });

  it('declares no verifiedRange at all: exact-list-only admission for this pre-1.0 engine (#3583, Architect Ruling A3583-1 OPTION A)', () => {
    const p = readProfile();
    const block = p.capabilities.startupControl;
    assert.equal('verifiedRange' in block, false, 'a range on a 0.y.z package is a standing claim over future, unprobed releases');
    assert.deepEqual(block.verifiedVersions, ['0.156.1', '0.174.0', '0.175.0']);
  });

  it('resolve() admits only the three exact, independently-probed versions — a nearby unlisted release refuses', () => {
    const p = readProfile();
    const saved = codex._internal._version.version;
    try {
      for (const [version, expectSupported] of [
        ['0.156.1', true], // exact, hand-verified
        ['0.157.1', false], // never probed
        ['0.159.0', false], // never probed; Lane C's wake fixtures rely on this staying unverified
        ['0.160.0', false], // never probed
        ['0.161.0', false], // never probed
        ['0.162.0', false], // never probed
        ['0.170.0', false], // never probed (the issue's own cited version, still unverified)
        ['0.173.0', false], // never probed
        ['0.174.0', true], // exact, hand-verified
        ['0.174.1', false], // never probed — a range would have silently admitted this as "between" 0.174.0 and 0.175.0
        ['0.175.0', true], // exact, hand-verified
        ['0.175.1', false], // never probed, and does not exist as of this writing
        ['0.176.0', false], // never probed
        ['0.150.0', false] // never probed
      ]) {
        codex._internal._version.version = version;
        assert.equal(sc.resolve(p).supported, expectSupported, version);
      }
    } finally {
      codex._internal._version.version = saved;
    }
  });
});

describe('a live, modern Codex, when one can be found on this host (#3583)', () => {
  /**
   * Resolve a Codex binary to probe against: an isolated modern install the
   * environment names explicitly (`TC_CODEX_MODERN_BIN`, e.g. the output of
   * `npm install --prefix <scratch> @openai/codex@<version>`, never the
   * shared global install another live session may depend on), or whatever
   * `codex` resolves to on PATH.
   * @returns {string|null}
   */
  function resolveCodexBin() {
    const override = process.env.TC_CODEX_MODERN_BIN;
    if (override && fs.existsSync(override)) return override;
    try {
      return execFileSync('which', ['codex'], { encoding: 'utf8', timeout: 5000 }).trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * `codex --version`'s `MAJOR.MINOR.PATCH`, or null when it cannot be read.
   * @param {string} bin - Executable path.
   * @returns {string|null}
   */
  function probedVersion(bin) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
      const m = /codex-cli\s+(\d+\.\d+\.\d+)/.exec(out);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  /**
   * Spawn a real `codex app-server` under a throwaway `CODEX_HOME` and a fake
   * key — the same isolation this profile's own evidence entries use, never
   * touching whatever account or socket a real launch is using — and run the
   * live `initialize` / `config/read` / `account/read` handshake the native
   * channel's `readiness` depends on.
   * @param {string} bin - Executable path.
   * @returns {Promise<{initialize: object, configRead: object, accountRead: object}>}
   */
  async function liveHandshake(bin) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-modern-canary-'));
    const codexHome = path.join(scratch, 'home');
    const projectDir = path.join(scratch, 'project');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const sockPath = path.join(scratch, 's.sock');
    const child = spawn(bin, ['app-server', '--listen', `unix://${sockPath}`], {
      cwd: projectDir,
      env: { ...process.env, CODEX_HOME: codexHome, OPENAI_API_KEY: 'sk-fake-canary-key-0000000000000000000000000000' },
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore']
    });
    try {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(sockPath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!fs.existsSync(sockPath)) throw new Error('the app-server never opened its socket');
      const conn = new AppServerConnection(sockPath);
      const initialize = await conn.open();
      const configRead = await conn.call('config/read', { cwd: projectDir });
      const accountRead = await conn.call('account/read', {});
      try { conn.client.close(); } catch { /* best-effort */ }
      return { initialize, configRead, accountRead };
    } finally {
      if (child.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
      try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
  }

  it('the native app-server handshake this profile\'s `readiness` depends on still holds', async (t) => {
    const bin = resolveCodexBin();
    if (!bin) {
      t.skip('no codex executable found (set TC_CODEX_MODERN_BIN to an isolated install, or install codex on PATH)');
      return;
    }
    const version = probedVersion(bin);
    if (!version) {
      t.skip(`${bin} did not answer --version with a parseable codex-cli MAJOR.MINOR.PATCH`);
      return;
    }

    const { initialize, configRead, accountRead } = await liveHandshake(bin);

    // `_serverVersion` (lib/startup-control-codex.js) reads the probed version
    // back out of this same field: a regression here breaks native-channel
    // readiness for every launch, not just this test.
    assert.equal(typeof initialize.userAgent, 'string');
    assert.match(initialize.userAgent, new RegExp(version.replace(/\./g, '\\.')), 'initialize.userAgent must carry the server\'s own version');

    // `readiness` reads `config.projects[path].trust_level`; a home with no
    // trust entries for anything must answer `null` here, not throw or omit
    // the key, or every fresh-home launch would read as unknown rather than
    // "no trust entry yet".
    assert.ok(configRead && typeof configRead === 'object' && 'config' in configRead);
    assert.equal(configRead.config.projects, null);

    // `readiness` also reads `account/read` for whether an account is named;
    // these two fields must exist whatever shape a future Codex adds around them.
    assert.ok(accountRead && typeof accountRead === 'object');
    assert.ok('account' in accountRead);
    assert.ok('requiresOpenaiAuth' in accountRead);

    // Report what was actually exercised, for a human reading CI output on a
    // host where this ran for real rather than skipping.
    t.diagnostic(`live handshake verified against codex-cli ${version} at ${bin}`);
  });

  it('this host\'s resolve() verdict for the probed version is at least as permissive as before #3583 (never more restrictive)', (t) => {
    const bin = resolveCodexBin();
    if (!bin) {
      t.skip('no codex executable found (set TC_CODEX_MODERN_BIN to an isolated install, or install codex on PATH)');
      return;
    }
    const version = probedVersion(bin);
    if (!version) {
      t.skip(`${bin} did not answer --version with a parseable codex-cli MAJOR.MINOR.PATCH`);
      return;
    }
    const p = readProfile();
    const wasExactlyVerifiedBefore = p.capabilities.startupControl.verifiedVersions.includes(version);
    const saved = codex._internal._version.version;
    try {
      codex._internal._version.version = version;
      const supportedNow = sc.resolve(p).supported;
      if (wasExactlyVerifiedBefore) assert.equal(supportedNow, true, `${version} was already exact-verified; widening the gate must not un-support it`);
      t.diagnostic(`resolve() for the host's installed codex-cli ${version}: supported=${supportedNow}`);
    } finally {
      codex._internal._version.version = saved;
    }
  });
});
