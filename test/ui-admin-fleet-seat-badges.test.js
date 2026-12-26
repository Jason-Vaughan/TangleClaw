'use strict';

/*
 * #3541 — the Admin Fleet seat pills (Admin-Claude/Codex/AGY/Grok/Advisor)
 * gain a compact engine/model badge and a color-coded live-status dot,
 * sourced from the seat's own real backend data (its enriched `GET
 * /api/projects` row for the four real utility seats, `GET
 * /api/advisor/status` for Admin-Advisor) — never hardcoded or guessed.
 *
 * `renderMasterUtilitySeats` (and its nested `seatLiveState`/`seatIndicator`
 * helpers) is lifted and RUN for real, same technique
 * `test/admin-fleet-and-advisor-ui.test.js` already established for this
 * exact function (`#3445`) — a minimal `document` stub capturing the
 * assigned `innerHTML`, so a render that throws or mis-escapes a value is a
 * failing assertion here, not a silent drift between this test and the
 * shipped markup.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration, loadEsc } = require('./helpers/lift');

const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
const esc = loadEsc();

const SEATS = [
  { key: 'admin-claude', name: 'Admin-Claude', wired: true, panel: null },
  { key: 'admin-codex', name: 'Admin-Codex', wired: true, panel: null },
  { key: 'admin-agy', name: 'Admin-AGY', wired: true, panel: null },
  { key: 'admin-grok', name: 'Admin-Grok', wired: true, panel: null },
  { key: 'admin-advisor', name: 'Admin-Advisor', wired: true, panel: 'advisor' }
];

/**
 * A `document.getElementById` row stub that just records whatever
 * `paint()` assigns to `innerHTML` — the narrowest thing that can observe
 * the real rendered markup without the click-simulation machinery
 * `test/admin-fleet-and-advisor-ui.test.js` needs for its own, separate
 * (#3445 wiring) concerns.
 * @returns {{innerHTML: string, querySelectorAll: Function}}
 */
function makeRow() {
  return {
    innerHTML: '',
    querySelectorAll() { return []; } // paint()'s own listener-binding pass; nothing to click here.
  };
}

/**
 * Lift `renderMasterUtilitySeats` out of `public/ui.js` and run it for real
 * against the given `state` (carrying `projects`/`advisorStatus`, the real
 * backend data this car wires in), returning the rendered markup for both
 * rows (they are always identical).
 * @param {object} state - `state.projects`/`state.advisorStatus`, as the
 *   real page keeps them (`#3541`).
 * @param {object} [masterInfo] - Admin-PM's own `GET /api/master/status`
 *   reading; omitted renders the lead chip with no badge at all (the
 *   backward-compatible case for a caller that has not passed it).
 * @returns {string} The rendered row markup.
 */
function renderSeats(state, masterInfo) {
  const row = makeRow();
  const doc = {
    getElementById(id) {
      return id === 'masterUtilitySeatsRow' ? row : null;
    }
  };
  const fakeWindow = { location: { href: '' } };
  const fn = new Function('document', 'esc', 'state', 'toggleMaster', 'toggleAdvisor', 'apiMutate', 'api', 'window', `
    ${liftDeclaration(UI_SRC, 'function renderMasterUtilitySeats(seats, masterInfo)')}
    return renderMasterUtilitySeats;
  `)(doc, esc, state, () => {}, () => {}, async () => null, { lastError: null }, fakeWindow);
  fn(SEATS, masterInfo);
  return row.innerHTML;
}

/**
 * The rendered `<button>` tag for one seat key, from a row's full markup.
 * @param {string} html
 * @param {string} key
 * @returns {string}
 */
function chipFor(html, key) {
  const re = new RegExp(`<button[^>]*data-seat="${key}"[^>]*>[\\s\\S]*?</button>`);
  const m = html.match(re);
  assert.ok(m, `no chip rendered for ${key} in: ${html}`);
  return m[0];
}

