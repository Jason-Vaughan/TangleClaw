'use strict';

/*
 * #4032 — the phone-first Fleet View shell (Architect ruling A6823-LA-4032,
 * D5 static + mini-DOM checks). Small tier: no spawn, no network, no timers.
 *
 * Static: the two tags' order in index.html; the sheet's only top-level
 * constructs are `@media` blocks on `(max-width: 760px)` and every rule is
 * scoped under `body.v6-shell-active`; sw.js dual-lists both files; cascade
 * pins (specificity at or above the style.css rule each phone rule defeats,
 * the sheet being linked after style.css); no literal z-index number; the
 * 44px floor on every control the sheet styles; the pinned bar contracts
 * untouched; the tier ledgers carry this file.
 *
 * Module: `tcCreatePhoneShell` on `test/_mini-dom.js` with `matchMedia` and
 * `MutationObserver` seams — open/close, Escape, one sheet at a time, the
 * `☰` drawer, badge derivation from the shipped markup shape, matchMedia
 * gating, and the delegated handler surviving a header replacement.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument } = require('./_mini-dom');

const root = (...p) => path.join(__dirname, '..', ...p);
const read = (...p) => fs.readFileSync(root(...p), 'utf8');
/**
 * This change's changelog entry: its fragment while it waits for a release, and
 * the same entry in `CHANGELOG.md` once a release has compiled and deleted it.
 * @returns {string}
 */
