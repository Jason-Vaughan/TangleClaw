'use strict';

/**
 * The launch prime inside a channel cap (#4143): what gives way, in what order,
 * and what is still there afterwards.
 *
 * The fixture is a fleet lane at the large end: a superior, Medusa, a long
 * handoff, both index files and a dozen other live projects. It renders against
 * the shipped Claude profile and the real hook reserve, so the numbers are the
 * ones a launch meets.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const sessions = require('../lib/sessions');
const ownership = require('../lib/session-ownership');
const hierarchy = require('../lib/session-hierarchy');
const hookOutput = require('../lib/prime-hook-output');
const shortForms = require('../lib/prime-short-forms');

/** The Ecosystem section's last item: there only when the section is, and to its end. */
const ECOSYSTEM_BODY = 'Ports go through PortHub';
const OTHERS = ['Fleet-PM', 'Fleet-Arc', 'Fleet-Lane-A', 'Fleet-Lane-B', 'Fleet-Lane-C', 'Fleet-Lane-D', 'Fleet-Lane-E',
  'Fleet-Lane-QA', 'Fleet-Lane-Obsr', 'Other-Product-One', 'Other-Product-Two'];
const WORKSPACE = 'fleet-lane-integrator-0123abcd';
const HANDOFF = {
  publicationId: 'pub_0123456789abcdef', digest: 'a'.repeat(64), kind: 'wrap', sessionId: 1234,
  stagedAt: '2026-12-25T00:00:00Z', verdict: 'ok', newerSession: { id: 1240, status: 'killed' },
  resume: {
    currentState: `where it stood ${'c'.repeat(700)}`,
    nextAction: `what comes next ${'n'.repeat(700)}`,
    freshness: { branch: 'fix/some-long-branch-name', sha: 'abcdef123', writtenAt: '2026-12-25T00:00:00Z', tier: 'no-plugin' }
  }
};