describe('#3541 Admin Fleet seat pills — engine/model badge + live status, from real data', () => {
  it('a seat with a live session renders a live badge naming its engine and model', () => {
    const html = renderSeats({
      projects: [{
        name: 'Admin-Claude',
        engine: { id: 'claude', name: 'Claude' },
        model: 'claude-opus-5-5',
        session: { active: true, wrapping: null }
      }]
    });
    const chip = chipFor(html, 'admin-claude');
    assert.match(chip, /CC/, 'the compact engine code must be visible');
    assert.match(chip, /aria-label="Admin-Claude: live, engine claude \(claude-opus-5-5\)"/);
    assert.match(chip, /Admin-Claude's live session \(Admin-Claude: live, engine claude \(claude-opus-5-5\)\)/,
      'the title must carry the same facts as the aria-label, not just the generic "Open ..." text');
  });

  it('never reads session.idle — the real GET /api/projects payload (lib/projects.js#_liveSession) has no such field, unlike the unrelated GET /api/sessions/:project/status shape', () => {
    // A project row carrying a session.idle value a real card payload would
    // never have (true, the "no activity" reading) must still render the
    // same live state as one with no idle field at all — proving the badge
    // does not key its status on a field this payload cannot supply.
    const html = renderSeats({
      projects: [{ name: 'Admin-Codex', engine: { id: 'codex' }, model: null, session: { active: true, idle: true, wrapping: null } }]
    });
    assert.match(chipFor(html, 'admin-codex'), /aria-label="Admin-Codex: live, engine codex"/);
  });

  it('no active session renders offline, never hardcoded live', () => {
    const html = renderSeats({
      projects: [{ name: 'Admin-AGY', engine: { id: 'antigravity' }, model: null, session: null }]
    });
    const chip = chipFor(html, 'admin-agy');
    assert.match(chip, /AG/);
    assert.match(chip, /aria-label="Admin-AGY: offline, engine antigravity"/);
  });

  it('a seat with no project row at all (never provisioned) is distinguished from a provisioned-but-offline one', () => {
    const html = renderSeats({ projects: [] });
    const chip = chipFor(html, 'admin-grok');
    assert.match(chip, /aria-label="Admin-Grok: not yet started, no engine selected"/);
  });

  it('a wrap in progress renders as a distinct, non-error state', () => {
    const html = renderSeats({
      projects: [{
        name: 'Admin-Claude', engine: { id: 'claude' }, model: null,
        session: { active: true, idle: false, wrapping: { stale: false } }
      }]
    });
    assert.match(chipFor(html, 'admin-claude'), /aria-label="Admin-Claude: wrapping, engine claude"/);
  });

  it('a wedged (stale) wrap renders as an error, not as ordinary wrapping', () => {
    const html = renderSeats({
      projects: [{
        name: 'Admin-Claude', engine: { id: 'claude' }, model: null,
        session: { active: true, idle: false, wrapping: { stale: true } }
      }]
    });
    assert.match(chipFor(html, 'admin-claude'), /aria-label="Admin-Claude: wrap stalled, engine claude"/);
  });

  it('an unreachable read (active===null) renders as a non-color-only "status unknown", not as live or offline', () => {
    const html = renderSeats({
      projects: [{ name: 'Admin-Claude', engine: { id: 'claude' }, model: null, session: { active: null } }]
    });
    assert.match(chipFor(html, 'admin-claude'), /aria-label="Admin-Claude: status unknown, engine claude"/);
  });

  it('Admin-Advisor is read from advisorStatus, never from the projects list (it has no project row)', () => {
    const html = renderSeats({
      projects: [],
      advisorStatus: { exists: true, settings: { resolvedEngine: 'grok', model: 'grok-5' } }
    });
    const chip = chipFor(html, 'admin-advisor');
    assert.match(chip, /GK/);
    assert.match(chip, /aria-label="Admin-Advisor: live, engine grok \(grok-5\)"/);
  });

  it('Admin-Advisor before its one-shot status read has landed renders honestly offline, not a guess', () => {
    const html = renderSeats({ projects: [] }); // no advisorStatus set yet
    assert.match(chipFor(html, 'admin-advisor'), /aria-label="Admin-Advisor: offline, no engine selected"/);
  });

  it('Admin-Advisor shows the real resolvedEngine, never the raw stored pin (#3541 Dual-PRR: a pin alone can name an engine that cannot actually run)', () => {
    const html = renderSeats({
      projects: [],
      // The real GET /api/advisor/status now carries BOTH: `engine` is the
      // operator's raw, possibly-uninstallable pin; `resolvedEngine` is what
      // `_resolveAdvisorEngineId` actually judged would run. The badge must
      // read the second, never the first.
      advisorStatus: { exists: true, settings: { engine: 'codex', resolvedEngine: 'claude', model: null } }
    });
    const chip = chipFor(html, 'admin-advisor');
    assert.match(chip, /CC/, 'the badge must show the engine that would actually run (claude), not the unusable pin (codex)');
    assert.match(chip, /aria-label="Admin-Advisor: live, engine claude"/);
  });

  it('an unknown engine id falls back to its own first two letters, never a blank badge', () => {
    const html = renderSeats({
      projects: [{ name: 'Admin-Claude', engine: { id: 'futureengine' }, model: null, session: { active: true, idle: true } }]
    });
    assert.match(chipFor(html, 'admin-claude'), />FU</);
  });

  it('Admin-PM (the lead chip) also gets the badge, from its own GET /api/master/status reading', () => {
    const html = renderSeats({ projects: [] }, { exists: true, settings: { resolvedEngine: 'claude' } });
    const chip = chipFor(html, 'admin-pm');
    assert.match(chip, /CC/);
    assert.match(chip, /aria-label="Admin-Master: live, engine claude"/);
  });

  it('Admin-PM renders with no badge at all when a caller has not passed masterInfo (backward compatible)', () => {
    const html = renderSeats({ projects: [] }); // no masterInfo argument
    const chip = chipFor(html, 'admin-pm');
    assert.doesNotMatch(chip, /master-seat-chip-badge/);
    assert.equal(chip, '<button type="button" class="master-seat-chip master-seat-chip-live master-seat-chip-lead" '
      + 'data-seat="admin-pm" aria-pressed="false">Admin-Master</button>');
  });
});

