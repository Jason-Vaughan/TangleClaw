'use strict';

/*
 * v6 (#3000, V6-30 / H2, Car V61-W1-D): the five educational walkthroughs,
 * the architecture glossary and the publication gate
 * (`lib/v6/h2-educational-walkthroughs.js`). Small tier: pure data checks.
 *
 * Two kinds of check: shape (every walkthrough is complete and consistent)
 * and truth (every `tc` command it cites is a real verb and subverb in
 * lib/tc-verbs.js, and its template claims match lib/v6/c2-fleet-templates.js),
 * because learner-facing copy that names a command that does not exist is
 * the defect this module exists to prevent.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  VERIFICATION_STATUSES, SURFACE_STATES, GLOSSARY, WALKTHROUGHS,
  listWalkthroughs, getWalkthrough, tcCommandsIn, glossaryTerm, publicationGate
} = require('../lib/v6/h2-educational-walkthroughs');
const tcVerbs = require('../lib/tc-verbs');
const c2 = require('../lib/v6/c2-fleet-templates');
const wrapDrawer = require('../public/wrap-drawer.js');

/** Subverb lists lib/tc-verbs.js exports, keyed by their verb. */
const SUBVERBS = {
  start: tcVerbs.START_SUBVERBS,
  control: tcVerbs.CONTROL_SUBVERBS,
  message: tcVerbs.MESSAGE_SUBVERBS,
  workload: tcVerbs.WORKLOAD_SUBVERBS,
  branch: tcVerbs.BRANCH_SUBVERBS,
  rotation: tcVerbs.ROTATION_SUBVERBS,
  kaizen: tcVerbs.KAIZEN_SUBVERBS
};

/**
 * The v6 shell's exported functions, run from the shipped source.
 * @returns {object}
 */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8'), sandbox);
  return sandbox;
}

/** The step ids each quickstart had before #3549 extended it, in order. */
const ORIGINAL_STEPS = {
  'install-to-first-chat': ['fixture', 'add-project', 'launch', 'whoami', 'first-chat'],
  'fleet-setup': ['preview-small', 'preview-configurable', 'launch-fleet', 'identities', 'workload']
};

/**
 * One step of a walkthrough, failing the test when it is missing.
 * @param {string} walkthroughId
 * @param {string} stepId
 * @returns {object}
 */
function step(walkthroughId, stepId) {
  const found = getWalkthrough(walkthroughId).steps.find((s) => s.id === stepId);
  assert.ok(found, `${walkthroughId}/${stepId}`);
  return found;
}

/**
 * A walkthrough's verification record marked verified on `build` for every step.
 * @param {object} w
 * @param {string} build
 * @returns {object}
 */
function verifiedCopy(w, build) {
  return { ...w, verification: { status: 'verified', buildVersion: build, verifiedAt: '2026-11-11', verifiedSteps: w.steps.map((s) => s.id) } };
}

describe('the five walkthroughs #3000 names', () => {
  it('ships exactly the five titles, in learning order', () => {
    assert.deepEqual(WALKTHROUGHS.map((w) => w.title), [
      'Install to First Chat',
      '4-Seat & 10-Role Fleet Setup',
      'Charter to Wave Execution',
      'Multi-Engine Failover',
      'Open Hood Inspection'
    ]);
  });

  it('every walkthrough is complete: unique ids, prerequisites, steps with expectations, success criteria', () => {
    const ids = WALKTHROUGHS.map((w) => w.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const w of WALKTHROUGHS) {
      assert.ok(w.summary.length > 20, w.id);
      assert.ok(w.prerequisites.length > 0, w.id);
      assert.ok(w.steps.length >= 4, w.id);
      assert.ok(w.successCriteria.length > 0, w.id);
      const stepIds = w.steps.map((s) => s.id);
      assert.equal(new Set(stepIds).size, stepIds.length, `${w.id} step ids`);
      for (const s of w.steps) {
        assert.ok(s.instruction && s.expect, `${w.id}/${s.id}`);
        if (s.surface) assert.ok(Object.hasOwn(w.surfaces, s.surface), `${w.id}/${s.id} names an undeclared surface ${s.surface}`);
      }
      assert.ok(Object.values(w.surfaces).every((v) => SURFACE_STATES.includes(v)), w.id);
    }
  });

  it('every walkthrough ships unverified: none has been run against a release build yet', () => {
    assert.deepEqual([...VERIFICATION_STATUSES], ['unverified', 'verified']);
    for (const w of WALKTHROUGHS) {
      assert.equal(w.verification.status, 'unverified', w.id);
      assert.equal(w.verification.buildVersion, null, w.id);
    }
  });

  it('the content is frozen', () => {
    assert.ok(Object.isFrozen(WALKTHROUGHS));
    assert.ok(Object.isFrozen(WALKTHROUGHS[0].steps[0]));
    assert.ok(Object.isFrozen(GLOSSARY));
  });
});

