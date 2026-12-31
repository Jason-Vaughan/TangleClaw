'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const medusa = require('../lib/medusa');
const { censusFeatureIndex, formatStubClock } = require('../lib/feature-index-prime');
const { installSessionsSandbox } = require('./helpers/store-sandbox');

/** The closing sentence of the prime's wrap directive: present whenever the directive is. */
const WRAP_DIRECTIVE_TAIL = 'Nothing you print opens the wrap drawer.';

describe('sessions — generatePrimePrompt', () => {
  const sandbox = installSessionsSandbox();

  describe('generatePrimePrompt', () => {
    let sessions;
    let projectId;

    before(() => {
      sessions = require('../lib/sessions');

      // Create a project in the store
      const projDir = path.join(sandbox.projectsDir, 'prime-test');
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
      const dir = path.join(sandbox.projectsDir, 'prime-counted');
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
      const dir = path.join(sandbox.projectsDir, 'prime-governed');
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
      const dir = path.join(sandbox.projectsDir, 'prime-governed-legacy');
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
      const cleanDir = path.join(sandbox.projectsDir, 'prime-governed-clean');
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
      const dir = path.join(sandbox.projectsDir, 'prime-vendored');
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
        projDir = path.join(sandbox.projectsDir, 'prime-test');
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
          medusaProjDir = path.join(sandbox.projectsDir, 'Medusa');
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
          const dir = path.join(sandbox.projectsDir, dirName);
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
        const ownDir = path.join(sandbox.projectsDir, 'prime-557');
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

    it('points only sequenced Grok/Codex pushes at duplicate optional material (#4426)', () => {
      const dir = path.join(sandbox.projectsDir, 'step-references');
      fs.mkdirSync(dir);
      const project = store.projects.create({ name: 'step-references', path: dir, engine: 'codex' });
      const plans = path.join(dir, '.tangleclaw', 'plans');
      fs.mkdirSync(plans, { recursive: true });
      fs.writeFileSync(path.join(plans, 'retained-plan.md'), '# Retained');
      const learning = 'Check the current owner before writing. '.repeat(6);
      const summary = 'Previous session narrative. '.repeat(10);
      store.learnings.create({ projectId: project.id, content: learning, tier: 'active' });
      store.sessionRules.create({ projectId: project.id, content: 'Mandatory rule marker.' });
      const previous = store.sessions.start({ projectId: project.id, engineId: 'codex' });
      store.sessions.wrap(previous.id, summary);
      const options = { launchSequence: true, operatorHost: 'operator.example.test' };
      for (const id of ['codex', 'grok']) {
        const engine = store.engines.get(id);
        const push = sessions.generatePrimePrompt(project, engine, options);
        const steps = sessions.renderLaunchSteps(project, engine, options);
        assert.match(push, /## Active Learnings\n.*governance step/);
        assert.match(push, /## Last Session Summary\n.*not a handoff.*state step/);
        assert.doesNotMatch(push, /Check the current owner|Previous session narrative/);
        assert.match(push, /operating primer -- worker/);
        assert.match(push, /Chunk-Boundary Protocol/);
        assert.match(push, /tc start next/);
        assert.ok(steps.governance.includes(learning.trim()));
        assert.ok(steps.state.includes(summary.trim()));
        assert.match(steps.governance, /Mandatory rule marker/);
        assert.match(steps.governance, /Chunk-Boundary Protocol/);
        assert.match(steps.task, /retained-plan\.md/);
        const handoffResume = {
          publicationId: 'pub_0123456789abcdef', digest: 'a'.repeat(64), kind: 'wrap',
          sessionId: previous.id, stagedAt: '2026-12-25T00:00:00Z', verdict: 'ok',
          resume: { currentState: 'Working', nextAction: 'Review the owner list', freshness: { sha: 'abc1234' } }
        };
        const resume = sessions.generatePrimePrompt(project, engine, { ...options, handoffResume });
        assert.match(resume, /Review the owner list/);
        assert.doesNotMatch(resume, /Last Session Summary/);
        const fallback = sessions.generatePrimePrompt(project, engine, { ...options, launchSequence: false });
        assert.match(fallback, /Mandatory rule marker/);
        assert.match(fallback, /Previous session narrative/);
        assert.match(fallback, /Check the current owner/);
        const unsupported = { ...engine, capabilities: { ...engine.capabilities, launchSequence: { supported: false } } };
        assert.match(sessions.generatePrimePrompt(project, unsupported, options), /Check the current owner/);
      }
      const control = sessions.generatePrimePrompt(project, store.engines.get('gemini'), options);
      assert.match(control, /Check the current owner/);
      assert.match(control, /Previous session narrative/);
      store.projectConfig.save(dir, { launchSequence: { pasteRules: 'paste' } });
      for (const id of ['codex', 'grok']) {
        const paste = sessions.generatePrimePrompt(project, store.engines.get(id), options);
        assert.match(paste, /Mandatory rule marker/);
        assert.match(paste, /Check the current owner/);
      }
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
        const projDir = path.join(sandbox.projectsDir, 'resume-test');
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
        fiProjectPath = path.join(sandbox.projectsDir, 'fi-prime-test');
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
        pmProjectPath = path.join(sandbox.projectsDir, 'pm-prime-test');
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
});
