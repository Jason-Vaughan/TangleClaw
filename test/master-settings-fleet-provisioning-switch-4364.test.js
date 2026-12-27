'use strict';
/**
 * #4364 (Architect plan A-690-AF, part A, points 1 to 3 on the page): the
 * switch "May set up projects and fleets" in Admin Fleet Settings, RUN through
 * `tcCreateMasterSettings` on the mini-DOM against a fake server that holds
 * the switch's state. Not pinned as source strings: the switch's whole
 * contract is behaviour — it posts at once after a confirmation, never on
 * Save, and shows only the state the server answers with.
 *
 * The mini-DOM parses no attributes out of markup, so the first paint is
 * asserted on the rendered markup and every later state on the properties
 * the component sets itself.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const HELPER_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');

/** Load api-helper.js in a context with no `confirm` of its own. @returns {object} */
function loadHelper() {
  // The status line's 3 s hide timer is not under test; a no-op keeps the run short.
  const sandbox = { console, setTimeout: () => 0 };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HELPER_SRC, sandbox);
  return sandbox;
}

/** A document whose created holders take markup. @returns {{doc: object}} */
function mountingDocument() {
  const { doc } = makeDocument([]);
  const create = doc.createElement;
  doc.createElement = (tag) => withIdParsingInnerHTML(create(tag), doc);
  return { doc };
}

const BASE_SETTINGS = {
  accessLevel: 'read-only',
  accessLevels: ['read-only', 'suggest', 'write'],
  enabledAccessLevels: ['read-only', 'suggest', 'write'],
  engine: 'claude',
  launchMode: 'default',
  resolvedLaunchMode: 'default',
  launchModes: [{ id: 'default', label: 'Interactive' }],
  scope: 'all',
  autoStart: false,
  enforcement: 'structural'
};

/**
 * A fake server holding the switch's state: answers the reads the modal makes,
 * records every POST to the switch's route, and flips (or refuses).
 * @param {{fleet?: object|null, refuse?: string, statusFailAt?: number[], postLost?: boolean}} [opts] - `fleet: null` answers
 *   like an older server with no `fleetProvisioning` field at all; `statusFailAt` lists which status reads
 *   (1-based, the modal's own first) fail with a lost connection; `postLost` saves the change and loses the answer.
 */
function fakeServer({ fleet, refuse, statusFailAt = [], postLost = false } = {}) {
  const state = fleet === null ? null
    : {
      enabled: false, canEnable: true, cannotEnableReason: null, generation: 1,
      permissionsVersion: null, consentedPermissionsVersion: 1, currentPermissionsVersion: 2, consentOutdated: false,
      tokenInForce: true,
      ...(fleet || {})
    };
  const posts = [];
  let statusReads = 0;
  const api = async (url, opts) => {
    if (url.startsWith('/api/master/status')) {
      statusReads += 1;
      if (statusFailAt.includes(statusReads)) { api.lastError = 'Connection lost.'; return null; }
      return { settings: { ...BASE_SETTINGS, ...(state ? { fleetProvisioning: { ...state } } : {}) } };
    }
    if (url === '/api/groups') return { groups: [] };
    if (url === '/api/auth/me') return { openInstallToken: 'open-token-1' };
    if (url === '/api/master/fleet-provisioning') {
      const body = JSON.parse(opts.body);
      posts.push({ method: opts.method, headers: opts.headers, body });
      if (refuse) { api.lastError = refuse; return null; }
      state.enabled = body.enabled;
      state.permissionsVersion = body.enabled ? (body.permissionsVersion ?? null) : null;
      state.generation += 1;
      if (postLost) { api.lastError = 'Connection lost.'; return null; }
      return { fleetProvisioningEnabled: state.enabled, generation: state.generation, identityRefreshed: true };
    }
    return { rules: [] };
  };
  api.lastError = null;
  return { api, posts, state };
}

