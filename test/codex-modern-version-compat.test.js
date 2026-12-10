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

  it('carves out every version this profile, or a sibling capability, has its own documented reason to withhold (#3583)', () => {
    const p = readProfile();
    const excluding = p.capabilities.startupControl.verifiedRange.excluding || [];
    // 0.157.1 / 0.159.0: no native-channel evidence anywhere in this profile —
    // 0.157.1's only prior claim is the separate, narrower `--no-daemon`-
    // acceptance evidence; 0.159.0 has none here at all (only a different
    // capability's fixture, which `test/medusa-wake-codex-fixtures.test.js`
    // (#2059, Lane C's run-only suite) relies on reading as unverified here).
    assert.ok(excluding.includes('0.157.1') && excluding.includes('0.159.0'), 'a version with no native-channel evidence of its own must not be swept in');
    // 0.161.0 / 0.162.0: this profile's OWN verifiedVersions evidence already
    // measured and declined to list these, for a documented reason.
    const measuredButDeclined = p.capabilities.startupControl.evidence.verifiedVersions.source;
    assert.match(measuredButDeclined, /0\.161\.0/);
    assert.match(measuredButDeclined, /0\.162\.0/);
    assert.ok(excluding.includes('0.161.0') && excluding.includes('0.162.0'), 'a version this profile already declined to list must not be swept in by the range');
  });

  it('resolve() agrees with the declared range and its exclusions', () => {
    const p = readProfile();
    const saved = codex._internal._version.version;
    try {
      for (const [version, expectSupported] of [
        ['0.156.1', true], // exact, hand-verified
        ['0.157.1', false], // excluded: no-daemon-only
        ['0.159.0', false], // excluded: Lane C's wake fixtures rely on this staying unverified
        ['0.160.0', true], // inside the range, not independently probed
        ['0.161.0', false], // excluded: wake pane-gate carve-out
        ['0.162.0', false], // excluded: wake pane-gate carve-out
        ['0.175.0', true], // the range's probed ceiling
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
