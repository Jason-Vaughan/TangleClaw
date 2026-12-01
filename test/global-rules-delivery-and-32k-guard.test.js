'use strict';

// #3453 — closes five Global Rules delivery gaps:
//  1. a canonical SHA-256 digest stamped into generated carrier headers
//     (CLAUDE.md, .codex.yaml, AGENTS.md) and into the tc start identity/
//     governance receipt text and launch manifest, so a stale carrier or a
//     pre-edit session is mechanically detectable;
//  2. post-edit carrier auto-sync off `PUT /api/rules/global`, with
//     plugin-governed projects explicitly flagged (never silently skipped)
//     and stale live sessions reported;
//  3. a structured warning when a generated AGENTS.md crosses Codex CLI's
//     32,768-byte truncation limit;
//  4. a Master Hard-rule vs. `master.accessLevel` contradiction detector; and
//  5. a warning when the legacy per-install `~/.tangleclaw/global-rules.md`
//     still exists beside the canonical `data/global-rules.md`.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

delete process.env.TANGLECLAW_PORT;
const store = require('../lib/store');
const engines = require('../lib/engines');
const rulesRefresh = require('../lib/session-rules-refresh');
const sessions = require('../lib/sessions');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const { setConsoleStream, setLevel, getLevel } = require('../lib/logger');

const PROJ_CONFIG = {
  rules: {
    core: {
      changelogPerChange: true, jsdocAllFunctions: true, unitTestRequirements: true,
      sessionWrapProtocol: true, porthubRegistration: true
    },
    extensions: {}
  }
};

/**
 * Run a function and return everything the logger emitted meanwhile.
 * @param {Function} fn
 * @returns {string}
 */
