'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
// The config READER moved out of `store` into its own dependency-free module
// (#884) so the killable scanner child can use it. Stubs must follow the code:
// stubbing `projectConfigModule.load` no longer reaches the callers below.
const projectConfigModule = require('../lib/project-config');
const projects = require('../lib/projects');
const engines = require('../lib/engines');
const sessions = require('../lib/sessions');

describe('projects — enrichment, sync, lifecycle & launch gating', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projects-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();

    // Set projectsDir in config
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });


  describe('enrichProject — governanceState (#353)', () => {
    let govDir;

    before(() => {
      govDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-proj-gov-'));
    });

    after(() => {
      fs.rmSync(govDir, { recursive: true, force: true });
    });

    function makeProject(name, { engine = 'claude', settings, vendored } = {}) {
      const projPath = path.join(govDir, name);
      fs.mkdirSync(projPath, { recursive: true });
      if (settings) {
        fs.mkdirSync(path.join(projPath, '.claude'), { recursive: true });
        fs.writeFileSync(path.join(projPath, '.claude', 'settings.json'), JSON.stringify(settings, null, 2));
      }
      if (vendored) {
        fs.mkdirSync(path.join(projPath, 'tools'), { recursive: true });
        fs.writeFileSync(path.join(projPath, 'tools', 'product-hook'), '#!/usr/bin/env python3\n');
      }
      store.projects.create({ name, path: projPath, engine });
      return projPath;
    }

    it('surfaces ungoverned for a Claude project with no governance installed', async () => {
      makeProject('gov-drift');
      assert.equal((await projects.getProject('gov-drift')).governanceState, 'ungoverned');
    });

    it('surfaces governed-plugin once the V2 plugin ref is present', async () => {
      makeProject('gov-plugin', { settings: { enabledPlugins: { 'prawduct@prawduct': true } } });
      assert.equal((await projects.getProject('gov-plugin')).governanceState, 'governed-plugin');
    });

    it('surfaces not-applicable for a non-Claude project', async () => {
      makeProject('gov-na', { engine: 'gemini' });
      assert.equal((await projects.getProject('gov-na')).governanceState, 'not-applicable');
    });

    it('every listProjects entry carries a governanceState field', async () => {
      const list = await projects.listProjects();
      assert.ok(list.length > 0);
      for (const p of list) {
        assert.ok(p.hasOwnProperty('governanceState'),
          `project ${p.name} missing governanceState`);
      }
    });

    it('a plugin-governed project on a non-claude engine reads pluginGoverned true even though governanceState is not-applicable (#1268)', async () => {
      // governanceState gates on engineId === 'claude' and answers
      // not-applicable for anything else — which is exactly why the
      // generated-config disposition cannot use it (see lib/projects.js
      // enrichProject). `engine.pluginGoverned` is the raw, engine-independent
      // fact `writeEngineConfig` itself already acts on.
      makeProject('gov-plugin-codex', {
        engine: 'codex',
        settings: { enabledPlugins: { 'prawduct@prawduct': true } }
      });
      const enriched = await projects.getProject('gov-plugin-codex');
      assert.equal(enriched.governanceState, 'not-applicable');
      assert.equal(enriched.engine.pluginGoverned, true);
    });

    it('an ungoverned project on any engine reads pluginGoverned false', async () => {
      makeProject('gov-plugin-codex-off', { engine: 'codex' });
      const enriched = await projects.getProject('gov-plugin-codex-off');
      assert.equal(enriched.engine.pluginGoverned, false);
    });
  });

  describe('attachProject', () => {
    it('attaches an existing unregistered directory', async () => {
      const attachDir = path.join(projectsDir, 'attachable');
      fs.mkdirSync(attachDir, { recursive: true });
      // A real directory worth attaching has SOME content — a bare empty
      // directory is exactly the #2401 placeholder shape, and 'attachable'
      // is reused by archiveProject/unarchiveProject below, which test the
      // archive round trip, not that edge case.
      fs.mkdirSync(path.join(attachDir, '.git'));

      const result = await projects.attachProject('attachable');
      assert.ok(result.project);
      assert.equal(result.project.name, 'attachable');

      // Should now be in store
      assert.ok(store.projects.getByName('attachable'));

      // Should have per-project config
      assert.ok(fs.existsSync(path.join(attachDir, '.tangleclaw', 'project.json')));

      // #2125 — an attached project gets the standard onboarding trust rule,
      // proposed (not auto-active) for the Operator to review.
      const projectOnboardingRules = require('../lib/project-onboarding-rules');
      const rules = store.sessionRules.list({ projectId: result.project.id });
      const onboarding = rules.filter((r) => projectOnboardingRules.hasTrustRule([r]).present);
      assert.equal(onboarding.length, 1);
      assert.equal(onboarding[0].status, 'proposed');
    });

    it('does not seed a second onboarding trust rule on a project that already has one', () => {
      const projectOnboardingRules = require('../lib/project-onboarding-rules');
      const projDir = path.join(projectsDir, 'already-onboarded');
      fs.mkdirSync(projDir, { recursive: true });
      const row = store.projects.create({ name: 'already-onboarded', path: projDir, engine: 'claude' });

      assert.equal(projects.ensureOnboardingTrustRule(row.id), true);
      assert.equal(projects.ensureOnboardingTrustRule(row.id), false, 'a second call is a no-op');
      const rules = store.sessionRules.list({ projectId: row.id });
      assert.equal(rules.filter((r) => projectOnboardingRules.hasTrustRule([r]).present).length, 1);
    });

    it('reads existing .tangleclaw/project.json', async () => {
      const attachDir = path.join(projectsDir, 'has-config');
      fs.mkdirSync(path.join(attachDir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(attachDir, '.tangleclaw', 'project.json'),
        JSON.stringify({ engine: 'codex' }));

      const result = await projects.attachProject('has-config');
      assert.ok(result.project);
      // Should use engine from existing config
      const dbProject = store.projects.getByName('has-config');
      assert.equal(dbProject.engineId, 'codex');
    });

    it('rejects already registered project', async () => {
      // Any already-registered project works here; 'attachable' (registered
      // a few tests above, in this same describe/store) avoids a dependency
      // on 'new-project', which lives in test/projects-crud.test.js's own
      // store once the monolith is split (#3491).
      const result = await projects.attachProject('attachable');
      assert.equal(result.project, null);
      assert.ok(result.errors[0].includes('already registered'));
    });

    it('rejects non-existent directory', async () => {
      const result = await projects.attachProject('does-not-exist-xyz');
      assert.equal(result.project, null);
      assert.ok(result.errors[0].includes('not found'));
    });

    it('rejects invalid name', async () => {
      const result = await projects.attachProject('bad name!');
      assert.equal(result.project, null);
      assert.ok(result.errors.length > 0);
    });

    // #2232 — a present-but-unusable project.json (valid JSON, wrong shape)
    // must never be overwritten with defaults: `loadConfigForWrite` catches it
    // the same way `updateProject` does, attach falls back to the resolved
    // default engine, and the unusable file survives on disk untouched.
    it('attaches over a present-but-unusable project.json without overwriting it', async () => {
      const attachDir = path.join(projectsDir, 'bad-config');
      fs.mkdirSync(path.join(attachDir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(attachDir, '.tangleclaw', 'project.json'), '[1,2,3]');

      const result = await projects.attachProject('bad-config');
      assert.ok(result.project);
      assert.ok(result.errors.some((e) => e.includes('Failed to read existing project.json')));
      const onDisk = fs.readFileSync(path.join(attachDir, '.tangleclaw', 'project.json'), 'utf8');
      assert.equal(onDisk, '[1,2,3]', 'the unusable file must survive untouched');
    });

    // #2232 — a project.json that lands between the load above and the
    // exclusive write below (another process attaching concurrently, or one
    // already there) must make the write fail EEXIST rather than clobber it.
    it('does not overwrite a project.json that appears in the check-to-write race', async () => {
      const attachDir = path.join(projectsDir, 'race-config');
      fs.mkdirSync(attachDir, { recursive: true });
      fs.mkdirSync(path.join(attachDir, '.git'));

      const realLoad = store.projectConfig.load;
      store.projectConfig.load = (p, opts) => {
        // The real answer first (absent, so attach resolves the default
        // engine), THEN the race: a project.json lands in the window between
        // that read and the exclusive write below.
        const answer = realLoad(p, opts);
        if (p === attachDir) {
          fs.mkdirSync(path.join(attachDir, '.tangleclaw'), { recursive: true });
          fs.writeFileSync(path.join(attachDir, '.tangleclaw', 'project.json'),
            JSON.stringify({ engine: 'codex', tags: ['raced-in'] }));
        }
        return answer;
      };
      let result;
      try {
        result = await projects.attachProject('race-config');
      } finally {
        store.projectConfig.load = realLoad;
      }

      assert.ok(result.project);
      const onDisk = JSON.parse(fs.readFileSync(path.join(attachDir, '.tangleclaw', 'project.json'), 'utf8'));
      assert.deepEqual(onDisk.tags, ['raced-in'], 'the file that won the race must survive untouched');
    });
  });


  describe('archiveProject', () => {
    it('archives a registered project', async () => {
      const result = projects.archiveProject('attachable');
      assert.ok(result.success);
      // Should not appear in default list
      const list = await projects.listProjects();
      assert.ok(!list.some(p => p.name === 'attachable'));
    });

    it('rejects archiving an already-archived project', async () => {
      const result = projects.archiveProject('attachable');
      assert.equal(result.success, false);
      assert.ok(result.errors[0].includes('already archived'));
    });

    it('rejects archiving a non-existent project', async () => {
      const result = projects.archiveProject('nonexistent-xyz');
      assert.equal(result.success, false);
      assert.ok(result.errors[0].includes('not found'));
    });

    it('archived projects excluded from syncAllProjects', async () => {
      // syncAllProjects uses store.projects.list() which excludes archived
      const syncResult = projects.syncAllProjects();
      // attachable is archived, should not be counted
      const allActive = store.projects.list();
      assert.ok(!allActive.some(p => p.name === 'attachable'));
    });

    it('archived projects excluded from listAllProjects unregistered scan', async () => {
      const all = (await projects.listAllProjects()).projects;
      // attachable is archived — should not appear as unregistered
      const asUnreg = all.find(p => p.name === 'attachable' && p.registered === false);
      assert.equal(asUnreg, undefined);
    });
  });


  describe('unarchiveProject', () => {
    it('restores an archived project', async () => {
      const result = projects.unarchiveProject('attachable');
      assert.ok(result.success);
      // Should appear in default list again
      const list = await projects.listProjects();
      assert.ok(list.some(p => p.name === 'attachable'));
    });

    it('rejects unarchiving a non-archived project', async () => {
      const result = projects.unarchiveProject('attachable');
      assert.equal(result.success, false);
      assert.ok(result.errors[0].includes('not archived'));
    });

    it('rejects unarchiving a non-existent project', async () => {
      const result = projects.unarchiveProject('nonexistent-xyz');
      assert.equal(result.success, false);
      assert.ok(result.errors[0].includes('not found'));
    });

    describe('path health (#2401)', () => {
      /**
       * Create, archive, and return a project whose directory is set up
       * however the test needs, so the unarchive path-health check runs
       * against a controlled fixture rather than 'attachable' (shared with
       * other describe blocks above).
       * @param {string} name
       * @param {(dir: string) => void} setupDir - Mutates the directory
       *   after it's created, before the project is archived.
       * @returns {string} The project's directory path.
       */
      function archivedProjectWithDir(name, setupDir) {
        const dir = path.join(projectsDir, name);
        fs.mkdirSync(dir, { recursive: true });
        setupDir(dir);
        store.projects.create({ name, path: dir, engine: 'claude', tags: [], ports: {} });
        projects.archiveProject(name);
        return dir;
      }

      it('refuses when the path no longer exists', () => {
        const dir = archivedProjectWithDir('gone-xyz', () => {});
        fs.rmSync(dir, { recursive: true, force: true });
        const result = projects.unarchiveProject('gone-xyz');
        assert.equal(result.success, false);
        assert.equal(result.code, 'PROJECT_PATH_MISSING');
        assert.match(result.errors[0], /no longer exists/);
      });

      it('refuses when the path holds only TangleClaw-seeded files and no .git', () => {
        archivedProjectWithDir('placeholder-xyz', (dir) => {
          fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n');
          fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
        });
        const result = projects.unarchiveProject('placeholder-xyz');
        assert.equal(result.success, false);
        assert.equal(result.code, 'PROJECT_PATH_UNSEEDED');
        assert.match(result.errors[0], /no git history/);
      });

      it('refuses when the only non-dotfile is an engine onboarding carrier (CLAUDE.md), not just CHANGELOG.md', () => {
        // Caught by the launchSession integration test below: createProject
        // writes CLAUDE.md for the 'claude' engine, which is NOT dotfile-
        // prefixed and would otherwise read as "real content".
        archivedProjectWithDir('placeholder-claude-xyz', (dir) => {
          fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Project instructions\n');
        });
        const result = projects.unarchiveProject('placeholder-claude-xyz');
        assert.equal(result.success, false);
        assert.equal(result.code, 'PROJECT_PATH_UNSEEDED');
      });

      it('refuses when the only non-dotfile is a retired engine\'s leftover carrier (GEMINI.md), which no installed profile names any more', () => {
        // No currently-installed engine profile's configFormat.filename is
        // GEMINI.md (Gemini CLI support was retired) — this pins that the
        // retired-carrier set (lib/engines.js#SHARED_CONVENTION_CARRIERS) is
        // still consulted, not just enginesApi.list()'s live profiles.
        archivedProjectWithDir('placeholder-gemini-xyz', (dir) => {
          fs.writeFileSync(path.join(dir, 'GEMINI.md'), '# Project instructions\n');
        });
        const result = projects.unarchiveProject('placeholder-gemini-xyz');
        assert.equal(result.success, false);
        assert.equal(result.code, 'PROJECT_PATH_UNSEEDED');
      });

      it('succeeds when confirmFreshStart is set, even though the path is missing', () => {
        const dir = archivedProjectWithDir('gone-confirmed-xyz', () => {});
        fs.rmSync(dir, { recursive: true, force: true });
        const result = projects.unarchiveProject('gone-confirmed-xyz', { confirmFreshStart: true });
        assert.ok(result.success);
      });

      it('succeeds normally when the path has real content with no .git', () => {
        archivedProjectWithDir('real-no-git-xyz', (dir) => {
          fs.writeFileSync(path.join(dir, 'README.md'), '# Real project\n');
        });
        const result = projects.unarchiveProject('real-no-git-xyz');
        assert.ok(result.success, 'a real file beyond CHANGELOG.md/dotfiles must not be mistaken for a placeholder');
      });

      it('succeeds normally when .git is present, even with no other files', () => {
        archivedProjectWithDir('git-only-xyz', (dir) => {
          fs.mkdirSync(path.join(dir, '.git'));
        });
        const result = projects.unarchiveProject('git-only-xyz');
        assert.ok(result.success);
      });
    });
  });


  describe('enrichProject - version', () => {
    let versionDir;

    before(() => {
      versionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-version-'));
    });

    after(() => {
      fs.rmSync(versionDir, { recursive: true, force: true });
    });

    it('should include version from project package.json', async () => {
      const projPath = path.join(versionDir, 'with-version');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '2.5.0' }));

      const registered = store.projects.create({ name: 'ver-test-1', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '2.5.0');
    });

    it('should return null version when project has no package.json', async () => {
      const projPath = path.join(versionDir, 'no-pkg');
      fs.mkdirSync(projPath, { recursive: true });

      const registered = store.projects.create({ name: 'ver-test-2', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, null);
    });

    it('should return null version when package.json has no version field', async () => {
      const projPath = path.join(versionDir, 'no-ver-field');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ name: 'test' }));

      const registered = store.projects.create({ name: 'ver-test-3', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, null);
    });

    it('should return null version when package.json is malformed', async () => {
      const projPath = path.join(versionDir, 'bad-json');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'package.json'), 'not json{{{');

      const registered = store.projects.create({ name: 'ver-test-4', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, null);
    });

    // ── #55: Universal version detection chain ──

    it('layer 1: should read version from .tangleclaw/project-version.txt cache file', async () => {
      const projPath = path.join(versionDir, 'cache-only');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(
        path.join(projPath, '.tangleclaw', 'project-version.txt'),
        'version: 9.9.9-rc1\nrecorded_at: 2026-04-10T20:00:00Z\nsource: CHANGELOG.md\n'
      );

      const registered = store.projects.create({ name: 'ver-cache-1', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '9.9.9-rc1');
    });

    it('layer 1: live source overrides stale cache and self-heals (#165 — semantic inversion of pre-#165 cache-wins)', async () => {
      // Pre-#165: cache was the highest-priority source and a divergent on-disk
      // CHANGELOG/version.json/package.json never reached the dashboard label
      // until the next session launch/wrap.
      // Post-#165: live sources win on every enrichment, and the cache is
      // rewritten so the next reader (and the test of cache contents) sees
      // the corrected state. See `_detectProjectVersion self-heal (#165)`
      // describe block below for the full contract.
      const projPath = path.join(versionDir, 'cache-precedence');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(
        path.join(projPath, '.tangleclaw', 'project-version.txt'),
        'version: 1.0.0-from-cache\nsource: manual\n'
      );
      fs.writeFileSync(path.join(projPath, 'CHANGELOG.md'), '# Changelog\n\n## [2.0.0-from-changelog] - 2026-04-01\n');
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '3.0.0-from-versionjson' }));
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '4.0.0-from-packagejson' }));

      const registered = store.projects.create({ name: 'ver-cache-2', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '2.0.0-from-changelog');
    });

    it('layer 1: malformed cache file falls through to next layer', async () => {
      const projPath = path.join(versionDir, 'cache-malformed');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      // No "version:" line at all
      fs.writeFileSync(
        path.join(projPath, '.tangleclaw', 'project-version.txt'),
        'recorded_at: 2026-04-10\nsource: nothing\n'
      );
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '5.5.5' }));

      const registered = store.projects.create({ name: 'ver-cache-3', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '5.5.5');
    });

    it('layer 2: should read first released version from CHANGELOG.md', async () => {
      const projPath = path.join(versionDir, 'changelog-only');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(
        path.join(projPath, 'CHANGELOG.md'),
        '# Changelog\n\n## [Unreleased]\n\n### Added\n- thing\n\n## [3.12.7] - 2026-04-05\n\n## [3.12.6] - 2026-04-04\n'
      );

      const registered = store.projects.create({ name: 'ver-cl-1', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '3.12.7');
    });

    it('layer 2: CHANGELOG with only [Unreleased] falls through to next layer', async () => {
      const projPath = path.join(versionDir, 'changelog-unreleased-only');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n### Added\n- not yet released\n');
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '0.1.0' }));

      const registered = store.projects.create({ name: 'ver-cl-2', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '0.1.0');
    });

    it('layer 2: CHANGELOG should win over version.json and package.json when present', async () => {
      const projPath = path.join(versionDir, 'changelog-precedence');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'CHANGELOG.md'), '## [2.0.0] - 2026-04-01\n');
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '3.0.0' }));
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '4.0.0' }));

      const registered = store.projects.create({ name: 'ver-cl-3', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '2.0.0');
    });

    it('layer 3: should read version from version.json (TangleClaw convention)', async () => {
      const projPath = path.join(versionDir, 'versionjson-only');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '3.12.7' }));

      const registered = store.projects.create({ name: 'ver-vj-1', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '3.12.7');
    });

    it('layer 3: version.json should win over package.json when no cache or CHANGELOG', async () => {
      const projPath = path.join(versionDir, 'versionjson-precedence');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '3.0.0' }));
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '4.0.0' }));

      const registered = store.projects.create({ name: 'ver-vj-2', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '3.0.0');
    });

    it('chain: all sources missing returns null', async () => {
      const projPath = path.join(versionDir, 'nothing');
      fs.mkdirSync(projPath, { recursive: true });

      const registered = store.projects.create({ name: 'ver-none', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, null);
    });

    it('chain: project path that does not exist returns null without throwing', async () => {
      // Simulate a registered project whose directory was deleted
      const result = projects._detectProjectVersion('/nonexistent/path/that/should/not/exist/anywhere');
      assert.equal(result, null);
    });

    it('helpers: _readChangelogVersion handles version with build metadata (e.g. 0.6.9-beta)', async () => {
      const projPath = path.join(versionDir, 'changelog-prerelease');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'CHANGELOG.md'), '## [0.6.9-beta] - 2026-04-01\n');
      assert.equal(projects._readChangelogVersion(projPath), '0.6.9-beta');
    });

    it('helpers: _readChangelogVersion rejects date-style headers (not a version)', async () => {
      const projPath = path.join(versionDir, 'changelog-date-header');
      fs.mkdirSync(projPath, { recursive: true });
      // Some projects use date headers like ## [2026-03-31] — these are NOT versions
      fs.writeFileSync(
        path.join(projPath, 'CHANGELOG.md'),
        '# Changelog\n\n## [Unreleased]\n\n## [2026-03-31] — Some Release\n\n## [2026-03-30] — Earlier Release\n'
      );
      assert.equal(projects._readChangelogVersion(projPath), null);
    });

    it('helpers: _readChangelogVersion skips date headers and finds first valid version', async () => {
      const projPath = path.join(versionDir, 'changelog-mixed-headers');
      fs.mkdirSync(projPath, { recursive: true });
      // Mixed: a date header AND a valid version — should skip the date and pick the version
      fs.writeFileSync(
        path.join(projPath, 'CHANGELOG.md'),
        '# Changelog\n\n## [2026-03-31] — Date Entry\n\n## [1.2.3] - 2026-03-01\n'
      );
      assert.equal(projects._readChangelogVersion(projPath), '1.2.3');
    });

    it('helpers: _readChangelogVersion accepts v-prefixed versions (e.g. v1.0.0)', async () => {
      const projPath = path.join(versionDir, 'changelog-v-prefix');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'CHANGELOG.md'), '## [v1.0.0] - 2026-04-01\n');
      assert.equal(projects._readChangelogVersion(projPath), 'v1.0.0');
    });

    // ── Critic follow-ups (#55 chunk 1 hardening) ──

    it('BOM: _readChangelogVersion handles UTF-8 BOM-prefixed file', async () => {
      const projPath = path.join(versionDir, 'changelog-bom');
      fs.mkdirSync(projPath, { recursive: true });
      // Write a BOM-prefixed CHANGELOG — common from Windows editors
      fs.writeFileSync(
        path.join(projPath, 'CHANGELOG.md'),
        '\uFEFF# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-04-01\n'
      );
      assert.equal(projects._readChangelogVersion(projPath), '1.2.3');
    });

    it('BOM: _readVersionJsonVersion handles UTF-8 BOM-prefixed file', async () => {
      const projPath = path.join(versionDir, 'versionjson-bom');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(
        path.join(projPath, 'version.json'),
        '\uFEFF' + JSON.stringify({ version: '7.7.7' })
      );
      assert.equal(projects._readVersionJsonVersion(projPath), '7.7.7');
    });

    it('BOM: _readPackageJsonVersion handles UTF-8 BOM-prefixed file', async () => {
      const projPath = path.join(versionDir, 'packagejson-bom');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(
        path.join(projPath, 'package.json'),
        '\uFEFF' + JSON.stringify({ version: '8.8.8' })
      );
      assert.equal(projects._readPackageJsonVersion(projPath), '8.8.8');
    });

    it('BOM: _readVersionCacheFile handles UTF-8 BOM-prefixed file', async () => {
      const projPath = path.join(versionDir, 'cache-bom');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(
        path.join(projPath, '.tangleclaw', 'project-version.txt'),
        '\uFEFFversion: 9.9.9\nsource: manual\n'
      );
      assert.equal(projects._readVersionCacheFile(projPath), '9.9.9');
    });

    it('version.json: rejects non-string version (number)', async () => {
      const projPath = path.join(versionDir, 'vj-number');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: 123 }));
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '1.0.0' }));

      const registered = store.projects.create({ name: 'ver-vj-num', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      // Should fall through to package.json since version.json had non-string
      assert.equal(enriched.version, '1.0.0');
    });

    it('version.json: rejects non-string version (object)', async () => {
      const projPath = path.join(versionDir, 'vj-object');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(
        path.join(projPath, 'version.json'),
        JSON.stringify({ version: { major: 1, minor: 2 } })
      );
      assert.equal(projects._readVersionJsonVersion(projPath), null);
    });

    it('version.json: rejects missing version field', async () => {
      const projPath = path.join(versionDir, 'vj-missing');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ name: 'only-name' }));
      assert.equal(projects._readVersionJsonVersion(projPath), null);
    });

    it('version.json: rejects malformed JSON', async () => {
      const projPath = path.join(versionDir, 'vj-bad');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), 'not json{{{');
      assert.equal(projects._readVersionJsonVersion(projPath), null);
    });

    it('cache file: rejects whitespace-only version value', async () => {
      const projPath = path.join(versionDir, 'cache-whitespace');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      // Version line with only spaces after the colon — should NOT be accepted
      fs.writeFileSync(
        path.join(projPath, '.tangleclaw', 'project-version.txt'),
        'version:    \nsource: nothing\n'
      );
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '2.2.2' }));

      const registered = store.projects.create({ name: 'ver-cache-ws', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      // Cache file should be rejected as empty → fall through to package.json
      assert.equal(enriched.version, '2.2.2');
    });

    it('cache file: handles CRLF line endings', async () => {
      const projPath = path.join(versionDir, 'cache-crlf');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(
        path.join(projPath, '.tangleclaw', 'project-version.txt'),
        'version: 5.5.5\r\nrecorded_at: 2026-04-10\r\nsource: manual\r\n'
      );
      assert.equal(projects._readVersionCacheFile(projPath), '5.5.5');
    });

    it('layer 4 symmetry: package.json used when no cache/CHANGELOG/version.json', async () => {
      // Dedicated layer-4 test for symmetry with layers 1-3 precedence tests
      const projPath = path.join(versionDir, 'layer4-only');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '4.4.4' }));

      const registered = store.projects.create({ name: 'ver-layer4', path: projPath, engine: 'claude-code' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.version, '4.4.4');
    });
  });


  // ── #165: Read-time self-heal of stale project-version cache ──
  describe('_detectProjectVersion self-heal (#165)', () => {
    let healDir;

    before(() => {
      healDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cache-heal-'));
    });

    after(() => {
      fs.rmSync(healDir, { recursive: true, force: true });
    });

    it('rewrites cache when on-disk version.json is newer than cached value', async () => {
      const projPath = path.join(healDir, 'stale-vs-versionjson');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      const cachePath = path.join(projPath, '.tangleclaw', 'project-version.txt');
      fs.writeFileSync(
        cachePath,
        'version: 3.14.0\nrecorded_at: 2026-05-05T18:30:36Z\nsource: CHANGELOG.md\n'
      );
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '3.16.1' }));

      const result = projects._detectProjectVersion(projPath);
      assert.equal(result, '3.16.1');

      // Cache file should have been rewritten with live value + correct source label
      const rewritten = fs.readFileSync(cachePath, 'utf8');
      assert.match(rewritten, /^version: 3\.16\.1$/m);
      assert.match(rewritten, /^source: version\.json$/m);
      // recorded_at should be present and in ISO-without-ms format (Z suffix, no `.NNN` block)
      assert.match(rewritten, /^recorded_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
    });

    it('rewrites cache when CHANGELOG.md is newer than cached value (priority: CHANGELOG over version.json)', async () => {
      const projPath = path.join(healDir, 'stale-vs-changelog');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      const cachePath = path.join(projPath, '.tangleclaw', 'project-version.txt');
      fs.writeFileSync(cachePath, 'version: 0.0.0-old\nsource: package.json\n');
      fs.writeFileSync(
        path.join(projPath, 'CHANGELOG.md'),
        '# Changelog\n\n## [Unreleased]\n\n## [5.0.0] - 2026-05-13\n'
      );
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '4.0.0' }));

      const result = projects._detectProjectVersion(projPath);
      assert.equal(result, '5.0.0');

      const rewritten = fs.readFileSync(cachePath, 'utf8');
      assert.match(rewritten, /^version: 5\.0\.0$/m);
      assert.match(rewritten, /^source: CHANGELOG\.md$/m);
    });

    it('does not rewrite cache when cached value matches live value (steady state)', async () => {
      const projPath = path.join(healDir, 'steady-state');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      const cachePath = path.join(projPath, '.tangleclaw', 'project-version.txt');
      const originalBody = 'version: 2.5.0\nrecorded_at: 2026-04-01T12:00:00Z\nsource: version.json\n';
      fs.writeFileSync(cachePath, originalBody);
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '2.5.0' }));

      const result = projects._detectProjectVersion(projPath);
      assert.equal(result, '2.5.0');

      // Byte-equal preservation — no recorded_at bump, no source rewrite. Filesystem-agnostic
      // (avoids mtime brittleness on coarse-resolution filesystems).
      const afterBytes = fs.readFileSync(cachePath, 'utf8');
      assert.equal(afterBytes, originalBody);
    });

    it('preserves cache when no on-disk live source exists (git-tag-derived cache survives)', async () => {
      const projPath = path.join(healDir, 'git-tag-only-cache');
      fs.mkdirSync(path.join(projPath, '.tangleclaw'), { recursive: true });
      const cachePath = path.join(projPath, '.tangleclaw', 'project-version.txt');
      // Simulates `lib/project-version.js:recordVersion` having recorded a git-tag-derived
      // value — `lib/projects.js`'s live chain (CHANGELOG/version.json/package.json) cannot
      // reproduce this and must NOT clobber it.
      const originalBody = 'version: 1.2.3\nrecorded_at: 2026-04-01T12:00:00Z\nsource: git tag\n';
      fs.writeFileSync(cachePath, originalBody);
      // No CHANGELOG.md, no version.json, no package.json in projPath.

      const result = projects._detectProjectVersion(projPath);
      assert.equal(result, '1.2.3');

      const afterBytes = fs.readFileSync(cachePath, 'utf8');
      assert.equal(afterBytes, originalBody);
    });

    it('returns live value without crashing when cache write fails (fail-open contract)', async () => {
      const projPath = path.join(healDir, 'write-failure');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '9.9.9' }));

      // Force the write path to fail by stubbing fs.writeFileSync to throw.
      // This is the only reliable cross-platform way to exercise the catch
      // block: chmod-based approaches can succeed silently on macOS when the
      // target file already exists in a r-o directory (POSIX semantics), and
      // would no-op when running as root. The stub closes both gaps and lets
      // us positively assert the fail-open path.
      const realWrite = fs.writeFileSync;
      let writeAttempts = 0;
      fs.writeFileSync = function stubWrite(...args) {
        writeAttempts += 1;
        const err = new Error('EACCES: simulated write failure');
        err.code = 'EACCES';
        throw err;
      };
      try {
        const result = projects._detectProjectVersion(projPath);
        // Must return the live value even though the cache rewrite failed.
        assert.equal(result, '9.9.9');
        // Positive proof the failure path was exercised — the stub recorded an attempt.
        assert.equal(writeAttempts, 1, 'fs.writeFileSync should have been invoked once');
        // Cache file should NOT exist (the write threw before any bytes hit disk).
        const cachePath = path.join(projPath, '.tangleclaw', 'project-version.txt');
        assert.equal(
          fs.existsSync(cachePath),
          false,
          'cache file should not have been created when the write threw'
        );
      } finally {
        fs.writeFileSync = realWrite;
      }
    });

    it('creates .tangleclaw/ if missing when self-healing a project that never had a cache', async () => {
      const projPath = path.join(healDir, 'no-tc-dir-yet');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '7.7.7' }));
      // Deliberately no .tangleclaw/ directory.

      const result = projects._detectProjectVersion(projPath);
      assert.equal(result, '7.7.7');

      // The self-heal write should have created the directory and the cache file.
      const cachePath = path.join(projPath, '.tangleclaw', 'project-version.txt');
      assert.ok(fs.existsSync(cachePath), '.tangleclaw/project-version.txt should be created');
      const body = fs.readFileSync(cachePath, 'utf8');
      assert.match(body, /^version: 7\.7\.7$/m);
      assert.match(body, /^source: version\.json$/m);
    });

    it('returns null for non-existent project path without throwing', async () => {
      const result = projects._detectProjectVersion('/nonexistent/path/for-165-test');
      assert.equal(result, null);
    });

    it('_detectLiveVersion returns null when no on-disk live source exists', async () => {
      const projPath = path.join(healDir, 'no-live-sources');
      fs.mkdirSync(projPath, { recursive: true });
      assert.equal(projects._detectLiveVersion(projPath), null);
    });

    it('_detectLiveVersion reports source label matching the reader that hit', async () => {
      const projPath = path.join(healDir, 'live-source-labels');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '1.0.0' }));
      assert.deepEqual(projects._detectLiveVersion(projPath), { version: '1.0.0', source: 'package.json' });

      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '2.0.0' }));
      assert.deepEqual(projects._detectLiveVersion(projPath), { version: '2.0.0', source: 'version.json' });

      fs.writeFileSync(path.join(projPath, 'CHANGELOG.md'), '## [3.0.0] - 2026-05-13\n');
      assert.deepEqual(projects._detectLiveVersion(projPath), { version: '3.0.0', source: 'CHANGELOG.md' });
    });

    // This ladder is separate from `lib/project-version.js`'s and feeds the
    // #165 self-heal, which WRITES `.tangleclaw/project-version.txt` with the
    // returned `source`. It originally had no configured-path rung, so a
    // project with `versionFilePath` set and no released CHANGELOG heading had
    // its cache overwritten with a false `source: package.json`.
    it('_detectLiveVersion honors a configured versionFilePath', async () => {
      const projPath = path.join(healDir, 'live-configured-path');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'package.json'), JSON.stringify({ version: '1.0.0' }));
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '2.0.0' }));
      fs.writeFileSync(path.join(projPath, 'VERSION.json'), JSON.stringify({ version: '9.9.9' }));

      const savedLoad = projectConfigModule.load;
      try {
        projectConfigModule.load = () => ({ versionFilePath: 'VERSION.json' });

        // Outranks both probe rungs, and labels itself with the real file.
        assert.deepEqual(projects._detectLiveVersion(projPath),
          { version: '9.9.9', source: 'VERSION.json' });

        // But CHANGELOG.md still outranks it — detection is deliberately
        // changelog-first, and the docs say so.
        fs.writeFileSync(path.join(projPath, 'CHANGELOG.md'), '## [3.0.0] - 2026-05-13\n');
        assert.deepEqual(projects._detectLiveVersion(projPath),
          { version: '3.0.0', source: 'CHANGELOG.md' });
      } finally {
        projectConfigModule.load = savedLoad;
      }
    });

    it('_detectLiveVersion falls through to the probe when the configured file is unusable', async () => {
      const projPath = path.join(healDir, 'live-configured-bad');
      fs.mkdirSync(projPath, { recursive: true });
      fs.writeFileSync(path.join(projPath, 'version.json'), JSON.stringify({ version: '2.0.0' }));

      const savedLoad = projectConfigModule.load;
      try {
        // Points at a file that does not exist — detection degrades (the wrap
        // step refuses instead; that asymmetry is deliberate and documented).
        projectConfigModule.load = () => ({ versionFilePath: 'nope.json' });
        assert.deepEqual(projects._detectLiveVersion(projPath),
          { version: '2.0.0', source: 'version.json' });

        // And an escaping path is ignored rather than read.
        projectConfigModule.load = () => ({ versionFilePath: '../../etc/passwd.json' });
        assert.deepEqual(projects._detectLiveVersion(projPath),
          { version: '2.0.0', source: 'version.json' });
      } finally {
        projectConfigModule.load = savedLoad;
      }
    });
  });


  // ── #1982: operator-authority setting discrepancies, surfaced on enrichment ──
  describe('authorityDiscrepancies (#1982)', () => {
    let authDir;

    before(() => {
      authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-authority-discrepancy-'));
    });

    after(() => {
      fs.rmSync(authDir, { recursive: true, force: true });
    });

    it('enrichProject reports none by default', async () => {
      const projPath = path.join(authDir, 'auth-clean');
      fs.mkdirSync(projPath, { recursive: true });
      const registered = store.projects.create({ name: 'auth-clean', path: projPath, engine: 'claude' });
      const enriched = await projects.enrichProject(registered);
      assert.deepEqual(enriched.authorityDiscrepancies, []);
    });

    it('surfaces a disagreement between an operator recoveryMode pin and project.json', async () => {
      const projPath = path.join(authDir, 'auth-conflict');
      fs.mkdirSync(projPath, { recursive: true });
      const registered = store.projects.create({ name: 'auth-conflict', path: projPath, engine: 'claude' });
      store.projectRecoveryState.recordDecision(registered.id, 'operator', 'test-operator');
      const projConfig = projectConfigModule.load(projPath);
      projConfig.launchSequence = { ...projConfig.launchSequence, recoveryMode: 'advisory' };
      store.projectConfig.save(projPath, projConfig);

      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.authorityDiscrepancies.length, 1);
      assert.match(enriched.authorityDiscrepancies[0], /operator pinned/);
    });
  });


  // ── #103 chunk 2: silentPrime UI toggle (enrichment + updateProject) ──
  describe('silentPrime (#103)', () => {
    let primeDir;

    before(() => {
      primeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-silent-prime-'));
    });

    after(() => {
      fs.rmSync(primeDir, { recursive: true, force: true });
    });

    it('enrichProject exposes silentPrime: true by default (#129)', async () => {
      // Pre-#129 the default was false (opt-in). Soak satisfied; silent prime
      // is now the default. See lib/store.js:DEFAULT_PROJECT_CONFIG.
      const projPath = path.join(primeDir, 'sp-default');
      fs.mkdirSync(projPath, { recursive: true });
      const registered = store.projects.create({ name: 'sp-default', path: projPath, engine: 'claude' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.silentPrime, true);
    });

    it('enrichProject reflects silentPrime: true once set in projectConfig', async () => {
      const projPath = path.join(primeDir, 'sp-on');
      fs.mkdirSync(projPath, { recursive: true });
      const registered = store.projects.create({ name: 'sp-on', path: projPath, engine: 'claude' });
      const projConfig = projectConfigModule.load(projPath);
      projConfig.silentPrime = true;
      store.projectConfig.save(projPath, projConfig);
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.silentPrime, true);
    });

    it('updateProject persists silentPrime=true when engine supports it', async () => {
      const projPath = path.join(primeDir, 'sp-update-on');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-update-on', path: projPath, engine: 'claude' });
      const result = await projects.updateProject('sp-update-on', { silentPrime: true });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.silentPrime, true);
      const persisted = projectConfigModule.load(projPath);
      assert.equal(persisted.silentPrime, true);
    });

    it('updateProject persists silentPrime=false (clearing the flag)', async () => {
      const projPath = path.join(primeDir, 'sp-update-off');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-update-off', path: projPath, engine: 'claude' });
      // Pre-seed to true so we can confirm the false update reaches disk
      const seed = projectConfigModule.load(projPath);
      seed.silentPrime = true;
      store.projectConfig.save(projPath, seed);

      const result = await projects.updateProject('sp-update-off', { silentPrime: false });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.silentPrime, false);
      assert.equal(projectConfigModule.load(projPath).silentPrime, false);
    });

    it('updateProject rejects silentPrime=true when engine lacks the capability', async () => {
      const projPath = path.join(primeDir, 'sp-update-bad');
      fs.mkdirSync(projPath, { recursive: true });
      // 'codex' / 'gemini' / 'aider' do not advertise supportsSilentPrime; using a definitely-missing id
      // is even safer for this assertion.
      store.projects.create({ name: 'sp-update-bad', path: projPath, engine: 'no-such-engine' });
      const result = await projects.updateProject('sp-update-bad', { silentPrime: true });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].toLowerCase().includes('silentprime'));
      // No project.json was written by the rejected PATCH. (Pre-#129, this
      // asserted `silentPrime === false` via the load default, but post-#129
      // the default is true — so the intent-preserving check is "the file
      // doesn't exist," not "the load returns false.")
      const projConfigFile = path.join(projPath, '.tangleclaw', 'project.json');
      assert.equal(fs.existsSync(projConfigFile), false, 'project.json should not be created on rejected PATCH');
    });

    it('updateProject rejects non-boolean silentPrime', async () => {
      const projPath = path.join(primeDir, 'sp-update-nonbool');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-update-nonbool', path: projPath, engine: 'claude' });
      const result = await projects.updateProject('sp-update-nonbool', { silentPrime: 'yes' });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].toLowerCase().includes('boolean'));
    });

    it('updateProject silentPrime=false is accepted even on unsupported engines (always allowed to clear)', async () => {
      const projPath = path.join(primeDir, 'sp-clear-bad-engine');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-clear-bad-engine', path: projPath, engine: 'no-such-engine' });
      const result = await projects.updateProject('sp-clear-bad-engine', { silentPrime: false });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.silentPrime, false);
    });

    // Critic chunk-2 M1 regression: a same-PATCH engine change + silentPrime=true
    // must NOT partially mutate disk state when the new engine lacks the capability.
    // Pre-fix, the engine block wrote projConfig.engine and the engine config file
    // before the silentPrime gate rejected, leaving DB and disk inconsistent.
    it('updateProject rejects engine+silentPrime PATCH atomically when new engine lacks capability', async () => {
      const projPath = path.join(primeDir, 'sp-engine-race');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-engine-race', path: projPath, engine: 'claude' });

      // Snapshot pre-PATCH disk state
      const beforeProjConfig = projectConfigModule.load(projPath);
      assert.equal(beforeProjConfig.engine || null, null, 'baseline: engine field empty (lazy-set on first session)');
      const beforeRow = store.projects.getByName('sp-engine-race');

      // Attempt the bad PATCH: switch to an engine without the capability AND enable silentPrime.
      const result = await projects.updateProject('sp-engine-race', {
        engine: 'no-such-engine',
        silentPrime: true
      });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].toLowerCase().includes('silentprime'));

      // Verify NO disk-state drift: no project.json was written by the
      // rejected PATCH. (Post-#129, asserting `silentPrime === false` from
      // load() would assert the default, not the file's absence.)
      const projConfigFile = path.join(projPath, '.tangleclaw', 'project.json');
      assert.equal(fs.existsSync(projConfigFile), false, 'project.json should not be created on rejected PATCH');

      // Verify NO DB drift: engine_id still points to the original engine.
      const afterRow = store.projects.getByName('sp-engine-race');
      assert.equal(afterRow.engineId, beforeRow.engineId);
    });

    // ── #137: PATCH must sync the hooks file + prime file immediately ──
    // The hooks land in `.claude/settings.local.json`: the command is an absolute
    // path to this machine's install, so the shared, committable file must not
    // carry it (#1022).
    it('updateProject syncs SessionStart hook to .claude/settings.local.json on silentPrime=true (#137)', async () => {
      const projPath = path.join(primeDir, 'sp-sync-on');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-sync-on', path: projPath, engine: 'claude' });

      const settingsFile = path.join(projPath, '.claude', 'settings.local.json');
      assert.equal(fs.existsSync(settingsFile), false, 'baseline: no settings.local.json yet');

      const result = await projects.updateProject('sp-sync-on', { silentPrime: true });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.silentPrime, true);

      assert.equal(fs.existsSync(settingsFile), true, 'settings.local.json should be written by syncEngineHooks');
      assert.equal(fs.existsSync(path.join(projPath, '.claude', 'settings.json')), false,
        'the shared, committable file must not receive a machine-absolute hook path (#1022)');
      const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.ok(settings.hooks, 'hooks block should exist');
      assert.ok(settings.hooks.SessionStart, 'SessionStart entry should exist');
      assert.equal(settings.hooks.SessionStart.length, 2, 'the prime, and the check of the rule files (#4424)');
      assert.match(settings.hooks.SessionStart[1].hooks[0].command, /\/data\/hooks\/sessionstart-verify-rules-claude\.sh$/);
      assert.equal(settings.hooks.SessionStart[0].matcher, 'startup|clear|compact');
      const cmd = settings.hooks.SessionStart[0].hooks[0].command;
      // Quoting is no longer asserted by shape here: a `/^"/` match is true of
      // `"$HOME/x"`, which still expands. `test/engines-hook-shell-safety.test.js`
      // proves the real property by running each emitted command through `/bin/sh`.
      assert.match(cmd, /\/data\/hooks\/sessionstart-prime-claude\.sh$/);
      assert.equal(cmd.includes('{{TANGLECLAW_DIR}}'), false, 'placeholder should be resolved');
    });

    it('updateProject removes SessionStart hook from .claude/settings.local.json on silentPrime=false (#137)', async () => {
      const projPath = path.join(primeDir, 'sp-sync-off');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-sync-off', path: projPath, engine: 'claude' });

      // Seed silentPrime=true via PATCH so the baseline matches the on-disk shape PATCH would produce.
      await projects.updateProject('sp-sync-off', { silentPrime: true });
      const settingsFile = path.join(projPath, '.claude', 'settings.local.json');
      const seeded = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.ok(seeded.hooks && seeded.hooks.SessionStart, 'baseline: hook should be present after silentPrime=true');

      const result = await projects.updateProject('sp-sync-off', { silentPrime: false });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.silentPrime, false);

      const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      // The SessionStart entry must be gone. The surrounding hooks block may or may
      // not be present depending on what other baseline hooks exist (#103 may grow
      // siblings) — we only care that the silentPrime entry specifically is cleared.
      const sessionStart = after.hooks && after.hooks.SessionStart;
      assert.equal(sessionStart, undefined, 'SessionStart entry should be cleared when silentPrime=false');
    });

    it('updateProject removes stale .tangleclaw/session-prime.md on silentPrime=false (#137)', async () => {
      const projPath = path.join(primeDir, 'sp-prime-cleanup');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-prime-cleanup', path: projPath, engine: 'claude' });

      // Pre-seed silentPrime=true and write a stale prime file directly.
      const seed = projectConfigModule.load(projPath);
      seed.silentPrime = true;
      store.projectConfig.save(projPath, seed);
      const tcDir = path.join(projPath, '.tangleclaw');
      fs.mkdirSync(tcDir, { recursive: true });
      const primeFile = path.join(tcDir, 'session-prime.md');
      fs.writeFileSync(primeFile, '# stale prime from a previous session\n');
      assert.equal(fs.existsSync(primeFile), true, 'baseline: stale prime file is on disk');

      const result = await projects.updateProject('sp-prime-cleanup', { silentPrime: false });
      assert.deepEqual(result.errors, []);
      assert.equal(fs.existsSync(primeFile), false, 'stale prime file should be removed by PATCH');
    });

    // ── #140: engine PATCH must clear orphan hooks from the file they live in ──
    it('updateProject clears orphan SessionStart hook when engine flips claude → non-claude (#140)', async () => {
      const projPath = path.join(primeDir, 'sp-engine-flip-orphan');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-engine-flip-orphan', path: projPath, engine: 'claude' });

      // Seed silentPrime=true via PATCH so the SessionStart hook is materialized
      // as the canonical pre-flip state — same shape an existing install would
      // have on disk before the engine change.
      await projects.updateProject('sp-engine-flip-orphan', { silentPrime: true });
      const settingsFile = path.join(projPath, '.claude', 'settings.local.json');
      const seeded = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.ok(seeded.hooks && seeded.hooks.SessionStart, 'baseline: SessionStart hook present after silentPrime=true');

      // Inject a non-hook key so the test asserts the cleanup pass deletes ONLY
      // hooks and preserves the rest of the settings file (Critic m1).
      seeded.permissions = { allow: ['Read', 'Edit'] };
      fs.writeFileSync(settingsFile, JSON.stringify(seeded, null, 2) + '\n');

      // Flip engine away from claude WITHOUT touching silentPrime — exactly the
      // scenario from #140's repro. (antigravity here; the original gemini
      // fixture engine was retired in #457.)
      const result = await projects.updateProject('sp-engine-flip-orphan', { engine: 'antigravity' });
      assert.deepEqual(result.errors, []);
      assert.equal(store.projects.getByName('sp-engine-flip-orphan').engineId, 'antigravity');

      const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.equal(
        after.hooks && after.hooks.SessionStart,
        undefined,
        'orphan SessionStart hook must be cleared on engine flip away from claude'
      );
      assert.deepEqual(
        after.permissions,
        { allow: ['Read', 'Edit'] },
        'non-hook keys must be preserved across the cleanup pass'
      );
    });

    it('updateProject materializes SessionStart hook when engine flips non-claude → claude with silentPrime=true (#140)', async () => {
      const projPath = path.join(primeDir, 'sp-engine-flip-onto-claude');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-engine-flip-onto-claude', path: projPath, engine: 'gemini' });

      // Pre-seed silentPrime=true directly in projConfig — gemini lacks the
      // capability so a PATCH would reject, but real projects can land in this
      // state via a prior claude → gemini flip that left silentPrime=true on
      // projConfig (the second half of the #140 repro).
      const seed = projectConfigModule.load(projPath);
      seed.engine = 'gemini';
      seed.silentPrime = true;
      store.projectConfig.save(projPath, seed);

      const settingsFile = path.join(projPath, '.claude', 'settings.local.json');
      assert.equal(fs.existsSync(settingsFile), false, 'baseline: no .claude/settings.local.json yet');

      // Flip onto claude. CHANGELOG claims the hook is materialized immediately
      // rather than waiting for the next launchSession.
      const result = await projects.updateProject('sp-engine-flip-onto-claude', { engine: 'claude' });
      assert.deepEqual(result.errors, []);

      assert.equal(fs.existsSync(settingsFile), true, '.claude/settings.local.json should be written by syncEngineHooks');
      const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.ok(after.hooks && after.hooks.SessionStart, 'SessionStart hook should be materialized on flip onto claude');
      assert.equal(after.hooks.SessionStart[0].matcher, 'startup|clear|compact');
    });

    it('updateProject silentPrime=false is a no-op for prime cleanup when file is absent (#137)', async () => {
      const projPath = path.join(primeDir, 'sp-prime-absent');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'sp-prime-absent', path: projPath, engine: 'claude' });

      const primeFile = path.join(projPath, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), false, 'baseline: no prime file');

      const result = await projects.updateProject('sp-prime-absent', { silentPrime: false });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.silentPrime, false);
      assert.equal(fs.existsSync(primeFile), false, 'still absent — _removePrimeFile is non-throwing on missing');
    });
  });


  describe('acceptFolderTrust (#2168, A85)', () => {
    let trustDir;

    before(() => {
      trustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-folder-trust-'));
    });

    after(() => {
      fs.rmSync(trustDir, { recursive: true, force: true });
    });

    it('enrichProject exposes acceptFolderTrust: false by default (A85 — opt-in, not a global default)', async () => {
      const projPath = path.join(trustDir, 'aft-default');
      fs.mkdirSync(projPath, { recursive: true });
      const registered = store.projects.create({ name: 'aft-default', path: projPath, engine: 'claude' });
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.acceptFolderTrust, false);
    });

    it('enrichProject reflects acceptFolderTrust: true once set in projectConfig', async () => {
      const projPath = path.join(trustDir, 'aft-on');
      fs.mkdirSync(projPath, { recursive: true });
      const registered = store.projects.create({ name: 'aft-on', path: projPath, engine: 'claude' });
      const projConfig = projectConfigModule.load(projPath);
      projConfig.acceptFolderTrust = true;
      store.projectConfig.save(projPath, projConfig);
      const enriched = await projects.enrichProject(registered);
      assert.equal(enriched.acceptFolderTrust, true);
    });

    it('updateProject persists acceptFolderTrust=true, engine-agnostic (no capability gate at this layer)', async () => {
      const projPath = path.join(trustDir, 'aft-update-on');
      fs.mkdirSync(projPath, { recursive: true });
      // An engine with no startup-dialog declaration at all — the point is
      // that THIS layer (persisting the opt-in) never refuses on engine, only
      // the launch path's own dialog/acceptKeys check does.
      store.projects.create({ name: 'aft-update-on', path: projPath, engine: 'no-such-engine' });
      const result = await projects.updateProject('aft-update-on', { acceptFolderTrust: true });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.acceptFolderTrust, true);
      assert.equal(projectConfigModule.load(projPath).acceptFolderTrust, true);
    });

    it('turning it on is refused for the projects folder; a value already on does not block another save (#4267)', async () => {
      const root = projects.resolveProjectsDir(store.config.load().projectsDir);
      store.projects.create({ name: 'aft-broad', path: root, engine: 'claude' });
      const before = projectConfigModule.load(root);
      const refused = await projects.updateProject('aft-broad', { acceptFolderTrust: true, medusaEnabled: true });
      assert.match(refused.errors[0], /Folder trust cannot be turned on: .*the projects folder/);
      assert.deepEqual(projectConfigModule.load(root), before, 'nothing of the request is applied');
      store.projectConfig.save(root, { ...before, acceptFolderTrust: true });
      const kept = await projects.updateProject('aft-broad', { acceptFolderTrust: true, medusaEnabled: true });
      assert.deepEqual(kept.errors, []);
      store.projects.delete(kept.project.id);
      fs.rmSync(path.join(root, '.tangleclaw'), { recursive: true, force: true });
    });

    it('updateProject persists acceptFolderTrust=false (clearing the opt-in)', async () => {
      const projPath = path.join(trustDir, 'aft-update-off');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'aft-update-off', path: projPath, engine: 'claude' });
      const seed = projectConfigModule.load(projPath);
      seed.acceptFolderTrust = true;
      store.projectConfig.save(projPath, seed);

      const result = await projects.updateProject('aft-update-off', { acceptFolderTrust: false });
      assert.deepEqual(result.errors, []);
      assert.equal(result.project.acceptFolderTrust, false);
      assert.equal(projectConfigModule.load(projPath).acceptFolderTrust, false);
    });

    it('updateProject refuses a non-boolean value, writing nothing', async () => {
      const projPath = path.join(trustDir, 'aft-refuse');
      fs.mkdirSync(projPath, { recursive: true });
      store.projects.create({ name: 'aft-refuse', path: projPath, engine: 'claude' });
      const result = await projects.updateProject('aft-refuse', { acceptFolderTrust: 'yes' });
      assert.equal(result.project, null);
      assert.match(result.errors[0], /acceptFolderTrust must be a boolean/);
      assert.equal(projectConfigModule.load(projPath).acceptFolderTrust, false, 'the default, untouched');
    });
  });


  describe('_acceptsFolderTrust — the launch-path gate (#2168, A85)', () => {
    const TRUST_REQUIRED = { code: 'trust_required', label: 'Trust folder', meaning: 'x', acceptKeys: ['Down', 'Enter'] };

    it('accepts only when every condition holds: the dialog, non-empty acceptKeys, and the opt-in', () => {
      assert.equal(sessions._acceptsFolderTrust(TRUST_REQUIRED, { acceptFolderTrust: true }), true);
    });

    it('refuses a dialog this project did not opt in to', () => {
      assert.equal(sessions._acceptsFolderTrust(TRUST_REQUIRED, { acceptFolderTrust: false }), false);
      assert.equal(sessions._acceptsFolderTrust(TRUST_REQUIRED, null), false);
      assert.equal(sessions._acceptsFolderTrust(TRUST_REQUIRED, {}), false);
    });

    it('refuses any dialog other than trust_required, even opted in — A85 authorizes exactly one dialog', () => {
      const other = { ...TRUST_REQUIRED, code: 'bypass_permissions_confirm' };
      assert.equal(sessions._acceptsFolderTrust(other, { acceptFolderTrust: true }), false);
    });

    it('refuses when the engine declares the dialog with no acceptKeys, or an empty list — opted in or not', () => {
      const noKeys = { code: 'trust_required', label: 'x', meaning: 'x' };
      assert.equal(sessions._acceptsFolderTrust(noKeys, { acceptFolderTrust: true }), false);
      const emptyKeys = { ...TRUST_REQUIRED, acceptKeys: [] };
      assert.equal(sessions._acceptsFolderTrust(emptyKeys, { acceptFolderTrust: true }), false);
    });

    it('refuses a null/undefined dialog rather than throwing', () => {
      assert.equal(sessions._acceptsFolderTrust(null, { acceptFolderTrust: true }), false);
      assert.equal(sessions._acceptsFolderTrust(undefined, { acceptFolderTrust: true }), false);
    });
  });
});
