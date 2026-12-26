'use strict';

/**
 * `scripts/audit-engine-models.js` (#3442): the CI integrity gate for this
 * repo's own model catalog, plus unit coverage for the audit's four
 * buckets (NEW, RETIRED, LEGACY_CLAUDE_VARIANTS, ENGINE_DRIFT) against
 * synthetic fixtures -- never against a live CLI or this machine's real
 * `~/.tangleclaw` install, which is why every test below passes `deps` and
 * none of them spawn a subprocess or open a real SQLite database.
 *
 * The gate itself (`describe('gate')` below) runs the real scanner against
 * THIS repo's own `public/*.js` -- the one source every checkout of this
 * repo carries byte-identical, so a CI gate can ratchet it against a
 * tracked baseline: a new hardcoded Claude id beyond the baseline fails CI,
 * same as `test/dead-exports-baseline.json`'s ratchet for dead exports.
 * `scripts/audit-engine-models.js` (new) and `data/engines/claude.json`
 * (whose `offered` list this gate compares against) were the only files
 * this change's car (v682-W1-D) owned to touch -- `public/api-helper.js`
 * and `public/ui.js` are not, so the baseline below records what already
 * existed rather than fixing it (see the PR body and
 * docs/runbooks/model-rotation-hotfix.md).
 *
 * `.tangleclaw/project.json` is deliberately NOT gated here even though
 * `findLegacyClaudeVariantsInProjectConfig` covers it too (own unit tests
 * below, against a fixture): the real file is `.gitignore`d
 * (`.tangleclaw/*`), so it is per-checkout machine state, not something a
 * CI runner even has a copy of -- a pool run of this exact file caught that
 * the hard way (empty where a fixed baseline expected one finding) before
 * this comment did.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const audit = require('../scripts/audit-engine-models');

/**
 * A fresh temp directory, removed after the test.
 * @param {import('node:test').TestContext} t - The running test, for `after`.
 * @returns {string} Absolute path.
 */
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Write one engine profile as `<dir>/<id>.json`.
 * @param {string} dir - Target directory.
 * @param {string} id - Engine id.
 * @param {object} profile - Profile body.
 */
function writeProfile(dir, id, profile) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(profile));
}

describe('findEngineDrift', () => {
  it('reports no drift when a repo profile has nothing to compare against locally', (t) => {
    const repoDir = tmpDir(t);
    const localDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    const findings = audit.findEngineDrift({ dataEnginesDir: repoDir, localEnginesDir: localDir });
    assert.deepEqual(findings, []);
  });

  it('reports no drift when the local copy matches the repo copy byte for byte', (t) => {
    const repoDir = tmpDir(t);
    const localDir = tmpDir(t);
    const profile = { models: { offered: ['claude-sonnet-5'] }, defaults: { standard: 'claude-sonnet-5' } };
    writeProfile(repoDir, 'claude', profile);
    writeProfile(localDir, 'claude', profile);
    assert.deepEqual(audit.findEngineDrift({ dataEnginesDir: repoDir, localEnginesDir: localDir }), []);
  });

  it('names which top-level fields changed when the local copy has diverged', (t) => {
    const repoDir = tmpDir(t);
    const localDir = tmpDir(t);
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.7'] }, migrations: {} });
    writeProfile(localDir, 'grok', { models: { offered: ['grok-4.7'] }, migrations: { foo: {} }, defaults: { standard: 'grok-4.7' } });
    const findings = audit.findEngineDrift({ dataEnginesDir: repoDir, localEnginesDir: localDir });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].engine, 'grok');
    assert.equal(findings[0].kind, 'ENGINE_DRIFT');
    assert.match(findings[0].detail, /defaults/);
    assert.match(findings[0].detail, /migrations/);
    assert.doesNotMatch(findings[0].detail, /models/);
  });
});