function captureLogs(fn) {
  const lines = [];
  const level = getLevel();
  setConsoleStream({ write: (text) => lines.push(text) });
  setLevel('debug');
  try {
    fn();
  } finally {
    setConsoleStream(null);
    setLevel(level);
  }
  return lines.join('\n');
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

describe('global rules digest, carrier stamp, and legacy-file warning (#3453)', () => {
  let base;
  let rulesPath;
  let claudeProfile;
  let codexProfile;
  let antigravityProfile;

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-global-rules-3453-'));
    store._setBasePath(base);
    store.init();
    rulesPath = path.join(base, 'global-rules.md');
    fs.writeFileSync(rulesPath, '# Global Rules\n\n## General\n\n- Seed rule\n');
    store.globalRules._setBundledGlobalRulesPath(rulesPath);
    claudeProfile = store.engines.get('claude');
    codexProfile = store.engines.get('codex');
    antigravityProfile = store.engines.get('antigravity');
  });

  after(() => {
    store.globalRules._resetBundledGlobalRulesPath();
    store.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('globalRulesDigest/Short are the SHA-256 of the canonical document, and change with it', () => {
    const before1 = engines.globalRulesDigest();
    assert.equal(before1, sha256(store.globalRules.load()));
    assert.equal(engines.globalRulesDigestShort(), before1.slice(0, 12));
    fs.writeFileSync(rulesPath, '# Global Rules\n\n## General\n\n- Seed rule\n- A second rule\n');
    const after1 = engines.globalRulesDigest();
    assert.notEqual(after1, before1);
    assert.equal(after1, sha256(store.globalRules.load()));
  });

  it('stamps the digest into CLAUDE.md without disturbing the exact header line legacy repair depends on', () => {
    const proj = fs.mkdtempSync(path.join(base, 'proj-claude-'));
    const content = engines._generateClaudeMd(PROJ_CONFIG, proj);
    const lines = content.split('\n');
    assert.equal(lines[0], engines.CLAUDE_MD_GENERATED_HEADER, 'line 0 must stay byte-identical — lib/legacy-claude-md.js compares it exactly');
    assert.match(lines[1], /global-rules-digest: [0-9a-f]{12}/);
    assert.ok(lines[1].includes(engines.globalRulesDigestShort()));
  });

  it('stamps the digest into .codex.yaml as a YAML comment', () => {
    const proj = fs.mkdtempSync(path.join(base, 'proj-codex-'));
    const content = engines._generateCodexYaml(PROJ_CONFIG, proj);
    const lines = content.split('\n');
    assert.equal(lines[0], `# ${engines.GENERATED_HEADER_MARK}`);
    assert.equal(lines[1], `# global-rules-digest: ${engines.globalRulesDigestShort()}`);
  });

  it('stamps the digest into AGENTS.md (the Antigravity carrier)', () => {
    const proj = fs.mkdtempSync(path.join(base, 'proj-agy-'));
    const content = engines._generateGeminiMd(PROJ_CONFIG, undefined, proj, 'AGENTS.md', antigravityProfile);
    const lines = content.split('\n');
    assert.match(lines[1], /<!-- global-rules-digest: [0-9a-f]{12} -->/);
  });

  it('is the SAME digest `lib/launch-sequence.js`\'s manifest reports (no second hash to drift)', () => {
    const launchSequence = require('../lib/launch-sequence');
    const proj = store.projects.create({ name: `proj-manifest-${Date.now()}`, path: fs.mkdtempSync(path.join(base, 'proj-manifest-')), engine: 'claude' });
    const snapshot = launchSequence.buildSnapshot({
      launchId: `test-launch-${Date.now()}`,
      project: proj,
      engineProfile: claudeProfile,
      applicability: { applicable: false, reason: 'test fixture' },
      rendered: null,
      rules: []
    });
    assert.equal(snapshot.sourceManifest.globalRulesHash, engines.globalRulesDigest());
    assert.equal(snapshot.sourceManifest.globalRulesDigestShort, engines.globalRulesDigestShort());
  });

  it('is stamped into the tc start identity AND governance step receipt text', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-steps-'));
    const proj = store.projects.create({ name: `steps-${Date.now()}`, path: projPath, engine: 'claude' });
    const rendered = sessions.renderLaunchSteps(proj, claudeProfile, {});
    const digest = engines.globalRulesDigestShort();
    assert.ok(rendered.identity.includes(`Digest \`${digest}\`.`), 'identity step must carry the pull-delivered digest line');
    assert.ok(rendered.governance.includes(digest), 'governance step\'s "Rule sources in force" must name the same digest');
  });

  it('#3453 PRR-B B1 — tc start status reports governingText.stale for a mismatched digest, and ALSO for a legacy manifest with none at all (never fresh)', () => {
    const launchSequence = require('../lib/launch-sequence');
    const proj = store.projects.create({ name: `status-stale-${Date.now()}`, path: fs.mkdtempSync(path.join(base, 'proj-status-stale-')), engine: 'claude' });
    const mismatchLaunchId = launchSequence.mintLaunchId();
    store.sessions.start({
      projectId: proj.id,
      engineId: 'claude',
      launchSequence: {
        launchId: mismatchLaunchId,
        pageBudget: 4000,
        applicability: 'not-applicable',
        notApplicableReason: 'test fixture',
        preflight: { verdict: 'ok' },
        sourceManifest: { globalRulesHash: 'not-the-real-digest', globalRulesDigestShort: 'not-the-rea' },
        steps: []
      }
    });
    const mismatchStatus = launchSequence.status({ launchId: mismatchLaunchId, projectId: proj.id });
    assert.equal(mismatchStatus.body.governingText.stale, true);
    assert.match(mismatchStatus.body.governingText.reason, /changed since this launch/);

    const proj2 = store.projects.create({ name: `status-legacy-${Date.now()}`, path: fs.mkdtempSync(path.join(base, 'proj-status-legacy-')), engine: 'claude' });
    const legacyLaunchId = launchSequence.mintLaunchId();
    store.sessions.start({
      projectId: proj2.id,
      engineId: 'claude',
      launchSequence: {
        launchId: legacyLaunchId,
        pageBudget: 4000,
        applicability: 'not-applicable',
        notApplicableReason: 'test fixture',
        preflight: { verdict: 'ok' },
        sourceManifest: { renderContext: null },
        steps: []
      }
    });
    const legacyStatus = launchSequence.status({ launchId: legacyLaunchId, projectId: proj2.id });
    assert.equal(legacyStatus.body.governingText.stale, true, 'a legacy manifest with no recorded digest must read as stale, never as fresh');
    assert.match(legacyStatus.body.governingText.reason, /predates digest tracking|no launch sequence/);
  });

  it('legacy-file check: false and silent when no legacy file exists', () => {
    const log = captureLogs(() => {
      assert.equal(engines._maybeWarnLegacyGlobalRulesFile(), false);
    });
    assert.ok(!log.includes('stale legacy global-rules file'));
  });

  it('legacy-file check: true and warns when ~/.tangleclaw/global-rules.md exists beside the canonical one', () => {
    const legacyPath = engines._legacyGlobalRulesPath();
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, '# stale\n');
    try {
      const log = captureLogs(() => {
        assert.equal(engines._maybeWarnLegacyGlobalRulesFile(), true);
      });
      assert.match(log, /stale legacy global-rules file/);
    } finally {
      fs.rmSync(legacyPath, { force: true });
    }
  });
});