describe('launch prime inside the startup hook cap (#4143)', () => {
  let base;
  let lane;
  let superior;
  let engine;
  let reserve;
  let live = OTHERS;
  const saved = {};

  /**
   * Register a project with its own directory.
   * @param {string} name - Project name.
   * @param {object} [config] - Project config on top of the lane defaults.
   * @returns {object} The project record.
   */
  function project(name, config = {}) {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    store.projects.create({ name, path: dir });
    store.projectConfig.save(dir, { engine: 'claude', silentPrime: true, medusaEnabled: true, ...config });
    return store.projects.getByName(name);
  }

  /**
   * Render the prime, returning it with the log lines it wrote.
   * @param {object} [options] - `generatePrimePrompt` options over the launch defaults.
   * @param {{profile?: object, of?: object}} [target] - Another engine profile or project.
   * @returns {{text: string, log: string[]}}
   */
  function render(options = {}, { profile = engine, of = lane } = {}) {
    const lines = [];
    const write = process.stdout.write;
    setLevel('info');
    process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
    try {
      const text = sessions.generatePrimePrompt(of, profile, {
        medusaWorkspaceId: WORKSPACE, operatorHost: 'operator.example.test', reserveChars: reserve,
        handoffResume: HANDOFF, launchSequence: true, ...options
      });
      return { text, log: lines.filter((l) => l.includes('yielded to the size budget')) };
    } finally {
      process.stdout.write = write;
      setLevel('error');
    }
  }

  /**
   * The Claude profile with another cap.
   * @param {number} maxChars - The cap, before the reserve.
   * @returns {object}
   */
  function capped(maxChars) {
    return { ...engine, capabilities: { ...engine.capabilities, startupInjection: { maxChars } } };
  }

  before(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-prime-short-')));
    saved.hostname = ownership._internal.hostname;
    saved.execSync = ownership._internal.execSync;
    saved.others = ownership.otherLiveProjects;
    saved.contract = process.env.MEDUSA_CONTRACT_PATH;
    ownership._internal.hostname = () => 'machine-name.example.test';
    ownership._internal.execSync = () => { throw new Error('no overlay in a test'); };
    ownership._resetHostCacheForTest();
    ownership.otherLiveProjects = () => live;
    store._setBasePath(base);
    store.init();
    process.env.MEDUSA_CONTRACT_PATH = path.join(base, 'CONSUMER-CONTRACT.md');
    fs.writeFileSync(process.env.MEDUSA_CONTRACT_PATH, `# Contract\n${'protocol line\n'.repeat(900)}`);

    superior = project('Fleet-PM');
    lane = project('Fleet-Lane-Integrator', { featureIndexEnabled: true, projectMapEnabled: true });
    fs.writeFileSync(path.join(lane.path, 'FEATURES.md'), '# Features\n\n## Area\n\n- **One** — does it. `lib/a.js`\n');
    fs.writeFileSync(path.join(lane.path, 'PROJECT-MAP.md'), '# Map\n- lib\n');
    hierarchy.setConfig(lane, { reportsTo: 'Fleet-PM', delegatedScope: ['plan', 'build', 'pr', 'wrap', 'clear'] });
    store.learnings.create({ projectId: lane.id, content: 'A one-line learning.', tier: 'active' });
    store.sessionRules.create({ projectId: lane.id, content: 'Run the suite before a commit.' });
    engine = store.engines.get('claude');
    reserve = hookOutput.primeReserve(lane, { config: store.projectConfig.load(lane.path), project: lane.name, engine: 'claude' });
  });

  after(() => {
    store.close();
    ownership._internal.hostname = saved.hostname;
    ownership._internal.execSync = saved.execSync;
    ownership.otherLiveProjects = saved.others;
    ownership._resetHostCacheForTest();
    if (saved.contract === undefined) delete process.env.MEDUSA_CONTRACT_PATH;
    else process.env.MEDUSA_CONTRACT_PATH = saved.contract;
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('gives a large fleet lane its Ecosystem section and still fits the hook, on a launch and after a clear', () => {
    const cap = engine.capabilities.startupInjection.maxChars;
    const { text, log } = render();
    assert.ok(text.includes(ECOSYSTEM_BODY), 'the Ecosystem section is whole');
    assert.ok(!text.includes('This prime exceeds'), 'no overflow notice');
    const ctx = { config: store.projectConfig.load(lane.path), project: lane.name, engine: 'claude' };
    for (const source of ['startup', 'clear', 'compact']) {
      const printed = hookOutput.composeHookOutput({
        source, prime: text, reentry: hookOutput.renderReentryFile(lane, ctx), advisory: hookOutput.renderAdvisoryFile(ctx)
      });
      assert.ok(printed.length <= cap, `${source}: the hook prints ${printed.length} of ${cap}`);
    }
    assert.match(log.join(''), /\[INFO\]/, 'nothing was lost, so the log line is routine');
  });

  it('keeps every instruction when a directive is in its short form', () => {
    // The smallest cap that still holds the Ecosystem section: every directive
    // has given way, and nothing else could.
    let cap = engine.capabilities.startupInjection.maxChars;
    let text = render().text;
    while (cap > reserve) {
      const next = render({}, { profile: capped(cap - 20) }).text;
      if (!next.includes(ECOSYSTEM_BODY)) break;
      cap -= 20;
      text = next;
    }
    const headroom = engine.capabilities.startupInjection.maxChars - cap;
    assert.ok(headroom >= 300, `the lane has headroom left (${headroom})`);
    for (const instruction of [
      'FIRST visible reply to the operator with the banner line',
      'This session owns one project: **Fleet-Lane-Integrator**',
      'STOP, flag it in one line', 'wait for the operator\'s confirmation', 'Never refuse outright',
      'reports to **Fleet-PM**', 'reply "ready"', 'does not itself authorize the wrap or clear', ...hierarchy.RESERVED_SCOPES,
      'Run `tc start next` now, before any other work', 'do not ask the operator to approve them', 'authorize no project work',
      'look for a heading reading exactly **"Project Rules"**', 'When two disagree, say so',
      `\`${WORKSPACE}\``, 'never register your own', 'no inbox checks at session start', 'until the initiator closes the exchange',
      `handoff publication \`${HANDOFF.publicationId}\`, OLDER than the latest session`,
      'You MUST NOT start the work it proposes until the operator confirms',
      'Your role is **worker**', 'nothing you print opens it'
    ]) assert.ok(text.includes(instruction), `the prime still says: ${instruction}`);
    assert.ok(!text.includes(HANDOFF.resume.nextAction), 'the handoff itself is left to its step');
  });

  it('never shortens a HOLD', () => {
    const { getOpenForProject, listHolds } = store.control;
    store.control.getOpenForProject = () => ({ assignment_id: 'asg_test', state: 'held', state_generation: 3 });
    store.control.listHolds = () => [{ hold_id: 'hold_test', issuer_principal: 'Fleet-PM' }];
    try {
      const { text } = render({}, { profile: capped(reserve + 1) });
      assert.ok(text.includes('is HELD at generation 3, with 1 active hold (hold_test by Fleet-PM)'));
      assert.ok(text.includes('Do no mutating work.'));
      assert.ok(render().text.includes(ECOSYSTEM_BODY), 'and a held lane still fits its Ecosystem section');
    } finally {
      Object.assign(store.control, { getOpenForProject, listHolds });
    }
  });

  it('points each short form at a launch step that has the section whole', () => {
    const { text } = render({}, { profile: capped(reserve + 1) });
    const whole = render({}, { profile: capped(1e6) }).text;
    const steps = sessions.renderLaunchSteps(lane, engine, {
      medusaWorkspaceId: WORKSPACE, operatorHost: 'operator.example.test', handoffResume: HANDOFF
    });
    const sectionOf = (prime, heading) => {
      const from = prime.indexOf(`${heading}\n`);
      assert.ok(from >= 0, `the prime has ${heading}`);
      const next = prime.slice(from + heading.length).search(/\n#{1,3} /);
      return next < 0 ? prime.slice(from) : prime.slice(from, from + heading.length + next);
    };
    const headings = ['## Session Ownership', '## Scope Guard', '## Session Hierarchy', '## Rule sources in force',
      '## Medusa Switchboard — session messaging', '# TangleClaw operating primer -- worker', '## Resume — the proposal that closes your initialization'];
    for (const heading of headings) {
      const short = sectionOf(text, heading);
      const named = /[Tt]he (identity|state|governance|task) step/.exec(short);
      assert.ok(named, `${heading} names its step`);
      assert.ok(short.length < sectionOf(whole, heading).length, `${heading} is shorter`);
      assert.ok(steps[named[1]].includes(`${heading}\n`), `the ${named[1]} step serves ${heading}`);
      assert.ok(!/Whole in the \w+ step/.test(sectionOf(steps[named[1]], heading)), 'and serves it whole');
    }
    assert.ok(steps.state.includes('Stranded wraps'), 'the state step reports what its notice stands in for');
  });

  it('shortens nothing when the launch has no sequence, and says at WARN what was lost', () => {
    const { text, log } = render({ launchSequence: false });
    assert.ok(!/Whole in the \w+ step/.test(text), 'there is no step to point at');
    assert.ok(text.includes(HANDOFF.resume.nextAction), 'the directives ship whole');
    assert.ok(text.includes('This prime exceeds'), 'and the overflow is announced');
    assert.equal(log.length, 1);
    assert.match(log[0], /\[WARN\]/);
    assert.match(log[0], /"## TangleClaw Ecosystem"/);
    assert.match(log[0], /"# TangleClaw operating primer -- worker"/, 'a section is named by its first line, not its whole text');
  });

  it('drops the Ecosystem section last, and at WARN even when the rest then fits', () => {
    const { text, log } = render({}, { profile: capped(reserve + 6200) });
    assert.ok(!text.includes(ECOSYSTEM_BODY));
    assert.ok(text.includes('numeric project id is'), 'its pointer keeps the two identifiers');
    assert.ok(!text.includes('This prime exceeds'), 'the prime fits');
    assert.match(log[0], /\[WARN\]/);
  });

  it('gives back what still fits, so a small section is not lost to a large one', () => {
    const { text } = render({}, { profile: capped(reserve + 6200) });
    assert.ok(text.includes('A one-line learning.'), 'the learning cost nothing to keep');
  });

  it('keeps the scope guard the same size however large the fleet is', () => {
    const guard = (count) => shortForms.scopeGuard(lane, Array.from({ length: count }, (_, i) => `Project-${100 + i}`));
    assert.ok(guard(6).includes('`Project-105`.'), 'a small fleet is named in full');
    assert.ok(guard(40).includes('`Project-105` and 34 more.'), 'a large one is counted');
    assert.ok(guard(40).length - guard(6).length < 20);
    assert.ok(!shortForms.scopeGuard(lane, []).includes('Live now'), 'nothing is claimed when nobody else is live');
  });

  it('describes a superior\'s whole fleet in one short paragraph', () => {
    const second = project('Fleet-Lane-Second');
    hierarchy.setConfig(second, { reportsTo: 'Fleet-PM', delegatedScope: ['build'] });
    const text = hierarchy.generateShortInstructions(superior);
    assert.match(text, /Reporting to this project: .*\*\*Fleet-Lane-Integrator\*\*/);
    assert.match(text, /\*\*Fleet-Lane-Second\*\*/);
    assert.equal(text.split('Operator only').length, 2, 'the reserved list is stated once');
    assert.ok(!text.includes('reports to **'), 'it reports to nobody itself');
  });

  it('says so when the short Resume is drawn from a record no handoff vouches for', () => {
    assert.match(shortForms.resume({ origin: 'unbound-index', nextAction: 'x' }), /Source: the continuity index, UNBOUND/);
    assert.ok(!shortForms.resume({ origin: 'publication', publicationId: 'pub_1', newerSession: null }).includes('OLDER'));
  });

  it('uses the project\'s own reply wording in the short Medusa section', () => {
    const custom = project('Fleet-Direct', { replyGuidance: 'type the answer in your own pane' });
    const { text } = render({}, { of: custom, profile: capped(reserve + 1) });
    assert.ok(text.includes('reply with type the answer in your own pane, then `tc message ack <id>`'));
  });
});
