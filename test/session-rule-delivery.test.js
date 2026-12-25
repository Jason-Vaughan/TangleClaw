'use strict';

/**
 * Startup session-rule delivery (#595).
 *
 * Before this, `kind='startup'` rules were assembled only inside engine
 * config-file generation, which `writeEngineConfig` skips wholesale for
 * plugin-governed projects. Every governed project therefore had a rules tier
 * that accepted writes, showed rows in the UI, and delivered nothing — and
 * nothing recorded the miss, so a severed channel was indistinguishable from
 * "no rules configured".
 *
 * These tests pin both halves of the fix: the rules reach the prime regardless
 * of governance or engine, and every delivery attempt lands in the ledger.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');

require('./_tmux-guard').installTmuxGuard();

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();

/**
 * Let a paste that a timer has just asked for finish: it no longer holds the
 * thread, so it is over a few turns after the timer.
 * @returns {Promise<void>}
 */
async function typed() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => { setImmediate(resolve); });
}

describe('startup session-rule delivery (#595)', () => {
  let tmpDir;
  let projectsDir;
  let sessions;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rule-delivery-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
    sessions = require('../lib/sessions');
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Create a throwaway project with its own directory.
   * @param {string} name - Project name (also the directory name)
   * @param {object} [opts]
   * @param {boolean} [opts.pluginGoverned] - Seed the committed plugin install
   *   reference that makes `engines.isPluginGoverned` true for this path
   * @param {string} [opts.engine] - Engine id for the project (default 'claude')
   * @returns {object} The created project record
   */
  function makeProject(name, opts = {}) {
    const projDir = path.join(projectsDir, name);
    fs.mkdirSync(projDir, { recursive: true });
    // `pasteRules: 'paste'` where a test is about the PASTE channel carrying the
    // rules (#1584 made `pull` the default, so on a paste engine with a launch
    // sequence the prime carries a pointer and the paste has no rules to
    // report). Stating the carrier is what makes these tests measure the thing
    // they name.
    if (opts.pasteRules) {
      const cfg = JSON.parse(JSON.stringify(store.DEFAULT_PROJECT_CONFIG));
      cfg.launchSequence = { ...cfg.launchSequence, pasteRules: opts.pasteRules };
      store.projectConfig.save(projDir, cfg);
    }
    if (opts.pluginGoverned) {
      const claudeDir = path.join(projDir, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify({ enabledPlugins: { 'prawduct@prawduct': true } }, null, 2)
      );
      fs.writeFileSync(path.join(projDir, 'CLAUDE.md'), '<!-- PRAWDUCT:ANCHOR -->\n');
    }
    return store.projects.create({ name, path: projDir, engine: opts.engine || 'claude' });
  }

  // Deterministic, collision-free fixture ids. Math.random() names (the prior
  // approach) could collide under a full-suite run and made a failure message
  // non-reproducible — both flake vectors called out in #634.
  let _uidCounter = 0;
  const uid = () => (++_uidCounter);

  // Leak-proof global stubbing. The launch tests monkeypatch module globals
  // (`tmux.*`, `engines.detectEngine`, `store.engines.get`, `fs.writeFileSync`)
  // around a real `launchSession()`. The prior pattern applied those patches
  // BEFORE a `try`/`finally`, so a throw during fixture setup (e.g. a name
  // collision) left them applied — leaking a mocked global into every later
  // test in the file, the #634 flake shape. `stub()` registers each patch and
  // the top-level `afterEach` restores it unconditionally, so no code path can
  // bypass cleanup. (`t.mock.timers` is auto-restored by node at test end, so
  // it never leaks; the manual globals were the real vector.)
  /**
   * Have a launch's boot watch (#2128) answer at once, synchronously.
   *
   * A Claude launch now reads its pane before it types, which these tests have
   * no pane for. The answer is handed back through a thenable that calls its
   * continuation immediately, so the launch's timers are set inside the
   * `launchSession` call and the mocked clock drives them as before.
   * `timeout` is the watch recognising nothing, which is the path a launch
   * took before boot was watched: the blind paste after a fixed delay.
   * @param {string} outcome - A `startupDialog.OUTCOME_MEANINGS` key
   * @param {number} [waitedMs] - How long the watch reports having waited
   */
  function bootWatchAnswers(outcome, waitedMs = 0) {
    const startupDialog = require('../lib/startup-dialog');
    stub(startupDialog, 'watch', () => ({
      then(next) {
        next({ outcome, meaning: startupDialog.OUTCOME_MEANINGS[outcome], dialog: null, waitedMs });
        return { catch() {} };
      }
    }));
  }

  const _restores = [];
  function stub(obj, key, value) {
    _restores.push([obj, key, Object.getOwnPropertyDescriptor(obj, key)]);
    obj[key] = value;
    return value;
  }
  afterEach(() => {
    while (_restores.length) {
      const [obj, key, descriptor] = _restores.pop();
      if (descriptor) Object.defineProperty(obj, key, descriptor);
      else delete obj[key];
    }
  });

  describe('buildStartupRulesSection', () => {
    let project;

    beforeEach(() => {
      project = makeProject(`rules-${uid()}`);
    });

    afterEach(() => {
      for (const rule of store.sessionRules.list({ projectId: project.id })) {
        store.sessionRules.delete(rule.id);
      }
      store.projects.delete(project.id);
    });

    it('renders the project\'s active startup rules with their ids and a digest', () => {
      const a = store.sessionRules.create({ content: 'Always run lint', projectId: project.id });
      const b = store.sessionRules.create({ content: 'Never touch main', projectId: project.id });

      const section = sessions.buildStartupRulesSection(project.id);

      // Bodies live on `rules` (they ship on the rules channel); `lines` is the
      // prime's fixed-size manifest, which must NOT grow with the corpus.
      const bodies = section.rules.map((r) => r.content);
      assert.deepEqual(bodies, ['Always run lint', 'Never touch main']);
      assert.deepEqual(section.ruleIds, [a.id, b.id]);
      assert.match(section.digest, /^[0-9a-f]{64}$/);

      const manifest = section.lines.join('\n');
      assert.match(manifest, /## Rules delivery/,
        'the manifest is headed differently from the block it describes, so it cannot\n         satisfy its own absence check');
      assert.match(manifest, /Operator-authored rules govern this session/);
      // No count: after a clear this manifest is printed again beside a rules
      // block read at that moment, which the count would contradict (#2317).
      assert.doesNotMatch(manifest, /\d/);
      assert.doesNotMatch(manifest, /Always run lint/,
        'rule bodies must not ride the prime — that is what put them in competition with it');
    });

    it('returns an empty section (and empty digest) when the project has no rules', () => {
      const section = sessions.buildStartupRulesSection(project.id);
      assert.deepEqual(section.lines, []);
      assert.deepEqual(section.ruleIds, []);
      assert.equal(section.digest, '');
    });

    it('excludes disabled rules and rules belonging to other projects', () => {
      const other = makeProject(`other-${uid()}`);
      store.sessionRules.create({ content: 'other project directive', projectId: other.id });
      const off = store.sessionRules.create({ content: 'disabled directive', projectId: project.id });
      store.sessionRules.update(off.id, { enabled: false });
      store.sessionRules.create({ content: 'live directive', projectId: project.id });

      const bodies = sessions.buildStartupRulesSection(project.id).rules.map((r) => r.content).join('\n');

      assert.match(bodies, /live directive/);
      assert.doesNotMatch(bodies, /disabled directive/);
      assert.doesNotMatch(bodies, /other project directive/);

      for (const rule of store.sessionRules.list({ projectId: other.id })) store.sessionRules.delete(rule.id);
      store.projects.delete(other.id);
    });

    it('excludes wrap-kind rules — that tier injects at wrap time, not launch', () => {
      store.sessionRules.create({ content: 'wrap-only directive', projectId: project.id, kind: 'wrap' });
      // Against the SELECTED set: the manifest never contains any body, so
      // asserting on it would pass even if wrap rules were being delivered.
      const selected = sessions.buildStartupRulesSection(project.id).rules.map((r) => r.content);
      assert.equal(selected.some((c) => /wrap-only directive/.test(c)), false);
    });

    it('gives the same rule set the same digest, and a changed set a different one', () => {
      const rule = store.sessionRules.create({ content: 'stable directive', projectId: project.id });
      const first = sessions.buildStartupRulesSection(project.id).digest;
      const second = sessions.buildStartupRulesSection(project.id).digest;
      assert.equal(first, second, 'an unchanged rule set must hash identically');

      // #1696: editing an ACTIVE rule files a replacement proposal instead
      // of changing it in place, so nothing delivered changes yet — the
      // digest must stay exactly the same as before the edit. It changes
      // only once the proposal is approved, which is what actually alters
      // what a future session is delivered.
      const result = store.sessionRules.update(rule.id, { content: 'edited directive' });
      assert.ok(result.replacementProposed);
      assert.equal(sessions.buildStartupRulesSection(project.id).digest, first,
        'an unapproved edit must change nothing delivered');

      store.sessionRules.setStatus(result.replacementProposed.id, 'active', {
        changedBy: 'operator', expectedContent: 'edited directive'
      });
      assert.notEqual(sessions.buildStartupRulesSection(project.id).digest, first,
        'approving the edit is what actually changes what is delivered');
    });

    it('orders rules deterministically when they share a created_at timestamp', () => {
      // SQLite's datetime('now') is second-resolution, so a burst of rules gets
      // identical timestamps. Without an id tiebreaker their order — and hence
      // the digest identifying the rule set — would rest on unspecified
      // behavior rather than on the query.
      const ids = [];
      for (let i = 0; i < 6; i++) {
        ids.push(store.sessionRules.create({ content: `burst rule ${i}`, projectId: project.id }).id);
      }
      // Force the tie rather than racing the clock for it. Relying on all six
      // inserts landing inside one tick of datetime('now') makes the test's own
      // precondition timing-dependent: on a loaded machine the burst straddles a
      // second boundary, the timestamps differ, and the run fails without the
      // ordering contract ever being exercised. Pinning created_at guarantees
      // the tie every run, so the assertion below always tests what it claims to.
      //
      // Scope of the guard, measured by reverting the query: flipping the sort to
      // `id DESC` fails this test, so it does read the order. Dropping the `, id`
      // tiebreaker entirely does NOT fail it — SQLite's unspecified scan order
      // happens to coincide with ascending id here. Absence of unspecified
      // behavior isn't testable; this pins the contract, not the SQL.
      store.getDb()
        .prepare(`UPDATE session_rules SET created_at = '2000-01-01 00:00:00' WHERE id IN (${ids.map(() => '?').join(',')})`)
        .run(...ids);
      const stamps = new Set(store.sessionRules.listActiveForProject(project.id).map((r) => r.createdAt));
      assert.equal(stamps.size, 1, 'precondition: the burst must share one timestamp for this test to mean anything');

      const section = sessions.buildStartupRulesSection(project.id);
      assert.deepEqual(section.ruleIds, ids, 'ties must break by id, in creation order');
      assert.equal(sessions.buildStartupRulesSection(project.id).digest, section.digest);
    });

    it('returns an empty section rather than throwing when the rules query fails', () => {
      stub(store.sessionRules, 'listActiveForProject', () => { throw new Error('db exploded'); });
      const section = sessions.buildStartupRulesSection(project.id);
      assert.deepEqual(section.lines, []);
      assert.equal(section.digest, '');
    });
  });


  /**
   * Everything this session would actually receive: the prime plus every rules
   * shard written for the project. Rules ride the prime on engines with no
   * second startup channel and a dedicated hook on engines that have one, so a
   * test that only reads the prime silently stops checking delivery on Claude —
   * which is the engine the bug was found on.
   */
  function deliveredText(projectRecord, engine, opts) {
    const fs2 = require('node:fs');
    const path2 = require('node:path');
    const prompt = sessions.generatePrimePrompt(projectRecord, engine, opts || {});
    const rulesChannel = require('../lib/session-rules-channel');
    const budget = rulesChannel.resolveChannelBudget(engine);
    const shards = rulesChannel.buildShards(
      sessions.buildStartupRulesSection(projectRecord.id).rules, budget);
    const shardText = shards.map((sh) => rulesChannel.renderShardText(sh, shards.length)).join('\n');
    void fs2; void path2;
    return { prompt, all: prompt + '\n' + shardText };
  }

  describe('rules reach the session on whichever channel the engine has', () => {
    it('delivers rules on a PLUGIN-GOVERNED project, where config generation delivers nothing', () => {
      const project = makeProject('governed-proj', { pluginGoverned: true });
      store.sessionRules.create({ content: 'governed projects must receive this', projectId: project.id });
      const engines = require('../lib/engines');
      const engine = store.engines.get('claude');

      // The precondition that made #595 possible, in its #1021 form: TC now
      // writes an OPERATIONAL block into a governed CLAUDE.md, but rules stay
      // off that file deliberately (one delivery path per tier), so anything
      // routed through config generation is still undeliverable for this tier.
      const writeResult = engines.writeEngineConfig('claude', project.path, { id: project.id }, engine, null);
      assert.equal(writeResult.written, true, 'governed projects now get the operational block (#1021)');
      const writtenConfig = require('node:fs').readFileSync(writeResult.configFilePath, 'utf8');
      assert.doesNotMatch(writtenConfig, /governed projects must receive this/,
        'the rule must NOT ride the config file — the prime is its only channel');

      const { prompt, all } = deliveredText(store.projects.get(project.id), engine);
      assert.match(all, /governed projects must receive this/,
        'the rule reaches a plugin-governed project, which config generation cannot serve');
      assert.match(prompt, /## Rules delivery/,
        'and the prime still says rules exist, so their absence would be detectable');

      for (const rule of store.sessionRules.list({ projectId: project.id })) store.sessionRules.delete(rule.id);
      store.projects.delete(project.id);
    });

    it('delivers rules for every engine, not only Claude', () => {
      const project = makeProject('multi-engine-proj');
      store.sessionRules.create({ content: 'engine-agnostic directive', projectId: project.id });
      const record = store.projects.get(project.id);

      for (const engineId of ['claude', 'codex', 'aider', 'antigravity']) {
        const { all } = deliveredText(record, store.engines.get(engineId));
        assert.match(all, /engine-agnostic directive/,
          `${engineId} must receive the rule by some channel — a manifest pointing at a `
          + 'channel the engine lacks would deliver nothing at all');
      }

      for (const rule of store.sessionRules.list({ projectId: project.id })) store.sessionRules.delete(rule.id);
      store.projects.delete(project.id);
    });

    it('uses a caller-supplied section verbatim, so the shipped block matches the ledgered one', () => {
      const project = makeProject('prebuilt-section-proj');
      store.sessionRules.create({ content: 'db content that must not appear', projectId: project.id });
      const prompt = sessions.generatePrimePrompt(store.projects.get(project.id), store.engines.get('claude'), {
        startupRules: { lines: ['## Project Rules', '', '- pre-built directive', ''], ruleIds: [1], digest: 'deadbeef' }
      });

      assert.match(prompt, /pre-built directive/);
      assert.doesNotMatch(prompt, /db content that must not appear/);

      for (const rule of store.sessionRules.list({ projectId: project.id })) store.sessionRules.delete(rule.id);
      store.projects.delete(project.id);
    });

    it('adds no Project Rules heading when the project has no rules', () => {
      const project = makeProject('no-rules-proj');
      const prompt = sessions.generatePrimePrompt(store.projects.get(project.id), store.engines.get('claude'));
      assert.doesNotMatch(prompt, /## Project Rules/);
      store.projects.delete(project.id);
    });
  });

  describe('delivery ledger', () => {
    let project;

    beforeEach(() => {
      project = makeProject(`ledger-${uid()}`);
    });

    afterEach(() => {
      store.projects.delete(project.id);
    });

    it('records a successful delivery with its rule ids, digest and channel', () => {
      const rec = store.sessionRuleDeliveries.record({
        sessionId: 101, projectId: project.id, engineId: 'claude',
        channel: 'prime-file', outcome: 'delivered', ruleIds: [7, 9], digest: 'abc123'
      });

      assert.equal(rec.delivered, true);
      assert.equal(rec.channel, 'prime-file');
      assert.equal(rec.kind, 'startup');
      assert.deepEqual(rec.ruleIds, [7, 9]);
      assert.equal(rec.ruleCount, 2);
      assert.equal(rec.digest, 'abc123');
      assert.equal(rec.skipReason, null);
    });

    it('records a FAILED delivery with its reason — the row that exposes a severed channel', () => {
      const rec = store.sessionRuleDeliveries.record({
        sessionId: 102, projectId: project.id, engineId: 'openclaw',
        channel: 'none', outcome: 'skipped', skipReason: 'engine openclaw declares no prime channel',
        ruleIds: [7], digest: 'abc123'
      });

      assert.equal(rec.outcome, 'skipped');
      assert.equal(rec.delivered, false);
      assert.match(rec.skipReason, /no prime channel/);
      // The distinction that matters: rules existed, and did not arrive.
      assert.equal(rec.ruleCount, 1);
    });

    it('distinguishes "no rules to send" from "rules did not arrive"', () => {
      // Under a delivered boolean these two collapse into the same value, which
      // is the conflation the outcome enum exists to prevent.
      const empty = store.sessionRuleDeliveries.record({
        sessionId: 103, projectId: project.id, engineId: 'claude', channel: 'none', outcome: 'no-rules'
      });
      const severed = store.sessionRuleDeliveries.record({
        sessionId: 104, projectId: project.id, engineId: 'claude', channel: 'none',
        outcome: 'skipped', skipReason: 'no channel', ruleIds: [7]
      });

      assert.equal(empty.outcome, 'no-rules');
      assert.equal(severed.outcome, 'skipped');
      assert.equal(empty.delivered, false);
      assert.equal(severed.delivered, false);
      assert.notEqual(empty.outcome, severed.outcome, 'the two states must remain distinguishable');
    });

    it('refuses a skip with no reason — it would record a failure while discarding why', () => {
      assert.throws(
        () => store.sessionRuleDeliveries.record({ projectId: project.id, engineId: 'claude', channel: 'none', outcome: 'skipped' }),
        /skipReason is required/
      );
    });

    it('refuses an unknown outcome', () => {
      assert.throws(
        () => store.sessionRuleDeliveries.record({ projectId: project.id, engineId: 'claude', channel: 'none', outcome: 'probably-fine' }),
        /outcome must be one of/
      );
    });

    it('refuses to store "delivered through no channel" — a state that cannot be true', () => {
      assert.throws(
        () => store.sessionRuleDeliveries.record({ projectId: project.id, engineId: 'openclaw', channel: 'none', outcome: 'delivered', digest: 'x' }),
        /cannot be delivered/
      );
    });

    it('refuses an unknown channel and a missing engine id', () => {
      assert.throws(
        () => store.sessionRuleDeliveries.record({ projectId: project.id, engineId: 'claude', channel: 'carrier-pigeon', outcome: 'delivered' }),
        /channel must be one of/
      );
      assert.throws(
        () => store.sessionRuleDeliveries.record({ projectId: project.id, channel: 'prime-file', outcome: 'delivered' }),
        /engineId is required/
      );
    });

    it('answers "did session X receive rule set Y" by session id, oldest first', () => {
      store.sessionRuleDeliveries.record({ sessionId: 555, projectId: project.id, engineId: 'claude', channel: 'none', outcome: 'skipped', skipReason: 'first attempt failed', digest: 'v1' });
      store.sessionRuleDeliveries.record({ sessionId: 555, projectId: project.id, engineId: 'claude', channel: 'prime-paste', outcome: 'delivered', digest: 'v1' });

      const rows = store.sessionRuleDeliveries.listForSession(555);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].delivered, false);
      assert.equal(rows[1].delivered, true);
      assert.ok(rows.some((r) => r.digest === 'v1' && r.delivered), 'digest identifies the rule set that arrived');
    });

    it('answers "is this project receiving its rules" newest-first, and honours limit', () => {
      for (let i = 0; i < 5; i++) {
        store.sessionRuleDeliveries.record({ sessionId: 600 + i, projectId: project.id, engineId: 'claude', channel: 'prime-file', outcome: 'delivered', digest: `d${i}` });
      }

      const rows = store.sessionRuleDeliveries.listForProject(project.id, { limit: 2 });
      assert.equal(rows.length, 2);
      assert.equal(rows[0].digest, 'd4', 'newest first');
      assert.equal(store.sessionRuleDeliveries.latestForProject(project.id).digest, 'd4');
    });

    it('reports null for a project that has never had a delivery attempt', () => {
      assert.equal(store.sessionRuleDeliveries.latestForProject(project.id), null);
    });

    it('is written by a real launch, not only by direct calls', () => {
      // The recording lives on the launch path; a ledger only ever exercised
      // through store.record() would pass while the launch path never called it
      // — the same "assumed, never verified" shape as the bug itself.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      stub(tmux, 'hasSession', () => false);
      stub(tmux, 'createSession', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));

      const launched = makeProject(`launch-${uid()}`);
      store.sessionRules.create({ content: 'must be delivered at launch', projectId: launched.id });
      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        // The rule ships on its own channel now, so the proof it was delivered
        // is the shard payload the launch wrote — reading only the prime would
        // stop checking delivery on exactly the engine the bug was found on.
        const fs2 = require('node:fs');
        const shard = path.join(launched.path, '.tangleclaw', 'session-rules-1.json');
        assert.ok(fs2.existsSync(shard), 'the launch writes the rules shard the hook will read');
        const payload = JSON.parse(fs2.readFileSync(shard, 'utf8'));
        assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
        assert.match(payload.hookSpecificOutput.additionalContext, /must be delivered at launch/);
        assert.match(result.primePrompt, /## Rules delivery/,
          'and the prime still declares that rules exist');

        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1, 'the launch must leave exactly one ledger row');
        assert.equal(rows[0].projectId, launched.id);
        assert.equal(rows[0].ruleCount, 1);
        assert.match(rows[0].digest, /^[0-9a-f]{64}$/);
        // silentPrime defaults on, so this is the prime-file channel, recorded
        // synchronously once the file is written. Named explicitly so the test
        // says which of the three branches it actually covers.
        assert.equal(rows[0].channel, 'rules-hook',
          'the ledger names the channel the rules actually rode, not the prime file');
        // #1063 — the launch writes shards; it does NOT know any engine read
        // them. This row used to say `delivered` here, which is the bug: during
        // #759 every Claude SessionStart hook failed, sessions booted with no
        // rules, and this ledger stayed clean for as long as it lasted.
        assert.equal(rows[0].outcome, 'written',
          'the launch records what it did (wrote files), not what it cannot know (the engine read them)');
        assert.equal(rows[0].delivered, false,
          'nothing has confirmed delivery at this point — the derived flag must not say otherwise');

        // The receipt token is what lets the hook name this row. Without it the
        // row can never leave `written`, so its absence would make the honest
        // state a permanent one.
        const token = JSON.parse(fs2.readFileSync(
          path.join(launched.path, '.tangleclaw', 'session-rules-receipt.json'), 'utf8'));
        assert.equal(token.deliveryId, rows[0].id, 'the token names the row this launch recorded');
        assert.match(token.api, /^https?:\/\//, 'and where to post it');

        // The other half of the contract: posting it is what makes the row read
        // `delivered`, and only the hook actually running can do that.
        const upgraded = store.sessionRuleDeliveries.markDelivered(token.deliveryId);
        assert.equal(upgraded.outcome, 'delivered');
        assert.equal(store.sessionRuleDeliveries.listForSession(result.session.id)[0].delivered, true);

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('records the deferred tmux-paste delivery only once the paste actually fires', async (t) => {
      // The paste channel runs on a background timer, long after launchSession
      // returns. Recording it at launch would assert delivery that has not
      // happened yet — so the ledger must stay empty until the timer runs.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      stub(tmux, 'hasSession', () => created);
      // The prime-paste guard asks `probeSession` now, so that it can tell a
      // pane that ENDED from a tmux that would not answer — the ledger row it
      // writes is durable, and recording "the session ended" for a read that
      // never happened is a fact nobody established (#908). Same meaning as the
      // `hasSession` stub above: an ANSWERED liveness that follows `created`.
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      bootWatchAnswers('timeout');

      const launched = makeProject(`paste-${uid()}`);
      store.sessionRules.create({ content: 'pasted directive', projectId: launched.id });
      // Force the visible-paste channel instead of the silent prime file.
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      // The rules must ride the PASTE for this test to be about the paste at
      // all; the shipped default now serves them through the launch sequence.
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        assert.deepEqual(
          store.sessionRuleDeliveries.listForSession(result.session.id), [],
          'nothing may be recorded before the paste actually happens'
        );

        t.mock.timers.tick(60_000);
        await typed();

        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].channel, 'prime-paste');
        // Claude has no positive at-rest marker, so this paste is BLIND — a
        // fixed delay, nothing observing the pane. `send-keys` not throwing is
        // a fact about the local tmux server, not about what the engine
        // received, so the honest row is `unverified`, never `delivered`
        // (#1063 — the outcome that let a broken channel keep a clean ledger).
        assert.equal(rows[0].outcome, 'unverified');
        assert.equal(rows[0].delivered, false);
        assert.match(rows[0].skipReason, /no at-rest marker.*pasted blind/,
          'the row says WHY nothing observed the paste');
        assert.equal(rows[0].ruleCount, 1);

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        // `t.mock.timers` is auto-restored by node at test end; globals via
        // afterEach. Only DB rows are cleaned here.
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('a Claude launch whose boot watch saw the prompt pastes at once, and the row still reads unverified (#2128)', async (t) => {
      // Seeing a prompt row is weaker than the settled at-rest marker that
      // `delivered` is reserved for, so the watch changes WHEN the paste goes
      // out and what the row says about it, never whether it claims delivery.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      let pastedAt = null;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let elapsed = 0;
      stub(tmux, 'sendKeys', () => { pastedAt = elapsed; return true; });
      bootWatchAnswers('clear', 7100);

      const launched = makeProject(`watched-${uid()}`);
      store.sessionRules.create({ content: 'pasted directive', projectId: launched.id });
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        t.mock.timers.tick(1);
        await typed();
        elapsed = 1;
        assert.equal(pastedAt, 0, 'the fixed startup delay is not waited out a second time');

        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].channel, 'prime-paste');
        assert.equal(rows[0].outcome, 'unverified');
        assert.equal(rows[0].delivered, false);
        assert.match(rows[0].skipReason, /no at-rest marker.*boot watch saw its prompt \(7100ms\)/);

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('a Claude launch at an unanswered startup dialog records the paste as skipped, with the dialog named (#2128)', (t) => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      const startupDialog = require('../lib/startup-dialog');
      let created = false;
      let pasted = 0;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => { pasted += 1; return true; });
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const dialog = { code: 'trust_required', label: 'folder trust dialog', meaning: 'Answer it in the pane.' };
      stub(startupDialog, 'watch', (args) => ({
        then(next) {
          args.onDialog(dialog);
          next({ outcome: 'unanswered', meaning: startupDialog.OUTCOME_MEANINGS.unanswered, dialog, waitedMs: 900_000 });
          return { catch() {} };
        }
      }));

      const launched = makeProject(`dialog-${uid()}`);
      store.sessionRules.create({ content: 'pasted directive', projectId: launched.id });
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        t.mock.timers.tick(60_000);

        assert.equal(pasted, 0, 'nothing was typed into the dialog');
        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].channel, 'prime-paste');
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, /^trust_required: the engine's folder trust dialog was on screen and nothing was typed into it/);
        assert.equal(store.sessions.get(result.session.id).launchBlocker.code, 'trust_required');

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('a boot watch that fails outright leaves a skipped row saying so, not a silent gap (#2128)', (t) => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      const startupDialog = require('../lib/startup-dialog');
      let created = false;
      let pasted = 0;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => { pasted += 1; return true; });
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      stub(startupDialog, 'watch', () => ({
        then() { return { catch(onError) { onError(new Error('watch defect')); } }; }
      }));

      const launched = makeProject(`watchfail-${uid()}`);
      store.sessionRules.create({ content: 'pasted directive', projectId: launched.id });
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        t.mock.timers.tick(60_000);
        assert.equal(pasted, 0, 'nothing is typed blind after an unknown failure');
        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, /boot watch failed before the prime was pasted: watch defect/);
        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('a session that ended while its boot was watched leaves a skipped row, not a silent gap (#2128)', (t) => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      const startupDialog = require('../lib/startup-dialog');
      let created = false;
      let pasted = 0;
      let release;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'killSession', () => true);
      stub(tmux, 'sendKeys', () => { pasted += 1; return true; });
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      stub(startupDialog, 'watch', () => ({
        then(next) {
          release = () => next({ outcome: 'clear', meaning: startupDialog.OUTCOME_MEANINGS.clear, dialog: null, waitedMs: 5000 });
          return { catch() {} };
        }
      }));

      const launched = makeProject(`ended-${uid()}`);
      store.sessionRules.create({ content: 'pasted directive', projectId: launched.id });
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        store.sessions.kill(result.session.id, 'killed during its boot');
        release();
        t.mock.timers.tick(60_000);
        assert.equal(pasted, 0);
        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, /session ended while its boot was being watched/);
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('gates the antigravity paste on the at-rest marker and records DELIVERED for an observed-ready pane', async (t) => {
      // The gated half of #999: antigravity has a positive at-rest marker, so
      // its paste waits for the marker over a settled transcript and may then
      // claim real delivery — the counterpart to the blind Claude paste above,
      // which records `unverified`. This pins the WIRING (that _deferEngineInit
      // actually consults the gate); the gate's own state machine is covered in
      // prime-readiness-gate.test.js.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      let pasted = 0;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      let pastedText = '';
      stub(tmux, 'sendKeys', (_n, text) => { pasted += 1; pastedText = text; return true; });
      // A pane already at rest: bare `>` composer + the #560 marker — and, since
      // #1134, one that ECHOES what was submitted, which is what a landed paste
      // looks like on a real antigravity pane (re-measured on 1.1.24: the text
      // appears in the transcript and the composer returns to a bare `>`). A
      // fixture whose pane never shows the paste would be modelling the SWALLOW,
      // and the `delivered` assertion below would be measuring nothing.
      stub(tmux, 'capturePane', () => ({
        lines: ['transcript', ...String(pastedText).split('\n'), '> ', '? for shortcuts']
      }));
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/agy' }));
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      // This test starts at the readiness gate, after startup-dialog handling.
      // Antigravity now declares its measured folder-trust dialog, so launches
      // legitimately take the boot-watch path first. Keep that independently
      // covered path from consuming this fixture's mocked clock and pane; the
      // assertions below are specifically about the later at-rest paste gate.
      bootWatchAnswers('clear');

      const launched = makeProject(`agy-${uid()}`, { engine: 'antigravity', pasteRules: 'paste' });
      store.sessionRules.create({ content: 'gated directive', projectId: launched.id });

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        // Drive mocked time and drain microtasks until the async gate resolves
        // and the paste fires (two settled captures ≈ two poll sleeps).
        // Ticks until the LEDGER ROW lands, not until the paste fires: since
        // #1134 an engine declaring a rejection marker has its send watched, so
        // the row is written after that window rather than at the send.
        let rows = [];
        for (let i = 0; i < 400 && rows.length === 0; i++) {
          t.mock.timers.tick(1000);
          await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
          rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        }
        assert.equal(pasted, 1, 'the prime is pasted once the pane reads ready, and not re-pasted');
        assert.equal(rows.length, 1);
        assert.equal(rows[0].channel, 'prime-paste');
        assert.equal(rows[0].outcome, 'delivered',
          'a marker-confirmed paste is the one row allowed to claim delivery');

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('still pastes when the readiness gate TIMES OUT, recording unverified — through the real wiring', async (t) => {
      // The composed guarantee: on timeout the paste must still happen (a
      // cosmetic upstream marker rename must degrade to a blind-but-honest
      // paste, never to "primes never deliver again, silently"). A refactor
      // that returns early on `ready:false` ships exactly that regression, and
      // only this launch-path test can see it — the gate's own timeout is
      // unit-covered elsewhere. Date is mocked alongside setTimeout so the 90s
      // horizon is tickable.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      let pasted = 0;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => { pasted += 1; return true; });
      // The 2026-08-18 regression pane: static, no marker ever renders.
      stub(tmux, 'capturePane', () => ({ lines: ['Verifying your account...', '', ''] }));
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/agy' }));
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      // Isolate the readiness-gate timeout from Antigravity's earlier boot
      // watch; startup-dialog boot outcomes have their own launch-path tests.
      bootWatchAnswers('clear');

      const launched = makeProject(`agytimeout-${uid()}`, { engine: 'antigravity', pasteRules: 'paste' });
      store.sessionRules.create({ content: 'timed-out directive', projectId: launched.id });

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        // Ticks until the LEDGER ROW lands, not until the paste fires: since
        // #1134 the row is written after the post-paste watch, so stopping at
        // the send would read the ledger before anything wrote to it.
        let rows = [];
        for (let i = 0; i < 400 && rows.length === 0; i++) {
          t.mock.timers.tick(1000);
          await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
          rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        }
        // ONE send. This fixture's pane shows the verify banner but not the
        // engine's discard text, so nothing was observed rejecting the paste —
        // and #1134's watch only ever downgrades on positive evidence. A retry
        // here would be the false-retry failure the design exists to avoid.
        assert.equal(pasted, 1, 'an unobserved send is not retried');

        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'unverified',
          'a timed-out gate may not claim delivery');
        // #1134 — the reason now names what was observed AFTER the send, not
        // only what the gate saw before it. This fixture's pane is the
        // swallowing shape itself ("Verifying your account…", no composer, no
        // echo), so the honest reason is that the engine discarded the paste.
        assert.match(rows[0].skipReason, /never rendered|discarded it|could not be read/,
          'the row carries the gate timeout reason');

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('still pastes when the readiness gate THROWS unexpectedly, recording unverified with the failure', async (t) => {
      // The `.catch` degrade branch: the gate must never lose the paste. A
      // capture result whose `lines` accessor throws escapes the gate's own
      // per-poll try (which wraps only the capture call), rejecting the
      // promise — the wiring has to catch that and fall through to a blind
      // paste with the failure in the row.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      let pasted = 0;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => { pasted += 1; return true; });
      stub(tmux, 'capturePane', () => ({ get lines() { throw new Error('pane exploded'); } }));
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/agy' }));
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      // Reach the readiness gate deterministically now that Antigravity has a
      // real startup-dialog declaration and therefore a preceding boot watch.
      bootWatchAnswers('clear');

      const launched = makeProject(`agythrow-${uid()}`, { engine: 'antigravity', pasteRules: 'paste' });
      store.sessionRules.create({ content: 'survives the throw', projectId: launched.id });

      try {
        const result = sessions.launchSession(launched.name);
        assert.equal(result.error, null);
        // Ticks until the LEDGER ROW lands (see the timeout case above): the
        // row is written after the post-paste watch, not at the send.
        let rows = [];
        for (let i = 0; i < 400 && rows.length === 0; i++) {
          t.mock.timers.tick(1000);
          await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
          rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        }
        assert.equal(pasted, 1, 'an unexpected gate failure must not lose the paste, and must not re-paste it');

        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'unverified');
        assert.match(rows[0].skipReason, /pane exploded/,
          'the row names the failure instead of a fabricated success');

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('does not record "the session ended" when tmux never answered (#908)', (t) => {
      // The third site on #908's census, and the one whose write OUTLIVES the
      // condition. `!tmux.hasSession(...)` answered false both for a pane that
      // ended and for a server too wedged to reply, and this branch writes a
      // DURABLE ledger row saying the session ended — a fact nobody established,
      // read later by someone asking whether the rules arrived.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      stub(tmux, 'hasSession', () => created);
      // The wedge: the probe is killed by our own timeout and establishes nothing.
      stub(tmux, 'probeSession', () => ({ live: false, answered: false, cause: 'read-timed-out' }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => { throw new Error('must not paste into a pane we could not find'); });
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      bootWatchAnswers('timeout');

      const launched = makeProject(`pasteunknown-${uid()}`);
      store.sessionRules.create({ content: 'never arrives', projectId: launched.id });
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      // The rules must ride the PASTE for this test to be about the paste at
      // all; the shipped default now serves them through the launch sequence.
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        t.mock.timers.tick(60_000);

        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1, 'the skip is still recorded — silence would be worse');
        assert.equal(rows[0].delivered, false);
        // THE MUTATION THIS CATCHES: writing the answered-branch sentence
        // unconditionally, which is what `!hasSession(...)` did.
        assert.doesNotMatch(rows[0].skipReason, /session ended/,
          'a pane whose state was never established did not "end"');
        assert.match(rows[0].skipReason, /could not establish|did not answer/i,
          'and the ledger has to say what actually happened instead');

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('still records "the session ended" when tmux ANSWERED that it had (#908)', (t) => {
      // The other half — without it the fix could blanket-rename every skip.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      stub(tmux, 'hasSession', () => created);
      stub(tmux, 'probeSession', () => ({ live: false, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      bootWatchAnswers('timeout');

      const launched = makeProject(`pasteended-${uid()}`);
      store.sessionRules.create({ content: 'never arrives', projectId: launched.id });
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      // The rules must ride the PASTE for this test to be about the paste at
      // all; the shipped default now serves them through the launch sequence.
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        t.mock.timers.tick(60_000);

        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].delivered, false);
        assert.match(rows[0].skipReason, /session ended/,
          'an observed ending is still reported as one');

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('records a failed paste with the reason instead of silently losing it', async (t) => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      let created = false;
      stub(tmux, 'hasSession', () => created);
      // The prime-paste guard asks `probeSession` now, so that it can tell a
      // pane that ENDED from a tmux that would not answer — the ledger row it
      // writes is durable, and recording "the session ended" for a read that
      // never happened is a fact nobody established (#908). Same meaning as the
      // `hasSession` stub above: an ANSWERED liveness that follows `created`.
      stub(tmux, 'probeSession', () => ({ live: created, answered: true, cause: null }));
      stub(tmux, 'createSession', () => { created = true; return true; });
      stub(tmux, 'sendKeys', () => { throw new Error('pane is gone'); });
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      bootWatchAnswers('timeout');

      const launched = makeProject(`pastefail-${uid()}`);
      store.sessionRules.create({ content: 'never arrives', projectId: launched.id });
      const projConfig = store.projectConfig.load(launched.path);
      projConfig.silentPrime = false;
      // The rules must ride the PASTE for this test to be about the paste at
      // all; the shipped default now serves them through the launch sequence.
      projConfig.launchSequence = { ...(projConfig.launchSequence || {}), pasteRules: 'paste' };
      store.projectConfig.save(launched.path, projConfig);

      try {
        const result = sessions.launchSession(launched.name);
        t.mock.timers.tick(60_000);
        await typed();

        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].delivered, false);
        assert.match(rows[0].skipReason, /pane is gone/);

        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('records no-rules at launch for a project with no rules, rather than a bare success', () => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      stub(tmux, 'hasSession', () => false);
      stub(tmux, 'createSession', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));

      const launched = makeProject(`norules-${uid()}`);
      try {
        const result = sessions.launchSession(launched.name);
        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'no-rules');
        assert.equal(rows[0].ruleCount, 0);
        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        store.projects.delete(launched.id);
      }
    });

    it('records a skip when the prime is disabled for the launch', () => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      stub(tmux, 'hasSession', () => false);
      stub(tmux, 'createSession', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));

      const launched = makeProject(`noprime-${uid()}`);
      store.sessionRules.create({ content: 'will not be primed', projectId: launched.id });
      try {
        const result = sessions.launchSession(launched.name, { primePrompt: false });
        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, /prime prompt disabled/);
        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('writes no rule shards when the launch asks for no prime, so the skip row is true', () => {
      // The ledger reports the launch. If shards were still written here, the
      // hooks would deliver rules while the row said "skipped" — the mirror
      // image of a row saying "delivered" when nothing shipped.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      stub(tmux, 'hasSession', () => false);
      stub(tmux, 'createSession', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));

      const launched = makeProject(`noprime-${uid()}`);
      store.sessionRules.create({ content: 'must not be delivered', projectId: launched.id });
      try {
        const result = sessions.launchSession(launched.name, { primePrompt: false });
        assert.equal(result.error, null);

        const fs2 = require('node:fs');
        assert.equal(
          fs2.existsSync(path.join(launched.path, '.tangleclaw', 'session-rules-1.json')), false,
          'no shard is written, so no hook can deliver rules this launch');

        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'skipped');
        assert.match(rows[0].skipReason, /prime prompt disabled/);
        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const r of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(r.id);
        store.projects.delete(launched.id);
      }
    });

    it('records a skip when the rules cannot be written to their channel', () => {
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      const realWrite = fs.writeFileSync;
      stub(tmux, 'hasSession', () => false);
      stub(tmux, 'createSession', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));

      const launched = makeProject(`writefail-${uid()}`);
      store.sessionRules.create({ content: 'undeliverable', projectId: launched.id });
      // Fail only the rules-shard write, leaving every other write intact.
      // This is the delivery the ledger answers for: the prime now carries a
      // manifest, so keying the row on the prime file would report success for
      // a session that received no rules at all.
      stub(fs, 'writeFileSync', (target, ...rest) => {
        if (/session-rules-\d+\.json$/.test(String(target))) throw new Error('EACCES');
        return realWrite(target, ...rest);
      });
      try {
        const result = sessions.launchSession(launched.name);
        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'skipped',
          'a failed rule write must never persist as delivered');
        assert.equal(rows[0].channel, 'rules-hook');
        assert.match(rows[0].skipReason, /failed to write rule shards/);
        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('records a skip naming the engine when it declares no prime channel', () => {
      // This is the branch D1's "openclaw's gap is reported rather than silent"
      // claim rests on, so it needs the launch path exercised, not just the store.
      const tmux = require('../lib/tmux');
      const enginesModule = require('../lib/engines');
      const claude = store.engines.get('claude');
      const realGet = store.engines.get;
      stub(tmux, 'hasSession', () => false);
      stub(tmux, 'createSession', () => true);
      stub(enginesModule, 'detectEngine', () => ({ available: true, path: '/usr/bin/claude' }));
      // A channel-less engine: config file present, no prime capability.
      stub(store.engines, 'get', (id) => (id === 'claude'
        ? { ...claude, capabilities: { ...claude.capabilities, supportsPrimePrompt: false, supportsSilentPrime: false } }
        : realGet(id)));

      const launched = makeProject(`nochannel-${uid()}`);
      store.sessionRules.create({ content: 'no channel to carry this', projectId: launched.id });
      try {
        const result = sessions.launchSession(launched.name);
        const rows = store.sessionRuleDeliveries.listForSession(result.session.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'skipped');
        assert.equal(rows[0].channel, 'none');
        assert.match(rows[0].skipReason, /declares no prime channel/);
        store.sessions.kill(result.session.id, 'test cleanup');
      } finally {
        for (const rule of store.sessionRules.list({ projectId: launched.id })) store.sessionRules.delete(rule.id);
        store.projects.delete(launched.id);
      }
    });

    it('prunes to the retention cap so the ledger cannot grow without bound', () => {
      store._setSessionRuleDeliveryRetention(5);
      try {
        for (let i = 0; i < 12; i++) {
          store.sessionRuleDeliveries.record({ sessionId: 800 + i, projectId: project.id, engineId: 'claude', channel: 'prime-file', outcome: 'delivered', digest: `p${i}` });
        }
        const rows = store.sessionRuleDeliveries.listForProject(project.id, { limit: 100 });
        assert.equal(rows.length, 5, 'oldest rows beyond the cap are pruned');
        assert.equal(rows[0].digest, 'p11', 'the newest survives');
      } finally {
        store._setSessionRuleDeliveryRetention(100);
      }
    });

    it('judges the fleet question on the LATEST attempt — a stale delivered row cannot hide a broken channel', () => {
      // The poisoned-history case (#1063): the paste path recorded fabricated
      // `delivered` rows for 12 days and the migration preserves them verbatim.
      // History-wide NOT EXISTS would let those rows hide the 8 projects this
      // view exists to surface, forever. And the mirror: one bad old row must
      // not condemn a channel that works today.
      const nowBroken = makeProject(`nowbroken-${uid()}`);
      const nowWorking = makeProject(`nowworking-${uid()}`);
      store.sessionRules.create({ content: 'a rule', projectId: nowBroken.id });
      store.sessionRules.create({ content: 'a rule', projectId: nowWorking.id });
      // Old fabricated success, then today's honest miss.
      store.sessionRuleDeliveries.record({ projectId: nowBroken.id, engineId: 'antigravity', channel: 'prime-paste', outcome: 'delivered', ruleIds: [1] });
      store.sessionRuleDeliveries.record({ projectId: nowBroken.id, engineId: 'antigravity', channel: 'prime-paste', outcome: 'unverified', skipReason: 'marker never rendered', ruleIds: [1] });
      // Old miss, then today's real delivery.
      store.sessionRuleDeliveries.record({ projectId: nowWorking.id, engineId: 'claude', channel: 'prime-paste', outcome: 'skipped', skipReason: 'tmux gone', ruleIds: [2] });
      store.sessionRuleDeliveries.record({ projectId: nowWorking.id, engineId: 'claude', channel: 'rules-hook', outcome: 'delivered', ruleIds: [2] });

      try {
        const names = store.sessionRuleDeliveries.projectsWithUndeliveredRules().map((r) => r.projectName);
        assert.ok(names.includes(nowBroken.name),
          'a stale delivered row must not hide a channel whose latest attempt failed');
        assert.ok(!names.includes(nowWorking.name),
          'an old miss must not condemn a channel whose latest attempt delivered');
      } finally {
        for (const p of [nowBroken, nowWorking]) {
          for (const rule of store.sessionRules.list({ projectId: p.id })) store.sessionRules.delete(rule.id);
          store.projects.delete(p.id);
        }
      }
    });

    it('answers the fleet question: projects with rules whose latest attempt did not deliver', () => {
      const broken = makeProject(`broken-${uid()}`);
      const working = makeProject(`working-${uid()}`);
      const ruleless = makeProject(`ruleless-${uid()}`);
      store.sessionRules.create({ content: 'never arrives', projectId: broken.id });
      store.sessionRules.create({ content: 'arrives fine', projectId: working.id });
      store.sessionRuleDeliveries.record({ projectId: broken.id, engineId: 'openclaw', channel: 'none', outcome: 'skipped', skipReason: 'no channel', ruleIds: [1] });
      store.sessionRuleDeliveries.record({ projectId: working.id, engineId: 'claude', channel: 'prime-file', outcome: 'delivered', ruleIds: [2] });

      try {
        const flagged = store.sessionRuleDeliveries.projectsWithUndeliveredRules();
        const names = flagged.map((r) => r.projectName);
        assert.ok(names.includes(broken.name), 'a project whose rules never landed must be flagged');
        assert.ok(!names.includes(working.name), 'a project receiving its rules must not be flagged');
        assert.ok(!names.includes(ruleless.name), 'a project with no rules has nothing to deliver');
        assert.match(flagged.find((r) => r.projectName === broken.name).lastSkipReason, /no channel/);
      } finally {
        for (const p of [broken, working, ruleless]) {
          for (const rule of store.sessionRules.list({ projectId: p.id })) store.sessionRules.delete(rule.id);
          store.projects.delete(p.id);
        }
      }
    });

    it('keeps the audit row after the project it describes is deleted', () => {
      const doomed = makeProject(`doomed-${uid()}`);
      store.sessionRuleDeliveries.record({ sessionId: 777, projectId: doomed.id, engineId: 'claude', channel: 'prime-file', outcome: 'delivered', digest: 'survives' });
      store.projects.delete(doomed.id);

      const rows = store.sessionRuleDeliveries.listForSession(777);
      assert.equal(rows.length, 1, 'delivery history must outlive the project — it is an audit trail');
      assert.equal(rows[0].digest, 'survives');
    });
  });
});