describe('fail-soft enumeration (PRR-B R-Gate A682-3442-R2 round 2, W1)', () => {
  it('listEngineProfiles reports a diagnostic rather than throwing when readdirSync fails', () => {
    const diagnostics = [];
    const result = audit.listEngineProfiles('/some/dir', {
      existsSync: () => true,
      readdirSync: () => { throw new Error('EACCES: permission denied'); },
      diagnostics
    });
    assert.deepEqual(result, {});
    assert.ok(diagnostics.some((d) => d.includes('EACCES')));
  });

  it('listEngineProfiles records a diagnostic for a malformed profile, rather than silently dropping it (PRR R-Gate A682-3442-R4)', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    fs.writeFileSync(path.join(repoDir, 'grok.json'), '{ not valid json');
    const diagnostics = [];
    const result = audit.listEngineProfiles(repoDir, { diagnostics });
    assert.deepEqual(Object.keys(result), ['claude']);
    assert.ok(diagnostics.some((d) => d.includes('grok.json')));
  });

  it('listEngineProfiles records a diagnostic for an unreadable profile, rather than silently dropping it', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.7'] } });
    const diagnostics = [];
    const result = audit.listEngineProfiles(repoDir, {
      diagnostics,
      readFileSync: (p, enc) => {
        if (p.endsWith('grok.json')) throw new Error('EACCES: permission denied');
        return fs.readFileSync(p, enc);
      }
    });
    assert.deepEqual(Object.keys(result), ['claude']);
    assert.ok(diagnostics.some((d) => d.includes('grok.json') && d.includes('EACCES')));
  });

  it('a malformed profile surfaces in computeFindings\'s probesSkipped, not just as a silently smaller profile set', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    fs.writeFileSync(path.join(repoDir, 'grok.json'), '{ not valid json');
    const result = audit.computeFindings({
      dataEnginesDir: repoDir,
      localEnginesDir: tmpDir(t),
      repoRoot: tmpDir(t),
      projectConfigPath: path.join(repoDir, 'missing-project.json'),
      dbPath: path.join(repoDir, 'missing.db'),
      codexCachePath: path.join(repoDir, 'missing-codex.json'),
      grokCachePath: path.join(repoDir, 'missing-grok.json'),
      execFileSync: () => { throw new Error('ENOENT'); }
    });
    assert.ok(result.probesSkipped.some((p) => p.detail.includes('grok.json')));
  });

  it('readPublicJsFiles reports a diagnostic rather than throwing when readdirSync fails', () => {
    const diagnostics = [];
    const result = audit.readPublicJsFiles({
      existsSync: () => true,
      readdirSync: () => { throw new Error('EACCES: permission denied'); },
      diagnostics
    });
    assert.deepEqual(result, {});
    assert.ok(diagnostics.some((d) => d.includes('EACCES')));
  });

  it('readPublicJsFiles skips one unreadable file and keeps the rest, with a diagnostic', () => {
    const diagnostics = [];
    const result = audit.readPublicJsFiles({
      existsSync: () => true,
      readdirSync: () => ['a.js', 'b.js'],
      readFileSync: (p) => { if (p.endsWith('a.js')) throw new Error('EACCES: permission denied'); return 'content of b';
      },
      diagnostics
    });
    assert.deepEqual(result, { 'b.js': 'content of b' });
    assert.ok(diagnostics.some((d) => d.includes('EACCES') && d.includes('a.js')));
  });

  it('computeFindings never throws and surfaces an enumeration failure in probesSkipped', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    const result = audit.computeFindings({
      dataEnginesDir: repoDir,
      localEnginesDir: path.join(repoDir, 'nope'),
      repoRoot: tmpDir(t),
      projectConfigPath: path.join(repoDir, 'missing-project.json'),
      dbPath: path.join(repoDir, 'missing.db'),
      codexCachePath: path.join(repoDir, 'missing-codex.json'),
      grokCachePath: path.join(repoDir, 'missing-grok.json'),
      execFileSync: () => { throw new Error('ENOENT'); },
      publicDir: '/this/path/does/not/exist/but/existsSync/says/it/does',
      existsSync: (p) => p === '/this/path/does/not/exist/but/existsSync/says/it/does' || fs.existsSync(p),
      readdirSync: (p) => {
        if (p === '/this/path/does/not/exist/but/existsSync/says/it/does') throw new Error('ENOTDIR: not a directory');
        return fs.readdirSync(p);
      }
    });
    assert.ok(result.probesSkipped.some((p) => p.detail.includes('ENOTDIR')));
  });
});

