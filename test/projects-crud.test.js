'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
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

describe('projects — create/read/update/delete', () => {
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


  describe('checkDeletePassword', () => {
    it('allows when no password configured', async () => {
      const config = store.config.load();
      config.deletePassword = null;
      store.config.save(config);

      const result = projects.checkDeletePassword(undefined);
      assert.ok(result.allowed);
    });

    it('requires password when configured', async () => {
      const config = store.config.load();
      config.deletePassword = projects.hashPassword('secret');
      store.config.save(config);

      const result = projects.checkDeletePassword(undefined);
      assert.equal(result.allowed, false);
      assert.ok(result.error.includes('required'));
    });

    it('allows correct password', async () => {
      const config = store.config.load();
      config.deletePassword = projects.hashPassword('correct');
      store.config.save(config);

      const result = projects.checkDeletePassword('correct');
      assert.ok(result.allowed);
    });

    it('rejects incorrect password', async () => {
      const config = store.config.load();
      config.deletePassword = projects.hashPassword('correct');
      store.config.save(config);

      const result = projects.checkDeletePassword('wrong');
      assert.equal(result.allowed, false);
      assert.ok(result.error.includes('Incorrect'));
    });

    it('upgrades plaintext password to hash', async () => {
      const config = store.config.load();
      config.deletePassword = 'plaintext';
      store.config.save(config);

      const result = projects.checkDeletePassword('plaintext');
      assert.ok(result.allowed);

      // Verify it was upgraded
      const updatedConfig = store.config.load();
      assert.ok(updatedConfig.deletePassword.includes(':'));
    });
  });


  describe('createProject', () => {
    it('creates a project with directory and config', async () => {
      const result = projects.createProject({
        name: 'new-project'
      });

      assert.ok(result.project);
      assert.equal(result.project.name, 'new-project');
      assert.ok(fs.existsSync(path.join(projectsDir, 'new-project')));
      assert.ok(fs.existsSync(path.join(projectsDir, 'new-project', '.tangleclaw', 'project.json')));
    });


    it('does not seed wrap overrides for a prawduct project', async () => {
      const result = projects.createProject({
        name: 'no-seed-prawduct'
      });
      assert.ok(result.project);
      const cfg = JSON.parse(fs.readFileSync(
        path.join(projectsDir, 'no-seed-prawduct', '.tangleclaw', 'project.json'), 'utf8'));
      assert.equal(cfg.wrapOverridesSeeded, undefined);
      assert.deepEqual(cfg.wrapStepOverrides, {});
    });

    it('creates session memory directory and seed file', async () => {
      const result = projects.createProject({
        name: 'memory-project'
      });
      assert.ok(result.project);
      const memoriesDir = path.join(projectsDir, 'memory-project', '.tangleclaw', 'memories');
      assert.ok(fs.existsSync(memoriesDir), 'memories directory should exist');
      const memoryFile = path.join(memoriesDir, 'MEMORY.md');
      assert.ok(fs.existsSync(memoryFile), 'MEMORY.md should exist');
      const content = fs.readFileSync(memoryFile, 'utf8');
      assert.ok(content.includes('Session Memory'));
    });

    it('rejects invalid names', async () => {
      const result = projects.createProject({ name: 'bad name!' });
      assert.equal(result.project, null);
      assert.ok(result.errors.length > 0);
    });

    it('rejects duplicate projects', async () => {
      projects.createProject({ name: 'dupe-proj' });
      const result = projects.createProject({ name: 'dupe-proj' });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].includes('already exists'));
    });

    it('rejects when directory exists', async () => {
      fs.mkdirSync(path.join(projectsDir, 'existing-dir'), { recursive: true });
      const result = projects.createProject({ name: 'existing-dir' });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].includes('already exists'));
    });

    it('rejects unknown engine', async () => {
      const result = projects.createProject({ name: 'bad-engine', engine: 'nonexistent' });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].includes('not found'));
    });


    it('applies methodology default rules', async () => {
      const result = projects.createProject({
        name: 'rules-project'
      });

      assert.ok(result.project);
      const projConfig = projectConfigModule.load(result.project.path);
      // Core rules should always be true
      assert.equal(projConfig.rules.core.changelogPerChange, true);
      assert.equal(projConfig.rules.core.jsdocAllFunctions, true);
    });

    it('passes tags to project', async () => {
      const result = projects.createProject({
        name: 'tagged-project',
        tags: ['node', 'active']
      });

      assert.ok(result.project);
      assert.deepEqual(result.project.tags, ['node', 'active']);
    });

    it('refuses a non-array tags on CREATE, the half #1287 left open (#1338)', async () => {
      // The defect is the ASYMMETRY, so the assertion is about both paths, not
      // one: the same value `updateProject` already refused was accepted here,
      // which left a project that no PATCH carrying the same shape could repair.
      const result = projects.createProject({
        name: 'invalid-create-tags',
        tags: 'not-an-array'
      });

      assert.equal(result.project, null);
      assert.deepEqual(result.errors, ['tags must be an array of strings']);
      assert.equal(
        store.projects.getByName('invalid-create-tags'), null,
        'the refused create never reached storage'
      );
      assert.equal(
        fs.existsSync(path.join(projectsDir, 'invalid-create-tags')), false,
        'the refusal runs before the first mkdir, so it leaves nothing on disk'
      );
    });

    it('refuses an array holding a non-string tag on CREATE', async () => {
      // `Array.isArray` alone passes `[1, 2]` — the same wrong type one level
      // down, and the mutation that catches a shape check stopping at the
      // container. Pinned on the create path as well as the update path,
      // because one predicate serving two callers is the fix's whole shape.
      const result = projects.createProject({
        name: 'invalid-create-tag-element',
        tags: ['ok', 42]
      });

      assert.equal(result.project, null);
      assert.deepEqual(result.errors, ['tags must be an array of strings']);
    });

    it('create and update refuse the SAME shapes (#1338)', async () => {
      // The regression this issue is really about is the two paths drifting.
      // Asserting them against a shared table fails if either side grows a rule
      // the other lacks — which a duplicated create-side check would allow and
      // is why there is one predicate rather than two.
      const refused = ['not-an-array', 42, ['ok', 42], null];
      for (const [i, tags] of refused.entries()) {
        const created = projects.createProject({ name: `sym-refuse-${i}`, tags });
        assert.equal(created.project, null, `create must refuse ${JSON.stringify(tags)}`);
        const updated = await projects.updateProject('new-project', { tags });
        assert.equal(updated.project, null, `update must refuse ${JSON.stringify(tags)}`);
        assert.deepEqual(created.errors, updated.errors, 'both paths give the same message');
      }
    });

    it('create and update ACCEPT the same shapes (#1338)', async () => {
      // The other half, and the one a refusal table cannot cover: a shared
      // predicate drifts just as badly by growing an over-refusal on one side.
      // Without this, a create path that started rejecting `[]` — the value the
      // settings field sends when cleared — would pass a suite whose symmetry
      // test only ever fed it bad input.
      const accepted = [[], ['one'], ['a', 'b']];
      for (const [i, tags] of accepted.entries()) {
        const created = projects.createProject({ name: `sym-accept-${i}`, tags });
        assert.ok(created.project, `create must accept ${JSON.stringify(tags)}`);
        assert.deepEqual(created.project.tags, tags);

        const updated = await projects.updateProject('new-project', { tags });
        assert.ok(updated.project, `update must accept ${JSON.stringify(tags)}`);
        assert.deepEqual(updated.project.tags, tags);
      }
    });

    it('omitting tags entirely still creates, and lands as an array', async () => {
      // The guard keys on `!== undefined`, matching the update table's
      // key-presence rule. A guard that fired on absence would refuse every
      // ordinary create, and the default has to survive the round trip that
      // #1287 showed is where a bad type actually shows up.
      const result = projects.createProject({ name: 'no-tags-at-all' });

      assert.ok(result.project);
      assert.deepEqual(result.project.tags, []);
      assert.ok(Array.isArray(store.projects.getByName('no-tags-at-all').tags));
    });

    it('skips git init when gitInit is false', async () => {
      const result = projects.createProject({
        name: 'no-git',
        gitInit: false
      });

      assert.ok(result.project);
      assert.ok(!fs.existsSync(path.join(projectsDir, 'no-git', '.git')));
    });

    // #2232 — a directory that lands between the up-front `fs.existsSync`
    // check and the actual `mkdirSync` (another process, or a second
    // concurrent create for the same name) used to be invisible: `mkdirSync`
    // with `recursive: true` succeeds silently on an existing directory, so
    // `createProject` would carry on and overwrite whatever `project.json`
    // was already there with fresh defaults.
    it('refuses rather than silently succeeding when the directory is created in the check-to-mkdir race', async () => {
      const name = 'create-race-dir';
      const racePath = path.join(projectsDir, name);
      fs.mkdirSync(path.join(racePath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(racePath, '.tangleclaw', 'project.json'),
        JSON.stringify({ engine: 'claude', tags: ['keep-me'] }));

      // Lie exactly once, to the up-front check only — standing in for a
      // directory that lands in the window between that check and the write.
      const realExistsSync = fs.existsSync;
      let lied = false;
      fs.existsSync = (p) => {
        if (p === racePath && !lied) { lied = true; return false; }
        return realExistsSync(p);
      };
      let result;
      try {
        result = projects.createProject({ name });
      } finally {
        fs.existsSync = realExistsSync;
      }

      assert.equal(result.project, null, 'a raced create must refuse rather than silently succeed');
      assert.ok(result.errors[0].includes('Failed to create directory'));
      assert.equal(store.projects.getByName(name), null, 'the refused create never reached storage');
      const onDisk = JSON.parse(fs.readFileSync(path.join(racePath, '.tangleclaw', 'project.json'), 'utf8'));
      assert.deepEqual(onDisk.tags, ['keep-me'], 'the pre-existing project.json must survive untouched');
    });

    describe('case-insensitive duplicate rejection (#221, sibling to #188)', () => {
      it('rejects creating "Foo-Case" when "foo-case" already exists (lowercase first)', async () => {
        const first = projects.createProject({ name: 'foo-case' });
        assert.ok(first.project, 'lowercase precondition project created');

        const dup = projects.createProject({ name: 'Foo-Case' });
        assert.equal(dup.project, null, 'mixed-case dup must be rejected');
        assert.equal(dup.errors.length, 1);
        // Error message reflects the existing project's actual casing so
        // the operator can find it in the projects list.
        assert.match(dup.errors[0], /foo-case/);
        assert.match(dup.errors[0], /case-insensitive/i,
          'error must call out the case-collision so the operator understands the rejection reason');
      });

      it('rejects creating "case-second" when "Case-Second" already exists (mixed-case first)', async () => {
        const first = projects.createProject({ name: 'Case-Second' });
        assert.ok(first.project);

        const dup = projects.createProject({ name: 'case-second' });
        assert.equal(dup.project, null);
        assert.match(dup.errors[0], /Case-Second/, 'error names the existing project');
      });

      it('preserves the original-casing error format when names match exactly (back-compat)', async () => {
        const first = projects.createProject({ name: 'exact-match' });
        assert.ok(first.project);

        const dup = projects.createProject({ name: 'exact-match' });
        assert.equal(dup.project, null);
        // When the case matches exactly, the legacy error format is preserved
        // — no spurious "case-insensitive match" suffix that would suggest
        // a casing difference where none exists.
        assert.equal(dup.errors[0], 'Project "exact-match" already exists');
      });

      it('attachProject also rejects case-collision (#221 symmetric gate audit)', async () => {
        // Create a project, then create a sibling directory with case-only
        // difference, then try to attach that directory. The attach path
        // must reject for the same reason createProject does — otherwise
        // attach is the case-collision back door.
        projects.createProject({ name: 'attach-case' });
        const otherDir = path.join(projectsDir, 'Attach-Case');
        // Skip the test if the OS already collapsed the directory name
        // (case-insensitive filesystem) — the attach path would hit the
        // generic "already exists" fs error before reaching the case-collision
        // guard. The guard still gets exercised on case-sensitive filesystems
        // and via the store-level test below.
        try { fs.mkdirSync(otherDir); } catch { return; }
        try {
          const result = await projects.attachProject('Attach-Case');
          assert.equal(result.project, null, 'attach must reject case-collision');
          assert.match(result.errors[0], /already registered/);
          assert.match(result.errors[0], /case-insensitive|attach-case/i,
            'error must cite the existing project or call out the case-collision');
        } finally {
          fs.rmSync(otherDir, { recursive: true, force: true });
        }
      });
    });

    describe('evalAuditMode default derivation (#3516)', () => {
      // The default (and every engine `store.engines.get` can resolve, which
      // is every engine createProject/attachProject can ever be given — an
      // `openclaw:<connId>` id is validated through a DIFFERENT resolver and
      // is refused here as "not found") cannot feed Eval Audit, so an
      // unspecified `enabled` must now default to `false` rather than the
      // old, always-`true` default that left such a project "stranded".
      it('an unspecified evalAuditMode.enabled defaults to false for the (default) engine', async () => {
        const result = projects.createProject({ name: 'eval-audit-default-create' });
        assert.ok(result.project);
        const cfg = projectConfigModule.load(result.project.path);
        assert.equal(cfg.evalAuditMode.enabled, false);
      });

      it('an explicit evalAuditMode.enabled: false is still honored (unchanged from before)', async () => {
        const result = projects.createProject({
          name: 'eval-audit-explicit-false-create', evalAuditMode: { enabled: false }
        });
        assert.ok(result.project);
        const cfg = projectConfigModule.load(result.project.path);
        assert.equal(cfg.evalAuditMode.enabled, false);
      });

      it('an explicit evalAuditMode.enabled: true is still refused for an engine that cannot feed it (unchanged from before)', async () => {
        const result = projects.createProject({
          name: 'eval-audit-explicit-true-create', evalAuditMode: { enabled: true }
        });
        assert.equal(result.project, null);
        assert.match(result.errors[0], /Cannot enable Eval Audit/);
        assert.equal(store.projects.getByName('eval-audit-explicit-true-create'), null,
          'the refused create never reached storage');
      });

      it('attachProject writing a brand-new project.json also defaults enabled to false', async () => {
        const dirName = 'eval-audit-default-attach';
        fs.mkdirSync(path.join(projectsDir, dirName));
        const result = await projects.attachProject(dirName);
        assert.ok(result.project);
        const cfg = projectConfigModule.load(result.project.path);
        assert.equal(cfg.evalAuditMode.enabled, false);
      });

      it('attachProject never touches an existing project.json\'s evalAuditMode, however it reads', async () => {
        const dirName = 'eval-audit-preexisting-attach';
        const dir = path.join(projectsDir, dirName);
        fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
        // A hand-edited file that already names `enabled: true` — attach must
        // leave it exactly as it was, whatever this chunk's new default is.
        fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'),
          JSON.stringify({ engine: 'claude', evalAuditMode: { enabled: true, judgeModel: 'kept' } }));
        const result = await projects.attachProject(dirName);
        assert.ok(result.project);
        const cfg = projectConfigModule.load(result.project.path);
        assert.equal(cfg.evalAuditMode.enabled, true, 'the pre-existing value survives attach untouched');
        assert.equal(cfg.evalAuditMode.judgeModel, 'kept');
      });
    });
  });


  describe('getProject / listProjects', () => {
    it('getProject returns enriched project', async () => {
      const project = await projects.getProject('new-project');
      assert.ok(project);
      assert.equal(project.name, 'new-project');
      assert.ok(project.hasOwnProperty('engine'));
      assert.ok(project.hasOwnProperty('actions'));
      assert.ok(project.hasOwnProperty('session'));
      assert.ok(project.hasOwnProperty('git'));
      assert.ok(project.hasOwnProperty('governanceState'));
    });

    it('getProject returns null for unknown', async () => {
      assert.equal(await projects.getProject('nonexistent'), null);
    });

    it('listProjects returns array of enriched projects', async () => {
      const list = await projects.listProjects();
      assert.ok(Array.isArray(list));
      assert.ok(list.length > 0);
      assert.ok(list[0].hasOwnProperty('engine'));
    });

    it('listProjects filters by tag', async () => {
      const list = await projects.listProjects({ tag: 'node' });
      for (const p of list) {
        assert.ok(p.tags.includes('node'));
      }
    });
  });

  describe('syncAllProjects', () => {
    it('retires a legacy hook from the tracked settings of an ARCHIVED project (#1022)', () => {
      // The relocation retires from the old file on each sync — but a sync only
      // happens on launch, create, attach, PATCH, or a governed project's boot.
      // A project that is archived, or simply never opened again, would otherwise
      // keep an entry naming an absolute path to one install in a file its clones
      // are meant to commit, forever. `scanForOrphanHooks` cannot backstop it:
      // on this machine the path still resolves, so it is not an orphan by that
      // predicate, and that scan filters archived projects out anyway.
      //
      // This repo already ruled the same way once, under #247 — filtering on
      // `{archived: false}` would leave orphan hooks on archived projects.
      const projPath = path.join(projectsDir, 'archived-legacy-hook');
      fs.mkdirSync(path.join(projPath, '.claude'), { recursive: true });
      const settingsFile = path.join(projPath, '.claude', 'settings.json');
      const operatorHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'npm run lint' }] };
      fs.writeFileSync(settingsFile, JSON.stringify({
        enabledPlugins: { 'prawduct@prawduct': true },
        hooks: {
          SessionStart: [{
            matcher: 'startup',
            hooks: [{ type: 'command', command: '"/Users/someone/TangleClaw/data/hooks/sessionstart-prime-claude.sh"' }]
          }],
          PreToolUse: [operatorHook]
        }
      }, null, 2) + '\n');

      const created = store.projects.create({
        name: 'archived-legacy-hook', path: projPath, engine: 'claude'
      });
      store.projects.archive(created.id);

      projects.syncAllProjects();

      const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.equal(after.hooks.SessionStart, undefined,
        'the absolute-path entry must be retired even though the project is archived');
      assert.deepEqual(after.hooks.PreToolUse, [operatorHook],
        'and the operator\'s own hook must survive it');
      assert.deepEqual(after.enabledPlugins, { 'prawduct@prawduct': true },
        'as must the plugin install reference');
    });

    it('regenerates engine config for registered project', async () => {
      // new-project was created earlier in the test suite
      const projPath = path.join(projectsDir, 'new-project');
      const claudeMd = path.join(projPath, 'CLAUDE.md');

      // Delete existing config to confirm it gets regenerated
      if (fs.existsSync(claudeMd)) fs.unlinkSync(claudeMd);
      assert.ok(!fs.existsSync(claudeMd));

      const result = projects.syncAllProjects();
      assert.ok(result.synced > 0);
      assert.ok(fs.existsSync(claudeMd), 'CLAUDE.md should be regenerated');
      const content = fs.readFileSync(claudeMd, 'utf8');
      assert.ok(content.includes('Session Memory'), 'Should include session memory guide');
    });

    it('creates memories directory for project missing it', async () => {
      const projPath = path.join(projectsDir, 'new-project');
      const memoriesDir = path.join(projPath, '.tangleclaw', 'memories');
      const memoryFile = path.join(memoriesDir, 'MEMORY.md');

      // Remove memories dir if it exists
      if (fs.existsSync(memoriesDir)) fs.rmSync(memoriesDir, { recursive: true, force: true });
      assert.ok(!fs.existsSync(memoriesDir));

      const result = projects.syncAllProjects();
      assert.ok(result.synced > 0);
      assert.ok(fs.existsSync(memoriesDir), 'memories directory should be created');
      assert.ok(fs.existsSync(memoryFile), 'MEMORY.md should be seeded');
    });

    it('skips projects with missing paths without crashing', async () => {
      // Create a project pointing to a non-existent path
      store.projects.create({ name: 'ghost-project', path: '/tmp/nonexistent-tc-path-12345', engine: 'claude' });
      const result = projects.syncAllProjects();
      assert.ok(Array.isArray(result.errors));
      // Should not throw, ghost project is silently skipped
      assert.ok(result.synced >= 0);
    });

    it('regenerates from the DB engine, not projConfig, when project.json lacks an engine key', async () => {
      // Live-fleet bug found during the tilt retirement: codextest's DB said
      // `codex`, but its project.json had no `engine` key — boot-sync fell
      // back to claude (`project.engine` was also a dead field; store rows
      // expose `engineId`), regenerated a CLAUDE.md, and left the operative
      // .codex.yaml stale for weeks. DB is the single source of truth for the
      // engine, matching the methodology rule (#320) and the session-launch
      // path.
      const { project: proj } = projects.createProject({ name: 'db-engine-wins', engine: 'codex' });
      assert.equal(proj.engineId, 'codex');

      const projPath = path.join(projectsDir, 'db-engine-wins');
      const projConfig = projectConfigModule.load(projPath);
      delete projConfig.engine; // legacy project.json with no engine key
      store.projectConfig.save(projPath, projConfig);

      const codexYaml = path.join(projPath, '.codex.yaml');
      const claudeMd = path.join(projPath, 'CLAUDE.md');
      if (fs.existsSync(codexYaml)) fs.unlinkSync(codexYaml);
      if (fs.existsSync(claudeMd)) fs.unlinkSync(claudeMd);

      const result = projects.syncAllProjects();
      assert.ok(result.synced > 0);

      assert.ok(fs.existsSync(codexYaml),
        '.codex.yaml must be regenerated from the DB engine (codex)');
      assert.ok(!fs.existsSync(claudeMd),
        'no CLAUDE.md may be written for a codex project missing projConfig.engine');
    });

    it('defers governance to the Prawduct V2 plugin at boot: anchor byte-identical outside the operational block, governance hook stripped (#330, #1021)', async () => {
      // A project later onboarded to the V2 plugin: it carries the install
      // reference plus a leftover TC governance `.hooks` block and a plugin-owned
      // thin CLAUDE.md anchor. Boot-sync must not touch the plugin's governance
      // content — since #1021 it splices TC's OPERATIONAL managed block below
      // the anchor instead of skipping the file — and MUST strip the stale
      // governance hooks (the gap the Critic flagged — boot-sync previously
      // called writeEngineConfig but not syncEngineHooks). silentPrime is
      // pinned off so this stays focused on governance-hook removal; the
      // L1-prime-preserved-on-a-governed-project case is covered in engines.test.js.
      projects.createProject({ name: 'plugin-governed-boot' });
      const projPath = path.join(projectsDir, 'plugin-governed-boot');
      fs.writeFileSync(path.join(projPath, '.tangleclaw', 'project.json'), JSON.stringify({
        engine: 'claude', methodology: 'prawduct', silentPrime: false
      }, null, 2) + '\n');
      const claudeDir = path.join(projPath, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({
        enabledPlugins: { 'prawduct@prawduct': true },
        hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'python3 "$CLAUDE_PROJECT_DIR/tools/product-hook" stop' }] }] }
      }, null, 2) + '\n');
      const claudeMd = path.join(projPath, 'CLAUDE.md');
      const anchor = '# CLAUDE.md\n\n<!-- PRAWDUCT:ANCHOR -->\nGoverned by the Prawduct V2 plugin.\n';
      fs.writeFileSync(claudeMd, anchor);

      const result = projects.syncAllProjects();
      assert.ok(result.synced > 0);

      const after = fs.readFileSync(claudeMd, 'utf8');
      assert.equal(after.split('<!-- BEGIN:tangleclaw -->')[0], anchor.replace(/\s+$/, '') + '\n\n',
        'plugin-owned governance content stays byte-identical outside the markers');
      assert.match(after, /TangleClaw API base URL/,
        'boot-sync delivers the operational block to a governed project (#1021)');
      assert.doesNotMatch(after, /## Core Rules/, 'governance content is not regenerated at boot');
      const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
      assert.equal(settings.hooks, undefined, 'stale governance hooks block must be stripped at boot (silentPrime off → no L1 to keep)');
      assert.equal(settings.enabledPlugins['prawduct@prawduct'], true, 'plugin install reference must be preserved');
    });
  });

  describe('updateProject', () => {
    it('updates tags', async () => {
      const result = await projects.updateProject('new-project', { tags: ['updated'] });
      assert.ok(result.project);
      assert.deepEqual(result.project.tags, ['updated']);
    });

    it('refuses a non-array tags, which used to round-trip as a string (#1287)', async () => {
      // The defect, not a paraphrase of it: `tags` is stored with
      // `JSON.stringify` and read back with `_jsonParse(row.tags, [])`, so a
      // string persisted cleanly and came back a string where every reader
      // expects `string[]`. Asserting the STORED value is what distinguishes a
      // fix from a rejection that still writes.
      const result = await projects.updateProject('new-project', { tags: 'not-an-array' });
      assert.equal(result.project, null);
      assert.deepEqual(result.errors, ['tags must be an array of strings']);

      const stored = store.projects.getByName('new-project');
      assert.ok(Array.isArray(stored.tags), 'the refused write never reached storage');
    });

    it('refuses an array holding a non-string tag', async () => {
      // `Array.isArray` alone passes `[1, 2]`, which is the same wrong type one
      // level down — the mutation that catches a shape check stopping at the
      // container.
      const result = await projects.updateProject('new-project', { tags: ['ok', 42] });
      assert.equal(result.project, null);
      assert.deepEqual(result.errors, ['tags must be an array of strings']);
    });

    it('still accepts the shapes the settings modal actually sends', async () => {
      // `public/ui.js` builds tags as `.split(',').map(trim).filter(Boolean)`, so
      // clearing the field sends `[]`. A validator that refused the empty array
      // would break clearing tags — passing this is what makes the fix safe to
      // ship rather than merely strict.
      const cleared = await projects.updateProject('new-project', { tags: [] });
      assert.ok(cleared.project, 'clearing tags is not a validation failure');
      assert.deepEqual(cleared.project.tags, []);

      const set = await projects.updateProject('new-project', { tags: ['alpha', 'beta'] });
      assert.deepEqual(set.project.tags, ['alpha', 'beta']);
    });

    it('refuses quickCommands that are not command objects (#1287)', async () => {
      const result = await projects.updateProject('new-project', { quickCommands: 'nope' });
      assert.equal(result.project, null);
      assert.deepEqual(result.errors,
        ['quickCommands must be an array of objects with string label and command']);
    });

    it('refuses a quick command missing label or command', async () => {
      for (const bad of [[{ label: 'x' }], [{ command: 'ls' }], [null], [['label', 'cmd']]]) {
        const result = await projects.updateProject('new-project', { quickCommands: bad });
        assert.equal(result.project, null, `${JSON.stringify(bad)} must be refused`);
        assert.deepEqual(result.errors,
          ['quickCommands must be an array of objects with string label and command']);
      }
    });

    it('accepts the quickCommands shape the product ships as its default', async () => {
      // READ from `store.DEFAULT_CONFIG` rather than retyped, so this is measured
      // against what the product actually ships: a retyped literal agrees with
      // the default until someone changes the default, which is exactly when a
      // shape guard should have spoken up.
      //
      // That default is the GLOBAL config's — the per-project field's own default
      // is `[]` (`lib/project-config.js`), which pins no shape. Naming which one
      // this comes from matters here, because the two `quickCommands` being
      // different fields is what #1287 got wrong.
      const shipped = store.DEFAULT_CONFIG.quickCommands;
      assert.ok(Array.isArray(shipped) && shipped.length > 0,
        'the fixture is only meaningful if the shipped default has entries');

      const result = await projects.updateProject('new-project', {
        // Copied per element, not spread by reference: `_applyProjectUpdates`
        // assigns this array into the project's config, so sharing the objects
        // would put the process-global default's elements inside a project.
        // Nothing mutates them today, which is what makes it worth closing now.
        //
        // Plus one carrying an extra key: #1287 leaves per-element rules open, so
        // unknown keys are permitted deliberately — refusing them would decide
        // that question by omission.
        quickCommands: [
          ...shipped.map((cmd) => ({ ...cmd })),
          { label: 'ls', command: 'ls -la', icon: 'folder' }
        ]
      });
      // `errors` first: `ok(result.project)` would throw before anything could
      // report WHY, so a failure here would name the shape without the reason.
      assert.deepEqual(result.errors, [], 'a real quickCommands array raises no error');
      assert.ok(result.project, 'and the update is applied');
    });

    it('rejects core rule disabling', async () => {
      const result = await projects.updateProject('new-project', {
        rules: { core: { changelogPerChange: false } }
      });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].includes('Core rules'));
    });

    it('updates extension rules', async () => {
      const result = await projects.updateProject('new-project', {
        rules: { extensions: { identitySentry: true } }
      });
      assert.ok(result.project);
      const projConfig = projectConfigModule.load(result.project.path);
      assert.equal(projConfig.rules.extensions.identitySentry, true);
    });

    it('returns error for unknown project', async () => {
      const result = await projects.updateProject('nonexistent', { tags: [] });
      assert.equal(result.project, null);
      assert.ok(result.errors[0].includes('not found'));
    });

    it('updates quick commands', async () => {
      const cmds = [{ label: 'test', command: 'echo test' }];
      const result = await projects.updateProject('new-project', { quickCommands: cmds });
      assert.ok(result.project);
      const projConfig = projectConfigModule.load(result.project.path);
      assert.deepEqual(projConfig.quickCommands, cmds);
    });

    // CC-6 (#381): per-project wrap-section selection.
    it('persists a valid wrapSections selection + enriches it', async () => {
      const result = await projects.updateProject('new-project', { wrapSections: ['Where we are', 'Next action', 'Freshness'] });
      assert.ok(result.project);
      assert.deepEqual(result.project.wrapSections, ['Where we are', 'Next action', 'Freshness']);
      const projConfig = projectConfigModule.load(result.project.path);
      assert.deepEqual(projConfig.wrapSections, ['Where we are', 'Next action', 'Freshness']);
    });

    it('clears the wrapSections override when set to null (deep default)', async () => {
      await projects.updateProject('new-project', { wrapSections: ['Freshness'] });
      const result = await projects.updateProject('new-project', { wrapSections: null });
      assert.ok(result.project);
      assert.equal(result.project.wrapSections, null);
      const projConfig = projectConfigModule.load(result.project.path);
      assert.equal(projConfig.wrapSections, null);
    });

    it('rejects wrapSections that is not an array or contains unknown names', async () => {
      const notArray = await projects.updateProject('new-project', { wrapSections: 'Freshness' });
      assert.equal(notArray.project, null);
      assert.ok(notArray.errors[0].includes('wrapSections'));

      const bogus = await projects.updateProject('new-project', { wrapSections: ['Where we are', 'Bogus'] });
      assert.equal(bogus.project, null);
      assert.ok(bogus.errors[0].includes('wrapSections'));
    });

    // MED-2K9P Chunk 02: per-project Medusa session-comms auto-enable.
    // #3342 flipped createProject's own default to true; 'new-project' (this
    // describe block's shared fixture, created with no explicit medusaEnabled)
    // picks that up.
    it('defaults medusaEnabled to true on enrich (#3342)', async () => {
      const result = await projects.updateProject('new-project', { tags: ['x'] });
      assert.ok(result.project);
      assert.equal(result.project.medusaEnabled, true);
    });

    it('persists medusaEnabled and round-trips it through enrich', async () => {
      const on = await projects.updateProject('new-project', { medusaEnabled: true });
      assert.ok(on.project);
      assert.equal(on.project.medusaEnabled, true);
      assert.equal(projectConfigModule.load(on.project.path).medusaEnabled, true);

      const off = await projects.updateProject('new-project', { medusaEnabled: false });
      assert.equal(off.project.medusaEnabled, false);
      assert.equal(projectConfigModule.load(off.project.path).medusaEnabled, false);
    });

    it('rejects a non-boolean medusaEnabled without mutating state', async () => {
      await projects.updateProject('new-project', { medusaEnabled: true });
      const bad = await projects.updateProject('new-project', { medusaEnabled: 'yes' });
      assert.equal(bad.project, null);
      assert.ok(bad.errors[0].includes('medusaEnabled'));
      // Prior true value is untouched by the rejected update.
      assert.equal(projectConfigModule.load(store.projects.getByName('new-project').path).medusaEnabled, true);
    });

    // MED-2K9P v2 T2: per-project idle-gated wake opt-in (same shape as medusaEnabled).
    // #3342 flipped createProject's own default to true (see the note above
    // medusaEnabled's own default test).
    it('defaults medusaWake to true on enrich (#3342)', async () => {
      const result = await projects.updateProject('new-project', { tags: ['x'] });
      assert.ok(result.project);
      assert.equal(result.project.medusaWake, true);
    });

    it('persists medusaWake and round-trips it through enrich', async () => {
      const on = await projects.updateProject('new-project', { medusaWake: true });
      assert.ok(on.project);
      assert.equal(on.project.medusaWake, true);
      assert.equal(projectConfigModule.load(on.project.path).medusaWake, true);

      const off = await projects.updateProject('new-project', { medusaWake: false });
      assert.equal(off.project.medusaWake, false);
      assert.equal(projectConfigModule.load(off.project.path).medusaWake, false);
    });

    it('persists medusaCodecs, off until set, and refuses anything but a boolean', async () => {
      assert.equal((await projects.getProject('new-project')).medusaCodecs, false);
      const on = await projects.updateProject('new-project', { medusaCodecs: true });
      assert.equal(on.project.medusaCodecs, true);
      assert.equal(projectConfigModule.load(on.project.path).medusaCodecs, true);

      const bad = await projects.updateProject('new-project', { medusaCodecs: 'yes' });
      assert.deepEqual(bad.errors, ['medusaCodecs must be a boolean']);
      assert.equal(projectConfigModule.load(on.project.path).medusaCodecs, true);

      const off = await projects.updateProject('new-project', { medusaCodecs: false });
      assert.equal(off.project.medusaCodecs, false);
    });

    it('rejects a non-boolean medusaWake without mutating state', async () => {
      await projects.updateProject('new-project', { medusaWake: true });
      const bad = await projects.updateProject('new-project', { medusaWake: 'yes' });
      assert.equal(bad.project, null);
      assert.ok(bad.errors[0].includes('medusaWake'));
      // Prior true value is untouched by the rejected update.
      assert.equal(projectConfigModule.load(store.projects.getByName('new-project').path).medusaWake, true);
    });

    // #1708: the keep-running default a wrap inherits when its request says nothing.
    // #3342 flipped createProject's own default to true (see the note above
    // medusaEnabled's own default test).
    it('defaults wrapKeepSessionRunning to true on enrich (#3342)', async () => {
      const result = await projects.updateProject('new-project', { tags: ['x'] });
      assert.equal(result.project.wrapKeepSessionRunning, true);
    });

    it('persists wrapKeepSessionRunning and round-trips it through enrich', async () => {
      const on = await projects.updateProject('new-project', { wrapKeepSessionRunning: true });
      assert.equal(on.project.wrapKeepSessionRunning, true);
      assert.equal(projectConfigModule.load(on.project.path).wrapKeepSessionRunning, true);
      const off = await projects.updateProject('new-project', { wrapKeepSessionRunning: false });
      assert.equal(off.project.wrapKeepSessionRunning, false);
      assert.equal(projectConfigModule.load(off.project.path).wrapKeepSessionRunning, false);
    });

    it('rejects a non-boolean wrapKeepSessionRunning without mutating state', async () => {
      await projects.updateProject('new-project', { wrapKeepSessionRunning: true });
      const bad = await projects.updateProject('new-project', { wrapKeepSessionRunning: 'yes' });
      assert.equal(bad.project, null);
      assert.ok(bad.errors[0].includes('wrapKeepSessionRunning'));
      assert.equal(projectConfigModule.load(store.projects.getByName('new-project').path).wrapKeepSessionRunning, true);
    });

    // #428: per-project active-plan pick (the drawer plan-picker → activePlan).
    // Fixture lives under `.tangleclaw/plans` (#1050): the validator resolves
    // the same directory `_resolvePlansDir` does, which no longer falls back
    // to the legacy `.claude/plans` location now that it has been retired.
    describe('activePlan (#428)', () => {
      let planDir;
      before(() => {
        planDir = path.join(projectsDir, 'new-project', '.tangleclaw', 'plans');
        fs.mkdirSync(planDir, { recursive: true });
        fs.writeFileSync(path.join(planDir, 'chosen.md'), '### Chunk 1: A\n');
      });

      it('persists a valid activePlan filename to project.json', async () => {
        const result = await projects.updateProject('new-project', { activePlan: 'chosen.md' });
        assert.ok(result.project);
        const cfg = projectConfigModule.load(result.project.path);
        assert.equal(cfg.activePlan, 'chosen.md');
      });

      it('round-trips: priming-roll._readActivePlan reads back the persisted pick', async () => {
        const primingRoll = require('../lib/wrap-steps/priming-roll');
        await projects.updateProject('new-project', { activePlan: 'chosen.md' });
        const projPath = path.join(projectsDir, 'new-project');
        assert.equal(primingRoll._readActivePlan(projPath), 'chosen.md');
      });

      it('clears activePlan when set to null', async () => {
        await projects.updateProject('new-project', { activePlan: 'chosen.md' });
        const result = await projects.updateProject('new-project', { activePlan: null });
        assert.ok(result.project);
        const cfg = projectConfigModule.load(result.project.path);
        assert.equal(cfg.activePlan, undefined, 'null must delete the key, not store null');
      });

      // #612's own test (originally: "accepts a plan in the TangleClaw-owned
      // plans directory") is RETIRED (#1050): it existed to prove the
      // validator accepts `.tangleclaw/plans` as well as the then-also-valid
      // legacy `.claude/plans` — two distinct directories. Now that legacy
      // resolution is retired, `.tangleclaw/plans` IS the shared `planDir`
      // fixture above, so every other test in this block already covers it;
      // a dedicated test here would `rmSync` the shared fixture directory
      // out from under the tests that run after it.

      it('rejects a filename that does not exist under the resolved plans directory', async () => {
        const result = await projects.updateProject('new-project', { activePlan: 'ghost.md' });
        assert.equal(result.project, null);
        assert.match(result.errors[0], /activePlan .* not found/);
      });

      it('rejects a non-.md filename even if the file exists', async () => {
        fs.writeFileSync(path.join(planDir, 'notes.txt'), 'x');
        const result = await projects.updateProject('new-project', { activePlan: 'notes.txt' });
        assert.equal(result.project, null);
        assert.match(result.errors[0], /not found/);
      });

      it('rejects a path-bearing activePlan (traversal-safe)', async () => {
        const result = await projects.updateProject('new-project', { activePlan: '../../etc/passwd' });
        assert.equal(result.project, null);
        assert.match(result.errors[0], /bare plan filename/);
      });

      it('rejects a non-string activePlan', async () => {
        const result = await projects.updateProject('new-project', { activePlan: 42 });
        assert.equal(result.project, null);
        assert.match(result.errors[0], /activePlan must be a string/);
      });
    });

    describe('rename — case-insensitive collision handling (#221, sibling to #188)', async () => {
      it('allows a case-only self-rename at the DB-validator level (foo-1 → Foo-1)', async (t) => {
        // Set up a discrete project so other tests' state doesn't interfere.
        projects.createProject({ name: 'self-rename-src' });

        // Case-only directory rename only works on case-sensitive filesystems.
        // On macOS APFS-CI (the common dev environment) `fs.existsSync` collapses
        // case, so the rename block's "directory already exists" guard at
        // `lib/projects.js:1294` blocks the rename. This is a separate FS-layer
        // concern from the DB-level validator gate we're testing here. Probe
        // case-sensitivity by checking whether the project's own directory
        // can be observed under its uppercased name.
        const srcProject = store.projects.getByName('self-rename-src');
        const upperPath = srcProject.path.replace(/self-rename-src$/, 'Self-Rename-Src');
        if (fs.existsSync(upperPath)) {
          t.skip('case-insensitive filesystem — DB-level self-rename gate is exercised in the cross-rename tests below');
          return;
        }

        const result = await projects.updateProject('self-rename-src', { name: 'Self-Rename-Src' });
        assert.ok(result.project, 'case-only self-rename must be allowed by the validator');
        assert.equal(result.errors.length, 0);
        assert.equal(result.project.name, 'Self-Rename-Src',
          'the new name takes effect; existing project keeps its id (same row, new casing)');
      });

      it('rejects renaming to a name that case-collides with a DIFFERENT existing project', async () => {
        projects.createProject({ name: 'collision-dest' });
        projects.createProject({ name: 'rename-src' });

        const result = await projects.updateProject('rename-src', { name: 'Collision-Dest' });
        assert.equal(result.project, null, 'cross-rename to a case-collision must be rejected');
        assert.ok(result.errors.length > 0);
        assert.match(result.errors[0], /collision-dest/, 'error cites the OTHER project');
        assert.match(result.errors[0], /case-insensitive/i,
          'error message calls out the case-collision so the operator understands the rejection');
      });

      it('preserves exact-case error format when rename target matches an existing name exactly', async () => {
        projects.createProject({ name: 'exact-rename-target' });
        projects.createProject({ name: 'rename-source-2' });

        const result = await projects.updateProject('rename-source-2', { name: 'exact-rename-target' });
        assert.equal(result.project, null);
        assert.equal(result.errors[0], 'Project "exact-rename-target" already exists',
          'exact-case collision keeps the legacy error format — no spurious case-insensitive suffix');
      });
    });

    // A user LaunchAgent is the supported way to run a macOS automation that
    // needs a TCC grant, and its plist freezes the project's absolute path.
    // launchd does not follow a rename, so the job fails on its next run
    // with nothing pointing back at the rename. The rename result has to say
    // which plists still name the old path — and only those.
    describe('rename — LaunchAgents still naming the old path (#1148)', () => {
      const launchAgentScan = require('../lib/launchagent-scan');
      let laDir;
      let realDir;

      beforeEach(() => {
        laDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-la-rename-'));
        realDir = launchAgentScan.defaultLaunchAgentsDir;
        // projects.js resolves the directory through the module object at
        // call time, so this stub is what the rename branch reads.
        launchAgentScan.defaultLaunchAgentsDir = () => laDir;
      });
      afterEach(() => {
        launchAgentScan.defaultLaunchAgentsDir = realDir;
        fs.rmSync(laDir, { recursive: true, force: true });
      });

      /**
       * Write a minimal plist whose ProgramArguments name `target`.
       * @param {string} label
       * @param {string} target
       */
      function writeAgent(label, target) {
        fs.writeFileSync(path.join(laDir, `${label}.plist`),
          `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n<key>Label</key><string>${label}</string>\n`
          + `<key>ProgramArguments</key><array><string>/bin/sh</string><string>${target}/run.sh</string></array>\n</dict></plist>\n`);
      }

      it('carries one warning naming every plist that references the OLD path, and not the others', async () => {
        projects.createProject({ name: 'la-rename-src', gitInit: false });
        const oldPath = store.projects.getByName('la-rename-src').path;
        writeAgent('com.example.calendar-sync', oldPath);
        writeAgent('com.example.unrelated', path.join(path.dirname(oldPath), 'some-other-project'));

        const result = await projects.updateProject('la-rename-src', { name: 'la-rename-dst' });
        assert.ok(result.project, 'the rename itself succeeds — a stale LaunchAgent is a warning, not a failure');
        assert.equal(result.project.name, 'la-rename-dst');
        assert.deepEqual(result.errors, [], 'the warning is not an error: nothing about the update failed');
        assert.equal(result.warnings.length, 1);
        assert.match(result.warnings[0], /^1 LaunchAgent still references the old path /);
        assert.ok(result.warnings[0].includes(oldPath), 'the warning names the OLD path, the one the plist still holds');
        assert.match(result.warnings[0], /com\.example\.calendar-sync \(.*com\.example\.calendar-sync\.plist\)/);
        assert.doesNotMatch(result.warnings[0], /com\.example\.unrelated/);
      });

      it('carries an empty warnings array — a value, not an absent field — when no LaunchAgent names the path', async () => {
        projects.createProject({ name: 'la-clean-src', gitInit: false });
        writeAgent('com.example.elsewhere', '/nowhere/in/particular');

        const result = await projects.updateProject('la-clean-src', { name: 'la-clean-dst' });
        assert.ok(result.project);
        assert.deepEqual(result.warnings, []);
      });

      it('still renames, with no warning, when the LaunchAgents directory does not exist', async () => {
        launchAgentScan.defaultLaunchAgentsDir = () => path.join(laDir, 'absent');
        projects.createProject({ name: 'la-nodir-src', gitInit: false });

        const result = await projects.updateProject('la-nodir-src', { name: 'la-nodir-dst' });
        assert.ok(result.project);
        assert.deepEqual(result.warnings, []);
      });
    });
  });


  describe('deleteProject', () => {
    it('deletes project (archive only)', async () => {
      projects.createProject({ name: 'to-delete', methodology: 'minimal', gitInit: false });
      const result = projects.deleteProject('to-delete');
      assert.ok(result.success);
      assert.equal(result.filesDeleted, false);
      assert.equal(store.projects.getByName('to-delete'), null);
      // Directory should still exist
      assert.ok(fs.existsSync(path.join(projectsDir, 'to-delete')));
    });

    it('deletes project with files', async () => {
      projects.createProject({ name: 'to-delete-files', methodology: 'minimal', gitInit: false });
      const result = projects.deleteProject('to-delete-files', { deleteFiles: true });
      assert.ok(result.success);
      assert.equal(result.filesDeleted, true);
      assert.ok(!fs.existsSync(path.join(projectsDir, 'to-delete-files')));
    });

    it('returns error for unknown project', async () => {
      const result = projects.deleteProject('nonexistent');
      assert.equal(result.success, false);
      assert.ok(result.errors[0].includes('not found'));
    });

    it('cascade-deletes the consolidated continuity store with files (CC-4)', async () => {
      projects.createProject({ name: 'store-cascade', methodology: 'minimal', gitInit: false });
      const store_ = path.join(projectsDir, 'store-cascade', '.tangleclaw', 'continuity', 'sessions', '1', 'uploads');
      fs.mkdirSync(store_, { recursive: true });
      fs.writeFileSync(path.join(store_, 'shot.png'), 'x');

      projects.deleteProject('store-cascade', { deleteFiles: true });
      // The store lives under project.path, so removing the project dir wipes it.
      assert.ok(!fs.existsSync(path.join(projectsDir, 'store-cascade', '.tangleclaw')));
    });

    it('preserves the continuity store when files are kept (CC-4)', async () => {
      projects.createProject({ name: 'store-keep', methodology: 'minimal', gitInit: false });
      const store_ = path.join(projectsDir, 'store-keep', '.tangleclaw', 'continuity');
      fs.mkdirSync(store_, { recursive: true });
      fs.writeFileSync(path.join(store_, 'index.md'), '# keep');

      projects.deleteProject('store-keep'); // deleteFiles defaults false
      // Deliberate: keeping the files keeps the gitignored local store too.
      assert.ok(fs.existsSync(path.join(store_, 'index.md')));
    });
  });


  describe('detectExistingProjects', () => {
    it('detects projects with .tangleclaw config', async () => {
      const detectDir = path.join(projectsDir, 'detectable');
      fs.mkdirSync(path.join(detectDir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(detectDir, '.tangleclaw', 'project.json'), '{}');

      const result = await projects.detectExistingProjects();
      assert.ok(result.detected.some((d) => d.name === 'detectable'));
    });

    it('skips already registered projects', async () => {
      const result = await projects.detectExistingProjects();
      // new-project is already registered, should not appear
      assert.ok(!result.detected.some((d) => d.name === 'new-project'));
    });

    it('skips hidden directories', async () => {
      fs.mkdirSync(path.join(projectsDir, '.hidden-dir'), { recursive: true });
      const result = await projects.detectExistingProjects();
      assert.ok(!result.detected.some((d) => d.name === '.hidden-dir'));
    });
  });


  describe('resolveProjectsDir', () => {
    it('expands tilde to home directory', async () => {
      const result = projects.resolveProjectsDir('~/Documents');
      assert.ok(result.startsWith(process.env.HOME));
      assert.ok(result.endsWith('/Documents'));
    });

    it('returns absolute paths unchanged', async () => {
      const result = projects.resolveProjectsDir('/absolute/path');
      assert.equal(result, '/absolute/path');
    });
  });
});