describe('truth checks against the real product', () => {
  it('every cited tc verb exists in lib/tc-verbs.js VERB_ROSTER', () => {
    const verbs = new Set(tcVerbs.VERB_ROSTER.map((v) => v.id));
    const cited = WALKTHROUGHS.flatMap(tcCommandsIn);
    assert.ok(cited.length >= 5, 'the kit cites real commands');
    for (const cmd of cited) {
      const [tc, verb] = cmd.split(' ');
      assert.equal(tc, 'tc', cmd);
      assert.ok(verbs.has(verb), `${cmd}: no such tc verb`);
    }
  });

  it('every cited subverb exists in that verb\'s exported subverb list', () => {
    for (const cmd of WALKTHROUGHS.flatMap(tcCommandsIn)) {
      const [, verb, sub] = cmd.split(' ');
      if (!sub || !SUBVERBS[verb]) continue;
      assert.ok(SUBVERBS[verb].includes(sub), `${cmd}: ${verb} has no subverb ${sub}`);
    }
  });

  it('the fleet walkthrough\'s template claims match the C2 catalog\'s actual plans (#3497: large-configurable replaces the removed recommended-10-role)', () => {
    const fleet = getWalkthrough('fleet-setup');
    const text = JSON.stringify(fleet);
    for (const templateId of ['small-4-seat', 'large-configurable']) {
      assert.ok(text.includes(templateId), templateId);
      const plan = c2.planFleetApply(templateId, {});
      assert.equal(plan.immediateSeats.length, 1, `${templateId}: one seat starts immediately`);
    }
    assert.equal(c2.planFleetApply('small-4-seat', {}).deferredSeats.length, 3, 'small-4-seat defers the other three');
    const groups = Object.values(c2.getFleetTemplate('large-configurable').seatGroups);
    const expectedSeats = 1 + groups.reduce((n, g) => n + g.default, 0);
    assert.equal(c2.instantiateFleetTemplate('large-configurable', {}).seats.length, expectedSeats);
  });

  it('a reply is always taught before its acknowledgement', () => {
    const steps = getWalkthrough('charter-to-wave-execution').steps.map((s) => s.command).filter(Boolean);
    assert.ok(steps.indexOf('tc message send') < steps.indexOf('tc message ack'));
  });

  it('the tab warning comes on at the number of tabs the quickstart names', () => {
    const shell = loadV6Shell();
    const warns = (openTabCount) => shell.tcV6ConnectionSaturationReason({ openTabCount, consecutivePollTimeouts: 0 });
    assert.deepEqual([warns(5), warns(6)], [null, 'tabs']);
    assert.match(step('install-to-first-chat', 'single-tab').expect, /six or more TangleClaw tabs/);
  });

  it('the places the quickstarts send a learner to are on the page', () => {
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(page.includes('>Rules &amp; Wrap</button>'));
    assert.match(step('install-to-first-chat', 'rules-hygiene').instruction, /open Rules & Wrap/);
    // The server refuses to add a folder from anywhere else.
    assert.match(step('install-to-first-chat', 'fixture').instruction, /directly inside your Projects directory/);
    assert.ok(page.includes('>Advanced</button>'));
    assert.match(step('install-to-first-chat', 'add-project').instruction, /add the folder as a project under its own name\. Then open its settings and find Workspace path under Advanced/);
    assert.match(loadV6Shell().tcV6WorkspaceModeBarMarkup('chat'), /Reports/);
    assert.match(step('fleet-setup', 'gate-4').expect, /The Reports tab/);
  });

  it('the wrap step uses the words of the wrap dialog and its step list', () => {
    const wrap = step('install-to-first-chat', 'wrap-session');
    const [, asked] = /untick "([^"]+)"/.exec(wrap.instruction);
    const sessionPage = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.html'), 'utf8');
    assert.ok(sessionPage.includes(`<span>${asked}</span>`), asked);
    const labels = ['done', 'skipped', 'blocked'].map((status) => wrapDrawer.buildStepRow({ id: 'x', kind: 'commit', status, output: {} }).statusLabel);
    assert.ok(wrap.expect.includes(`such as ${labels[0]}, ${labels[1]} or ${labels[2]}.`), labels.join());
  });

  it('the last fleet step tells a lesson in the ledger from a friction ping, and both commands exist', () => {
    const { command, expect } = step('fleet-setup', 'gate-4');
    assert.equal(command, 'tc kaizen list');
    assert.match(expect, /tc kaizen ping\) is only a note: it joins this list when the Operator promotes it/);
    for (const sub of ['list', 'ping']) assert.ok(tcVerbs.KAIZEN_SUBVERBS.includes(sub), sub);
  });

  it('the fleet quickstart names the PM as tc sessions prints it', () => {
    assert.ok(step('fleet-setup', 'seat-duties').instruction.includes(`tc sessions calls ${tcVerbs.FLEET_PM_LABEL}`));
  });
});

