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
      advisorStatus: { exists: true, settings: { engine: 'grok', model: 'grok-5' } }
    });
    const chip = chipFor(html, 'admin-advisor');
    assert.match(chip, /GK/);
    assert.match(chip, /aria-label="Admin-Advisor: live, engine grok \(grok-5\)"/);
  });

  it('Admin-Advisor before its one-shot status read has landed renders honestly offline, not a guess', () => {
    const html = renderSeats({ projects: [] }); // no advisorStatus set yet
    assert.match(chipFor(html, 'admin-advisor'), /aria-label="Admin-Advisor: offline, no engine selected"/);
  });

  it('an unknown engine id falls back to its own first two letters, never a blank badge', () => {
    const html = renderSeats({
      projects: [{ name: 'Admin-Claude', engine: { id: 'futureengine' }, model: null, session: { active: true, idle: true } }]
    });
    assert.match(chipFor(html, 'admin-claude'), />FU</);
  });

  it('Admin-PM (the lead chip) also gets the badge, from its own GET /api/master/status reading', () => {
    const html = renderSeats({ projects: [] }, { exists: true, settings: { engine: 'claude' } });
    const chip = chipFor(html, 'admin-pm');
    assert.match(chip, /CC/);
    assert.match(chip, /aria-label="Admin-PM: live, engine claude"/);
  });

  it('Admin-PM renders with no badge at all when a caller has not passed masterInfo (backward compatible)', () => {
    const html = renderSeats({ projects: [] }); // no masterInfo argument
    const chip = chipFor(html, 'admin-pm');
    assert.doesNotMatch(chip, /master-seat-chip-badge/);
    assert.equal(chip, '<button type="button" class="master-seat-chip master-seat-chip-live master-seat-chip-lead" '
      + 'data-seat="admin-pm" aria-pressed="false">Admin-PM</button>');
  });
});