/**
 * A DOM element stub covering what `refreshMasterDot`/`refreshAdvisorDot`
 * touch beyond the two seat rows (the low-context banner, the header dots)
 * — a settable `textContent`/`classList`, nothing more.
 * @returns {object}
 */
function makeStubElement() {
  const classSet = new Set();
  return {
    textContent: '',
    classList: {
      add: (c) => classSet.add(c), remove: (c) => classSet.delete(c),
      contains: (c) => classSet.has(c), toggle: (c, on) => (on ? classSet.add(c) : classSet.delete(c))
    }
  };
}

/**
 * A seat-row stub recording whatever is assigned to `innerHTML`, with a
 * `querySelectorAll` real enough for `paint()`'s own listener-binding pass
 * to run without throwing (nothing in this suite clicks a chip).
 * @returns {{innerHTML: string}}
 */
function makeLiveRow() {
  return { innerHTML: '', querySelectorAll: () => [] };
}

/**
 * Build a sandbox running the REAL `refreshMasterDot`/`refreshAdvisorDot`/
 * `repaintAdminFleetSeats`/`renderProjects`-trigger sequence (#3541 PRR-B),
 * against a test-controlled `api()` and a SHARED, mutable `state` — the
 * thing a pre-populated call to `renderMasterUtilitySeats` alone cannot
 * prove: that the seat row actually REACTS when `state.projects` or
 * `state.advisorStatus` arrive AFTER its first paint, the real page's own
 * timing (both one-shot fetches race the first `loadProjects()` at load).
 * @param {object} apiResponses - `{'/api/master/status': obj, '/api/advisor/status': obj}`.
 * @returns {{state: object, rows: {master: object, advisor: object}, run: object}}
 *   `run` carries the lifted, callable `refreshMasterDot`/`refreshAdvisorDot`/
 *   `repaintAdminFleetSeats`.
 */