describe('the two quickstarts (#3549 Part A)', () => {
  it('extend the existing walkthroughs: every earlier step keeps its id and place, and new steps follow', () => {
    for (const [id, original] of Object.entries(ORIGINAL_STEPS)) {
      const ids = getWalkthrough(id).steps.map((s) => s.id);
      assert.deepEqual(ids.slice(0, original.length), original, id);
      assert.ok(ids.length > original.length, id);
    }
    assert.equal(WALKTHROUGHS.length, 5, 'no walkthrough was added beside them');
  });

  it('first single project: covers rules, secrets, one tab, and stop, /clear and wrap in that order', () => {
    const ids = getWalkthrough('install-to-first-chat').steps.map((s) => s.id);
    assert.deepEqual(ids.slice(5), ['rules-hygiene', 'secret-safety', 'single-tab', 'stop-reply', 'clear-context', 'wrap-session']);
  });

  it('stop, /clear and wrap each say what happens to the session', () => {
    const [stop, clear, wrap] = ['stop-reply', 'clear-context', 'wrap-session'].map((id) => step('install-to-first-chat', id));
    assert.match(stop.instruction, /not Kill, which ends the session without a wrap/);
    assert.match(stop.expect, /still live and still remembers/);
    assert.match(clear.expect, /no longer remembers.*same session is still live/);
    assert.equal(clear.command, 'tc start review', 'a cleared session re-reads its launch, it does not start a new one');
    assert.match(wrap.expect, /ends the session.*With the box ticked, the session stays open.*blocked leaves the session running/);
  });

  it('the rules step asks for a login first, as the server does for every rule change', () => {
    const [, button, tab] = /^If the dashboard shows "([^"]+)", do that first, under (.+) in the settings it opens: without a login, TangleClaw refuses to add, change or delete a rule\./
      .exec(step('install-to-first-chat', 'rules-hygiene').instruction);
    const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
    const page = read('public', 'index.html');
    assert.ok(page.includes(`id="noLoginBannerBtn">${button}</button>`), button);
    const [, category] = new RegExp(`data-gs-category="([a-z]+)"[^>]*>${tab.replace('&', '&amp;')}</button>`).exec(page);
    const section = read('public', 'ui.js').split('<section class="gs-category-section" ').find((part) => part.includes('id="gsAccountSection"'));
    assert.ok(section.startsWith(`data-gs-category="${category}"`), `${tab} holds the login`);
    const server = read('server.js');
    for (const action of ['add a session rule as the operator', 'change a session rule', 'remove a session rule']) {
      assert.ok(server.includes(`signedInOperator: { action: '${action}' }`), action);
    }
  });

  it('a new rule is promised at the next launch, and at /clear for Claude Code alone', () => {
    assert.match(step('install-to-first-chat', 'rules-hygiene').expect, /at the next launch\. Claude Code also gets it at your next \/clear/);
  });

  it('secret advice never promises that TangleClaw removes a secret', () => {
    assert.match(step('install-to-first-chat', 'secret-safety').instruction, /flags likely secrets.*does not remove or block them/);
  });

  it('first fleet: covers the fleet boundary, seat duties, the switchboard and Gate 4', () => {
    const ids = getWalkthrough('fleet-setup').steps.map((s) => s.id);
    assert.deepEqual(ids.slice(5), ['domain-boundary', 'seat-duties', 'start-builder', 'switchboard-assign', 'switchboard-read', 'switchboard-reply', 'switchboard-ack', 'gate-4']);
    assert.match(step('fleet-setup', 'domain-boundary').expect, /authority stops at that prefix/);
    assert.equal(step('fleet-setup', 'switchboard-reply').command, 'tc message send --in-reply-to');
  });

  it('every role the fleet quickstart names is a seat in small-4-seat', () => {
    const roles = c2.getFleetTemplate('small-4-seat').seats.map((s) => s.role);
    const text = JSON.stringify(getWalkthrough('fleet-setup').steps);
    for (const role of roles) assert.ok(text.includes(role), role);
    for (const role of c2.ROLES.filter((r) => !roles.includes(r))) assert.ok(!text.includes(role), `${role} has no seat in this fleet`);
  });

  it('Gate 4 stays proposed: nothing in the product enforces it yet, so it blocks publication by name', () => {
    const fleet = getWalkthrough('fleet-setup');
    assert.equal(fleet.surfaces.gate4Report, 'proposed');
    const { publishable, reasons } = publicationGate(verifiedCopy(fleet, '6.9.0'), { buildVersion: '6.9.0', confirmedSurfaces: ['templatePreview', 'fleetLaunch'] });
    assert.deepEqual({ publishable, reasons }, { publishable: false, reasons: ['SURFACES_UNSHIPPED:gate4Report'] });
  });

  it('verifying only the earlier steps does not publish the new ones', () => {
    for (const [id, original] of Object.entries(ORIGINAL_STEPS)) {
      const w = getWalkthrough(id);
      const partial = verifiedCopy(w, '6.9.0');
      partial.verification = { ...partial.verification, verifiedSteps: original };
      const added = w.steps.slice(original.length).map((s) => s.id).join(',');
      assert.deepEqual(publicationGate(partial, { buildVersion: '6.9.0', confirmedSurfaces: Object.keys(w.surfaces) }).reasons, [`STEPS_UNVERIFIED:${added}`], id);
    }
  });
});