function changelogEntry() {
  const fragment = ['changelog.d', '4032.phone-first-fleet-view-shell.added.md'];
  if (fs.existsSync(root(...fragment))) return read(...fragment);
  const entries = read('CHANGELOG.md').split(/^(?=- |#)/m).filter((entry) => entry.startsWith('- **Fleet View has a phone-first shell'));
  assert.equal(entries.length, 1, 'the entry is a waiting fragment or in CHANGELOG.md, once');
  return entries[0];
}
const stripCss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '');

const SHEET_RAW = read('public', 'v6-phone-shell.css');
const SHEET = stripCss(SHEET_RAW);
const STYLE = stripCss(read('public', 'style.css'));
const INDEX = read('public', 'index.html');
const SW = read('public', 'sw.js');
const MODULE = read('public', 'v6-phone-shell.js');
const PHONE_QUERY = '(max-width: 760px)';

/**
 * Collapse the innermost `{…}` blocks of a stylesheet into a marker, once per
 * nesting level, so the text that remains is the sheet's top level — a
 * regular expression, never a brace counter (test/lift-helper.test.js).
 * @param {string} css - Comment-stripped CSS.
 * @param {number} levels
 * @returns {string}
 */
function collapse(css, levels) {
  let out = css;
  for (let i = 0; i < levels; i++) out = out.replace(/\{[^{}]*\}/g, '§');
  return out;
}

/**
 * Every `selector { decls }` rule inside the sheet's media blocks.
 * @returns {Array<{selectors: string[], decls: Record<string, string>, raw: string}>}
 */
function sheetRules() {
  const rules = [];
  const mediaRe = /@media[^{]*\{((?:[^{}]*\{[^{}]*\})*[^{}]*)\}/g;
  let m;
  while ((m = mediaRe.exec(SHEET))) {
    const body = m[1];
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let r;
    while ((r = ruleRe.exec(body))) {
      const selectors = r[1].split(',').map((s) => s.trim()).filter(Boolean);
      const decls = {};
      for (const d of r[2].split(';')) {
        const idx = d.indexOf(':');
        if (idx === -1) continue;
        decls[d.slice(0, idx).trim()] = d.slice(idx + 1).trim();
      }
      rules.push({ selectors, decls, raw: r[1].trim() });
    }
  }
  return rules;
}
const RULES = sheetRules();

/**
 * The declarations of the sheet's rule for exactly this selector (one entry
 * of a comma list counts).
 * @param {string} selector
 * @returns {Record<string, string>}
 */
function phoneRule(selector) {
  const hits = RULES.filter((r) => r.selectors.includes(selector));
  assert.ok(hits.length > 0, `the phone sheet must have a rule for ${selector}`);
  // Several rules may name one selector (a shared list, then a dedicated
  // block); the later declaration wins, as in the cascade.
  return Object.assign({}, ...hits.map((r) => r.decls));
}

/**
 * CSS specificity as [ids, classes/attributes/pseudo-classes, elements].
 * @param {string} selector
 * @returns {number[]}
 */
function specificity(selector) {
  let s = selector.replace(/::[a-z-]+/g, '');
  s = s.replace(/:(?:not|has|is)\(([^)]*)\)/g, (_, inner) => ` ${inner} `);
  const ids = (s.match(/#[\w-]+/g) || []).length;
  const classes = (s.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) || []).length;
  const elements = (s.replace(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|:[\w-]+/g, ' ').match(/\b[a-z][\w-]*\b/gi) || []).length;
  return [ids, classes, elements];
}

/**
 * Whether `a` is at least as specific as `b`.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {boolean}
 */
function atLeast(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}

/**
 * Whether style.css has a rule for exactly this selector, at column 0 or
 * inside one of its media blocks.
 * @param {string} selector
 * @returns {boolean}
 */
function styleHas(selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\n)\\s*${esc}\\s*(?:,\\s*[^{]*)?\\{`, 'm').test(STYLE);
}

/**
 * The cascade pin: the phone rule exists with these declarations, every
 * style.css rule it defeats still exists, and the phone selector is at least
 * as specific as each (the sheet is linked after style.css, so equal
 * specificity wins by source order).
 * @param {string} selector - The phone sheet's selector.
 * @param {Record<string, string>} expected
 * @param {string[]} defeats - style.css selectors for the same element.
 * @returns {Record<string, string>}
 */
function pin(selector, expected, defeats) {
  const decls = phoneRule(selector);
  for (const [prop, value] of Object.entries(expected)) {
    assert.equal(decls[prop], value, `${selector}: ${prop}`);
  }
  for (const base of defeats) {
    assert.ok(styleHas(base), `style.css must still carry ${base} (the rule ${selector} defeats)`);
    assert.ok(atLeast(specificity(selector), specificity(base)),
      `${selector} (${specificity(selector)}) must be at least as specific as style.css's ${base} (${specificity(base)})`);
  }
  return decls;
}

describe('v6 phone shell (#4032) — static contracts', () => {
  it('(a) index.html links the sheet after /style.css, /tanglelens-stage.css and /beacon.css, and loads the module after /v6-shell.js and /ui.js', () => {
    const at = (needle) => { const i = INDEX.indexOf(needle); assert.ok(i > -1, needle); return i; };
    const sheet = at('href="/v6-phone-shell.css"');
    for (const before of ['href="/style.css"', 'href="/tanglelens-stage.css"', 'href="/beacon.css"']) assert.ok(at(before) < sheet, `${before} precedes the phone sheet`);
    assert.ok(sheet < at('</head>'));
    const module = at('src="/v6-phone-shell.js"');
    for (const before of ['src="/v6-shell.js"', 'src="/ui.js"']) assert.ok(at(before) < module, `${before} precedes the phone module`);
    assert.equal((INDEX.match(/v6-phone-shell\.css/g) || []).length, 1);
    assert.equal((INDEX.match(/v6-phone-shell\.js/g) || []).length, 1);
  });

  it('(b) the sheet\'s only top-level constructs are @media blocks on (max-width: 760px), and every rule is scoped under body.v6-shell-active', () => {
    const top = collapse(SHEET, 2).split('§').map((s) => s.trim()).filter(Boolean);
    assert.ok(top.length >= 1, 'at least one media block');
    for (const construct of top) {
      assert.match(construct, /^@media /, `top-level construct must be @media, got: ${construct.slice(0, 60)}`);
      assert.ok(construct.includes(PHONE_QUERY), `${construct} must name ${PHONE_QUERY}`);
    }
    assert.ok(RULES.length >= 30, `the sheet has its rules (${RULES.length})`);
    for (const rule of RULES) {
      for (const sel of rule.selectors) {
        assert.match(sel, /^body\.v6-shell-active(?:[.\s]|$)/, `every selector is scoped under body.v6-shell-active: ${sel}`);
      }
    }
    assert.doesNotMatch(SHEET, /@import/);
  });

  it('(c) sw.js dual-lists both files: precached in STATIC_ASSETS and network-first in NETWORK_FIRST_PATHS', () => {
    const statics = /const STATIC_ASSETS = \[([\s\S]*?)\n\];/.exec(SW);
    const network = /const NETWORK_FIRST_PATHS = new Set\(\[([\s\S]*?)\n\]\);/.exec(SW);
    assert.ok(statics && network, 'both lists found');
    for (const file of ["'/v6-phone-shell.css'", "'/v6-phone-shell.js'"]) {
      assert.ok(statics[1].includes(file), `STATIC_ASSETS has ${file}`);
      assert.ok(network[1].includes(file), `NETWORK_FIRST_PATHS has ${file}`);
    }
    assert.match(statics[1], /#4032/);
    assert.match(network[1], /#4032/);
  });

  it('(d) cascade pins: each phone rule is at least as specific as the style.css rule it defeats, which still exists', () => {
    pin('body.v6-shell-active .dash-bar', { display: 'flex', 'flex-wrap': 'nowrap', 'min-height': '48px' }, ['.dash-bar', 'body.v6-shell-active .dash-bar']);
    pin('body.v6-shell-active .dash-bar > .dash-brand', { display: 'none' }, ['.dash-brand', 'body.v6-shell-active .dash-bar > .dash-brand']);
    pin('body.v6-shell-active .dash-bar > .dash-actions', { display: 'none' }, ['.dash-actions', 'body.v6-shell-active .dash-bar > .dash-actions']);
    pin('body.v6-shell-active .dash-bar > .v6-chat-header', { display: 'contents' }, ['.v6-chat-header', 'body.v6-shell-active .dash-bar > .v6-chat-header']);
    pin('body.v6-shell-active .dash-bar .v6-chat-identity', { order: '1', 'min-height': '44px' }, ['.v6-chat-identity', 'body.v6-shell-active .dash-bar .v6-chat-identity']);
    pin('body.v6-shell-active .v6-chat-composer', { 'flex-direction': 'row', 'flex-wrap': 'wrap' }, ['.v6-chat-composer']);
    pin('body.v6-shell-active .v6-chat-composer-actions', { 'flex-direction': 'row' }, ['.v6-chat-composer-actions']);
    pin('body.v6-shell-active .v6-workspace-bar', { 'margin-bottom': '4px' }, ['.v6-workspace-bar']);
    pin('body.v6-shell-active .v6-wizard-open--top', { display: 'none' }, ['.v6-wizard-open--top']);
    pin('body.v6-shell-active .v6-chat-pane-resizer', { display: 'none' }, ['.v6-chat-pane-resizer']);
    // The view owns the root's `1fr` row (style.css's phone block auto-places it into the `auto` row).
    pin('body.v6-shell-active .v6-shell-view', { 'grid-row': '2', 'grid-column': '1' }, ['.v6-shell-view']);
    pin('body.v6-shell-active .v6-shell-watermark', { 'grid-row': '3', 'grid-column': '1' }, ['.v6-shell-watermark']);
    pin('body.v6-shell-active .v6-telemetry-header', { 'grid-row': '1', 'grid-column': '1' }, []);
    // The Session sheet's actions row wraps where style.css's phone block
    // scrolls it sideways (#3957): one class more, so it wins outright.
    const actions = 'body.v6-shell-active.v6-phone-session-open .dash-bar .v6-chat-actions';
    pin(actions, { display: 'flex', 'flex-wrap': 'wrap', 'max-width': 'none' }, ['body.v6-shell-active .dash-bar .v6-chat-actions']);
    assert.ok(!atLeast(specificity('body.v6-shell-active .dash-bar .v6-chat-actions'), specificity(actions)), 'strictly more specific than the scrolling rule');
    // Text buttons in the Session sheet keep their label; icon buttons stay 44px square; both over style.css's fixed-square rule.
    pin('body.v6-shell-active.v6-phone-session-open .dash-bar .v6-chat-actions .btn', { width: 'auto', 'min-width': '44px', height: '44px' }, ['body.v6-shell-active .dash-bar .v6-chat-actions .btn']);
    assert.ok(!atLeast(specificity('body.v6-shell-active .dash-bar .v6-chat-actions .btn'), specificity('body.v6-shell-active.v6-phone-session-open .dash-bar .v6-chat-actions .btn')));
    assert.equal(phoneRule('body.v6-shell-active.v6-phone-session-open .dash-bar .v6-chat-actions .v6-chat-icon-btn:not(.v6-chat-toggle-under-hood)').width, '44px');
    assert.equal(phoneRule('body.v6-shell-active.v6-phone-session-open .dash-bar')['align-items'], 'flex-start');
    // `display: contents` on the docked header must not outrank `hidden`.
    const hiddenRule = 'body.v6-shell-active .dash-bar > .v6-chat-header[hidden]';
    assert.equal(phoneRule(hiddenRule).display, 'none');
    assert.ok(!atLeast(specificity('body.v6-shell-active .dash-bar > .v6-chat-header'), specificity(hiddenRule)), 'the [hidden] rule is strictly more specific');
  });

  it('(d′) the open state is fixed on the drawer layer, and the page keeps its place under the bar', () => {
    const open = phoneRule('body.v6-shell-active.v6-phone-menu-open .dash-bar');
    assert.equal(open.position, 'fixed');
    assert.equal(open['max-height'], '88dvh');
    assert.equal(open['overflow-y'], 'auto');
    assert.equal(open['z-index'], 'var(--z-drawer, 300)');
    assert.ok(RULES.some((r) => r.selectors.includes('body.v6-shell-active.v6-phone-session-open .dash-bar') && r.decls.position === 'fixed'));
    assert.match(phoneRule('body.v6-shell-active.v6-phone-menu-open .main-scroll')['padding-top'], /48px/);
    assert.equal(phoneRule('body.v6-shell-active.v6-phone-menu-open .v6-phone-sheet-backdrop')['z-index'], 'var(--z-drawer-backdrop, 290)');
    // App sheet rows: brand first, pills as a two-column grid of 44px targets.
    assert.equal(phoneRule('body.v6-shell-active.v6-phone-menu-open .dash-bar > .dash-brand').order, '3');
    const grid = phoneRule('body.v6-shell-active.v6-phone-menu-open .dash-bar > .dash-actions');
    assert.equal(grid.display, 'grid');
    assert.equal(grid.order, '4');
    assert.match(grid['grid-template-columns'], /repeat\(2,/);
  });

  it('(e) z-index: no literal number, only the drawer tokens', () => {
    assert.doesNotMatch(SHEET, /z-index:\s*-?\d/, 'no literal z-index number');
    const values = [...SHEET.matchAll(/z-index:\s*([^;]+);/g)].map((m) => m[1].trim());
    assert.ok(values.length >= 2);
    for (const v of values) assert.match(v, /^var\(--z-drawer(?:-backdrop)?, (?:300|290)\)$/, v);
    assert.doesNotMatch(SHEET, /--z-modal|--z-toast/);
  });

  it('(f) the 44px floor holds on every control the sheet styles or the module injects', () => {
    const floor = (selector, props) => {
      const d = phoneRule(selector);
      for (const p of props) assert.equal(d[p], '44px', `${selector}: ${p}`);
    };
    floor('body.v6-shell-active .dash-bar > .v6-phone-app-menu', ['min-width', 'min-height', 'width', 'height']);
    floor('body.v6-shell-active .dash-bar .v6-chat-identity', ['min-height']);
    floor('body.v6-shell-active.v6-phone-menu-open .dash-bar > .dash-actions .dash-action', ['min-height']);
    floor('body.v6-shell-active.v6-phone-menu-open .dash-bar > .dash-brand .dash-version', ['min-height', 'min-width']);
    floor('body.v6-shell-active.v6-phone-menu-open .dash-bar > .dash-brand .dash-auth-signout', ['min-height', 'min-width']);
    floor('body.v6-shell-active .v6-workspace-mode', ['min-height']);
    floor('body.v6-shell-active .v6-chat-force-send', ['min-height', 'min-width', 'width']);
    floor('body.v6-shell-active .v6-chat-send-btn', ['min-height']);
    floor('body.v6-shell-active .v6-chat-input', ['min-height']);
    floor('body.v6-shell-active.v6-phone-session-open .dash-bar .v6-chat-actions .v6-chat-medusa-slot > button', ['min-height', 'min-width']);
    // Nothing the sheet styles as a control shrinks below the floor; the
    // status dot (a span) and the badge pseudo-element are the only small boxes.
    for (const rule of RULES) {
      const control = rule.selectors.some((s) => /(?:\.btn|button|\.dash-action|-btn|\.v6-workspace-mode|\.dash-version|\.dash-auth-signout|\.v6-phone-app-menu|\.v6-chat-identity)(?:\s*$|[\s:>,[])/.test(s) && !/::after|\[aria-hidden/.test(s));
      if (!control) continue;
      for (const p of ['min-height', 'height', 'min-width', 'width']) {
        const m = /^(\d+)px$/.exec(rule.decls[p] || '');
        if (m) assert.ok(Number(m[1]) >= 44, `${rule.raw}: ${p} ${rule.decls[p]} is under the 44px floor`);
      }
    }
    const dot = phoneRule('body.v6-shell-active .dash-bar .v6-chat-talking-to > .v6-chat-pill');
    assert.equal(dot.width, '10px');
    assert.equal(dot['font-size'], '0', 'the label stays in the accessibility tree at font-size 0');
  });

  it('(h) the pinned bar contracts stand, and the module never reaches into v6-shell.js', () => {
    const b09 = read('test', 'v6-b1-shell-09.test.js');
    assert.ok(b09.includes("['dash-brand', 'v6-chat-header', 'dash-actions']"), 'dash-bar child order pin (v6-b1-shell-09)');
    const b07 = read('test', 'v6-b1-shell-07.test.js');
    assert.ok(b07.includes('nothing moved out of .dash-actions'), '.dash-actions membership pin (v6-b1-shell-07)');
    assert.doesNotMatch(MODULE, /tcCreateV6Shell|tcV6[A-Z]/, 'no call into v6-shell.js');
    assert.doesNotMatch(MODULE, /\.innerHTML\s*=|cloneNode|insertBefore\(|\.replaceWith\(/, 'no DOM moves or clones');
    assert.doesNotMatch(MODULE, /setTimeout|setInterval/, 'badges follow a MutationObserver, never a timer');
    assert.match(MODULE, /MutationObserver/);
    assert.match(MODULE, /matchMedia/);
    assert.match(MODULE, /'\(max-width: 760px\)'/);
  });

  it('(i) the tier ledgers carry this file in the small tier', () => {
    const tiers = JSON.parse(read('test', 'tiers.json'));
    assert.ok(tiers.small.includes('test/v6-phone-shell.test.js'), 'test/tiers.json small');
    assert.ok(!tiers.medium.includes('test/v6-phone-shell.test.js') && !tiers.large.includes('test/v6-phone-shell.test.js'));
    assert.ok(read('.testament.toml').includes('test/v6-phone-shell.test.js'), '.testament.toml');
  });

  it('the user guide\'s Mobile Tips and the changelog entry describe the shell', () => {
    const guide = read('docs', 'user-guide.md');
    const tips = guide.slice(guide.indexOf('## Mobile Tips'), guide.indexOf('## Troubleshooting'));
    assert.match(tips, /App Menu/);
    assert.match(tips, /760px/);
    const entry = changelogEntry();
    assert.match(entry, /#4032/);
    assert.match(entry, /760px/);
  });
});

// ---------------------------------------------------------------------------
// Module, on the mini DOM.
// ---------------------------------------------------------------------------

/** @returns {Function} `tcCreatePhoneShell` from a sandbox with no document (so nothing auto-mounts). */
function loadModule() {
  const sandbox = { console, queueMicrotask: (fn) => fn() };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(MODULE, sandbox);
  assert.equal(typeof sandbox.tcCreatePhoneShell, 'function');
  assert.equal(sandbox.tcPhoneShell, undefined, 'no document, no auto-mount');
  return sandbox.tcCreatePhoneShell;
}

/** A MutationObserver double whose callbacks the test fires by hand. */
class FakeObserver {
  /** @param {Function} cb */
  constructor(cb) { this.cb = cb; this.targets = []; FakeObserver.instances.push(this); }
  /** @param {object} target @param {object} init */
  observe(target, init) { this.targets.push({ target, init }); }
  disconnect() { this.disconnected = true; }
  /** Fire every live observer, as a redraw would. */
  static fire() { FakeObserver.instances.filter((o) => !o.disconnected).forEach((o) => o.cb([])); }
}
FakeObserver.instances = [];

/**
 * A mini-DOM page shaped like the shipped markup: `.dash-bar` with the
 * docked `☰`, `.dash-brand`, the docked `.v6-chat-header` (identity with
 * name + status pill + rename pencil, actions) and `.dash-actions` (pills
 * with badges, the Master/Advisor dots); a shell root with the chat's
 * Waiting-on YOU count and the composer textarea.
 * @param {object} [o]
 * @returns {object}
 */
function makePage(o) {
  const opt = Object.assign({ shellActive: true, header: true, youCount: 2, ports: 110, groups: 14, audit: 0, masterLive: true, advisorLive: false, drawerOpen: false }, o || {});
  const { doc } = makeDocument([]);
  const docListeners = {};
  doc.addEventListener = (type, fn) => { (docListeners[type] || (docListeners[type] = [])).push(fn); };
  doc.removeEventListener = (type, fn) => { docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn); };
  /** Fire a delegated event at a node, as the browser would after bubbling to the document. */
  doc.fire = (type, target, extra) => {
    const evt = Object.assign({ type, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, extra || {});
    (docListeners[type] || []).slice().forEach((fn) => fn(evt));
    return evt;
  };
  doc.listenerCount = (type) => (docListeners[type] || []).length;
  if (opt.shellActive) doc.body.classList.add('v6-shell-active');

  const el = (tag, cls, id, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (id) { n.id = id; n.setAttribute('id', id); doc._register(n); }
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const bar = el('header', 'dash-bar');
  doc.body.appendChild(bar);
  const toggle = el('button', 'btn btn-secondary btn-small v6-shell-drawer-toggle', 'v6ShellDrawerToggle', '☰');
  toggle.setAttribute('aria-expanded', opt.drawerOpen ? 'true' : 'false');
  bar.appendChild(toggle);
  const brand = el('div', 'dash-brand');
  brand.appendChild(el('button', 'dash-version', 'version', 'v6.8.23'));
  brand.appendChild(el('button', 'dash-auth-signout', 'signOutBtn', 'Sign out'));
  bar.appendChild(brand);
  let header = null;
  const drawHeader = () => {
    const h = el('header', 'v6-chat-header');
    h.appendChild(el('h2', 'v6-detail-title', null, 'Chat'));
    const identity = el('div', 'v6-chat-identity');
    const talking = el('p', 'v6-chat-talking-to');
    talking.appendChild(el('strong', '', null, 'TC-Lane-PM'));
    talking.appendChild(el('span', 'v6-chat-pill is-idle', null, 'Idle'));
    identity.appendChild(talking);
    identity.appendChild(el('button', 'btn btn-secondary btn-small v6-chat-icon-btn', 'v6ChatRename', '✎'));
    h.appendChild(identity);
    const actions = el('div', 'v6-chat-actions');
    actions.appendChild(el('button', 'btn btn-secondary btn-small v6-chat-release-btn', 'v6ChatReleaseHold', 'Release hold'));
    actions.appendChild(el('button', 'btn btn-secondary btn-small v6-chat-start-fleet', 'v6ChatStartFleet', 'Start Fleet'));
    actions.appendChild(el('button', 'btn btn-secondary btn-small v6-chat-icon-btn', 'v6ChatRefresh', '↻'));
    h.appendChild(actions);
    return h;
  };
  if (opt.header) { header = drawHeader(); bar.appendChild(header); }
  const actions = el('div', 'dash-actions');
  const pill = (id, label, badgeId, count) => {
    const b = el('button', 'dash-action', id, label);
    if (badgeId) b.appendChild(el('span', 'dash-badge', badgeId, String(count)));
    return b;
  };
  const master = pill('masterToggle', 'Master');
  master.appendChild(el('span', `master-dot${opt.masterLive ? ' live' : ''}`, 'masterDot'));
  actions.appendChild(master);
  const advisor = pill('advisorToggle', 'Advisor');
  advisor.appendChild(el('span', `master-dot${opt.advisorLive ? ' pending' : ''}`, 'advisorDot'));
  actions.appendChild(advisor);
  actions.appendChild(pill('portsToggle', 'Ports', 'portsCount', opt.ports));
  actions.appendChild(pill('groupsToggle', 'Groups', 'groupsCount', opt.groups));
  actions.appendChild(pill('auditToggle', 'Audit', 'auditIncidentCount', opt.audit));
  actions.appendChild(el('button', 'dash-action dash-gear', 'gearBtn', '⚙'));
  bar.appendChild(actions);

  const shellRoot = el('div', 'v6-shell-root', 'v6ShellRoot');
  doc.body.appendChild(shellRoot);
  let drawerClose = null;
  if (opt.drawerOpen) { drawerClose = el('button', 'btn v6-shell-drawer-close', 'v6ShellDrawerClose', '✕'); shellRoot.appendChild(drawerClose); }
  const panel = el('div', 'v6-waiting-on-panel', 'v6ChatWaitingOn');
  panel.appendChild(el('span', '', 'v6ChatWaitingOnYouCount', String(opt.youCount)));
  shellRoot.appendChild(panel);
  const input = el('textarea', 'v6-chat-input', 'v6ChatInput');
  shellRoot.appendChild(input);

  const mq = {
    matches: opt.phone !== false,
    listeners: [],
    addEventListener(type, fn) { if (type === 'change') this.listeners.push(fn); },
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((f) => f !== fn); },
    set(matches) { this.matches = matches; this.listeners.slice().forEach((fn) => fn({ matches })); }
  };
  const winListeners = {};
  const win = {
    addEventListener(type, fn) { (winListeners[type] || (winListeners[type] = [])).push(fn); },
    removeEventListener(type, fn) { winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn); },
    fire(type) { (winListeners[type] || []).slice().forEach((fn) => fn({ type })); }
  };
  const queries = [];
  const matchMedia = (q) => { queries.push(q); return mq; };
  return { doc, bar, toggle, brand, actions, shellRoot, input, panel, mq, win, queries, matchMedia, drawerClose,
    header: () => bar.querySelector('.v6-chat-header'),
    identity: () => bar.querySelector('.v6-chat-identity'),
    redrawHeader() {
      // What dockChatHeader does every few seconds: a fresh header replaces the docked one.
      const old = bar.querySelector('.v6-chat-header');
      if (old) old.remove();
      const fresh = drawHeader();
      bar.appendChild(fresh);
      return fresh;
    }
  };
}

const attr = (node, name) => { const v = node.getAttribute(name); return v === '' ? null : v; };
const kids = (node) => node.childNodes.map((c) => c.id || c.className);

/**
 * Mount the module on a page with the test seams.
 * @param {object} page
 * @param {object} [extra]
 * @returns {object} The handle.
 */
function mountOn(page, extra) {
  const create = loadModule();
  FakeObserver.instances = [];
  return create(page.doc, Object.assign({ window: page.win, matchMedia: page.matchMedia, MutationObserver: FakeObserver, schedule: (fn) => fn() }, extra || {}));
}

describe('v6 phone shell (#4032) — module on the mini DOM', () => {
  it('mounts: appends its ⋮ button last in .dash-bar, a hidden backdrop to body, gated by matchMedia("(max-width: 760px)")', () => {
    const page = makePage();
    const handle = mountOn(page);
    assert.deepEqual(page.queries, ['(max-width: 760px)']);
    // `.dash-actions` now carries the App sheet's id (`kids` reads ids first); its class is unchanged.
    assert.deepEqual(kids(page.bar), ['v6ShellDrawerToggle', 'dash-brand', 'v6-chat-header', 'v6PhoneAppSheet', 'v6PhoneAppMenu'], 'nothing moved; the menu button is last');
    assert.equal(page.actions.className, 'dash-actions');
    const menu = handle.menuButton();
    assert.equal(menu.hidden, false);
    assert.equal(menu.getAttribute('aria-expanded'), 'false');
    assert.equal(menu.getAttribute('aria-haspopup'), 'true');
    assert.match(menu.getAttribute('aria-label'), /App menu/);
    assert.equal(menu.getAttribute('aria-controls'), 'v6PhoneAppSheet');
    assert.equal(page.actions.id, 'v6PhoneAppSheet', '.dash-actions is the App sheet');
    const backdrop = handle.backdrop();
    assert.equal(backdrop.parentNode, page.doc.body);
    assert.equal(backdrop.hidden, true);
    assert.equal(handle.state(), null);
    assert.ok(FakeObserver.instances.length >= 1, 'a MutationObserver watches the page');
    assert.equal(FakeObserver.instances[0].targets[0].target, page.doc.body);
    assert.equal(page.doc.listenerCount('click'), 1);
    assert.equal(page.doc.listenerCount('keydown'), 1);
    assert.equal(page.doc.listenerCount('focusin'), 1);
  });

  it('marks the docked identity as the Session-sheet opener and names its sheet', () => {
    const page = makePage();
    mountOn(page);
    const id = page.identity();
    assert.equal(id.getAttribute('role'), 'button');
    assert.equal(id.getAttribute('tabindex'), '0');
    assert.equal(id.getAttribute('aria-expanded'), 'false');
    assert.equal(id.getAttribute('aria-controls'), 'v6PhoneSessionSheet');
    assert.equal(page.header().querySelector('.v6-chat-actions').id, 'v6PhoneSessionSheet');
  });

  it('derives the badges from the rendered DOM: ⋮ = non-zero .dash-badge pills + live/pending dots, ☰ = the Waiting-on YOU count', () => {
    const page = makePage({ ports: 110, groups: 14, audit: 0, masterLive: true, advisorLive: false, youCount: 2 });
    const handle = mountOn(page);
    assert.equal(attr(handle.menuButton(), 'data-v6-phone-badge'), '3', 'Ports 110, Groups 14, Master live');
    assert.equal(attr(page.toggle, 'data-v6-phone-badge'), '2');
    // Counts change in place (paintIfChanged): the observer's callback re-reads them.
    page.doc.getElementById('groupsCount').textContent = '0';
    page.doc.getElementById('v6ChatWaitingOnYouCount').textContent = '0';
    page.doc.getElementById('masterDot').className = 'master-dot';
    page.doc.getElementById('advisorDot').className = 'master-dot pending';
    FakeObserver.fire();
    assert.equal(attr(handle.menuButton(), 'data-v6-phone-badge'), '2', 'Ports 110, Advisor pending');
    assert.equal(attr(page.toggle, 'data-v6-phone-badge'), null, 'zero shows no badge');
    const quiet = makePage({ ports: 0, groups: 0, audit: 0, masterLive: false, youCount: 0 });
    const q = mountOn(quiet);
    assert.equal(attr(q.menuButton(), 'data-v6-phone-badge'), null);
    assert.equal(attr(quiet.toggle, 'data-v6-phone-badge'), null);
  });

  it('⋮ opens and closes the App sheet with the body class, aria-expanded and the backdrop; focus returns on close', () => {
    const page = makePage();
    const handle = mountOn(page);
    const menu = handle.menuButton();
    const evt = page.doc.fire('click', menu);
    assert.equal(evt.defaultPrevented, true);
    assert.equal(handle.state(), 'menu');
    assert.ok(page.doc.body.classList.contains('v6-phone-menu-open'));
    assert.ok(!page.doc.body.classList.contains('v6-phone-session-open'));
    assert.equal(menu.getAttribute('aria-expanded'), 'true');
    assert.equal(page.identity().getAttribute('aria-expanded'), 'false');
    assert.equal(handle.backdrop().hidden, false);
    page.doc.fire('click', menu);
    assert.equal(handle.state(), null);
    assert.ok(!page.doc.body.classList.contains('v6-phone-menu-open'));
    assert.equal(menu.getAttribute('aria-expanded'), 'false');
    assert.equal(handle.backdrop().hidden, true);
    assert.equal(page.doc.activeElement, menu, 'focus returned to the opener');
  });

  it('the identity opens the Session sheet (a tap on the name), but a control inside it keeps its own click', () => {
    const page = makePage();
    const handle = mountOn(page);
    const name = page.identity().querySelector('strong');
    page.doc.fire('click', name);
    assert.equal(handle.state(), 'session');
    assert.ok(page.doc.body.classList.contains('v6-phone-session-open'));
    assert.equal(page.identity().getAttribute('aria-expanded'), 'true');
    assert.equal(handle.menuButton().getAttribute('aria-expanded'), 'false');
    const pencil = page.doc.getElementById('v6ChatRename');
    const evt = page.doc.fire('click', pencil);
    assert.equal(evt.defaultPrevented, false, 'the pencil keeps its click');
    assert.equal(handle.state(), 'session', 'and the sheet did not toggle');
    page.doc.fire('click', name);
    assert.equal(handle.state(), null);
    assert.equal(page.doc.activeElement, page.identity());
  });

  it('at most one of App sheet, Session sheet and ☰ drawer is open: opening one closes the others', () => {
    const page = makePage();
    const handle = mountOn(page);
    page.doc.fire('click', handle.menuButton());
    page.doc.fire('click', page.identity().querySelector('strong'));
    assert.equal(handle.state(), 'session');
    assert.ok(!page.doc.body.classList.contains('v6-phone-menu-open'));
    assert.ok(page.doc.body.classList.contains('v6-phone-session-open'));
    page.doc.fire('click', handle.menuButton());
    assert.equal(handle.state(), 'menu');
    assert.ok(!page.doc.body.classList.contains('v6-phone-session-open'));
    // A tap on ☰ (the drawer opening) closes the sheet.
    page.doc.fire('click', page.toggle);
    assert.equal(handle.state(), null);
    // The drawer is open: opening a sheet closes it through its own close button.
    const open = makePage({ drawerOpen: true });
    let closed = 0;
    open.drawerClose.addEventListener('click', () => { closed += 1; open.toggle.setAttribute('aria-expanded', 'false'); });
    const h2 = mountOn(open);
    h2.open('menu');
    assert.equal(closed, 1, 'the drawer\'s close button was clicked');
    assert.equal(h2.state(), 'menu');
  });

  it('Escape closes and refocuses the opener; Enter and Space on the identity toggle the Session sheet', () => {
    const page = makePage();
    const handle = mountOn(page);
    const idle = page.doc.fire('keydown', page.doc.body, { key: 'Escape' });
    assert.equal(idle.defaultPrevented, false, 'nothing open, nothing to do');
    page.doc.fire('click', handle.menuButton());
    const esc = page.doc.fire('keydown', page.doc.body, { key: 'Escape' });
    assert.equal(esc.defaultPrevented, true);
    assert.equal(handle.state(), null);
    assert.equal(page.doc.activeElement, handle.menuButton());
    page.doc.fire('keydown', page.identity(), { key: 'Enter' });
    assert.equal(handle.state(), 'session');
    page.doc.fire('keydown', page.identity(), { key: ' ' });
    assert.equal(handle.state(), null);
    page.doc.fire('keydown', page.identity(), { key: 'a' });
    assert.equal(handle.state(), null);
  });

  it('closes on the composer taking focus, on hashchange, on a tap outside the bar, and on the backdrop', () => {
    const page = makePage();
    const handle = mountOn(page);
    handle.open('session');
    page.doc.fire('focusin', page.input);
    assert.equal(handle.state(), null, 'the soft keyboard case');
    handle.open('menu');
    page.win.fire('hashchange');
    assert.equal(handle.state(), null);
    handle.open('menu');
    page.doc.fire('click', page.panel);
    assert.equal(handle.state(), null, 'a tap on the page');
    handle.open('menu');
    page.doc.fire('click', handle.backdrop());
    assert.equal(handle.state(), null);
  });

  it('matchMedia gating: above 760px it removes its classes, hides its button, unmarks the identity and does nothing', () => {
    const page = makePage({ phone: false });
    const handle = mountOn(page);
    assert.equal(handle.phone(), false);
    assert.equal(handle.menuButton().parentNode, null, 'above 760px the button is not on the page at all: .btn\'s own display would outrank hidden');
    assert.ok(!kids(page.bar).includes('v6PhoneAppMenu'));
    assert.equal(attr(page.identity(), 'role'), null);
    assert.equal(handle.open('menu'), false);
    assert.equal(handle.state(), null);
    assert.ok(!page.doc.body.classList.contains('v6-phone-menu-open'));
    assert.equal(attr(handle.menuButton(), 'data-v6-phone-badge'), null, 'no badge on the desktop');
    page.mq.set(true);
    assert.equal(handle.menuButton().parentNode, page.bar);
    assert.equal(kids(page.bar).slice(-1)[0], 'v6PhoneAppMenu', 'back on the page, last in the bar');
    assert.equal(page.identity().getAttribute('role'), 'button');
    handle.open('menu');
    page.mq.set(false);
    assert.equal(handle.state(), null, 'crossing 760px closes the sheet');
    assert.ok(!page.doc.body.classList.contains('v6-phone-menu-open'));
    assert.equal(handle.menuButton().parentNode, null);
  });

  it('when body.v6-shell-active drops (Classic View), the sheet closes and the button hides', () => {
    const page = makePage();
    const handle = mountOn(page);
    handle.open('menu');
    page.doc.body.classList.remove('v6-shell-active');
    FakeObserver.fire();
    assert.equal(handle.state(), null);
    assert.equal(handle.menuButton().parentNode, null, 'Classic View: the button leaves the bar');
    assert.equal(attr(page.identity(), 'role'), null);
    page.doc.body.classList.add('v6-shell-active');
    FakeObserver.fire();
    assert.equal(handle.menuButton().parentNode, page.bar);
  });

  it('the delegated handler survives a header replacement: the fresh identity is re-marked and still opens the sheet', () => {
    const page = makePage();
    const handle = mountOn(page);
    const before = page.identity();
    const fresh = page.redrawHeader();
    assert.notEqual(page.identity(), before);
    assert.equal(attr(page.identity(), 'role'), null, 'a fresh header carries no marks yet');
    FakeObserver.fire();
    assert.equal(page.identity().getAttribute('role'), 'button');
    assert.equal(page.identity().getAttribute('aria-controls'), 'v6PhoneSessionSheet');
    assert.equal(fresh.querySelector('.v6-chat-actions').id, 'v6PhoneSessionSheet');
    page.doc.fire('click', page.identity().querySelector('strong'));
    assert.equal(handle.state(), 'session');
    // A redraw while open: the fresh identity shows the open state.
    page.redrawHeader();
    FakeObserver.fire();
    assert.equal(page.identity().getAttribute('aria-expanded'), 'true');
    assert.equal(handle.state(), 'session');
    assert.equal(kids(page.bar).filter((k) => k === 'v6PhoneAppMenu').length, 1, 'still one menu button');
  });

  it('without a chat header there is no Session sheet, and the App sheet still works', () => {
    const page = makePage({ header: false });
    const handle = mountOn(page);
    assert.equal(handle.open('session'), false);
    assert.equal(handle.open('menu'), true);
    assert.equal(handle.state(), 'menu');
  });

  it('a sync that finds the page in step writes nothing, so the observer it feeds from can never loop on its own writes', () => {
    const page = makePage();
    const handle = mountOn(page);
    // Count every attribute/hidden write on every element from here on.
    const writes = [];
    const watch = (node) => {
      if (!node || node.__watched) return;
      node.__watched = true;
      const set = node.setAttribute;
      node.setAttribute = (name, value) => { writes.push(`${node.id || node.className}:${name}`); return set.call(node, name, value); };
      let hidden = node.hidden;
      Object.defineProperty(node, 'hidden', { get: () => hidden, set: (v) => { writes.push(`${node.id || node.className}:hidden`); hidden = v; }, configurable: true });
      (node.childNodes || []).forEach(watch);
    };
    watch(page.doc.body);
    handle.sync();
    FakeObserver.fire();
    FakeObserver.fire();
    assert.deepEqual(writes, [], 'a second sync must not touch the DOM');
    // A real change writes once, then the page is in step again.
    page.doc.getElementById('portsCount').textContent = '0';
    FakeObserver.fire();
    assert.deepEqual(writes, ['v6PhoneAppMenu:data-v6-phone-badge']);
    FakeObserver.fire();
    assert.equal(writes.length, 1);
    // Records that come only from the module's own nodes are ignored outright.
    const observer = FakeObserver.instances[0];
    let synced = 0;
    const realSync = handle.sync;
    observer.cb([{ target: handle.menuButton(), type: 'attributes' }, { target: handle.backdrop(), type: 'attributes' }]);
    void realSync; void synced;
    assert.equal(writes.length, 1);
  });

  // PRR-A Round 1 on PR #4038 (BLOCKING): tapping a tool in the open App
  // sheet opened its panel behind the sheet, which stayed up over it.
  it('a tool tapped inside an open sheet closes the sheet after the tool\'s own click, but a <select> there does not', () => {
    const page = makePage();
    const handle = mountOn(page);
    page.doc.fire('click', handle.menuButton());
    assert.equal(handle.state(), 'menu');
    const ports = page.doc.getElementById('portsToggle');
    const evt = page.doc.fire('click', ports.querySelector('.dash-badge') || ports);
    assert.equal(evt.defaultPrevented, false, 'the tool keeps its own click');
    assert.equal(handle.state(), null, 'the App sheet closed behind it');
    assert.ok(!page.doc.body.classList.contains('v6-phone-menu-open'));
    assert.equal(handle.backdrop().hidden, true);
    assert.notEqual(page.doc.activeElement, handle.menuButton(), 'focus is not pulled back to ⋮ over the panel that opened');

    // The Session sheet: Refresh closes it; the engine <select> does not.
    page.doc.fire('click', page.identity().querySelector('strong'));
    assert.equal(handle.state(), 'session');
    const actions = page.bar.querySelector('.v6-chat-actions');
    const select = page.doc.createElement('select');
    select.className = 'v6-chat-engine-select';
    actions.appendChild(select);
    page.doc.fire('click', select);
    assert.equal(handle.state(), 'session', 'operating a field in the sheet is not leaving it');
    page.doc.fire('click', page.doc.getElementById('v6ChatRefresh'));
    assert.equal(handle.state(), null, 'a Session-sheet tool closes the sheet');

    // A tool in the OTHER container does not count for the open sheet
    // (it is not visible inside it); the ordinary in-bar rule applies.
    page.doc.fire('click', handle.menuButton());
    page.doc.fire('click', page.doc.getElementById('v6ChatRefresh'));
    assert.equal(handle.state(), 'menu');
  });

  // PRR-A Round 1 (WARNING): the aria-label replaced the session name and
  // status as the opener's accessible name.
  it('the identity\'s accessible name carries the session name and status, and follows a redraw', () => {
    const page = makePage();
    mountOn(page);
    assert.equal(page.identity().getAttribute('aria-label'), 'TC-Lane-PM, Idle: session details and actions');
    const fresh = page.redrawHeader();
    fresh.querySelector('.v6-chat-pill').textContent = 'Working';
    FakeObserver.fire();
    assert.equal(page.identity().getAttribute('aria-label'), 'TC-Lane-PM, Working: session details and actions');
  });

  // PRR-A Round 1 (NOTE): Escape after a redraw focused a detached opener.
  it('Escape after the header was redrawn while the Session sheet was open focuses the live identity, not the detached one', () => {
    const page = makePage();
    const handle = mountOn(page);
    const stale = page.identity();
    page.doc.fire('click', stale.querySelector('strong'));
    assert.equal(handle.state(), 'session');
    page.redrawHeader();
    FakeObserver.fire();
    assert.notEqual(page.identity(), stale);
    page.doc.fire('keydown', page.doc.body, { key: 'Escape' });
    assert.equal(handle.state(), null);
    assert.equal(page.doc.activeElement, page.identity(), 'focus landed on the identity now on the page');
    assert.notEqual(page.doc.activeElement, stale);
  });

  // PRR-A Round 2 on PR #4038 (BLOCKING): three Session-sheet controls draw
  // their next step inside the sheet, and each click redraws the header, so
  // the tapped node is detached by the time the shell's listener sees the
  // click. Closing the sheet there hid the step the operator was about to
  // take. Each case plays the control's own redraw first, as v6-shell's
  // render() does, then lets the click reach the shell.
  /**
   * Play one two-step flow: tap `firstId` (its handler redraws the header and
   * draws `nextId` inside the sheet), then tap `nextId` (which redraws again).
   * @param {object} page
   * @param {object} handle
   * @param {string} firstId
   * @param {string} nextId
   * @param {'actions'|'identity'} where - Which part of the fresh header holds the next step.
   * @param {string} [nextTag]
   */
  function playTwoStep(page, handle, firstId, nextId, where, nextTag = 'button') {
    page.doc.fire('click', page.identity().querySelector('strong'));
    assert.equal(handle.state(), 'session');
    const first = page.doc.getElementById(firstId);
    assert.ok(first, `${firstId} is in the fixture header`);
    // The control's own click handler ran first and redrew the header: the
    // tapped node is now detached, and the next step is drawn in the fresh one.
    let fresh = page.redrawHeader();
    const next = page.doc.createElement(nextTag);
    next.id = nextId; next.setAttribute('id', nextId); page.doc._register(next);
    (where === 'identity' ? fresh.querySelector('.v6-chat-identity') : fresh.querySelector('.v6-chat-actions')).appendChild(next);
    FakeObserver.fire();
    const evt = page.doc.fire('click', first);
    assert.equal(evt.defaultPrevented, false, 'the control keeps its own click');
    assert.equal(handle.state(), 'session', `${firstId}: the sheet stays open over the next step`);
    assert.ok(page.doc.body.classList.contains('v6-phone-session-open'));
    // The next step, tapped: its handler redraws again, then the click bubbles.
    const step = page.doc.getElementById(nextId);
    assert.ok(step && !step.hidden, 'the next step is on the page');
    fresh = page.redrawHeader();
    FakeObserver.fire();
    page.doc.fire('click', step);
    assert.equal(handle.state(), 'session', `${nextId}: completing the flow does not close the sheet`);
    // Leaving by an ordinary tool still closes it.
    page.doc.fire('click', page.doc.getElementById('v6ChatRefresh'));
    assert.equal(handle.state(), null);
  }

  it('Release Hold: the request redraws a Release/Cancel confirmation inside the Session sheet, and the sheet stays open through it', () => {
    const page = makePage();
    const handle = mountOn(page);
    playTwoStep(page, handle, 'v6ChatReleaseHold', 'v6ChatReleaseHoldConfirm', 'actions');
  });

  it('Start Fleet: the first tap arms "Click again to start N sessions" inside the sheet, and the second tap starts it with the sheet still open', () => {
    const page = makePage();
    const handle = mountOn(page);
    // The second step IS the same button, redrawn with the armed label.
    playTwoStep(page, handle, 'v6ChatStartFleet', 'v6ChatStartFleet', 'actions');
  });

  it('Rename on a stopped session: the pencil redraws the name field inside the sheet, and the sheet stays open over it', () => {
    const page = makePage();
    const handle = mountOn(page);
    playTwoStep(page, handle, 'v6ChatRename', 'v6ChatRenameInput', 'identity', 'input');
  });

  it('destroy() closes, removes its nodes, observers and listeners', () => {
    const page = makePage();
    const handle = mountOn(page);
    handle.open('menu');
    handle.destroy();
    assert.equal(handle.state(), null);
    assert.ok(!page.doc.body.classList.contains('v6-phone-menu-open'));
    assert.ok(!kids(page.bar).includes('v6PhoneAppMenu'));
    assert.ok(!page.doc.body.childNodes.some((c) => c.className === 'v6-phone-sheet-backdrop'));
    assert.ok(FakeObserver.instances.every((o) => o.disconnected));
    assert.equal(page.doc.listenerCount('click'), 0);
    assert.equal(page.mq.listeners.length, 0);
  });
});
