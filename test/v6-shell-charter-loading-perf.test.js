'use strict';

/*
 * #3806 (v6.8.19 Wave 1 Car W1-A): the Charter workspace tab's data load
 * chains FOUR awaits strictly one after another before painting anything --
 * the charter row, its startup-summary, its export, and (#3086/#3747) the
 * lazy `sprintWaveUi()` script load, which alone can take up to 10 seconds
 * on a cold cache or a slow connection (`public/v6-shell.js`'s own
 * `sprintWaveUi` docstring). Charter/Reports/Kaizen paint NOTHING until
 * their whole chain settles, so this can look exactly like "stuck on
 * Loading..." with no further network activity, reproduced live on
 * `https://cursatory.tail123678.ts.net:8443/` (a 7+ second real load before
 * the panel finally painted).
 *
 * Fix: start `sprintWaveUi()` as soon as it's known to be needed (same
 * gating condition as before -- a failed read still loads no script at
 * all, preserving `test/v6-b1-shell-08.test.js`'s own existing contract),
 * and run the two independent startup-summary/export reads together via
 * `Promise.all` instead of one after the other.
 *
 * Harness: the real `tcV6CreateLiveController` + `tcCreateV6Shell`, a real
 * `test/_mini-dom.js` document (script-injection capable), a direct-URL
 * fleet route with `?tab=charter` -- the exact repro shape from the issue.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell } = require('./helpers/v6-shell');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

describe('#3806: Charter tab data-load chain starts the sprint-wave-ui script load in parallel, not last', () => {
  function mountCharter() {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    // A FLEET route's own delegate resolution needs a real logical group
    // (`tcV6SynthesizeTreeFromProjects` only produces one from >=2 projects
    // sharing a common name prefix, confirmed: two "TC-Lane-*" rows
    // synthesize to logical id "tc-lane") -- a single bare numeric project
    // id is never itself a group, so `fleets/11?tab=charter` would resolve
    // no delegate at all and never reach the charter code this test exists
    // to cover.
    const win = { location: { hash: '#/projects/tc-lane/fleets/tc-lane?tab=charter' }, addEventListener() {}, removeEventListener() {} };
    const calls = [];
    let resolveExport;
    const exportPromise = new Promise((r) => { resolveExport = r; });
    const map = {
      // Two members are needed for a real logical group (see note above);
      // the -PM naming convention always wins the delegate seat regardless
      // of either member's own session state (#3790), so every per-project
      // route below targets id 12 (TC-Lane-PM), the one that actually
      // resolves.
      '/api/projects': { projects: [
        { id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } },
        { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: { active: true } }
      ] },
      '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 1200, idle: false },
      '/api/v6/projects/12/sessions/1200/conversation/events': { events: [] },
      '/api/v6/projects/12/sessions/1200/attestations': { attestations: [] },
      '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: [] },
      '/api/sessions/TC-Lane-PM/medusa/status': { enabled: false },
      '/api/sessions/TC-Lane-PM/decisions': { requests: [] },
      '/api/v6/fleet-templates': { templates: [] },
      '/api/v6/projects/12/charter': { ok: true, charter: { active_version_id: 7 } },
      '/api/v6/projects/12/charter/startup-summary': { title: 'Flagship Charter', mission: 'Ship it', version: 'v1' }
    };
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/v6/projects/12/charter/export') { await exportPromise; return { approvedRoles: ['architect'] }; }
      const v = map[url];
      const out = typeof v === 'function' ? v(url) : (v === undefined ? null : v);
      api.lastError = out ? null : 'not found';
      return out;
    };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate: async () => ({ ok: true }),
      window: win, document: doc, setTimeout: () => {},
      setInterval: () => 1, clearInterval: () => {}
    });
    shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => { while (pending.length) await pending.shift(); await flush(); };
    return { doc, root, shell, live, calls, settle, resolveExport: () => resolveExport() };
  }

  it('appends the sprint-wave-ui script BEFORE the slower startup-summary/export reads resolve, not after', async () => {
    const m = mountCharter();
    await m.settle();
    // The export read is still held open (never resolved yet) -- if the
    // script load were still sequenced after it (the pre-fix ordering),
    // nothing would have requested it yet.
    const scriptEl = (m.doc.body.childNodes || []).find((n) => n.tagName === 'SCRIPT');
    assert.ok(scriptEl, 'the sprint-wave-ui <script> element must already be appended while export is still pending');
    assert.equal(scriptEl.src, '/sprint-wave-ui.js');
    assert.ok(m.calls.includes('/api/v6/projects/12/charter/export'), 'the export read was already issued too -- both run together');

    // Let the held-open export read resolve, and the script's own load
    // event fire (the built-in drawing still carries the startup summary's
    // title regardless of whether the lazy UI module ever loads).
    m.resolveExport();
    scriptEl.dispatch('load');
    await m.settle();
    assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /Flagship Charter/);
  });
});

describe('#3806: a failed sprint/kaizen read still loads no script at all (unchanged, test/v6-b1-shell-08.test.js own contract)', () => {
  it('still gates sprintWaveUi() on the same success condition after the #3806 reordering', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
    const start = src.indexOf("const result = mode === 'charter'");
    const end = src.indexOf('const ui = needsUi ? await uiPromise : null;', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    const body = src.slice(start, end);
    // #3806 R1 BLOCKING B1: Charter's own `result.ok` is a synthetic
    // placeholder (`{ ok: true, data: {} }` two lines up -- Charter has no
    // waves/report read of its own), never a real success/failure signal.
    // Gating needsUi on `result.ok || charter.ok` meant a FAILED charter
    // read still read as needsUi === true via that synthetic result.ok,
    // starting the up-to-10s sprintWaveUi() script load anyway and
    // delaying the honest error paint by exactly that timeout. Fixed:
    // Charter now gates on its own real charter.ok only; every other mode
    // (where charter stays null throughout) is untouched. Runtime proof in
    // test/v6-shell-charter-failed-read.test.js.
    assert.match(body, /const needsUi = mode === 'charter' \? Boolean\(charter && charter\.ok\) : Boolean\(result\.ok\);/,
      'Charter now gates on its own real charter.ok, never the synthetic result.ok placeholder; every other mode is untouched');
    assert.match(body, /const uiPromise = needsUi \? sprintWaveUi\(\) : null;/,
      'sprintWaveUi() is only ever called when needsUi is true, exactly as before');
  });
});