/** Mount and open the modal against a fake server. */
async function openModal({ fleet, refuse, confirm, statusFailAt, postLost } = {}) {
  const { doc } = mountingDocument();
  const server = fakeServer({ fleet, refuse, statusFailAt, postLost });
  const mutateCalls = [];
  const deps = {
    api: server.api,
    apiMutate: async (url, method, body) => { mutateCalls.push({ url, method, body }); return { ok: true }; },
    esc: (s) => String(s == null ? '' : s),
    buildEngineOptions: () => '<option value="claude">Claude</option>',
    state: { engines: [] },
    document: doc
  };
  if (confirm !== undefined) deps.confirm = confirm;
  const component = loadHelper().tcCreateMasterSettings(deps);
  component.mount();
  // The modal's own children are registered as bare elements, so the body is
  // upgraded here to parse the ids its render writes; Save's radio lookup goes
  // through `document.querySelector`, which this document otherwise lacks (an
  // attribute selector matches nothing in the mini-DOM, as in the real page
  // with no radio checked).
  withIdParsingInnerHTML(doc.getElementById('masterSettingsBody'), doc);
  doc.querySelector = () => null;
  await component.open();
  return {
    component, doc, server, mutateCalls,
    markup: doc.getElementById('masterSettingsBody').innerHTML,
    input: doc.getElementById('masterFleetProvisioning'),
    why: doc.getElementById('masterFleetProvisioningWhy'),
    status: doc.getElementById('masterFleetProvisioningStatus'),
    outdated: doc.getElementById('masterFleetProvisioningOutdated')
  };
}

/** Let the async flip run to its end: every await in it is a settled promise. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** Flip the switch as the operator would: set the box, fire change, wait. */
async function flip(page, checked) {
  page.input.checked = checked;
  assert.equal(page.input.dispatch('change'), true, 'the switch has its listener');
  await settled();
}