function buildInitSandbox(apiResponses) {
  const rows = { master: makeLiveRow(), advisor: makeLiveRow() };
  const els = {
    masterUtilitySeatsRow: rows.master,
    advisorUtilitySeatsRow: rows.advisor,
    masterLowContextBanner: makeStubElement(),
    masterLowContextText: makeStubElement()
  };
  const state = { projects: [] }; // #3541 PRR-B: deliberately empty, as at real page load before the first loadProjects().
  const noopBar = { loadModel() {}, setAccess() {}, setMedusa() {}, setStatus() {}, setError() {}, loadAccess() {} };
  const fetchCounts = {};
  const sandbox = {
    console,
    document: { getElementById: (id) => els[id] || null },
    state,
    esc,
    api: async (url) => { fetchCounts[url] = (fetchCounts[url] || 0) + 1; return apiResponses[url] || null; },
    masterBar: noopBar,
    advisorBar: noopBar,
    toggleMaster: () => {}, toggleAdvisor: () => {},
    apiMutate: async () => null,
    window: { tcAdvisorRead: () => ({ why: null, remedy: null }) },
    attachAdvisorFrame: () => {}, startAdvisorChat: () => {},
    attachMasterFrame: () => {}
  };
  sandbox.window.location = { href: '' };
  vm.createContext(sandbox);

  const script = [
    liftDeclaration(UI_SRC, 'function setMasterStatus(status, text, showRetry)'),
    liftDeclaration(UI_SRC, 'function setAdvisorStatus(status, text)'),
    liftDeclaration(UI_SRC, 'function repaintAdminFleetSeats()'),
    liftDeclaration(UI_SRC, 'async function refreshMasterDot()'),
    liftDeclaration(UI_SRC, 'async function refreshAdvisorDot()'),
    liftDeclaration(UI_SRC, 'async function ensureAdvisorAttached()'),
    liftDeclaration(UI_SRC, 'async function ensureMasterAttached()'),
    liftDeclaration(UI_SRC, 'function onMasterKilled()'),
    liftDeclaration(UI_SRC, 'function onAdvisorKilled()'),
    'this.__run = { refreshMasterDot, refreshAdvisorDot, repaintAdminFleetSeats, ensureAdvisorAttached, ensureMasterAttached, onMasterKilled, onAdvisorKilled };'
  ].join('\n');
  vm.runInContext(script, sandbox);

  return { state, rows, run: sandbox.__run, fetchCounts };
}

