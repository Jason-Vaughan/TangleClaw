'use strict';

/*
 * #3583 — Codex was pinned to the exact string `0.156.1` across
 * `data/engines/codex.json`'s `startupControl.verifiedVersions` and
 * `lib/startup-control-codex.js`'s `NO_DAEMON_VERSIONS` / `RECOMMENDED_VERSION`
 * / `UPDATE_PROMPT_MEASURED_ON`, so every new Codex release needed its own
 * TangleClaw PR just to be let through the native-channel gate at all.
 *
 * `startupControl.verifiedRange` (`lib/startup-control.js`) replaces that for
 * the native app-server protocol gate specifically: an inclusive semver span,
 * anchored to a hand-verified floor, backed by a live `initialize` /
 * `config/read` / `account/read` capability probe at BOTH ends rather than a
 * guess from version ordering, with an `excluding` list for any version
 * numerically inside the span that has its OWN documented reason (elsewhere
 * in this profile, or in a sibling capability) to withhold the claim anyway.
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

  it('anchors the range to the hand-verified exact version, not a guess', () => {
    const p = readProfile();
    const block = p.capabilities.startupControl;
    assert.ok(block.verifiedVersions.includes(block.verifiedRange.min), 'the range\'s floor must be a hand-verified version');
  });

  it('claims zero unprobed interior versions: the range has nothing between its own endpoints (#3583, PRR-A correction)', () => {
    const p = readProfile();
    const block = p.capabilities.startupControl;
    // An earlier version of this range spanned 0.156.1-0.175.0 with everything
    // in between covered by "semver continuity alone" — rejected by PRR-A
    // because Codex is pre-1.0 (`0.y.z`), where SemVer 2.0 makes no such
    // promise. The corrected range is exactly as wide as what was actually
    // probed: nothing published, non-prerelease sits strictly between its
    // own min and max, so there is no interior to make a claim about at all.
    assert.equal(block.verifiedRange.min, '0.174.0');
    assert.equal(block.verifiedRange.max, '0.175.0');
    assert.equal('excluding' in block.verifiedRange, false, 'nothing to exclude when nothing is interior');
    // Both endpoints are independently hand-verified, not merely a floor/ceiling pair.
    assert.deepEqual(block.verifiedVersions, ['0.156.1', '0.174.0']);
  });

  it('resolve() agrees with the declared, fully-probed range', () => {
    const p = readProfile();
    const saved = codex._internal._version.version;
    try {
      for (const [version, expectSupported] of [
        ['0.156.1', true], // exact, hand-verified
        ['0.157.1', false], // never claimed
        ['0.159.0', false], // never claimed; Lane C's wake fixtures rely on this staying unverified
        ['0.160.0', false], // never claimed (outside the narrowed range)
        ['0.161.0', false], // never claimed
        ['0.162.0', false], // never claimed
        ['0.170.0', false], // never claimed (the issue's own cited version, still unverified)
        ['0.173.0', false], // never claimed (just below the range's floor)
        ['0.174.0', true], // exact, hand-verified
        ['0.175.0', true], // the range's probed ceiling, no interior inference needed
        ['0.176.0', false], // above the range
        ['0.150.0', false] // below the range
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