describe('#4364 — the switch "May set up projects and fleets" in Admin Fleet Settings', () => {
  it('renders after Access level, off and unavailable with the reason, and the hint names what it allows', async () => {
    const reason = 'Admin-PM\'s access level is read-only; "May set up projects and fleets" can be switched on only at write.';
    const { markup } = await openModal({ fleet: { enabled: false, canEnable: false, cannotEnableReason: reason } });
    const at = markup.indexOf('May set up projects and fleets');
    assert.notEqual(at, -1);
    assert.ok(markup.indexOf('Access level') < at && at < markup.indexOf('masterEngineSelect'),
      'the switch sits right after Access level, before Engine');
    const control = /<input type="checkbox" id="masterFleetProvisioning"([^>]*)>/.exec(markup);
    assert.ok(control, 'a checkbox');
    assert.match(control[1], / disabled/, 'unavailable: not pressable');
    assert.doesNotMatch(control[1], / checked/, 'off');
    for (const words of [
      'create, import, archive and unregister projects (never delete files)',
      'engine, Medusa, Medusa wake, tags, default launch mode and launch-mode picker',
      'create groups; change a group\'s name, description and shared folder; add or remove members; sync a group\'s shared folder', 'register shared documents',
      'propose rules (you still activate them)', 'open a new seat\'s first assignment',
      'start with folder trust', 'a lower access level switches it off', 'not on Save'
    ]) {
      assert.ok(markup.includes(words), `the hint says: ${words}`);
    }
    assert.match(markup, /class="form-hint" id="masterFleetProvisioningWhy">Unavailable: Admin-PM's access level is read-only/,
      'the reason is shown, not hidden');
  });

  it('an older server answer without the field draws it off and unavailable, never on', async () => {
    const { markup } = await openModal({ fleet: null });
    const control = /<input type="checkbox" id="masterFleetProvisioning"([^>]*)>/.exec(markup);
    assert.match(control[1], / disabled/);
    assert.doesNotMatch(control[1], / checked/);
    assert.match(markup, /did not report whether it can be switched on/);
  });

  it('when it may be switched on, the control is pressable and the reason line is hidden', async () => {
    const { markup } = await openModal({ fleet: { enabled: false, canEnable: true } });
    const control = /<input type="checkbox" id="masterFleetProvisioning"([^>]*)>/.exec(markup);
    assert.doesNotMatch(control[1], / disabled/);
    assert.match(markup, /class="form-hint hidden" id="masterFleetProvisioningWhy"/);
  });

  it('switching on asks first, posts once with the operator\'s proof, and paints the server\'s answer', async () => {
    const asked = [];
    const page = await openModal({ fleet: { enabled: false, canEnable: true }, confirm: (text) => { asked.push(text); return true; } });
    await flip(page, true);
    assert.equal(asked.length, 1, 'one confirmation');
    assert.match(asked[0], /folder trust/);
    assert.match(asked[0], /switch it off here at any time/);
    assert.match(asked[0], /Archiving a project, unregistering a project and removing a group member still happen only on your own word, given in your own window/, 'A-690-W3-3: the direct-Operator requirement is in the confirmation');
    assert.deepEqual(page.server.posts.map((p) => [p.method, p.body]), [['POST', { enabled: true, permissionsVersion: 2 }]],
      'A-690-AF-B: the consent carries the version of the list the page showed');
    assert.equal(page.server.posts[0].headers['X-TC-Open-Token'], 'open-token-1', 'the operator\'s proof travels with it');
    assert.equal(page.input.checked, true, 'painted from the re-read, which now says on');
    assert.equal(page.input.disabled, false, 'on: pressable, so it can be switched off');
    assert.match(page.status.textContent, /^Switched on\./);
    assert.match(page.status.textContent, /identity was regenerated/);
  });

  it('declining the confirmation posts nothing and the switch returns to the server\'s state', async () => {
    const page = await openModal({ fleet: { enabled: false, canEnable: true }, confirm: () => false });
    await flip(page, true);
    assert.equal(page.server.posts.length, 0);
    assert.equal(page.input.checked, false, 'back to off: the server was never asked');
    assert.equal(page.input.disabled, false);
  });

  it('with no confirmation function at all, switching on is refused, not passed', async () => {
    const page = await openModal({ fleet: { enabled: false, canEnable: true } });
    await flip(page, true);
    assert.equal(page.server.posts.length, 0, 'no confirmation available means no POST');
    assert.equal(page.input.checked, false);
    assert.match(page.status.textContent, /cannot show the confirmation/);
  });

  it('a refused change leaves the switch on the server\'s truth and shows the server\'s message', async () => {
    const page = await openModal({
      fleet: { enabled: false, canEnable: true }, confirm: () => true,
      refuse: 'Only the operator may change Admin-PM\'s fleet-provisioning grant.'
    });
    await flip(page, true);
    assert.equal(page.server.posts.length, 1, 'it was asked');
    assert.equal(page.input.checked, false, 'the server still says off, so the switch says off');
    assert.equal(page.status.textContent, 'Only the operator may change Admin-PM\'s fleet-provisioning grant.');
  });

  it('when the server says it cannot be switched on right now, nothing is posted and the reason is shown', async () => {
    const reason = 'Admin-PM has no API token in force; "May set up projects and fleets" needs one, because every call under it is proven with the token.';
    const page = await openModal({ fleet: { enabled: false, canEnable: false, cannotEnableReason: reason }, confirm: () => true });
    await flip(page, true);
    assert.equal(page.server.posts.length, 0);
    assert.equal(page.input.checked, false);
    assert.equal(page.input.disabled, true);
    assert.match(page.status.textContent, /^Not switched on: Admin-PM has no API token/);
    assert.equal(page.why.textContent, `Unavailable: ${reason}`);
    assert.equal(page.why.classList.contains('hidden'), false);
  });

  describe('PRR-A W1 (#4383): the switch never shows a state the server did not confirm', () => {
    // The modal's own open is status read 1; the flip's first read is 2; the
    // read after a POST is 3.
    it('a) when the first read fails, nothing is posted and the box goes back to the state before the press', async () => {
      const page = await openModal({ fleet: { enabled: true, canEnable: true }, confirm: () => true, statusFailAt: [2] });
      assert.match(page.markup, /id="masterFleetProvisioning"[^>]*\schecked/, 'drawn on, as the server said when the modal opened');
      await flip(page, false);
      assert.equal(page.server.posts.length, 0);
      assert.equal(page.input.checked, true, 'the press is undone: the server is still on');
      assert.equal(page.input.disabled, false);
      assert.equal(page.status.textContent, 'Connection lost.');
      const other = await openModal({ fleet: { enabled: false, canEnable: true }, confirm: () => true, statusFailAt: [2] });
      await flip(other, true);
      assert.equal(other.server.posts.length, 0);
      assert.equal(other.input.checked, false, 'and the other way round: off stays off');
    });

    it('b) when the answer to the POST is lost, the state is read again and the server\'s truth is painted', async () => {
      const page = await openModal({ fleet: { enabled: false, canEnable: true }, confirm: () => true, postLost: true });
      await flip(page, true);
      assert.equal(page.server.posts.length, 1, 'the change was sent');
      assert.equal(page.server.state.enabled, true, 'and the server saved it');
      assert.equal(page.input.checked, true, 'painted from the second read, not from before the press');
      assert.match(page.status.textContent, /^Connection lost\. The server now says the switch is on\./);
    });

    it('b) when that second read fails too, the page says the state is unknown and paints no guess as the truth', async () => {
      const page = await openModal({ fleet: { enabled: false, canEnable: true }, confirm: () => true, postLost: true, statusFailAt: [3] });
      await flip(page, true);
      assert.equal(page.server.posts.length, 1);
      assert.equal(page.input.checked, false, 'back to the state before the press, with the words that say it may be wrong');
      assert.match(page.status.textContent, /whether the switch is on is unknown until you reopen the settings/);
    });

    it('c) when the read after a good POST fails, the old state stays painted and the text says to reopen', async () => {
      const page = await openModal({ fleet: { enabled: false, canEnable: true }, confirm: () => true, statusFailAt: [3] });
      await flip(page, true);
      assert.equal(page.server.posts.length, 1);
      assert.equal(page.server.state.enabled, true);
      assert.equal(page.input.checked, false, 'the last state the server confirmed');
      assert.match(page.status.textContent, /saved, but the state could not be read back/);
    });
  });

  it('switching off asks nothing and posts enabled: false', async () => {
    const page = await openModal({ fleet: { enabled: true, canEnable: true }, confirm: () => { throw new Error('off must not ask'); } });
    await flip(page, false);
    assert.deepEqual(page.server.posts.map((p) => p.body), [{ enabled: false }]);
    assert.equal(page.input.checked, false);
    assert.match(page.status.textContent, /^Switched off\./);
  });

  describe('A-690-AF-B: the permissions list the operator consents to has a version', () => {
    it('the hint names the version of the list it shows, and the outdated line is hidden while the consent is current', async () => {
      const page = await openModal({ fleet: { enabled: true, permissionsVersion: 2, consentedPermissionsVersion: 2, currentPermissionsVersion: 2 } });
      assert.match(page.markup, /This is version 2 of the list above; it added the seats, which a switch turned on under version 1 does not cover/);
      assert.match(page.markup, /stays refused until you switch it off and on again under the new text/);
      assert.match(page.markup, /class="form-hint hidden" id="masterFleetProvisioningOutdated"/, 'nothing outdated to say');
    });

    it('the hint and the confirmation both say what version 2 adds, whose seats they are, and what still binds Admin-PM', async () => {
      const asked = [];
      const page = await openModal({ fleet: { enabled: false, canEnable: true }, confirm: (text) => { asked.push(text); return false; } });
      await flip(page, true);
      assert.equal(asked.length, 1);
      for (const [where, text] of [['hint', page.markup], ['confirmation', asked[0]]]) {
        for (const words of [
          'add seats to a fleet that has a Fleet Coordinator',
          'The added seats answer to that coordinator, not to Admin-PM, and start without permission questions (Bypass)',
          'This gives permission at the API only. A stricter Hard rule still binds Admin-PM: the shipped "Read-only" rule, which limits changes to the session lifecycle actions, can keep it from using this.',
          'Archiving a project, unregistering a project and removing a group member'
        ]) assert.ok(text.includes(words), `the ${where} says: ${words}`);
      }
      assert.match(page.markup, /happen only on your own word, given in your own window; that is Admin-PM's instruction, not a check of the server/);
      assert.match(asked[0], /the server checks the access level, the token and this switch, not whose word was given/);
      const version = /You agree to version (\d+) of this list, which added the seats/.exec(asked[0]);
      assert.equal(Number(version[1]), require('../lib/master-authority').FLEET_PROVISIONING_PERMISSIONS_VERSION, 'the confirmation names the list the server has');
      assert.equal(page.server.posts.length, 0, 'declined: nothing posted');
    });

    it('a grant switched on under an older list says so, and names both versions', async () => {
      const page = await openModal({ fleet: { enabled: true, permissionsVersion: 1, consentedPermissionsVersion: 1, currentPermissionsVersion: 2, consentOutdated: true } });
      assert.match(page.markup, /class="form-hint" id="masterFleetProvisioningOutdated"/, 'shown');
      assert.match(page.markup, /Switched on under version 1 of this list; the current list is version 2/);
      assert.match(page.markup, /Actions added since are refused until you switch it off and on again/);
      assert.match(page.markup, /id="masterFleetProvisioning" checked/, 'still on: the old consent still covers the old actions');
    });

    it('A-690-W3-3: the version is the one of the words the page shows; a server list of another version refuses switching on, off still works', async () => {
      // The page's words are version 2 whatever the server says: the server's
      // version never changes the number drawn, and a server at version 3 has
      // actions these words do not name, so nothing is consented to.
      const page = await openModal({ fleet: { enabled: false, canEnable: true, currentPermissionsVersion: 3 }, confirm: () => true });
      assert.match(page.markup, /This is version 2 of the list above/, 'drawn from the page, not from the server');
      assert.doesNotMatch(page.markup, /This is version 3 of the list above/);
      await flip(page, true);
      assert.equal(page.server.posts.length, 0, 'nothing posted: the words say version 2, the server has version 3');
      assert.match(page.status.textContent, /^Not switched on: this page describes version 2 of the permissions list, but the server's list is version 3\. Reload this page/);
      assert.equal(page.input.checked, false);
      // An older server: these words name the seats, and its list does not.
      const older = await openModal({ fleet: { enabled: false, canEnable: true, currentPermissionsVersion: 1 }, confirm: () => true });
      await flip(older, true);
      assert.equal(older.server.posts.length, 0, 'nothing posted to a server at version 1');
      assert.match(older.status.textContent, /describes version 2 of the permissions list, but the server's list is version 1/);
      assert.equal(older.input.checked, false);
      // A grant already on under a newer server list can still be switched off.
      const on = await openModal({ fleet: { enabled: true, canEnable: true, currentPermissionsVersion: 3, consentedPermissionsVersion: 3 }, confirm: () => { throw new Error('off must not ask'); } });
      await flip(on, false);
      assert.deepEqual(on.server.posts.map((p) => p.body), [{ enabled: false }]);
      assert.equal(on.input.checked, false);
      // When the server and the page agree, the consent posted is the page's version.
      const agree = await openModal({ fleet: { enabled: false, canEnable: true, currentPermissionsVersion: 2 }, confirm: () => true });
      await flip(agree, true);
      assert.deepEqual(agree.server.posts.map((p) => p.body), [{ enabled: true, permissionsVersion: 2 }]);
    });

    it('an older server that reports no version does not change the version drawn and consents to nothing newer', async () => {
      const page = await openModal({ fleet: { enabled: false, canEnable: true, currentPermissionsVersion: undefined }, confirm: () => true });
      assert.match(page.markup, /This is version 2 of the list above/);
      await flip(page, true);
      assert.equal(page.server.posts.length, 0, 'no version to consent to: refused, not guessed');
      assert.match(page.status.textContent, /^Not switched on:/);
    });
  });

  describe('A-690-AF-C: what the page says about the grant\'s state', () => {
    it('a grant that is on while no token is in force says that every call is refused', async () => {
      const on = await openModal({ fleet: { enabled: true, canEnable: false, tokenInForce: false } });
      assert.match(on.markup, /class="form-hint" id="masterFleetProvisioningNoToken"/);
      assert.match(on.markup, /every call under this grant is refused/);
      const fine = await openModal({ fleet: { enabled: true, canEnable: true, tokenInForce: true } });
      assert.match(fine.markup, /class="form-hint hidden" id="masterFleetProvisioningNoToken"/);
      const off = await openModal({ fleet: { enabled: false, canEnable: false, tokenInForce: false } });
      assert.match(off.markup, /class="form-hint hidden" id="masterFleetProvisioningNoToken"/, 'off: nothing to say');
    });
  });

  it('A-690-W3-3: the version the page shows is one constant beside its words, and it equals the server\'s list version', () => {
    // The page's constant, the literal in the hint it draws, and the authority's
    // version must move together: raising one without the others would let a
    // page consent to words it does not show, or refuse every switch-on.
    const constant = /\n\s*const TC_FLEET_PERMISSIONS_LIST_VERSION = (\d+);/g;
    const found = [...HELPER_SRC.matchAll(constant)].map((m) => Number(m[1]));
    assert.deepEqual(found.length, 1, 'exactly one page constant');
    const hint = [...HELPER_SRC.matchAll(/This is version (\d+) of the list above/g)].map((m) => Number(m[1]));
    assert.deepEqual(hint, [found[0]], 'the hint draws the constant\'s number, once');
    const authority = require('../lib/master-authority');
    assert.equal(found[0], authority.FLEET_PROVISIONING_PERMISSIONS_VERSION, 'the page\'s words are the server\'s current list');
  });

  it('Save never carries the switch: PATCH /api/config has no fleet-provisioning key', async () => {
    const page = await openModal({ fleet: { enabled: true, canEnable: true } });
    await page.component.save();
    assert.equal(page.mutateCalls.length, 1);
    assert.equal(page.mutateCalls[0].url, '/api/config');
    const keys = Object.keys(page.mutateCalls[0].body.master);
    assert.ok(keys.length > 0, 'Save still sends the form');
    assert.deepEqual(keys.filter((k) => /fleet|provision/i.test(k)), [], `Save sent: ${keys.join(', ')}`);
    assert.equal(page.server.posts.length, 0, 'and the switch\'s own route was not touched');
  });
});