describe('#3541 PRR-B — the seat row reacts when data arrives AFTER its first paint, not only at it', () => {
  const MASTER_STATUS = {
    exists: true,
    settings: { resolvedEngine: 'claude' },
    adminFleet: { utilitySeats: SEATS.filter((s) => s.key !== 'admin-pm') }
  };
  const ADVISOR_STATUS = { exists: true, settings: { resolvedEngine: 'grok', model: 'grok-5' } };

  it('a real utility seat painted "not yet started" (state.projects still empty) updates once project data arrives — without a second /api/master/status fetch', async () => {
    const { state, rows, run, fetchCounts } = buildInitSandbox({
      '/api/master/status': MASTER_STATUS,
      '/api/advisor/status': ADVISOR_STATUS
    });

    // Page-load race: refreshMasterDot's own one-shot paint runs first,
    // before loadProjects() has resolved.
    await run.refreshMasterDot();
    assert.match(chipFor(rows.master.innerHTML, 'admin-claude'), /not yet started/,
      'the first paint, with no project data yet, must say so honestly — not guess a status');
    assert.equal(fetchCounts['/api/master/status'], 1);

    // loadProjects() resolves later and assigns state.projects directly
    // (the real landing.js#loadProjects does exactly this before calling
    // renderProjects()); renderProjects() itself calls
    // repaintAdminFleetSeats() as its very first line (#3541 PRR-B fix) —
    // a plain, synchronous, no-fetch call, exercised directly here.
    state.projects = [{ name: 'Admin-Claude', engine: { id: 'claude' }, model: null, session: { active: true, wrapping: null } }];
    run.repaintAdminFleetSeats();

    assert.match(chipFor(rows.master.innerHTML, 'admin-claude'), /aria-label="Admin-Claude: live, engine claude"/,
      'once state.projects carries the real row, the SAME rendered chip must reflect it — not stay stuck on the stale first paint');
    assert.equal(fetchCounts['/api/master/status'], 1,
      'repaintAdminFleetSeats must re-render from already-cached data, never issue a second /api/master/status fetch');
  });

  it('Admin-Advisor painted "offline" before its own one-shot status read updates once that read lands', async () => {
    const { rows, run } = buildInitSandbox({
      '/api/master/status': MASTER_STATUS,
      '/api/advisor/status': ADVISOR_STATUS
    });

    await run.refreshMasterDot(); // state.advisorStatus does not exist yet
    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: offline, no engine selected"/);

    await run.refreshAdvisorDot(); // sets state.advisorStatus, then repaints itself (#3541 PRR-B fix)
    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: live, engine grok \(grok-5\)"/,
      'the same rendered chip must pick up the advisor status once it actually arrives');
  });

  it('repaintAdminFleetSeats is a safe no-op before refreshMasterDot has ever run', () => {
    const { run } = buildInitSandbox({});
    assert.doesNotThrow(() => run.repaintAdminFleetSeats());
  });

  it('a successful Advisor ensure/launch repaints the seat badge too, from the real engine the launch reports — not only the one-shot status read', async () => {
    const { rows, run } = buildInitSandbox({
      '/api/master/status': MASTER_STATUS,
      '/api/advisor/status': { exists: false, settings: { resolvedEngine: null } }, // not yet running, honestly
      '/api/advisor/launch': { created: true, engine: 'antigravity' } // the real, resolved engine the launch actually started
    });

    await run.refreshMasterDot();
    await run.refreshAdvisorDot(); // offline before the operator ever opens the panel
    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: offline, no engine selected"/);

    await run.ensureAdvisorAttached(); // the operator opens the panel; this is the real ensure/launch action
    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: live, engine antigravity"/,
      'a successful ensure/launch must update the SAME rendered chip immediately, from the engine the launch itself reports');
  });

  it('a late-resolving, already-in-flight pre-launch status GET must NOT roll back a newer, already-applied ensure/launch (#3541 Dual-PRR REVISE round 2)', async () => {
    // Deferred (manually resolvable) promises, so the test controls the
    // exact resolution ORDER rather than relying on timing — the real race:
    // GET /api/advisor/status starts first (page load) but resolves LAST
    // (the operator's click-driven launch outruns it).
    let resolveStatusGet;
    const statusGetPromise = new Promise((resolve) => { resolveStatusGet = resolve; });

    const { rows, run } = buildInitSandbox({
      '/api/master/status': MASTER_STATUS,
      '/api/advisor/status': statusGetPromise, // pending — not yet resolved
      '/api/advisor/launch': { created: true, engine: 'antigravity' }
    });

    await run.refreshMasterDot();
    const staleGetSettled = run.refreshAdvisorDot(); // started, but its own GET is still pending

    // The operator's click wins the race — its own fetch (a plain resolved
    // value, not deferred) completes and applies immediately.
    await run.ensureAdvisorAttached();
    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: live, engine antigravity"/,
      'the launch must have already applied before the stale GET ever resolves');

    // NOW the earlier, slower GET finally resolves — with pre-launch data
    // that, uncorrected, would read as a rollback to offline.
    resolveStatusGet({ exists: false, settings: { resolvedEngine: null } });
    await staleGetSettled;

    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: live, engine antigravity"/,
      'a pre-launch GET that resolves AFTER a newer, already-applied launch must be ignored, not roll the badge back to offline');
  });

  it('a successful Admin-PM ensure repaints its own lead-chip badge too, offline -> live, from the ensure response\'s own resolved engine (#3541 Dual-PRR R4)', async () => {
    const OFFLINE_MASTER_STATUS = {
      exists: false,
      settings: { resolvedEngine: null },
      adminFleet: { utilitySeats: SEATS.filter((s) => s.key !== 'admin-pm') }
    };
    const { rows, run } = buildInitSandbox({
      '/api/master/status': OFFLINE_MASTER_STATUS,
      '/api/master/ensure': { created: true, engine: 'claude' } // the real, resolved engine ensureMasterSession confirmed
    });

    await run.refreshMasterDot();
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: offline, no engine selected"/);

    await run.ensureMasterAttached();
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude"/,
      'a successful ensure must update the SAME rendered lead chip immediately, from the engine the ensure itself confirmed');
  });

  // #3541 R15: `onMasterKilled`/`onAdvisorKilled` are the CONSUMER half of
  // a cross-car split — the provider call site (public/api-helper.js's
  // `killMaster`/`killAdvisor` calling `deps.onKilled()` on a confirmed
  // kill) is W1-A's own, landing separately, so the real bar-driven
  // integration cannot be exercised yet. These prove the callback's own
  // state mutation directly, the same way a reviewer can verify a function
  // is correct before its only caller exists.
  it('onMasterKilled re-reads real backend status rather than synthesizing one — exists:false, but the still-configured engine survives, not nulled', async () => {
    // A mutable response map: after the kill, the NEXT `GET
    // /api/master/status` answers with the real post-kill shape — not
    // running, but the operator's engine pin is untouched (a kill changes
    // liveness, never the stored configuration).
    const apiResponses = {
      '/api/master/status': MASTER_STATUS,
      '/api/advisor/status': { exists: false, settings: { resolvedEngine: null } }
    };
    const { rows, run, fetchCounts } = buildInitSandbox(apiResponses);
    await run.refreshMasterDot();
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude"/);
    assert.equal(fetchCounts['/api/master/status'], 1);

    apiResponses['/api/master/status'] = {
      exists: false, settings: { resolvedEngine: 'claude' }, adminFleet: MASTER_STATUS.adminFleet
    };
    await run.onMasterKilled();
    assert.equal(fetchCounts['/api/master/status'], 2,
      'onMasterKilled must trigger a REAL re-read, not synthesize the new state itself');
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: offline, engine claude"/,
      'offline now, but the configured engine must survive the kill — never nulled out by this function itself');
  });

  it('onAdvisorKilled re-reads real backend status rather than synthesizing one — exists:false, but the still-configured engine survives, not nulled', async () => {
    const apiResponses = {
      '/api/master/status': MASTER_STATUS,
      '/api/advisor/status': { exists: true, settings: { resolvedEngine: 'grok', model: 'grok-5' } }
    };
    const { rows, run, fetchCounts } = buildInitSandbox(apiResponses);
    await run.refreshMasterDot();
    await run.refreshAdvisorDot();
    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: live, engine grok \(grok-5\)"/);
    assert.equal(fetchCounts['/api/advisor/status'], 1);

    apiResponses['/api/advisor/status'] = { exists: false, settings: { resolvedEngine: 'grok', model: 'grok-5' } };
    await run.onAdvisorKilled();
    assert.equal(fetchCounts['/api/advisor/status'], 2,
      'onAdvisorKilled must trigger a REAL re-read, not synthesize the new state itself');
    assert.match(chipFor(rows.master.innerHTML, 'admin-advisor'), /aria-label="Admin-Advisor: offline, engine grok \(grok-5\)"/,
      'offline now, but the configured engine/model must survive the kill — never nulled out by this function itself');
  });

  it('onMasterKilled\'s refresh is still generation-guarded against a stale concurrent read (#3541 R15)', async () => {
    // The exact mechanism this relies on is already proven for the plain
    // Advisor launch-vs-stale-GET pair above; this confirms `onMasterKilled`
    // genuinely goes through `refreshMasterDot` (and so inherits that same
    // protection) rather than a parallel, unguarded path — real race: an
    // earlier, slower `refreshMasterDot()` call (e.g. page load) is still
    // in flight when a kill happens and triggers its own, faster call.
    let resolveSlowGet;
    const apiResponses = {
      '/api/master/status': new Promise((resolve) => { resolveSlowGet = resolve; })
    };
    const { rows, run } = buildInitSandbox(apiResponses);

    const firstCallSettled = run.refreshMasterDot(); // page-load call, still pending on the slow promise above

    // The kill's own, later-started read answers fast (already resolved,
    // not deferred) and must win.
    apiResponses['/api/master/status'] = {
      exists: false, settings: { resolvedEngine: 'claude' }, adminFleet: MASTER_STATUS.adminFleet
    };
    await run.onMasterKilled();
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: offline, engine claude"/,
      'the kill\'s own fresh read must apply immediately');

    // NOW the earlier, slower page-load call finally resolves — with LIVE
    // data that, uncorrected, would read as a rollback past the kill.
    resolveSlowGet(MASTER_STATUS);
    await firstCallSettled;
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: offline, engine claude"/,
      'a slower, earlier call must not overwrite the newer kill-triggered read that already finished, even when it resolves with live data');
  });
});