describe('findRosterDrift', () => {
  it('reports NEW for a live id not yet offered, and skips a probe that could not run', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: ['gpt-5.6-sol'] } });
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.7'] } });
    writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
    const codexCache = path.join(tmpDir(t), 'codex-cache.json');
    fs.writeFileSync(codexCache, JSON.stringify({
      fetched_at: new Date().toISOString(),
      models: [
        { slug: 'gpt-5.6-sol', display_name: 'Sol' },
        { slug: 'gpt-6-luna', display_name: 'Luna' },
        { slug: 'gpt-reserve', display_name: 'Reserve', visibility: 'hide' }
      ]
    }));
    const findings = audit.findRosterDrift({
      dataEnginesDir: repoDir,
      codexCachePath: codexCache,
      // Grok and Antigravity have no probe fixture here, so both must skip cleanly.
      grokCachePath: path.join(repoDir, 'nope.json'),
      execFileSync: () => { throw new Error('not installed'); }
    });
    const codexFindings = findings.filter((f) => f.engine === 'codex');
    assert.deepEqual(codexFindings.map((f) => f.kind).sort(), ['NEW']);
    assert.equal(codexFindings[0].id, 'gpt-6-luna');
    assert.ok(!findings.some((f) => f.id === 'gpt-reserve'), 'a hidden roster entry is never NEW');
    assert.ok(findings.some((f) => f.engine === 'grok' && f.kind === 'PROBE_SKIPPED'));
    assert.ok(findings.some((f) => f.engine === 'antigravity' && f.kind === 'PROBE_SKIPPED'));
  });

  it('reports RETIRED only for an offered id truly absent from a successful live read (Grok -- Codex is excluded below, item 2)', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: [] } });
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.7', 'grok-3-sunset'] } });
    writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
    const grokCache = path.join(tmpDir(t), 'grok-cache.json');
    fs.writeFileSync(grokCache, JSON.stringify({ models: { 'grok-4.7': { info: { id: 'grok-4.7', name: 'Grok 4.7' } } } }));
    const findings = audit.findRosterDrift({
      dataEnginesDir: repoDir,
      codexCachePath: path.join(repoDir, 'nope.json'),
      grokCachePath: grokCache,
      execFileSync: () => { throw new Error('not installed'); }
    });
    const retired = findings.filter((f) => f.kind === 'RETIRED');
    assert.deepEqual(retired.map((f) => f.id), ['grok-3-sunset']);
  });

  it('says a cache is not valid JSON without quoting it: a key stands beside each model (#4265)', () => {
    const deps = { readFileSync: () => '{"api_key": "sk-marked-secret" oops' };
    for (const read of [audit.readCodexCache(deps), audit.readGrokCache(deps)]) {
      assert.deepEqual(read, { unavailable: true, reason: 'could not read models_cache.json: not valid JSON' });
    }
  });

  it('never reports RETIRED from a probe that could not run', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: ['gpt-5.6-sol'] } });
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.7'] } });
    writeProfile(repoDir, 'antigravity', { models: { offered: ['anything'] } });
    const findings = audit.findRosterDrift({
      dataEnginesDir: repoDir,
      codexCachePath: path.join(repoDir, 'missing-codex.json'),
      grokCachePath: path.join(repoDir, 'missing-grok.json'),
      execFileSync: () => { throw new Error('ENOENT: agy not installed'); }
    });
    assert.deepEqual(findings.filter((f) => f.kind === 'RETIRED'), []);
    assert.equal(findings.filter((f) => f.kind === 'PROBE_SKIPPED').length, 3);
  });

  it('parses Antigravity\'s tab-separated live roster and finds Claude-prefixed ids NEW too', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-audit-agy-'));
    try {
      writeProfile(repoDir, 'codex', { models: { offered: [] } });
      writeProfile(repoDir, 'grok', { models: { offered: [] } });
      writeProfile(repoDir, 'antigravity', { models: { offered: ['gemini-4-neon-high'] } });
      const findings = audit.findRosterDrift({
        dataEnginesDir: repoDir,
        codexCachePath: path.join(repoDir, 'nope.json'),
        grokCachePath: path.join(repoDir, 'nope.json'),
        execFileSync: () => 'gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n'
      });
      const agy = findings.filter((f) => f.engine === 'antigravity');
      assert.deepEqual(agy.map((f) => f.id).sort(), ['claude-opus-5-5-low']);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  describe('Codex cache freshness (PRR-B R-Gate A682-3442-R2, item 2)', () => {
    /** A codex cache fixture whose `fetched_at` is `ageHours` old. */
    function codexCacheAgedHours(dir, ageHours) {
      const file = path.join(dir, 'codex-cache.json');
      fs.writeFileSync(file, JSON.stringify({
        fetched_at: new Date(Date.now() - ageHours * 3600000).toISOString(),
        models: [{ slug: 'gpt-6-luna', display_name: 'Luna' }]
      }));
      return file;
    }

    it('skips a stale cache (older than maxAgeHours) rather than letting its absence drive a RETIRED finding', (t) => {
      const repoDir = tmpDir(t);
      writeProfile(repoDir, 'codex', { models: { offered: ['gpt-5.4-mini', 'gpt-6-luna'], roster: { maxAgeHours: 168 } } });
      writeProfile(repoDir, 'grok', { models: { offered: [] } });
      writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
      const findings = audit.findRosterDrift({
        dataEnginesDir: repoDir,
        codexCachePath: codexCacheAgedHours(tmpDir(t), 200), // older than 168h
        grokCachePath: path.join(repoDir, 'nope.json'),
        execFileSync: () => { throw new Error('ENOENT'); }
      });
      assert.deepEqual(findings.filter((f) => f.engine === 'codex' && (f.kind === 'RETIRED' || f.kind === 'NEW')), []);
      assert.ok(findings.some((f) => f.engine === 'codex' && f.kind === 'PROBE_SKIPPED' && /past the 168h freshness window/.test(f.detail)));
    });

    it('skips a future-dated cache rather than trusting it', (t) => {
      const repoDir = tmpDir(t);
      writeProfile(repoDir, 'codex', { models: { offered: ['gpt-5.4-mini'] } });
      writeProfile(repoDir, 'grok', { models: { offered: [] } });
      writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
      const file = path.join(tmpDir(t), 'codex-cache.json');
      fs.writeFileSync(file, JSON.stringify({ fetched_at: new Date(Date.now() + 3600000).toISOString(), models: [] }));
      const findings = audit.findRosterDrift({
        dataEnginesDir: repoDir,
        codexCachePath: file,
        grokCachePath: path.join(repoDir, 'nope.json'),
        execFileSync: () => { throw new Error('ENOENT'); }
      });
      assert.ok(findings.some((f) => f.engine === 'codex' && f.kind === 'PROBE_SKIPPED' && /dated in the future/.test(f.detail)));
    });

    it('skips a cache with no parseable fetched_at', (t) => {
      const repoDir = tmpDir(t);
      writeProfile(repoDir, 'codex', { models: { offered: [] } });
      writeProfile(repoDir, 'grok', { models: { offered: [] } });
      writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
      const file = path.join(tmpDir(t), 'codex-cache.json');
      fs.writeFileSync(file, JSON.stringify({ models: [] }));
      const findings = audit.findRosterDrift({
        dataEnginesDir: repoDir,
        codexCachePath: file,
        grokCachePath: path.join(repoDir, 'nope.json'),
        execFileSync: () => { throw new Error('ENOENT'); }
      });
      assert.ok(findings.some((f) => f.engine === 'codex' && f.kind === 'PROBE_SKIPPED' && /missing or malformed fetched_at/.test(f.detail)));
    });

    it('respects the profile\'s OWN declared maxAgeHours, not just the reader\'s default', (t) => {
      const repoDir = tmpDir(t);
      writeProfile(repoDir, 'codex', { models: { offered: ['gpt-6-luna'], roster: { maxAgeHours: 1 } } });
      writeProfile(repoDir, 'grok', { models: { offered: [] } });
      writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
      const findings = audit.findRosterDrift({
        dataEnginesDir: repoDir,
        codexCachePath: codexCacheAgedHours(tmpDir(t), 2), // fresh under the 168h default, stale under this profile's 1h
        grokCachePath: path.join(repoDir, 'nope.json'),
        execFileSync: () => { throw new Error('ENOENT'); }
      });
      assert.ok(findings.some((f) => f.engine === 'codex' && f.kind === 'PROBE_SKIPPED' && /past the 1h freshness window/.test(f.detail)));
    });

    it('NEVER emits RETIRED for Codex from mere absence, even on a fresh cache (PRR-B: "insufficient" to only hedge it)', (t) => {
      const repoDir = tmpDir(t);
      writeProfile(repoDir, 'codex', { models: { offered: ['gpt-5.4-mini', 'gpt-6-luna'] } });
      writeProfile(repoDir, 'grok', { models: { offered: [] } });
      writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
      const findings = audit.findRosterDrift({
        dataEnginesDir: repoDir,
        // A fresh cache that visibly lists gpt-6-luna but omits gpt-5.4-mini entirely.
        codexCachePath: codexCacheAgedHours(tmpDir(t), 2),
        grokCachePath: path.join(repoDir, 'nope.json'),
        execFileSync: () => { throw new Error('ENOENT'); }
      });
      assert.deepEqual(findings.filter((f) => f.engine === 'codex'), []);
    });

    it('still lets a PRESENT Codex live entry contribute NEW -- only absence is excluded', (t) => {
      const repoDir = tmpDir(t);
      writeProfile(repoDir, 'codex', { models: { offered: [] } });
      writeProfile(repoDir, 'grok', { models: { offered: [] } });
      writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
      const file = path.join(tmpDir(t), 'codex-cache.json');
      fs.writeFileSync(file, JSON.stringify({
        fetched_at: new Date().toISOString(),
        models: [{ slug: 'gpt-6-luna', display_name: 'Luna' }]
      }));
      const findings = audit.findRosterDrift({
        dataEnginesDir: repoDir,
        codexCachePath: file,
        grokCachePath: path.join(repoDir, 'nope.json'),
        execFileSync: () => { throw new Error('ENOENT'); }
      });
      assert.deepEqual(findings.filter((f) => f.engine === 'codex'), [{ engine: 'codex', kind: 'NEW', id: 'gpt-6-luna', label: 'Luna' }]);
    });
  });

  describe('MIGRATION_CONFLICT (PRR-B R-Gate A682-3442-R2, item 3 -- real #3458 Argon shape)', () => {
    it('surfaces a live id a profile\'s own migrations declares retired as a conflict, never as plain NEW', () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-audit-conflict-'));
      try {
        writeProfile(repoDir, 'codex', { models: { offered: [] } });
        writeProfile(repoDir, 'grok', { models: { offered: [] } });
        // The real shape of car v682-W1-B / #3458 (origin/car/v682-w1-b-model-sunset-sqlite
        // @ ff70b522ff40961de4c6948bd20bcd25ebdd9b51) as of this build: `agy models` still
        // lists `gemini-pro-orchestrator-argon` live even though this profile's own
        // migrations already declares it retired.
        writeProfile(repoDir, 'antigravity', {
          models: { offered: ['gemini-4-neon-high'] },
          migrations: {
            argon: { retiredOn: '2026-12-01', replaceWith: 'gemini-4-neon-high' },
            'gemini-pro-orchestrator-argon': { retiredOn: '2026-12-01', replaceWith: 'gemini-4-neon-high' }
          }
        });
        const findings = audit.findRosterDrift({
          dataEnginesDir: repoDir,
          codexCachePath: path.join(repoDir, 'nope.json'),
          grokCachePath: path.join(repoDir, 'nope.json'),
          execFileSync: () => 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
            + 'gemini-pro-orchestrator-argon\tOrchestrator (Argon)\n'
        });
        const agy = findings.filter((f) => f.engine === 'antigravity');
        assert.deepEqual(agy.map((f) => f.kind), ['MIGRATION_CONFLICT']);
        assert.equal(agy[0].id, 'gemini-pro-orchestrator-argon');
        assert.match(agy[0].detail, /migrations declares "gemini-pro-orchestrator-argon" retired/);
        assert.match(agy[0].detail, /replace with "gemini-4-neon-high"/);
        assert.match(agy[0].detail, /reconcile/);
        assert.match(agy[0].detail, /do not simply re-add it to offered/);
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    });

    it('still reports an unrelated live id as NEW when it is not named in migrations', () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-audit-conflict2-'));
      try {
        writeProfile(repoDir, 'codex', { models: { offered: [] } });
        writeProfile(repoDir, 'grok', { models: { offered: [] } });
        writeProfile(repoDir, 'antigravity', {
          models: { offered: [] },
          migrations: { argon: { retiredOn: '2026-12-01', replaceWith: 'gemini-4-neon-high' } }
        });
        const findings = audit.findRosterDrift({
          dataEnginesDir: repoDir,
          codexCachePath: path.join(repoDir, 'nope.json'),
          grokCachePath: path.join(repoDir, 'nope.json'),
          execFileSync: () => 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
        });
        const agy = findings.filter((f) => f.engine === 'antigravity');
        assert.deepEqual(agy, [{ engine: 'antigravity', kind: 'NEW', id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    });
  });
});

describe('findDeclaredRetiredIdsStillPresent (PRR-A R-Gate A, B1)', () => {
  it('is vacuous when a profile declares no migrations, or an empty one', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: ['gpt-6-luna'] }, migrations: {} });
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.7'] } });
    assert.deepEqual(audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot: tmpDir(t) }), []);
  });

  it('flags a declared-retired id still in models.offered', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', {
      models: { offered: ['gpt-5.4', 'gpt-6-luna'] },
      migrations: { 'gpt-5.4': { retiredOn: '2026-11-01', replaceWith: 'gpt-6-luna' } }
    });
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot: tmpDir(t) });
    assert.deepEqual(findings, [{ engine: 'codex', kind: 'RETIRED', id: 'gpt-5.4', source: 'data/engines/codex.json models.offered' }]);
  });

  it('flags a declared-retired id still named in defaults', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', {
      models: { offered: ['gpt-6-luna'] },
      defaults: { standard: 'gpt-6-luna', lightweight: 'gpt-5.4' },
      migrations: { 'gpt-5.4': { retiredOn: '2026-11-01', replaceWith: 'gpt-6-luna' } }
    });
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot: tmpDir(t) });
    assert.deepEqual(findings, [{ engine: 'codex', kind: 'RETIRED', id: 'gpt-5.4', source: 'data/engines/codex.json defaults' }]);
  });

  it('flags a declared-retired id hardcoded in the tracked ui.js preset array, and never false-positives an untracked file', (t) => {
    const repoDir = tmpDir(t);
    const repoRoot = tmpDir(t);
    const publicDir = path.join(repoRoot, 'public');
    fs.mkdirSync(publicDir);
    writeProfile(repoDir, 'antigravity', {
      models: { offered: ['gemini-4-neon-high'] },
      migrations: { argon: { retiredOn: '2026-12-01', replaceWith: 'gemini-4-neon-high' } }
    });
    fs.writeFileSync(path.join(publicDir, 'ui.js'), "const ADVISOR_MODEL_PRESETS = ['argon', 'gemini-4-neon-high'];");
    // A file NOT in the explicit inventory (MODEL_BEARING_SURFACES) is never scanned here --
    // that is item 4's whole point: a justified inventory, not a blanket public/*.js text scan.
    fs.writeFileSync(path.join(publicDir, 'widget.js'), "const PRESETS = ['argon'];");
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot });
    assert.deepEqual(findings, [{ engine: 'antigravity', kind: 'RETIRED', id: 'argon', source: 'public/ui.js' }]);
  });

  it('flags a declared-retired id hardcoded in the tracked api-helper.js datalist', (t) => {
    const repoDir = tmpDir(t);
    const repoRoot = tmpDir(t);
    const publicDir = path.join(repoRoot, 'public');
    fs.mkdirSync(publicDir);
    writeProfile(repoDir, 'codex', {
      models: { offered: ['gpt-6-luna'] },
      migrations: { 'gpt-5.4': { retiredOn: '2026-11-01', replaceWith: 'gpt-6-luna' } }
    });
    fs.writeFileSync(
      path.join(publicDir, 'api-helper.js'),
      '<datalist id="${p}ModelPresetList">\n  <option value="gpt-5.4">\n  <option value="gpt-6-luna">\n</datalist>'
    );
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot });
    assert.deepEqual(findings, [{ engine: 'codex', kind: 'RETIRED', id: 'gpt-5.4', source: 'public/api-helper.js' }]);
  });

  // The same lib/usage-windows.js fixture text carries both extraction paths
  // (MODEL_TIERS and the --model probe flag) in every case below, but each
  // `it` declares migrations for only ONE of the two ids -- so each path is
  // independently proven, and a regression in either extractor alone would
  // fail its own case rather than hide behind the other one still passing
  // (PRR-B R-Gate A682-3442-R5: the prior single test named only grok-4.5 in
  // migrations, so a broken MODEL_TIERS regex could never have failed it).
  function usageWindowsFixture(libDir) {
    fs.writeFileSync(
      path.join(libDir, 'usage-windows.js'),
      "const MODEL_TIERS = Object.freeze({ BOUNDED: 'claude-sonnet-5' });\n"
        + "tmux.createSession(name, { command: 'grok --model grok-4.5 --reasoning-effort low' });\n"
    );
  }

  it('flags a declared-retired id hardcoded in lib/usage-windows.js\'s MODEL_TIERS, independent of the --model probe path (B1 round 2, R5)', (t) => {
    const repoDir = tmpDir(t);
    const repoRoot = tmpDir(t);
    const libDir = path.join(repoRoot, 'lib');
    fs.mkdirSync(libDir);
    writeProfile(repoDir, 'claude', {
      models: { offered: ['claude-sonnet-5-5'] },
      migrations: { 'claude-sonnet-5': { retiredOn: '2026-12-01', replaceWith: 'claude-sonnet-5-5' } }
    });
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.5'] } }); // grok-4.5 NOT retired here -- isolates the MODEL_TIERS path
    usageWindowsFixture(libDir);
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot });
    assert.deepEqual(findings, [{ engine: 'claude', kind: 'RETIRED', id: 'claude-sonnet-5', source: 'lib/usage-windows.js' }]);
  });

  it('flags a declared-retired id hardcoded in lib/usage-windows.js\'s live --model probe flag, independent of MODEL_TIERS (B1 round 2, R5)', (t) => {
    const repoDir = tmpDir(t);
    const repoRoot = tmpDir(t);
    const libDir = path.join(repoRoot, 'lib');
    fs.mkdirSync(libDir);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } }); // claude-sonnet-5 NOT retired here -- isolates the --model path
    writeProfile(repoDir, 'grok', {
      models: { offered: ['grok-4.6'] },
      migrations: { 'grok-4.5': { retiredOn: '2026-12-01', replaceWith: 'grok-4.6' } }
    });
    usageWindowsFixture(libDir);
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot });
    assert.deepEqual(findings, [{ engine: 'grok', kind: 'RETIRED', id: 'grok-4.5', source: 'lib/usage-windows.js' }]);
  });

  it('reports, rather than throws, when a tracked surface file cannot be read', (t) => {
    const repoDir = tmpDir(t);
    const repoRoot = tmpDir(t);
    const publicDir = path.join(repoRoot, 'public');
    fs.mkdirSync(publicDir);
    fs.writeFileSync(path.join(publicDir, 'ui.js'), 'placeholder');
    writeProfile(repoDir, 'antigravity', {
      models: { offered: [] },
      migrations: { argon: {} }
    });
    const diagnostics = [];
    const findings = audit.findDeclaredRetiredIdsStillPresent({
      dataEnginesDir: repoDir,
      repoRoot,
      diagnostics,
      // Only the tracked surface read fails -- engine-profile JSON reads go through untouched,
      // so this isolates the ONE failure path the test is proving fails soft.
      readFileSync: (p, enc) => {
        if (p.endsWith('.js')) throw new Error('EACCES: permission denied');
        return fs.readFileSync(p, enc);
      }
    });
    assert.deepEqual(findings, []);
    assert.ok(diagnostics.some((d) => d.includes('EACCES')));
  });

  it('keeps each engine\'s migrations independent of every other engine\'s catalog', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: ['gpt-6-luna'] }, migrations: { 'gpt-5.4': {} } });
    writeProfile(repoDir, 'grok', { models: { offered: ['gpt-5.4'] } }); // a different engine offering the same literal string is not codex's retirement
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, repoRoot: tmpDir(t) });
    assert.deepEqual(findings, []);
  });
});

