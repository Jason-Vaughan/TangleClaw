'use strict';

/*
 * #3806 R1 BLOCKING B1 (PRR-A/PRR-B consolidation on PR #3814): the
 * original #3806 fix's own gating line --
 * `const needsUi = Boolean(result.ok || (charter && charter.ok));` --
 * carried forward a latent bug from before #3806: Charter mode synthesizes
 * `result = { ok: true, data: {} }` UNCONDITIONALLY two lines above (Charter
 * has no waves/report read of its own), so `result.ok` is never a real
 * success/failure signal for Charter specifically. A FAILED charter read
 * (`charter.ok === false`) still read as `needsUi === true` via that
 * synthetic `result.ok`, starting the up-to-10s `sprintWaveUi()` script
 * load anyway and delaying the honest error paint by exactly that timeout
 * -- the opposite of what #3806 set out to fix, and made slightly worse by
 * #3806 moving the script load EARLIER (before, not after, the other
 * reads).
 *
 * `test/v6-shell-charter-loading-perf.test.js`'s own R0 test only
 * statically asserted the expression's SOURCE TEXT was unchanged from
 * before #3806 (true, but the expression was already wrong for Charter)
 * and separately covered a failed SPRINT/KAIZEN read -- a genuinely
 * different code path, since `result` there IS a real `read()` outcome,
 * never synthesized. Neither caught this.
 *
 * Fix, in `public/v6-shell.js`: `needsUi = mode === 'charter' ?
 * Boolean(charter && charter.ok) : Boolean(result.ok)` -- Charter gates on
 * its own real `charter.ok`; every other mode (where `charter` stays null
 * throughout) is exactly equivalent to the prior expression.
 *
 * This is its OWN file, not folded into
 * `test/v6-shell-charter-loading-perf.test.js`'s existing describe blocks:
 * doing so reproducibly broke this exact test (root.innerHTML read back
 * empty of the expected error text) when run as a THIRD describe block in
 * that file specifically, regardless of flush-round count or
 * `--test-concurrency=1` -- isolated here instead of spending further time
 * diagnosing an unrelated test-runner interaction; this file's own
 * standalone run is green and independently confirmed (via a bare `node
 * -e` harness outside the test runner entirely) to exercise the real
 * production code path correctly.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
const { loadV6Shell } = require('./helpers/v6-shell');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

describe('#3806 R1 BLOCKING B1: a failed Charter read must gate sprintWaveUi() on charter.ok, not the mode === \'charter\' synthetic result.ok placeholder', () => {
  function mountFailedCharter() {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    // Same fleet-route shape as test/v6-shell-charter-loading-perf.test.js's
    // own fixture: two "TC-Lane-*" rows synthesize to logical id "tc-lane";
    // -PM naming always wins the delegate seat (#3790), so every
    // per-project route below targets id 12.
    const win = { location: { hash: '#/projects/tc-lane/fleets/tc-lane?tab=charter' }, addEventListener() {}, removeEventListener() {} };
    const calls = [];
    const map = {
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
      '/api/v6/fleet-templates': { templates: [] }
      // Deliberately NO '/api/v6/projects/12/charter' entry -- the charter
      // read itself fails (api() returns null, same as a real 404/error).
    };
    const api = async (url) => {
      calls.push(url);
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
    return { doc, root, calls, settle };
  }

  it('paints the honest error at once -- no script injection, no load/timeout wait', async () => {
    const m = mountFailedCharter();
    await m.settle();
    const scriptEl = (m.doc.body.childNodes || []).find((n) => n.tagName === 'SCRIPT');
    assert.equal(scriptEl, undefined, 'a failed charter read must never inject the sprint-wave-ui script at all');
    // The initial mount is a FULL re-render (`root.innerHTML` parse), not a
    // targeted `paintIfChanged` -- `doc.getElementById('v6WorkspacePanel')`'s
    // OWN `.innerHTML` is not independently populated from it (same
    // `test/_mini-dom.js` limitation this file's own sibling tests and
    // learnings already name); `root.innerHTML` is the correct place to
    // read a full render's own result.
    // The exact error SUFFIX is read off the shared, last-writer-wins
    // `api.lastError` property this fixture (like the rest of this
    // suite's own convention) sets per-call -- with peek/medusa/
    // decisions/charter all firing concurrently here, which call's own
    // text "wins" the race is genuinely nondeterministic; the prefix
    // (a real, honest Charter-specific error, not stuck on "Loading…" or
    // the generic empty state) is the actual thing this regression needs
    // to prove.
    assert.match(m.root.innerHTML, /Could not load the charter: /,
      'the honest error paints immediately -- not stuck on "Loading…" waiting on a script that was never going to help');
    assert.doesNotMatch(m.root.innerHTML, /v6-workspace-empty"[^>]*>Loading…/,
      'never left showing the generic loading line either');
    assert.ok(m.calls.includes('/api/v6/projects/12/charter'), 'the charter read genuinely fired and genuinely failed -- this is not a no-op test');
  });
});