describe('#3541 PRR-B R5 — an Admin-PM ensure that wins the ticket before the startup status read ever resolves', () => {
  const FLEET = { utilitySeats: SEATS.filter((s) => s.key !== 'admin-pm') };
  // What the page-load read saw: the Master not yet running.
  const STALE_PRE_ENSURE_STATUS = { exists: false, settings: { resolvedEngine: null, model: null }, adminFleet: FLEET };
  // What a read taken AFTER the ensure sees: live, with the real resolved engine and model.
  const POST_ENSURE_STATUS = { exists: true, settings: { resolvedEngine: 'claude', model: 'claude-opus-5-5' }, adminFleet: FLEET };
  const ADMIN_CLAUDE_LIVE = { name: 'Admin-Claude', engine: { id: 'claude' }, model: null, session: { active: true, wrapping: null } };

  /**
   * Let the not-awaited, ensure-triggered `refreshMasterDot()` (and anything
   * it awaits on an already-resolved value) run to completion.
   * @returns {Promise<void>}
   */
  function flush() {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /**
   * Assert both Admin Fleet rows are rendered (never left empty) and agree.
   * @param {{master: object, advisor: object}} rows
   * @returns {void}
   */
  function assertRowsPopulated(rows) {
    assert.notEqual(rows.master.innerHTML, '', 'the Admin-PM panel\'s fleet row must not be left empty');
    assert.notEqual(rows.advisor.innerHTML, '', 'the Advisor panel\'s fleet row must not be left empty');
    assert.equal(rows.advisor.innerHTML, rows.master.innerHTML, 'both rows render the same switcher');
  }

  it('ensure completes FIRST, the old startup GET resolves LAST with stale offline liveness — both rows render the live post-ensure status with the backend\'s resolved engine and model', async () => {
    let resolveStartupGet;
    const apiResponses = {
      '/api/master/status': new Promise((resolve) => { resolveStartupGet = resolve; }), // the startup read, pending
      '/api/master/ensure': { created: true, engine: 'claude' }
    };
    const { state, rows, run, fetchCounts } = buildInitSandbox(apiResponses);
    state.projects = [ADMIN_CLAUDE_LIVE];

    const startupSettled = run.refreshMasterDot(); // page load: its GET is still in flight

    // Any read taken from here on is post-ensure.
    apiResponses['/api/master/status'] = POST_ENSURE_STATUS;
    await run.ensureMasterAttached(); // the operator opens Admin-PM before the startup GET answers
    await flush();

    assertRowsPopulated(rows);
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude \(claude-opus-5-5\)"/,
      'an ensure that finds the row never rendered must obtain a fresh, post-ensure status read that fills it in');
    assert.equal(fetchCounts['/api/master/status'], 2, 'exactly one fresh read beyond the startup one');

    // NOW the startup read finally resolves, with pre-ensure "offline" data.
    resolveStartupGet(STALE_PRE_ENSURE_STATUS);
    await startupSettled;

    assertRowsPopulated(rows);
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude \(claude-opus-5-5\)"/,
      'the stale startup read must never revert the lead chip to offline');
    assert.match(chipFor(rows.master.innerHTML, 'admin-claude'), /aria-label="Admin-Claude: live, engine claude"/,
      'the utility seats render their real data too, not an empty row');
    assert.equal(state._masterSeatInfo.exists, true, 'the cached liveness is still the post-ensure one');
    assert.equal(state._masterSeatInfo.settings.model, 'claude-opus-5-5');
  });

  it('the stale startup GET resolves while the ensure-triggered fresh read is still in flight — it fills the rows from the ensure\'s own liveness, never from its own stale reading', async () => {
    let resolveStartupGet;
    let resolveFreshGet;
    const apiResponses = {
      '/api/master/status': new Promise((resolve) => { resolveStartupGet = resolve; }),
      '/api/master/ensure': { created: true, engine: 'claude' }
    };
    const { state, rows, run } = buildInitSandbox(apiResponses);

    const startupSettled = run.refreshMasterDot();
    apiResponses['/api/master/status'] = new Promise((resolve) => { resolveFreshGet = resolve; });
    await run.ensureMasterAttached();
    assert.equal(rows.master.innerHTML, '', 'nothing has rendered the row yet: both reads are still pending');

    resolveStartupGet(STALE_PRE_ENSURE_STATUS);
    await startupSettled;
    assertRowsPopulated(rows);
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude"/,
      'the superseded read initializes the row but paints the newer ensure\'s liveness, not its own offline one');
    assert.equal(state._masterSeatInfo.exists, true, 'the stale read must not overwrite the cached post-ensure liveness');

    resolveFreshGet(POST_ENSURE_STATUS);
    await flush();
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude \(claude-opus-5-5\)"/,
      'the fresh post-ensure read then completes the badge with the backend\'s resolved model');
  });

  it('a startup status read that FAILED leaves the row unrendered — a later successful ensure still populates it from a fresh read', async () => {
    const apiResponses = {
      '/api/master/status': null, // api() answers null on a failed read
      '/api/master/ensure': { created: false, engine: 'claude' }
    };
    const { rows, run, fetchCounts } = buildInitSandbox(apiResponses);

    await run.refreshMasterDot();
    assert.equal(rows.master.innerHTML, '', 'a failed read renders nothing, honestly');

    apiResponses['/api/master/status'] = POST_ENSURE_STATUS;
    await run.ensureMasterAttached();
    await flush();
    assertRowsPopulated(rows);
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude \(claude-opus-5-5\)"/);
    assert.equal(fetchCounts['/api/master/status'], 2);
  });

  it('an ensure with no startup status read at all (it never ran) populates the row from a fresh read', async () => {
    const { rows, run, fetchCounts } = buildInitSandbox({
      '/api/master/status': POST_ENSURE_STATUS,
      '/api/master/ensure': { created: true, engine: 'claude' }
    });
    await run.ensureMasterAttached();
    await flush();
    assertRowsPopulated(rows);
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude \(claude-opus-5-5\)"/);
    assert.equal(fetchCounts['/api/master/status'], 1);
  });

  it('superseded startup GET resolves FIRST (row shape only), ensure POST resolves SECOND — a fresh authoritative read still completes both rows with the live engine AND the configured model (Arc R6)', async () => {
    let resolveStartupGet;
    let resolveEnsure;
    const apiResponses = {
      '/api/master/status': new Promise((resolve) => { resolveStartupGet = resolve; }),
      '/api/master/ensure': new Promise((resolve) => { resolveEnsure = resolve; })
    };
    const { state, rows, run, fetchCounts } = buildInitSandbox(apiResponses);
    state.projects = [ADMIN_CLAUDE_LIVE];

    const startupSettled = run.refreshMasterDot(); // generation N, GET pending
    const ensureSettled = run.ensureMasterAttached(); // generation N+1, POST pending

    // The superseded startup GET lands first: it may cache the row's shape,
    // but neither its offline liveness nor its model.
    resolveStartupGet(STALE_PRE_ENSURE_STATUS);
    await startupSettled;
    assertRowsPopulated(rows);
    assert.equal(state._masterSeatInfo, undefined, 'a superseded read must not cache any liveness or model fact');

    // Any read taken from here on is post-ensure; then the ensure succeeds
    // with exists + resolvedEngine only.
    apiResponses['/api/master/status'] = POST_ENSURE_STATUS;
    resolveEnsure({ created: true, engine: 'claude' });
    await ensureSettled;
    await flush();

    assert.equal(fetchCounts['/api/master/status'], 2,
      'a rendered row whose model was never read must still get the fresh post-ensure status read');
    assertRowsPopulated(rows);
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude \(claude-opus-5-5\)"/,
      'both rows show the live resolved engine AND the configured model, never engine-only indefinitely');
    assert.match(chipFor(rows.master.innerHTML, 'admin-claude'), /aria-label="Admin-Claude: live, engine claude"/);
    assert.equal(state._masterSeatInfo.settings.model, 'claude-opus-5-5');
  });

  it('an ensure on an already-rendered row repaints from cache and issues no extra status read', async () => {
    const { rows, run, fetchCounts } = buildInitSandbox({
      '/api/master/status': STALE_PRE_ENSURE_STATUS,
      '/api/master/ensure': { created: true, engine: 'claude' }
    });
    await run.refreshMasterDot();
    await run.ensureMasterAttached();
    await flush();
    assert.match(chipFor(rows.master.innerHTML, 'admin-pm'), /aria-label="Admin-Master: live, engine claude"/);
    assert.equal(fetchCounts['/api/master/status'], 1, 'no fresh read for a row already rendered from a current read: that read\'s model (null here) is already authoritative');
  });
});
