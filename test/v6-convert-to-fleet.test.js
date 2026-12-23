'use strict';

/**
 * The Wizard's Convert to Fleet workflow end to end (#3114, extended by
 * #3683): a real v6 shell and live controller over the shared mini DOM,
 * wired the way public/ui.js wires them (`onConvertToFleet` hands the form
 * straight to `convertToFleet`). Covers the opt-in source rename, preset
 * and custom-role seats with their own engines, inline seat-name overrides
 * and their refusal, the startup Role Overlay rule seeded per custom-role
 * seat, the coordinator grant, and the dedicated shared group. Small tier:
 * no network, no processes — every server answer is a fake.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell, plain, makeFakeWindow } = require('./helpers/v6-shell');
const { planFleetSeats } = require('../lib/fleet-provisioner');

const PROJECTS = [
  { id: 10, name: 'TC-Lane-A', model: null, engine: { id: 'claude', name: 'Claude Code' } },
  { id: 11, name: 'TC-Lane-B', model: null, engine: { id: 'claude', name: 'Claude Code' } },
  { id: 30, name: 'TangleClaw', model: null, engine: { id: 'codex', name: 'Codex' } }
];

/**
 * Mount a shell and live controller whose `/api/projects` reflects the
 * projects the conversion creates and renames. `api()` records every write
 * it carries (the operator-proof path: rules, the coordinator grant,
 * groups); `apiMutate` records project creates and renames.
 * @param {Object<string, *>} [extraMap] - More url -> answer entries (a function gets `(url, opts)`).
 * @returns {object}
 */
function mountWizard(extraMap, opts) {
  const o = opts || {};
  const live = { projects: PROJECTS.map((p) => Object.assign({}, p)) };
  const map = Object.assign({
    '/api/projects': () => ({ projects: live.projects }),
    '/api/v6/fleet-templates': { templates: [] }
  }, extraMap || {});
  const writes = [];
  const api = async (url, opts) => {
    if (opts && opts.method && opts.method !== 'GET') {
      writes.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    }
    const v = map[url];
    return typeof v === 'function' ? v(url, opts) : (v === undefined ? null : v);
  };
  let nextId = 100;
  const mutateCalls = [];
  const apiMutate = async (url, method, body) => {
    mutateCalls.push({ url, method, body });
    if (url === '/api/projects' && method === 'POST') {
      if (o.failCreate || (o.failNames && o.failNames.includes(body.name))) return null;
      const created = { id: nextId++, name: body.name, engine: body.engine || null };
      live.projects.push(created);
      return created;
    }
    if (/^\/api\/projects\/[^/]+$/.test(url) && method === 'PATCH') {
      const name = decodeURIComponent(url.split('/').pop());
      const idx = live.projects.findIndex((p) => p.name === name);
      if (idx === -1) return null;
      if (body.name !== undefined) live.projects[idx] = Object.assign({}, live.projects[idx], { name: body.name });
      return { id: live.projects[idx].id, name: live.projects[idx].name };
    }
    return null;
  };
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = makeFakeWindow('');
  let shell = null;
  const pending = [];
  const ctl = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate });
  shell = G.tcCreateV6Shell(doc, {
    root, window: win,
    onConvertToFleet: (form) => pending.push(ctl.convertToFleet(form)),
    onRender: (route) => pending.push(ctl.handleRoute(route))
  });
  pending.push(ctl.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); };
  return { G, live, doc, root, win, writes, mutateCalls, settle };
}

/**
 * The fleets the sidebar would draw from the projects as they now stand.
 * @param {object} m - From {@link mountWizard}.
 * @returns {Array<{name: string, members: string[]}>}
 */
function fleetsNow(m) {
  return plain(m.G.tcV6SynthesizeTreeFromProjects(m.live.projects))
    .filter((p) => p.id !== 'workspace')
    .map((p) => ({ name: p.displayName, members: p.fleets[0].members.map((x) => x.role) }));
}

/**
 * Open Workflow B on the standalone TangleClaw (#30) with fleet name Monad.
 * @param {object} m - From {@link mountWizard}.
 */
async function openConvert(m) {
  m.win.location.hash = '#/projects/tc-lane';
  await m.settle();
  m.doc.getElementById('v6WorkspaceMode-wizard').dispatch('click');
  await m.settle();
  m.doc.getElementById('v6WizardTab-convert').dispatch('click');
  await m.settle();
  m.doc.getElementById('v6WizardConvertSource').value = '30';
  m.doc.getElementById('v6WizardConvertSource').dispatch('change');
  m.doc.getElementById('v6WizardConvertFleetName').value = 'Monad';
  m.doc.getElementById('v6WizardConvertFleetName').dispatch('input');
}