describe('Codex AGENTS.md 32,768-byte budget guard (#3453)', () => {
  it('reports under budget for ordinary content', () => {
    const result = engines.checkAgentsMdByteBudget('short content', 'some-project');
    assert.equal(result.overBudget, false);
    assert.equal(result.limit, engines.AGENTS_MD_CODEX_BYTE_LIMIT);
  });

  it('reports over budget and warns at or past the limit', () => {
    const huge = 'x'.repeat(engines.AGENTS_MD_CODEX_BYTE_LIMIT);
    const log = captureLogs(() => {
      const result = engines.checkAgentsMdByteBudget(huge, 'huge-project');
      assert.equal(result.overBudget, true);
      assert.equal(result.bytes, engines.AGENTS_MD_CODEX_BYTE_LIMIT);
    });
    assert.match(log, /32,768-byte truncation limit/);
  });

  it('writeEngineConfig surfaces agentsMdBudget on the result when the AGENTS.md carrier crosses the limit', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-agents-budget-'));
    store._setBasePath(base);
    store.init();
    const rulesPath = path.join(base, 'global-rules.md');
    // A global-rules body alone big enough to push the whole generated
    // AGENTS.md (header + bootstrap lines + this body) past 32 KiB.
    fs.writeFileSync(rulesPath, '# Global Rules\n\n## General\n\n' + '- a filler rule line\n'.repeat(2500));
    store.globalRules._setBundledGlobalRulesPath(rulesPath);
    try {
      const profile = store.engines.get('antigravity');
      const proj = fs.mkdtempSync(path.join(base, 'proj-'));
      const result = engines.writeEngineConfig('antigravity', proj, PROJ_CONFIG, profile);
      assert.equal(result.written, true);
      assert.ok(result.agentsMdBudget, 'expected an agentsMdBudget field on the write result');
      assert.equal(result.agentsMdBudget.overBudget, true);
    } finally {
      store.globalRules._resetBundledGlobalRulesPath();
      store.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('post-edit global-rules carrier auto-sync (#3453)', () => {
  let base;
  let rulesPath;

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-carrier-sync-'));
    store._setBasePath(base);
    store.init();
    rulesPath = path.join(base, 'global-rules.md');
    fs.writeFileSync(rulesPath, '# Global Rules\n\n## General\n\n- Seed rule\n');
    store.globalRules._setBundledGlobalRulesPath(rulesPath);
  });

  after(() => {
    store.globalRules._resetBundledGlobalRulesPath();
    store.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('regenerates an ordinary project\'s carrier and reports it under the current digest', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-ordinary-'));
    const proj = store.projects.create({ name: `ordinary-${Date.now()}`, path: projPath, engine: 'claude' });
    const result = rulesRefresh.refreshGlobalRulesCarriers();
    const row = result.projects.find((p) => p.projectId === proj.id);
    assert.ok(row, 'ordinary project must appear in the refresh report');
    assert.equal(row.status, 'regenerated');
    const written = fs.readFileSync(path.join(projPath, 'CLAUDE.md'), 'utf8');
    assert.ok(written.includes(engines.globalRulesDigestShort()));
  });

  it('flags a plugin-governed project as plugin-deferred rather than silently skipping it', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-governed-'));
    fs.mkdirSync(path.join(projPath, '.claude'));
    fs.writeFileSync(path.join(projPath, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'prawduct@prawduct': true } }));
    const proj = store.projects.create({ name: `governed-${Date.now()}`, path: projPath, engine: 'claude' });
    const result = rulesRefresh.refreshGlobalRulesCarriers();
    const row = result.projects.find((p) => p.projectId === proj.id);
    assert.ok(row, 'governed project must still appear in the refresh report');
    assert.equal(row.status, 'plugin-deferred');
  });

  it('reports a live session launched under an older digest as stale', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-stale-'));
    const proj = store.projects.create({ name: `stale-${Date.now()}`, path: projPath, engine: 'claude' });
    store.sessions.start({
      projectId: proj.id,
      engineId: 'claude',
      launchSequence: {
        launchId: `test-launch-${Date.now()}`,
        pageBudget: 4000,
        applicability: 'not-applicable',
        notApplicableReason: 'test fixture',
        preflight: { verdict: 'ok' },
        sourceManifest: { globalRulesHash: 'not-the-real-digest', globalRulesDigestShort: 'not-the-rea' },
        steps: []
      }
    });
    const result = rulesRefresh.refreshGlobalRulesCarriers();
    const stale = result.staleSessions.find((s) => s.projectId === proj.id);
    assert.ok(stale, 'a session launched under a different digest must be reported stale');
    assert.equal(stale.globalRulesDigestAtLaunch, 'not-the-rea');
    assert.equal(stale.reason, 'mismatch');
  });

  it('#3453 PRR-B B1 — reports a legacy session with NO recorded digest as stale too, never as fresh', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-legacy-'));
    const proj = store.projects.create({ name: `legacy-${Date.now()}`, path: projPath, engine: 'claude' });
    // A sequence recorded before this field existed: sourceManifest present,
    // but with no globalRulesHash at all — the real shape PRR-B's finding
    // named, not a session with no sequence.
    store.sessions.start({
      projectId: proj.id,
      engineId: 'claude',
      launchSequence: {
        launchId: `test-launch-legacy-${Date.now()}`,
        pageBudget: 4000,
        applicability: 'not-applicable',
        notApplicableReason: 'test fixture',
        preflight: { verdict: 'ok' },
        sourceManifest: { renderContext: null },
        steps: []
      }
    });
    const result = rulesRefresh.refreshGlobalRulesCarriers();
    const stale = result.staleSessions.find((s) => s.projectId === proj.id);
    assert.ok(stale, 'a session with no recorded digest must be reported, never silently treated as fresh');
    assert.equal(stale.globalRulesDigestAtLaunch, null);
    assert.equal(stale.reason, 'legacy-no-digest');
  });

  it('never throws even when a project path has vanished since it was listed', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-vanish-'));
    store.projects.create({ name: `vanish-${Date.now()}`, path: projPath, engine: 'claude' });
    fs.rmSync(projPath, { recursive: true, force: true });
    assert.doesNotThrow(() => rulesRefresh.refreshGlobalRulesCarriers());
  });

  it('#3453 PRR-A W1 — a vanished-path project still gets its own row AND its active session is still checked for staleness', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-vanish-session-'));
    const proj = store.projects.create({ name: `vanish-session-${Date.now()}`, path: projPath, engine: 'claude' });
    // A live active session recorded for this project BEFORE its path
    // vanished — the exact shape a project whose checkout moved/was deleted
    // but whose session row is still live would have.
    store.sessions.start({
      projectId: proj.id,
      engineId: 'claude',
      launchSequence: {
        launchId: `test-launch-vanish-${Date.now()}`,
        pageBudget: 4000,
        applicability: 'not-applicable',
        notApplicableReason: 'test fixture',
        preflight: { verdict: 'ok' },
        sourceManifest: { globalRulesHash: 'not-the-real-digest', globalRulesDigestShort: 'not-the-rea' },
        steps: []
      }
    });
    fs.rmSync(projPath, { recursive: true, force: true });
    const result = rulesRefresh.refreshGlobalRulesCarriers();
    const row = result.projects.find((p) => p.projectId === proj.id);
    assert.ok(row, 'a project with a vanished path must still get its own row, not be silently dropped');
    assert.equal(row.status, 'path-missing');
    const stale = result.staleSessions.find((s) => s.projectId === proj.id);
    assert.ok(stale, 'the vanished-path project\'s active session must still be reported stale, not skipped along with carrier regeneration');
    assert.equal(stale.reason, 'mismatch');
  });

  it('#3453 PRR-A W2 — _refreshOneCarrier never reports "regenerated" when writeEngineConfig itself declines the write (written: false, skipped: true, error: null)', () => {
    const projPath = fs.mkdtempSync(path.join(base, 'proj-skip-'));
    // `configFormat` truthy (so _refreshOneCarrier's own `!engineProfile.configFormat`
    // guard does not short-circuit before ever calling writeEngineConfig) but with
    // no `filename` — writeEngineConfig's OWN guard then declines with
    // `{written: false, skipped: true, skipReason, error: null}`. This is the exact
    // falsy-error/falsy-written combination PRR-A flagged: the pre-fix code read the
    // falsy `result.error` alone as evidence of success.
    const proj = store.projects.create({ name: `skip-${Date.now()}`, path: projPath, engine: 'test-no-filename-engine' });
    const originalGet = store.engines.get;
    store.engines.get = (id) => (id === 'test-no-filename-engine' ? { id, configFormat: {} } : originalGet(id));
    try {
      const result = rulesRefresh.refreshGlobalRulesCarriers();
      const row = result.projects.find((p) => p.projectId === proj.id);
      assert.ok(row);
      assert.notEqual(row.status, 'regenerated', 'a declined write must never be reported as regenerated');
      assert.equal(row.status, 'skipped');
      assert.match(row.error, /no config file/);
    } finally {
      store.engines.get = originalGet;
    }
  });
});