describe('findLegacyClaudeVariants', () => {
  it('flags a hardcoded claude-* id in public/ that the current offered list has moved past', (t) => {
    const repoDir = tmpDir(t);
    const publicDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    fs.writeFileSync(path.join(publicDir, 'widget.js'), "const PRESETS = ['claude-haiku-4-5', 'claude-sonnet-5'];");
    const findings = audit.findLegacyClaudeVariantsInPublic({ dataEnginesDir: repoDir, publicDir });
    assert.deepEqual(findings, [{ kind: 'LEGACY_CLAUDE_VARIANTS', id: 'claude-haiku-4-5', source: 'public/widget.js' }]);
  });

  it('never flags a named engine-variant profile id or a configFormat.generator id that happens to start with claude-', (t) => {
    const repoDir = tmpDir(t);
    const localDir = tmpDir(t);
    const publicDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] }, configFormat: { generator: 'claude-md' } });
    writeProfile(localDir, 'claude-sonnet-reviewer', { model: 'claude-sonnet-5' });
    fs.writeFileSync(
      path.join(publicDir, 'widget.js'),
      "const V = { 'claude-sonnet-reviewer': {}, generator: 'claude-md' };"
    );
    const findings = audit.findLegacyClaudeVariantsInPublic({ dataEnginesDir: repoDir, localEnginesDir: localDir, publicDir });
    assert.deepEqual(findings, []);
  });

  it('flags a stored project.json model only when it is not currently offered', (t) => {
    const repoDir = tmpDir(t);
    const dir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    const current = path.join(dir, 'current.json');
    const stale = path.join(dir, 'stale.json');
    fs.writeFileSync(current, JSON.stringify({ model: 'claude-sonnet-5' }));
    fs.writeFileSync(stale, JSON.stringify({ model: 'claude-sonnet-5', evalAuditMode: { judgeModel: 'claude-haiku-4-5' } }));
    assert.deepEqual(audit.findLegacyClaudeVariantsInProjectConfig(current, 'current', { dataEnginesDir: repoDir }), []);
    assert.deepEqual(
      audit.findLegacyClaudeVariantsInProjectConfig(stale, 'stale', { dataEnginesDir: repoDir }),
      [{ kind: 'LEGACY_CLAUDE_VARIANTS', id: 'claude-haiku-4-5', source: 'stale' }]
    );
  });

  it('is silent, not a throw, for a project.json that does not exist', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    assert.deepEqual(
      audit.findLegacyClaudeVariantsInProjectConfig('/nonexistent/project.json', 'ghost', { dataEnginesDir: repoDir }),
      []
    );
  });

  it('skips the SQLite sweep cleanly when no tangleclaw.db exists, rather than throwing', () => {
    const result = audit.findLegacyClaudeVariantsAcrossProjects({ dbPath: '/nonexistent/tangleclaw.db' });
    assert.deepEqual(result.findings, []);
    assert.match(result.skipped, /no tangleclaw\.db/);
  });

  it('reads every project row through the injected DB seam and checks each one\'s own project.json', (t) => {
    const repoDir = tmpDir(t);
    const dbFile = path.join(tmpDir(t), 'tangleclaw.db');
    fs.writeFileSync(dbFile, ''); // existsSync only needs the path to be real
    const projectA = tmpDir(t);
    const projectB = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    fs.mkdirSync(path.join(projectA, '.tangleclaw'));
    fs.writeFileSync(path.join(projectA, '.tangleclaw', 'project.json'), JSON.stringify({ model: 'claude-haiku-4-5' }));
    fs.mkdirSync(path.join(projectB, '.tangleclaw'));
    fs.writeFileSync(path.join(projectB, '.tangleclaw', 'project.json'), JSON.stringify({ model: 'claude-sonnet-5' }));
    const fakeDb = {
      prepare: () => ({
        all: () => [{ name: 'A', path: projectA }, { name: 'B', path: projectB }]
      }),
      close: () => {}
    };
    const result = audit.findLegacyClaudeVariantsAcrossProjects({
      dbPath: dbFile,
      dataEnginesDir: repoDir,
      openDb: () => fakeDb
    });
    assert.equal(result.skipped, null);
    assert.deepEqual(result.findings, [{ kind: 'LEGACY_CLAUDE_VARIANTS', id: 'claude-haiku-4-5', source: 'A (.tangleclaw/project.json)' }]);
  });

  it('reports, rather than throws, when the projects table itself cannot be read', (t) => {
    const dbFile = path.join(tmpDir(t), 'tangleclaw.db');
    fs.writeFileSync(dbFile, '');
    const result = audit.findLegacyClaudeVariantsAcrossProjects({
      dbPath: dbFile,
      openDb: () => ({ prepare: () => { throw new Error('malformed database'); }, close: () => {} })
    });
    assert.deepEqual(result.findings, []);
    assert.match(result.skipped, /malformed database/);
  });

  it('reports, rather than throws, when the db path exists but cannot even be opened (PRR-A R-Gate A, W1)', (t) => {
    const dbFile = path.join(tmpDir(t), 'tangleclaw.db');
    fs.writeFileSync(dbFile, '');
    const result = audit.findLegacyClaudeVariantsAcrossProjects({
      dbPath: dbFile,
      openDb: () => { throw new Error('unable to open database file'); }
    });
    assert.deepEqual(result.findings, []);
    assert.match(result.skipped, /could not open tangleclaw\.db/);
  });

  it('openTangleclawDbReadOnly -- the REAL default opener -- genuinely refuses a write (PRR-A R-Gate A682-3442-R3 item 1)', (t) => {
    const dbFile = path.join(tmpDir(t), 'tangleclaw.db');
    // Create a real db with a table through a normal (writable) connection first.
    const { DatabaseSync } = require('node:sqlite');
    const setup = new DatabaseSync(dbFile);
    setup.exec('CREATE TABLE t (x INTEGER)');
    setup.close();

    const db = audit.openTangleclawDbReadOnly(dbFile);
    try {
      assert.throws(() => db.exec('CREATE TABLE should_fail (y INTEGER)'), /readonly/i);
    } finally {
      db.close();
    }
  });
});