describe('listWalkthroughs / getWalkthrough / tcCommandsIn', () => {
  it('lists a summary row per walkthrough', () => {
    const rows = listWalkthroughs();
    assert.equal(rows.length, 5);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['id', 'stepCount', 'summary', 'title', 'verification']);
    assert.equal(rows[0].stepCount, WALKTHROUGHS[0].steps.length);
  });

  it('finds by id and returns null otherwise', () => {
    assert.equal(getWalkthrough('open-hood-inspection').title, 'Open Hood Inspection');
    assert.equal(getWalkthrough('nope'), null);
  });

  it('extracts commands as verb plus subverb, and tolerates a missing walkthrough', () => {
    assert.deepEqual(tcCommandsIn({ steps: [{ command: 'tc message send --in-reply-to x y z' }, { instruction: 'no command' }] }), ['tc message send']);
    assert.deepEqual(tcCommandsIn(null), []);
  });
});

describe('glossary', () => {
  it('defines the core v6 terms, each in a sentence', () => {
    for (const term of ['Logical Project', 'Fleet', 'Lane', 'Car', 'Wave', 'Charter', 'R-Gate', 'Open Hood', 'Medusa', 'Failover']) {
      assert.ok(Object.hasOwn(GLOSSARY, term), term);
      assert.ok(GLOSSARY[term].length > 20, term);
    }
  });

  it('looks terms up ignoring case and whitespace', () => {
    assert.equal(glossaryTerm('  open hood ').term, 'Open Hood');
    assert.equal(glossaryTerm('nothing'), null);
    assert.equal(glossaryTerm(null), null);
  });
});

describe('publicationGate', () => {
  const w = getWalkthrough('install-to-first-chat');
  const allSurfaces = Object.keys(w.surfaces);

  it('refuses every shipped walkthrough as it stands', () => {
    for (const each of WALKTHROUGHS) {
      const r = publicationGate(each, { buildVersion: '6.1.0' });
      assert.equal(r.publishable, false, each.id);
      assert.ok(r.reasons.includes('NOT_VERIFIED'), each.id);
    }
  });

  it('names every blocker: no build, unverified, unverified steps, unshipped surfaces', () => {
    const r = publicationGate(w, {});
    assert.ok(r.reasons.includes('BUILD_VERSION_REQUIRED'));
    assert.ok(r.reasons.includes('NOT_VERIFIED'));
    assert.ok(r.reasons.some((x) => x.startsWith('STEPS_UNVERIFIED:fixture,')));
    assert.ok(r.reasons.includes('SURFACES_UNSHIPPED:conversationTimeline'));
  });

  it('publishes only when verified on exactly this build, every step, every surface confirmed', () => {
    const ok = publicationGate(verifiedCopy(w, '6.1.0'), { buildVersion: '6.1.0', confirmedSurfaces: allSurfaces });
    assert.deepEqual(ok, { publishable: true, reasons: [] });
  });

  it('verification on another build does not carry over', () => {
    const r = publicationGate(verifiedCopy(w, '6.0.1'), { buildVersion: '6.1.0', confirmedSurfaces: allSurfaces });
    assert.deepEqual(r.reasons, ['VERIFIED_ON_OTHER_BUILD']);
  });

  it('one unverified step, or one unconfirmed proposed surface, blocks publication', () => {
    const partial = verifiedCopy(w, '6.1.0');
    partial.verification = { ...partial.verification, verifiedSteps: partial.verification.verifiedSteps.slice(1) };
    assert.deepEqual(publicationGate(partial, { buildVersion: '6.1.0', confirmedSurfaces: allSurfaces }).reasons, ['STEPS_UNVERIFIED:fixture']);
    assert.deepEqual(publicationGate(verifiedCopy(w, '6.1.0'), { buildVersion: '6.1.0' }).reasons, ['SURFACES_UNSHIPPED:conversationTimeline']);
  });

  it('refuses something that is not a walkthrough', () => {
    assert.deepEqual(publicationGate(null, { buildVersion: '6.1.0' }), { publishable: false, reasons: ['UNKNOWN_WALKTHROUGH'] });
  });
});