describe('Master Hard-rule vs. accessLevel contradiction detector (#3453)', () => {
  let base;

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-master-contradiction-'));
    store._setBasePath(base);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  beforeEach(() => {
    for (const rule of store.sessionRules.list({ kind: 'master' })) {
      store.sessionRules.delete(rule.id);
    }
  });

  it('does not flag the unedited shipped baseline under `write` (no false positive on the default install)', () => {
    master.seedBaselineMasterRules();
    const rules = store.sessionRules.listActiveForMaster();
    const result = master.detectMasterRuleAccessLevelContradictions(rules, 'write');
    assert.equal(result.count, 0);
  });

  it('does not flag a restrictive rule under read-only or suggest', () => {
    const rule = store.sessionRules.create({
      content: '**Read-only.** Use only GET endpoints.', kind: 'master', createdBy: 'test'
    });
    assert.equal(master._ruleContradictsAccessLevel(rule.content, 'read-only'), false);
    assert.equal(master._ruleContradictsAccessLevel(rule.content, 'suggest'), false);
  });

  it('flags an operator-edited rule that drops the access-level qualifier while write is configured', () => {
    const rule = store.sessionRules.create({
      content: '**Read-only.** Use only GET endpoints. Never call mutating endpoints.',
      kind: 'master',
      createdBy: 'operator'
    });
    const result = master.detectMasterRuleAccessLevelContradictions(
      store.sessionRules.listActiveForMaster(), 'write'
    );
    assert.deepEqual(result.ruleIds, [rule.id]);
  });

  it('surfaces the contradiction count in getMasterStatus()\'s settings payload', () => {
    store.sessionRules.create({
      content: '**Read-only.** Use only GET endpoints. Never call mutating endpoints.',
      kind: 'master',
      createdBy: 'operator'
    });
    const cfg = store.config.load();
    cfg.master = cfg.master || {};
    cfg.master.accessLevel = 'write';
    store.config.save(cfg);
    // `home` points at a directory that does not exist — the same isolation
    // `test/master.test.js` uses — so this never reads or writes the real
    // operator's Master state on this machine.
    const noHome = path.join(os.tmpdir(), 'tc-master-contradiction-no-home-does-not-exist');
    const fakeTmux = {
      probeSession: () => ({ live: false, answered: true, cause: null }),
      sessionCreatedAt: () => ({ createdAt: null, answered: true, cause: null })
    };
    const status = master.getMasterStatus({ tmuxLib: fakeTmux, home: noHome });
    assert.equal(status.settings.ruleContradictions.count, 1);
  });

  it('logs once (startup path) via refreshMasterIdentity when a contradiction is live', () => {
    store.sessionRules.create({
      content: '**Read-only.** Use only GET endpoints. Never call mutating endpoints.',
      kind: 'master',
      createdBy: 'operator'
    });
    const isolatedHome = fs.mkdtempSync(path.join(base, 'master-home-'));
    const log = captureLogs(() => {
      master.refreshMasterIdentity({ accessLevel: 'write', home: isolatedHome });
    });
    assert.match(log, /no-write stance that the configured access level contradicts/);
  });

  it('applyOperatorAuthorityChange logs the same contradiction on the save path without changing its own return contract', () => {
    store.sessionRules.create({
      content: '**Read-only.** Use only GET endpoints. Never call mutating endpoints.',
      kind: 'master',
      createdBy: 'operator'
    });
    const cfg = store.config.load();
    let next;
    const log = captureLogs(() => {
      next = masterAuthority.applyOperatorAuthorityChange(cfg, { accessLevel: 'write', actor: 'test-operator' });
    });
    assert.match(log, /no-write stance that the configured access level contradicts/);
    assert.equal(next.accessLevel, 'write');
    assert.equal(next.toggleState, 'read-write');
    assert.equal(typeof next.generation, 'number');
  });

  it('applyOperatorAuthorityChange logs nothing new when the resulting level has no contradiction', () => {
    const cfg = store.config.load();
    const log = captureLogs(() => {
      masterAuthority.applyOperatorAuthorityChange(cfg, { accessLevel: 'read-only', actor: 'test-operator' });
    });
    assert.ok(!log.includes('no-write stance that the configured access level contradicts'));
  });
});