describe('probeInstalledClis', () => {
  it('reports installed: false for a binary the CLI probe cannot find, never throwing', () => {
    const probes = audit.probeInstalledClis({ execFileSync: () => { throw new Error('ENOENT'); } });
    for (const engine of Object.keys(probes)) assert.equal(probes[engine].installed, false);
  });

  it('reports installed: true when the probe resolves cleanly', () => {
    const probes = audit.probeInstalledClis({ execFileSync: () => Buffer.from('/usr/bin/x') });
    for (const engine of Object.keys(probes)) assert.equal(probes[engine].installed, true);
  });
});

describe('computeFindings + formatReport', () => {
  it('assembles every bucket into one report with no throw, on an entirely synthetic install', (t) => {
    const repoDir = tmpDir(t);
    const localDir = tmpDir(t);
    const publicDir = tmpDir(t);
    writeProfile(repoDir, 'claude', { models: { offered: ['claude-sonnet-5'] } });
    const result = audit.computeFindings({
      dataEnginesDir: repoDir,
      localEnginesDir: localDir,
      publicDir,
      projectConfigPath: path.join(repoDir, 'missing-project.json'),
      dbPath: path.join(repoDir, 'missing.db'),
      codexCachePath: path.join(repoDir, 'missing-codex.json'),
      grokCachePath: path.join(repoDir, 'missing-grok.json'),
      execFileSync: () => { throw new Error('ENOENT'); },
      now: () => 0
    });
    assert.equal(result.generatedAt, new Date(0).toISOString());
    assert.deepEqual(
      Object.keys(result.findings).sort(),
      ['ENGINE_DRIFT', 'LEGACY_CLAUDE_VARIANTS', 'MIGRATION_CONFLICT', 'NEW', 'RETIRED']
    );
    assert.ok(audit.formatReport(result).includes('Model catalog audit'));
  });
});