/**
 * Set a field's value and fire its `change`, reading the element fresh (a
 * redraw replaces it).
 * @param {object} m
 * @param {string} id
 * @param {string} value
 */
function set(m, id, value) {
  const el = m.doc.getElementById(id);
  el.value = value;
  el.dispatch('change');
}

// A coordinator grant that succeeds, and a successful (empty) groups read —
// the plain happy path every test below starts from.
const COORDINATOR_OK = { '/api/tc/fleet/coordinator': { projectId: 30, fleetCoordinator: true }, '/api/groups': { groups: [] } };

describe('Convert to Fleet (#3114, #3683)', () => {
  it('renaming opted into: renames the source, creates lettered preset seats, and makes the source the coordinator with Medusa on', async () => {
    const m = mountWizard(COORDINATOR_OK);
    await openConvert(m);
    set(m, 'v6WizardConvertRole-Builder', '2');
    const rename = m.doc.getElementById('v6WizardConvertRenameSource');
    rename.checked = true;
    rename.dispatch('change');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.mutateCalls.map((c) => [c.url, c.method, c.body && (c.body.name || (c.body.medusaEnabled && 'medusa'))]), [
      ['/api/projects/TangleClaw', 'PATCH', 'Monad-PM'],
      ['/api/projects', 'POST', 'Monad-Builder-a'],
      ['/api/projects', 'POST', 'Monad-Builder-b'],
      ['/api/projects/Monad-PM', 'PATCH', 'medusa']
    ]);
    assert.deepEqual(plain(m.writes.filter((w) => w.url === '/api/tc/fleet/coordinator').map((w) => w.body)), [{ projectId: 30, enabled: true }]);
    assert.match(m.win.location.hash, /#\/resources\/30\/conversation/, 'navigated to the renamed source project');
  });

  it('never renames the source unless asked — a rename moves its directory on disk — and two seats still make a real fleet', async () => {
    const m = mountWizard(COORDINATOR_OK);
    await openConvert(m);
    set(m, 'v6WizardConvertRole-Builder', '2');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.ok(!m.mutateCalls.some((c) => c.method === 'PATCH' && c.body && c.body.name), 'no rename');
    assert.deepEqual(m.mutateCalls.filter((c) => c.method === 'POST').map((c) => c.body.name), ['Monad-Builder-a', 'Monad-Builder-b']);
    // The sidebar names a fleet by its members' common dash prefix.
    assert.deepEqual(fleetsNow(m).find((f) => f.members.includes('Monad-Builder-a')),
      { name: 'Monad-Builder', members: ['Monad-Builder-a', 'Monad-Builder-b'] }, 'the sidebar draws the new seats as one fleet');
    assert.match(m.win.location.hash, /#\/resources\/30\/conversation/, 'navigated to the source under its own name');
  });

  it('refuses one seat beside a source that keeps its name — the sidebar would draw no fleet at all', async () => {
    const m = mountWizard(COORDINATOR_OK);
    await openConvert(m);
    set(m, 'v6WizardConvertRole-Builder', '1');
    await m.settle();
    assert.match(m.root.innerHTML, /A fleet needs 2 or more Monad- members: add another seat, or rename the source into the fleet\./);
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.mutateCalls, [], 'nothing created');
    assert.equal(fleetsNow(m).some((f) => f.members.some((n) => n.startsWith('Monad-'))), false);
  });

  it('one seat IS a fleet once the source is renamed into it', async () => {
    const m = mountWizard(COORDINATOR_OK);
    await openConvert(m);
    set(m, 'v6WizardConvertRole-Builder', '1');
    const rename = m.doc.getElementById('v6WizardConvertRenameSource');
    rename.checked = true;
    rename.dispatch('change');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(fleetsNow(m).find((f) => f.name === 'Monad'), { name: 'Monad', members: ['Monad-Builder', 'Monad-PM'] });
  });

  it('leaves the coordinator grant out when its box is cleared', async () => {
    const m = mountWizard(COORDINATOR_OK);
    await openConvert(m);
    set(m, 'v6WizardConvertRole-PRR', '2');
    const box = m.doc.getElementById('v6WizardConvertCoordinator');
    box.checked = false;
    box.dispatch('change');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.equal(m.writes.filter((w) => w.url === '/api/tc/fleet/coordinator').length, 0);
    assert.ok(!m.mutateCalls.some((c) => c.body && c.body.medusaEnabled), 'Medusa left as it was');
  });

  it('custom roles get numbered seats, their own engine, and a startup Role Overlay rule seeded from the description', async () => {
    let ruleId = 900;
    const m = mountWizard(Object.assign({ '/api/session-rules': () => ({ id: ruleId++ }) }, COORDINATOR_OK));
    await openConvert(m);
    m.doc.getElementById('v6WizardCustomRoleAdd').dispatch('click');
    await m.settle();
    set(m, 'v6WizardCustomRoleName-0', 'RA');
    set(m, 'v6WizardCustomRoleCount-0', '2');
    set(m, 'v6WizardCustomRoleEngine-0', 'codex');
    set(m, 'v6WizardCustomRoleDesc-0', 'Researches sources for white papers; never edits the papers themselves.');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    const posts = m.mutateCalls.filter((c) => c.url === '/api/projects' && c.method === 'POST').map((c) => [c.body.name, c.body.engine]);
    assert.deepEqual(posts, [['Monad-RA-1', 'codex'], ['Monad-RA-2', 'codex']]);
    const rules = m.writes.filter((w) => w.url === '/api/session-rules');
    assert.equal(rules.length, 2, 'one seeded rule per custom-role seat');
    assert.equal(rules[0].body.kind, 'startup');
    assert.match(rules[0].body.content, /^ROLE OVERLAY — RA \(fleet Monad\)/);
    assert.match(rules[0].body.content, /Researches sources for white papers; never edits the papers themselves\./);
    assert.deepEqual(rules.map((r) => r.body.projectId), [100, 101], 'each rule on its own new seat');
  });

  it('an inline seat-name override is used as typed; one outside the fleet namespace refuses the whole plan before anything is created', async () => {
    const m = mountWizard(COORDINATOR_OK);
    await openConvert(m);
    set(m, 'v6WizardConvertRole-Builder', '2');
    await m.settle();
    const override = (value) => {
      const seat = m.doc.getElementById('v6WizardConvertSeat-0');
      seat.value = value;
      // The mini DOM keeps ids only; the real input carries this attribute in its markup.
      seat.setAttribute('data-seat-key', 'Monad-Builder-a');
      seat.dispatch('change');
    };
    override('Elsewhere-Builder');
    await m.settle();
    assert.match(m.root.innerHTML, /Must start with &quot;Monad-&quot; to stay in the fleet\./);
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.mutateCalls, [], 'nothing created or renamed');
    assert.match(m.root.innerHTML, /Fix the seat plan first/);
    override('Monad-Builder-Main');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.mutateCalls.filter((c) => c.method === 'POST').map((c) => c.body.name), ['Monad-Builder-Main', 'Monad-Builder-b']);
  });

  it('a dedicated <Fleet>-Shared group is created and given the source and every new seat', async () => {
    const m = mountWizard(Object.assign({}, COORDINATOR_OK, {
      '/api/groups': (url, opts) => (opts && opts.method === 'POST' ? { id: 'g-monad', name: 'Monad-Shared' } : { groups: [] }),
      '/api/groups/g-monad/members': () => ({ ok: true })
    }));
    await openConvert(m);
    set(m, 'v6WizardConvertRole-PRR', '2');
    set(m, 'v6WizardConvertGroupMode', 'dedicated');
    await m.settle();
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(plain(m.writes.filter((w) => w.url === '/api/groups').map((w) => w.body.name)), ['Monad-Shared']);
    assert.deepEqual(m.writes.filter((w) => w.url === '/api/groups/g-monad/members').map((w) => w.body.projectId), [30, 100, 101],
      'the source, then each new seat');
  });

  it('joining the source\'s shared groups (the default) adds every new seat to each of them', async () => {
    const m = mountWizard(Object.assign({}, COORDINATOR_OK, {
      '/api/groups': { groups: [{ id: 'g-shared', name: 'JVCOM-SHARED' }, { id: 'g-other', name: 'Other' }] },
      '/api/groups/g-shared/members': (url, opts) => (opts && opts.method === 'POST' ? { ok: true } : { members: [{ id: 30, name: 'TangleClaw' }] }),
      '/api/groups/g-other/members': { members: [{ id: 10, name: 'TC-Lane-A' }] }
    }));
    await openConvert(m);
    set(m, 'v6WizardConvertRole-Builder', '2');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    const joins = m.writes.filter((w) => /\/api\/groups\/[^/]+\/members$/.test(w.url)).map((w) => [w.url, w.body.projectId]);
    assert.deepEqual(joins, [['/api/groups/g-shared/members', 100], ['/api/groups/g-shared/members', 101]],
      'only the group the source is in; never the one it is not');
  });

  it('a refused step after the seats stays on screen: the Wizard keeps the warning, the seats stay created, nothing navigates it away', async () => {
    const m = mountWizard({}); // no coordinator answer: the grant is refused
    await openConvert(m);
    set(m, 'v6WizardConvertRole-PRR', '2');
    const before = m.win.location.hash;
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.deepEqual(m.mutateCalls.filter((c) => c.method === 'POST').map((c) => c.body.name), ['Monad-PRR-a', 'Monad-PRR-b']);
    assert.match(m.root.innerHTML, /class="v6-wizard-status is-warning" role="status">Converted, but some steps failed: coordinator authority for TangleClaw/);
    assert.match(m.root.innerHTML, /What was created is in the sidebar\./);
    assert.match(m.root.innerHTML, /id="v6WizardTab-convert"/, 'still in the Wizard');
    assert.equal(m.win.location.hash, before, 'no navigation wiped it');
  });

  it('when one of two seats fails, no fleet forms: "Not converted", the standalone seat named, no coordinator or group steps', async () => {
    const m = mountWizard(COORDINATOR_OK, { failNames: ['Monad-PRR-b'] });
    await openConvert(m);
    set(m, 'v6WizardConvertRole-PRR', '2');
    const before = m.win.location.hash;
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.match(m.root.innerHTML, /class="v6-wizard-status is-error" role="status">Not converted: a fleet needs 2 or more Monad- members and only 1 was made \(Monad-PRR-b: [^)]*\)\. Created anyway, standalone: Monad-PRR-a\./);
    assert.equal(m.writes.filter((w) => w.url === '/api/tc/fleet/coordinator').length, 0, 'no coordinator grant without a fleet');
    assert.ok(!m.mutateCalls.some((c) => c.body && c.body.medusaEnabled), 'Medusa left as it was');
    assert.equal(m.win.location.hash, before, 'stays in the Wizard');
    assert.equal(fleetsNow(m).some((f) => f.members.some((n) => n.startsWith('Monad-'))), false, 'indeed no fleet');
  });

  it('a failed shared-groups read is reported, not taken as "no groups" (inherit mode)', async () => {
    const m = mountWizard({ '/api/tc/fleet/coordinator': { projectId: 30, fleetCoordinator: true } }); // /api/groups unanswered
    await openConvert(m);
    set(m, 'v6WizardConvertRole-PRR', '2');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.match(m.root.innerHTML, /Converted, but some steps failed: reading the shared groups to join/);
  });

  it('a failed group-members read is reported too, naming the group', async () => {
    const m = mountWizard(Object.assign({}, COORDINATOR_OK, { '/api/groups': { groups: [{ id: 'g-x', name: 'JVCOM-SHARED' }] } }));
    await openConvert(m);
    set(m, 'v6WizardConvertRole-PRR', '2');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.match(m.root.innerHTML, /reading JVCOM-SHARED(?:'|&#39;)s members/);
  });

  it('when no seat can be created it says "Not converted", and stays in the Wizard', async () => {
    const m = mountWizard(COORDINATOR_OK, { failCreate: true });
    await openConvert(m);
    set(m, 'v6WizardConvertRole-PRR', '2');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    assert.match(m.root.innerHTML, /class="v6-wizard-status is-error" role="status">Not converted: a fleet needs 2 or more Monad- members and only 0 were made/);
    assert.equal(m.writes.filter((w) => w.url === '/api/tc/fleet/coordinator').length, 0, 'no coordinator grant for a fleet that does not exist');
  });

  it('POST /api/v6/fleets/convert plans the very seats and rules this Wizard creates (#3742)', async () => {
    const m = mountWizard(Object.assign({ '/api/session-rules': { id: 1 } }, COORDINATOR_OK));
    await openConvert(m);
    set(m, 'v6WizardConvertRole-Builder', '2');
    set(m, 'v6WizardConvertRole-Architect', '1');
    m.doc.getElementById('v6WizardCustomRoleAdd').dispatch('click');
    await m.settle();
    set(m, 'v6WizardCustomRoleName-0', 'RA');
    set(m, 'v6WizardCustomRoleCount-0', '2');
    set(m, 'v6WizardCustomRoleDesc-0', 'Finds sources.');
    m.doc.getElementById('v6WizardConvertForm').dispatch('submit');
    await m.settle();
    const seats = planFleetSeats({
      fleetName: 'Monad', engine: 'codex',
      roles: [{ role: 'Architect' }, { role: 'Builder', count: 2 }, { role: 'RA', count: 2, description: 'Finds sources.' }]
    });
    assert.deepEqual(seats.map((s) => s.name), m.mutateCalls.filter((c) => c.method === 'POST').map((c) => c.body.name));
    assert.deepEqual(seats.flatMap((s) => s.rules), m.writes.filter((w) => w.url === '/api/session-rules').map((w) => w.body.content));
  });
});
