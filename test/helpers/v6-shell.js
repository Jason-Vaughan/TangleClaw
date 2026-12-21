'use strict';

/**
 * Shared test-only fixtures for the test/v6-b1-shell-*.test.js files split
 * out of the former test/v6-b1-ui-shell.test.js monolith (#3491): loading
 * the real shipped `public/v6-shell.js` into a fresh vm sandbox, a fake
 * `window`, an in-memory `localStorage` stand-in, a one-call shell mount,
 * and a handful of fixture rows several split files construct a mounted
 * shell or a tree view against.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, withIdParsingInnerHTML } = require('../_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'v6-shell.js'), 'utf8');

/**
 * Load the real shipped module into a fresh sandbox.
 * @returns {object} The sandbox, carrying every `tcV6*`/`tcCreateV6Shell` global.
 */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/**
 * Strip a value returned from the `vm` sandbox down to a plain object/array
 * from THIS realm, via a JSON round-trip. `vm.createContext` gives the
 * sandboxed module its own `Object`/`Array` prototypes, so
 * `assert.deepStrictEqual` (what `assert.deepEqual` is under `node:assert/
 * strict`) refuses a cross-realm object even when every field matches —
 * "same structure but not reference-equal." Every value this file compares
 * with `assert.deepEqual` that came out of the sandbox goes through this
 * first; a plain string/number/boolean round-trips unchanged.
 * @param {*} value
 * @returns {*}
 */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * A minimal, injectable stand-in for `window` — just enough `location.hash`
 * and `hashchange` plumbing for {@link tcCreateV6Shell} to drive itself,
 * plus a generic `dispatch` (#3327) for the window-level
 * 'mouseup'/'pointerup'/'blur' listeners the pointer-selection guard wires
 * here — mirroring the mini-DOM element's own `.dispatch(type)` so a test
 * can fire either the same way. `location.origin` (#3757) defaults to a
 * generic value no existing fixture URL matches, so every pre-existing
 * caller that never passes one is unaffected.
 * @param {string} [initialHash]
 * @param {string} [origin]
 * @returns {object}
 */
function makeFakeWindow(initialHash, origin) {
  let hash = initialHash || '';
  const listeners = {};
  return {
    location: {
      get hash() { return hash; },
      set hash(v) {
        hash = v.startsWith('#') ? v : `#${v}`;
        (listeners.hashchange || []).slice().forEach((fn) => fn());
      },
      origin: origin || 'http://localhost'
    },
    // `syncTabIntoUrl` (public/v6-shell.js) updates the URL via
    // `history.replaceState` specifically so a tab switch fires no
    // `hashchange` (avoiding a re-entrant render) — real `replaceState`
    // still changes what `location.hash` reads back on the NEXT read,
    // which this stub mirrors; without it, `render()`'s own `readHash()`
    // re-parse afterward would see the stale pre-switch hash and silently
    // undo the tab change.
    history: { replaceState(state, title, newHash) { if (typeof newHash === 'string') hash = newHash; } },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    _fireHashChange() { (listeners.hashchange || []).slice().forEach((fn) => fn()); },
    dispatch(type) {
      const fns = listeners[type] || [];
      fns.slice().forEach((fn) => fn({ type }));
      return fns.length > 0;
    }
  };
}



// ── #3046 (Car V622-W1-A): layout, scroll, focus, collapsible drawer and tree nodes ──

/**
 * An in-memory stand-in for `localStorage` (string values, like the real one).
 * @param {object} [seed] - Initial key/value pairs; values are stored as given.
 * @returns {{getItem: Function, setItem: Function, removeItem: Function, data: object}}
 */
function makeStorage(seed) {
  const data = Object.assign(Object.create(null), seed || {});
  return {
    data,
    getItem(key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem(key, value) { data[key] = String(value); },
    removeItem(key) { delete data[key]; }
  };
}

/**
 * Mount a shell on a mini-dom root with an injectable storage.
 * @param {object} [opts] - Extra `tcCreateV6Shell` options, plus `initialHash`.
 * @returns {{shell: object, doc: object, win: object, root: object, G: object}}
 */
function mountShell(opts) {
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  root.id = 'v6ShellRoot';
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  doc._register(root);
  const win = makeFakeWindow((opts && opts.initialHash) || '#/projects/tc-lane');
  const merged = Object.assign({ root, window: win }, opts || {});
  // #3204: tc_v6_selected_groups moved to the tab-scoped `sessionStorage`
  // option. Every caller here that only ever passed one `storage` mock
  // (most of this file, pre-dating that split) keeps working unchanged —
  // the same mock backs both — unless a test explicitly wants two
  // DIFFERENT objects to simulate separate browser tabs.
  if (merged.sessionStorage === undefined && merged.storage !== undefined) merged.sessionStorage = merged.storage;
  const shell = G.tcCreateV6Shell(doc, merged);
  return { shell, doc, win, root, G };
}

const TWO_GROUP_TREE = [
  { id: 'tc-lane', displayName: 'TC-Lane', fleets: [{ id: 'tc-lane', displayName: 'TC-Lane Fleet',
    members: [{ seatId: '11', role: 'TC-Lane-A' }, { seatId: '12', role: 'TC-Lane-PM' }] }] },
  { id: 'medusa', displayName: 'Medusa', fleets: [{ id: 'medusa', displayName: 'Medusa Fleet',
    members: [{ seatId: '21', role: 'Medusa-PM' }] }] }
];



// ── #3046 (Car V622-W1-A): single- and multi-select filters for the sidebar tree ──

const FILTER_PROJECTS = [
  { id: 11, name: 'TC-Lane-A', engine: { id: 'claude' } },
  { id: 12, name: 'TC-Lane-PM', engine: { id: 'codex' } },
  { id: 21, name: 'Medusa-PM', engine: { id: 'claude' } }
];



// ── #3047 (Car V622-W1-A): Project Delegate Chat ──

const LANE_ROWS = [
  { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: { active: true } },
  { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } },
  { id: 14, name: 'TC-Lane-Master', engine: { id: 'claude' } },
  { id: 21, name: 'Medusa-INT', engine: { id: 'claude' } },
  { id: 22, name: 'Medusa-Ops', engine: { id: 'claude' }, session: { active: true } }
];



// ── #3052 (Car V623-W1-A): Above-the-Hood turns from a session's live output ──
// Synthetic pane text per engine, built from the markers #3052 names: no real
// session content is captured into this repo.

const PANES = {
  claude: [
    'When the user wants to wrap up, run the wrap protocol.',
    '### Medusa consumer contract (read docs/CONSUMER-CONTRACT.md)',
    '[TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read.',
    '> ship the release',
    '⏺ I\'ll check the branch first.',
    '⏺ Bash(git status)',
    '  ⎿  On branch main',
    '     nothing to commit',
    '⏺ The branch is clean.',
    '  Should I push it?',
    '╭──────────────────────────────────╮',
    '│ >                                │',
    '╰──────────────────────────────────╯',
    '  ? for shortcuts'
  ],
  codex: [
    'TangleClaw\'d into existence. Reading launch context via tc start next.',
    '› run the tests',
    '• Ran npm test',
    '  └ 12 passing',
    '▸ Thought for 3s',
    '• All 12 tests pass.',
    '⣷ Running command (esc to interrupt)',
    '───────────────────────────',
    '› '
  ],
  antigravity: [
    '❯ fix the button',
    '○ Thought for 4s',
    '● Ran npm test',
    '● Explored 3 files',
    '… 2 more actions …',
    '● Edited public/ui.js',
    'The button now confirms on a second click.',
    'Does that match what you wanted?',
    '❯ ',
    'How\'s the CLI experience so far? (1-5)'
  ],
  aider: [
    '> add a test for the empty case',
    'Tokens: 1.2k sent, 300 received. Cost: $0.01 message.',
    'Applied edit to test/a.test.js',
    'I added a regression test for the empty case.',
    'Commit 1a2b3c4 add empty-case test',
    '> '
  ]
};


module.exports = {
  SRC, loadV6Shell, plain, makeFakeWindow, makeStorage, mountShell,
  TWO_GROUP_TREE, FILTER_PROJECTS, LANE_ROWS, PANES
};