describe('gate: this repo\'s own public/ carries no undeclared Claude id drift', () => {
  /**
   * The known, pre-existing LEGACY_CLAUDE_VARIANTS findings for this repo as
   * of car v682-W1-D (#3442) -- `public/api-helper.js` and `public/ui.js`'s
   * advisor-preset UI. Neither file was in this car's exclusive file
   * ownership (scripts/audit-engine-models.js,
   * docs/runbooks/model-rotation-hotfix.md,
   * test/model-catalog-integrity.test.js, package.json models:audit only),
   * so they are ratcheted here rather than fixed. Removing one of these
   * findings by fixing its source requires removing its row below in the
   * SAME change; CI fails either way the baseline and reality disagree, so
   * this can never go stale silently.
   */
  // #3441 removed public/ui.js's own ADVISOR_MODEL_PRESETS array (the
  // issue's own explicit ask) in favor of a live catalog fetch -- the two
  // ui.js-sourced entries this baseline used to carry are gone with it.
  // public/api-helper.js's control-bar widget (a different, smaller
  // free-text-input-with-suggestions surface, out of #3441's own scope)
  // still carries its own static datalist, so those two entries remain.
  const KNOWN_BASELINE = [
    { id: 'claude-haiku-4-5', source: 'public/api-helper.js' },
    { id: 'claude-sonnet-4-6', source: 'public/api-helper.js' }
  ];

  it('finds exactly the known baseline in public/ -- no more, no less', () => {
    const findings = audit.findLegacyClaudeVariantsInPublic();
    const normalized = findings.map((f) => ({ id: f.id, source: f.source })).sort((a, b) => `${a.source}${a.id}`.localeCompare(`${b.source}${b.id}`));
    const expected = [...KNOWN_BASELINE].sort((a, b) => `${a.source}${a.id}`.localeCompare(`${b.source}${b.id}`));
    assert.deepEqual(normalized, expected);
  });

  /**
   * The deterministic retired-ID gate (PRR-A R-Gate A, B1): no id any
   * `data/engines/*.json` profile's own `migrations` block declares retired
   * may still appear in that profile's `offered`/`defaults`, or in
   * `public/*.js`. Vacuous today -- every profile on `main` declares an
   * empty `migrations` (confirmed in the PR body) -- but it is a REAL
   * assertion against this repo's real files, not only a unit test against
   * a fixture, so it starts failing CI the moment any profile's migrations
   * stops being empty and the retirement isn't actually carried through.
   */
  it('finds no declared-retired id still present in offered, defaults, or public/', () => {
    assert.deepEqual(audit.findDeclaredRetiredIdsStillPresent(), []);
  });
});
