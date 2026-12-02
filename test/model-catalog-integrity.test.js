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

  it('reports RETIRED only for an offered id truly absent from a successful live read', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: ['gpt-5.6-sol', 'gpt-6-sunset'] } });
    writeProfile(repoDir, 'grok', { models: { offered: [] } });
    writeProfile(repoDir, 'antigravity', { models: { offered: [] } });
    const codexCache = path.join(tmpDir(t), 'codex-cache.json');
    fs.writeFileSync(codexCache, JSON.stringify({
      fetched_at: new Date().toISOString(),
      models: [{ slug: 'gpt-5.6-sol', display_name: 'Sol' }]
    }));
    const findings = audit.findRosterDrift({
      dataEnginesDir: repoDir,
      codexCachePath: codexCache,
      grokCachePath: path.join(repoDir, 'nope.json'),
      execFileSync: () => { throw new Error('not installed'); }
    });
    const retired = findings.filter((f) => f.kind === 'RETIRED');
    assert.deepEqual(retired.map((f) => f.id), ['gpt-6-sunset']);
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
});

describe('findDeclaredRetiredIdsStillPresent (PRR-A R-Gate A, B1)', () => {
  it('is vacuous when a profile declares no migrations, or an empty one', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: ['gpt-6-luna'] }, migrations: {} });
    writeProfile(repoDir, 'grok', { models: { offered: ['grok-4.7'] } });
    assert.deepEqual(audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, publicDir: tmpDir(t) }), []);
  });

  it('flags a declared-retired id still in models.offered', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', {
      models: { offered: ['gpt-5.4', 'gpt-6-luna'] },
      migrations: { 'gpt-5.4': { retiredOn: '2026-11-01', replaceWith: 'gpt-6-luna' } }
    });
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, publicDir: tmpDir(t) });
    assert.deepEqual(findings, [{ engine: 'codex', kind: 'RETIRED', id: 'gpt-5.4', source: 'data/engines/codex.json models.offered' }]);
  });

  it('flags a declared-retired id still named in defaults', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', {
      models: { offered: ['gpt-6-luna'] },
      defaults: { standard: 'gpt-6-luna', lightweight: 'gpt-5.4' },
      migrations: { 'gpt-5.4': { retiredOn: '2026-11-01', replaceWith: 'gpt-6-luna' } }
    });
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, publicDir: tmpDir(t) });
    assert.deepEqual(findings, [{ engine: 'codex', kind: 'RETIRED', id: 'gpt-5.4', source: 'data/engines/codex.json defaults' }]);
  });

  it('flags a declared-retired id hardcoded in public/*.js, and never false-positives a clean profile', (t) => {
    const repoDir = tmpDir(t);
    const publicDir = tmpDir(t);
    writeProfile(repoDir, 'antigravity', {
      models: { offered: ['gemini-4-neon-high'] },
      migrations: { argon: { retiredOn: '2026-12-01', replaceWith: 'gemini-4-neon-high' } }
    });
    fs.writeFileSync(path.join(publicDir, 'widget.js'), "const PRESETS = ['argon', 'gemini-4-neon-high'];");
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, publicDir });
    assert.deepEqual(findings, [{ engine: 'antigravity', kind: 'RETIRED', id: 'argon', source: 'public/widget.js' }]);
  });

  it('keeps each engine\'s migrations independent of every other engine\'s catalog', (t) => {
    const repoDir = tmpDir(t);
    writeProfile(repoDir, 'codex', { models: { offered: ['gpt-6-luna'] }, migrations: { 'gpt-5.4': {} } });
    writeProfile(repoDir, 'grok', { models: { offered: ['gpt-5.4'] } }); // a different engine offering the same literal string is not codex's retirement
    const findings = audit.findDeclaredRetiredIdsStillPresent({ dataEnginesDir: repoDir, publicDir: tmpDir(t) });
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
    assert.deepEqual(Object.keys(result.findings).sort(), ['ENGINE_DRIFT', 'LEGACY_CLAUDE_VARIANTS', 'NEW', 'RETIRED']);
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
  const KNOWN_BASELINE = [
    { id: 'claude-haiku-4-5', source: 'public/api-helper.js' },
    { id: 'claude-sonnet-4-6', source: 'public/api-helper.js' },
    { id: 'claude-haiku-4-5', source: 'public/ui.js' },
    { id: 'claude-sonnet-4-6', source: 'public/ui.js' }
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
