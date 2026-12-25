'use strict';

/*
 * #3452 — mobile compacting for the v6 Fleet View's toolbar/footer, the
 * Overview heading, and the Classic terminal container, observed clipping
 * on iPhone in v6.8.1 screenshots.
 *
 * Source-level cascade assertions, the same technique
 * test/mobile-toolbar-layout.test.js already established for this
 * codebase's mobile CSS: a rule can exist in the file and still lose in
 * the real browser if an equal-specificity base rule sits AFTER it in
 * source order (CSS does not give a `@media` block automatic precedence).
 * `expectOverride` below pins both the declaration AND its position
 * relative to the base rule it overrides — this file caught exactly that
 * mistake in its own first draft (the mobile block was written near the
 * topically-related rules, before several of the base rules it needed to
 * beat) before a single test ran.
 *
 * Requirement 4 (the Classic terminal) is scoped to what public/session.css
 * actually owns: `.terminal-frame` is a cross-origin ttyd iframe, and this
 * file cannot reach its own internal xterm rendering. The acceptance
 * checked here is the container boundary only — neither the iframe nor its
 * wrapper can compute wider than the viewport — never the iframe's own
 * content.
 *
 * These assertions prove the rules exist, are correctly scoped, and win
 * the cascade; they cannot prove how a real engine lays out the page. That
 * half is the governed browser check: PR #3474 passed it in Chrome Round 3
 * at 375x900 (all four requirements, with footer-height and
 * viewport-containment measurements). A change to these rules owes a fresh
 * browser check — passing this file alone does not carry that verdict over.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
// Comments stripped: a declaration merely NAMED in prose must not read as present.
const stripCss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '');
const STYLE = stripCss(pub('style.css'));
const SESSION = stripCss(pub('session.css'));

const PHONE_QUERY = '@media (max-width: 760px)';
const CLASSIC_PHONE_QUERY = '@media (max-width: 600px)';

/**
 * Escape a selector for use inside a RegExp.
 * @param {string} selector
 * @returns {string}
 */
function esc(selector) {
  return selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Every `@media <query>` block in `css`, as `{ start, body }` — `start` is
 * the block's offset in the file (for cascade assertions), `body` the
 * brace-balanced text inside it.
 * @param {string} css - Comment-stripped stylesheet.
 * @param {string} query - The exact `@media (...)` prelude to find.
 * @returns {Array<{start: number, body: string}>} Blocks in source order.
 */
function mediaBlocks(css, query) {
  const blocks = [];
  let from = 0;
  for (;;) {
    const start = css.indexOf(query, from);
    if (start === -1) return blocks;
    const open = css.indexOf('{', start);
    let depth = 0;
    let closed = false;
    for (let i = open; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) {
        blocks.push({ start, body: css.slice(open + 1, i) });
        from = i;
        closed = true;
        break;
      }
    }
    if (!closed) assert.fail(`${query} block at ${start} never closes`);
  }
}

/**
 * The rule for `selector` across EVERY `blocks` entry that carries it,
 * merged in source order (the same query can have several separate
 * `@media` blocks — e.g. `.v6-chat-actions` has one at #5847 for its own
 * `flex`/`gap` and this file's own newer block for `flex-wrap`/
 * `overflow-x` — and the real cascade merges them, later declarations for
 * the SAME property winning, exactly like one block would). Returns the
 * merged declarations plus the offset of the LAST block that contributed
 * one, since that is the position a same-specificity base rule must still
 * follow. Fails the test when no block carries the selector at all.
 * @param {Array<{start: number, body: string}>} blocks
 * @param {string} query - The query, for the failure message.
 * @param {string} selector - Exact selector text.
 * @returns {{decls: Record<string, string>, blockStart: number}}
 */
function ruleIn(blocks, query, selector) {
  const re = new RegExp(`(?:^|[\\s}])${esc(selector)}\\s*\\{([^}]*)\\}`);
  const decls = {};
  let blockStart = null;
  for (const b of blocks) {
    const m = re.exec(b.body);
    if (!m) continue;
    for (const d of m[1].split(';')) {
      const idx = d.indexOf(':');
      if (idx === -1) continue;
      decls[d.slice(0, idx).trim()] = d.slice(idx + 1).trim();
    }
    blockStart = b.start;
  }
  if (blockStart === null) assert.fail(`${selector} must have a rule inside ${query}`);
  return { decls, blockStart };
}

/**
 * Offset of the top-level (non-media) base rule for `selector` in `css`.
 * @param {string} css - Comment-stripped stylesheet.
 * @param {string} selector - Exact selector text.
 * @returns {number|null} Offset of `selector {` at column 0, or null if none exists.
 */
function baseRuleOffset(css, selector) {
  const m = new RegExp(`^${esc(selector)}\\s*\\{`, 'm').exec(css);
  return m ? m.index : null;
}

/**
 * Assert the phone rule for `selector` both carries `expected` and, when a
 * same-specificity base rule exists, sits after it — every override here
 * is at equal specificity, so a rule placed before its base rule is
 * present in the file and absent in the browser.
 * @param {string} css - Comment-stripped stylesheet the blocks came from.
 * @param {Array<{start: number, body: string}>} blocks
 * @param {string} query - The query, for messages.
 * @param {string} selector - Exact selector text.
 * @param {Record<string, string>} expected - Declarations that must be present.
 * @returns {Record<string, string>} The rule's declarations, for further checks.
 */
function expectOverride(css, blocks, query, selector, expected) {
  const { decls, blockStart } = ruleIn(blocks, query, selector);
  for (const [prop, value] of Object.entries(expected)) {
    assert.equal(decls[prop], value, `${selector} in ${query}: ${prop}`);
  }
  const base = baseRuleOffset(css, selector);
  if (base !== null) {
    assert.ok(base < blockStart,
      `${selector}: the ${query} rule must follow the base rule it overrides (source order decides at equal specificity)`);
  }
  return decls;
}

describe('v6 Fleet View + Classic terminal mobile layout (#3452)', () => {
  const phone = mediaBlocks(STYLE, PHONE_QUERY);
  const classicPhone = mediaBlocks(SESSION, CLASSIC_PHONE_QUERY);
  const P = (selector, expected) => expectOverride(STYLE, phone, PHONE_QUERY, selector, expected);
  const C = (selector, expected) => expectOverride(SESSION, classicPhone, CLASSIC_PHONE_QUERY, selector, expected);

  it('req 1: the Under the Hood toggle never wraps its text internally, and its row scrolls instead of growing taller', () => {
    P('.v6-chat-toggle-under-hood', { 'white-space': 'nowrap' });
    P('body.v6-shell-active .dash-bar .v6-chat-actions', { 'flex-wrap': 'nowrap', 'overflow-x': 'auto' });
  });

  it('PRR-A browser Round 1 item 1 REGRESSION: the 44px touch-target-floor rule (#823) must not win and clip the text label — the override needs equal specificity AND later source order', () => {
    const FLOOR_SELECTOR = 'body.v6-shell-active .dash-bar .v6-chat-actions .btn';
    const OVERRIDE_SELECTOR = 'body.v6-shell-active .dash-bar .v6-chat-actions .v6-chat-toggle-under-hood';
    const floorIdx = STYLE.indexOf(`${FLOOR_SELECTOR} {`);
    assert.ok(floorIdx > -1, 'the 44px floor rule must still exist (never silently deleted)');
    const { decls, blockStart } = ruleIn(phone, PHONE_QUERY, OVERRIDE_SELECTOR);
    assert.ok(blockStart > floorIdx,
      'equal-specificity selectors (4 classes each): the override must sit AFTER the floor rule, or the floor wins and the label clips');
    assert.notEqual(decls.width, '44px', 'the fixed 44px width is exactly what clipped the ~100px text label');
    assert.equal(decls['min-width'], '44px', 'the 44px floor itself must be preserved, just not as a fixed width');
    assert.notEqual(decls.padding, '0', 'zero horizontal padding on a text (not icon) button is what caused the overlap');
  });

  it('req 2 (#4160): the footer is one row and the only thing in it that scrolls, never multi-row wrap; the decorative watermark hides', () => {
    P('.v6-shell-watermark.has-status', { 'flex-wrap': 'nowrap', 'overflow-x': 'auto', 'overflow-y': 'hidden' });
    for (const selector of ['.v6-shell-status-bar', '.v6-usage-slot', '.v6-usage-meter']) {
      const { decls } = ruleIn(phone, PHONE_QUERY, selector);
      assert.equal(decls['overflow-x'], undefined, `${selector} must not scroll by itself`);
      assert.equal(decls.overflow, undefined, `${selector} must not scroll by itself`);
    }
    P('.v6-shell-status-bar', { 'flex-wrap': 'nowrap' });
    P('.v6-usage-meter', { 'flex-wrap': 'nowrap' });
    assert.equal(ruleIn(phone, PHONE_QUERY, '.v6-shell-watermark-mark').decls.display, 'none');
  });

  it('#4160: nothing in the footer strip shrinks, so every reading is reached by scrolling the strip', () => {
    // A part that shrinks below its content hides the rest of it: it no
    // longer has a scroller of its own to bring it back.
    P('.v6-shell-status-bar', { 'flex-shrink': '0' });
    P('.v6-usage-slot', { 'flex-shrink': '0' });
    // Each pill must neither wrap its own text nor shrink below it -- either
    // would hide the overflow inside the pill instead of in the footer's
    // horizontal scroll.
    P('.v6-usage-pill', { 'white-space': 'nowrap', 'flex-shrink': '0' });
  });

  it('PRR-A browser Round 2 REGRESSION: the nested CPU/MEM/DISK/UP cluster must not reintroduce vertical wrapping inside the now-scrollable status bar', () => {
    // .v6-shell-status-bar itself went nowrap/scrollable in req 2 above,
    // but its nested .dash-stats child (Ruling A765) carries its OWN base
    // flex-wrap: wrap (#454/#6473) -- a selector `.v6-shell-status-bar`'s
    // own nowrap does not reach into. Measured: 56x87px, wrapping the 4
    // stats onto several lines and pushing the footer below the 900px
    // viewport. This assertion fails while that base rule still wins.
    P('.v6-shell-status-bar .dash-stats', { 'flex-wrap': 'nowrap' });
    P('.v6-shell-status-bar .dash-stat', { 'white-space': 'nowrap' });
    // The uptime stat is a sibling class, not a .dash-stat, so the rule
    // above does not reach it; its longer "up 3d 4h" text is the one most
    // likely to break onto a second line.
    P('.v6-shell-status-bar .dash-stat-up', { 'white-space': 'nowrap' });
  });

  it('#4160: on a phone the usage breakdown is placed from the screen, so the scrolling footer cannot clip it', () => {
    const decls = P('.v6-usage-popover', { position: 'fixed', left: '8px', right: '8px', 'min-width': '0', 'max-width': 'none' });
    // Above the 32px strip, and never taller than what is left of the page,
    // which is what 100% measures (also while the keyboard is up).
    const above = /^calc\((\d+)px \+ env\(safe-area-inset-bottom, 0px\)\)$/.exec(decls.bottom);
    assert.ok(above && Number(above[1]) >= 40, `the breakdown must sit clear of the strip, got bottom: ${decls.bottom}`);
    const kept = /^calc\(100% - (\d+)px - /.exec(decls['max-height']);
    assert.ok(kept && Number(kept[1]) >= Number(above[1]), `its top must stay on the page, got max-height: ${decls['max-height']}`);
    // A scroller clips a fixed child only when something between the two
    // makes itself the child's frame.
    for (const selector of ['.v6-shell-watermark.has-status', '.v6-usage-slot']) {
      const phoneRule = ruleIn(phone, PHONE_QUERY, selector).decls;
      for (const prop of ['transform', 'filter', 'backdrop-filter', 'perspective', 'contain', 'will-change']) {
        assert.equal(phoneRule[prop], undefined, `${selector} must not set ${prop}`);
      }
    }
  });

  it('#4160, #4173: at every width the breakdown\'s "Set % left" inputs take a line of their own instead of running off its side', () => {
    const B = (selector) => {
      const at = baseRuleOffset(STYLE, selector);
      assert.notEqual(at, null, `${selector} needs a rule outside every media query`);
      return STYLE.slice(at, STYLE.indexOf('}', at));
    };
    assert.match(B('.v6-usage-table'), /display: grid;\s*grid-template-columns: repeat\(6, auto\);/);
    assert.match(B('.v6-usage-table td:last-child'), /grid-column: 1 \/ -1;/);
    assert.match(B('.v6-usage-table tr'), /display: contents;/);
    // And an engine's reset times wrap, so real readings cannot widen it.
    assert.match(B('.v6-usage-table .v6-usage-probe-reset'), /white-space: normal;/);
    // The wider boxes are for wider windows only: a phone keeps its own size.
    assert.match(B('.v6-usage-input'), /width: 7\.5em;/);
    P('.v6-usage-input', { width: '6.5em' });
  });

  it('#4160: on a phone a quota\'s reset time has a line of its own, which wraps', () => {
    P('.v6-usage-window-row .v6-usage-reset', { 'grid-column': '1 / -1', 'white-space': 'normal' });
  });

  it('req 3: the Overview heading shrinks from the browser default so it does not crowd the pinned footer', () => {
    const decls = ruleIn(phone, PHONE_QUERY, '.v6-shell-title').decls;
    const size = decls['font-size'];
    assert.ok(size, '.v6-shell-title must set an explicit font-size in the phone block');
    // A default <h1> renders at 2em (32px at a 16px root). "Compact" means
    // well below that, not merely different from it: 1.5em / 24px is the
    // ceiling, so a slip to 1.9em or 30px fails here as surely as 2em does.
    const m = /^(\d*\.?\d+)(em|rem|px)$/.exec(size);
    assert.ok(m, `.v6-shell-title font-size must be an em, rem or px length, got ${size}`);
    const ceiling = m[2] === 'px' ? 24 : 1.5;
    assert.ok(Number(m[1]) <= ceiling,
      `.v6-shell-title font-size ${size} must be at most ${ceiling}${m[2]} to stay compact on a phone`);
  });

  it('#3721: the persistent .dash-actions bar can shrink (and its own pills wrap) instead of refusing to shrink below its ~837px natural width', () => {
    // flex: 0 0 auto's shrink factor of 0 is exactly what let this row
    // stay 837px wide regardless of viewport -- 0 1 auto preserves the
    // "share row 1 with .dash-brand when there's room" basis while
    // allowing it to shrink (and, via the already-cascading
    // flex-wrap: wrap on its own children, wrap its pills) once there
    // is not. min-width: 0 lifts the flex-item default that would
    // otherwise floor the shrink at content size regardless.
    P('body.v6-shell-active .dash-bar > .dash-actions', { flex: '0 1 auto', 'min-width': '0' });
  });

  it('req 4: the Classic terminal\'s own container and iframe cannot compute wider than the narrow viewport (container boundary only -- the iframe is cross-origin ttyd, never styled past this edge)', () => {
    C('.terminal-viewport', { 'min-width': '0', width: '100%', 'max-width': '100%' });
    C('.terminal-frame', { 'min-width': '0', 'max-width': '100%', 'box-sizing': 'border-box' });
  });

  it('every phone-block rule asserted above actually sits in the 760px block\'s own text, not a different query reusing the same selector name', () => {
    for (const selector of [
      '.v6-chat-toggle-under-hood', 'body.v6-shell-active .dash-bar .v6-chat-actions',
      'body.v6-shell-active .dash-bar .v6-chat-actions .v6-chat-toggle-under-hood',
      '.v6-shell-watermark.has-status', '.v6-shell-status-bar', '.v6-usage-meter',
      '.v6-usage-slot', '.v6-usage-pill', '.v6-shell-watermark-mark', '.v6-shell-title',
      '.v6-shell-status-bar .dash-stats', '.v6-shell-status-bar .dash-stat',
      '.v6-shell-status-bar .dash-stat-up', 'body.v6-shell-active .dash-bar > .dash-actions'
    ]) {
      assert.doesNotThrow(() => ruleIn(phone, PHONE_QUERY, selector), `${selector} must be found inside ${PHONE_QUERY}`);
    }
  });
});

/*
 * #3788 — chat message text clipped horizontally on a phone viewport
 * instead of wrapping ("so on my phone i cant even read the full sentance
 * as its not evem wrapping", live Operator report).
 * `.v6-conversation-content` (the message text itself) already carried
 * `overflow-wrap: anywhere` — the actual gap was upstream: a flex item's
 * default `min-width: auto` refuses to shrink below its content's
 * intrinsic width even inside a narrower track, and neither
 * `.v6-chat-stream` nor `.v6-conversation-stream` nor `.v6-conversation-
 * event` (three nested flex levels between the already-fixed `.v6-chat`,
 * #3151, and the message text) had the `min-width: 0` needed to let that
 * shrink actually happen. These are BASE rules, not phone-only — the same
 * flex-item default applies at any viewport width, and there is no
 * narrower-screen reason to withhold it at wider ones. Scoped to the
 * declarations existing and targeting the right selector; a real-browser
 * check at phone width is the governed verification this still owes,
 * same caveat as the #3452 suite above.
 */
describe('chat message text never clips instead of wrapping on a narrow viewport (#3788)', () => {
  const base = (selector) => {
    const m = new RegExp(`^${esc(selector)}\\s*\\{([^}]*)\\}`, 'm').exec(STYLE);
    assert.ok(m, `${selector} must have a base rule`);
    const decls = {};
    for (const d of m[1].split(';')) {
      const idx = d.indexOf(':');
      if (idx === -1) continue;
      decls[d.slice(0, idx).trim()] = d.slice(idx + 1).trim();
    }
    return decls;
  };

  it('every flex level between .v6-chat and the message text allows itself to shrink below its content\'s intrinsic width', () => {
    for (const selector of ['.v6-chat-stream', '.v6-conversation-stream', '.v6-conversation-event']) {
      assert.equal(base(selector)['min-width'], '0', `${selector} must set min-width: 0`);
    }
  });

  it('the message text itself still wraps at any character boundary, not just at spaces (unchanged from before this car)', () => {
    assert.equal(base('.v6-conversation-content')['overflow-wrap'], 'anywhere');
  });

  it('a long unfurl preview card (a long hostname/path with no spaces) cannot widen its own message bubble either', () => {
    const decls = base('.v6-chat-link-preview');
    assert.equal(decls['overflow-wrap'], 'anywhere');
    assert.equal(decls['max-width'], '100%');
  });
});

describe('every Settings screen keeps a gutter on a phone, and only on a phone (#3879)', () => {
  const ROOTS = ['.v6-settings', '.v6-kb', '.v6-platform', '.v6-whatif', '.v6-recovery'];
  const phone = mediaBlocks(STYLE, PHONE_QUERY).map((b) => b.body).join('\n');

  /**
   * The rules that style `root` itself, not something inside it.
   * @param {string} css
   * @param {string} root - `.v6-settings` does not match `.v6-settings-medusa-hub`.
   * @returns {string[]} Each rule's declarations.
   */
  const rulesFor = (css, root) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => m[1].split(',').some((s) => new RegExp(`${esc(root)}(?![\\w-])[^\\s>+~]*$`).test(s.trim())))
    .map((m) => m[2]);

  it('these are the roots the five screens really draw: with no shared wrapper, each has to be named', () => {
    const shell = require('./helpers/v6-shell').loadV6Shell();
    const drawn = [
      shell.tcV6SettingsViewMarkup({}),
      shell.tcV6KnowledgeBaseMarkup({ results: [{}] }),
      shell.tcV6PlatformViewMarkup({}),
      shell.tcV6WhatIfMarkup({ result: { makespan: 1 } }),
      shell.tcV6RecoveryConsoleMarkup({ projectId: 1, console: { circuit: { state: 'closed', failures: 0 } } })
    ];
    assert.deepEqual(drawn.map((html) => `.${/^<section class="([\w-]+)"/.exec(html)[1]}`), ROOTS);
  });

  it('the phone rule leaves 12px at each side, taken out of the width the pane gives it', () => {
    for (const root of ROOTS) {
      const rules = rulesFor(phone, root);
      assert.equal(rules.length, 1, `${root} must have one rule inside ${PHONE_QUERY}`);
      for (const want of [/padding: 0 12px;/, /box-sizing: border-box;/, /min-width: 0;/, /max-width: 100%;/]) assert.match(rules[0], want, root);
    }
  });

  it('a project name with nowhere to break wraps instead of scrolling the pane sideways', () => {
    for (const root of ROOTS) assert.match(rulesFor(phone, root).join(''), /overflow-wrap: anywhere;/, root);
  });

  it('no padding rule outside the phone block reaches them, so a wider screen keeps its layout', () => {
    const padded = (css, root) => rulesFor(css, root).filter((d) => /(?<![\w-])padding[\w-]*:/.test(d)).length;
    for (const root of ROOTS) assert.equal(padded(STYLE, root), padded(phone, root), root);
  });
});

describe('the stylesheet, not an inline style, decides the shell\'s columns (#3834)', () => {
  const { mountShell, makeStorage } = require('./helpers/v6-shell');

  it('the sidebar width is handed over as a custom property, and no inline column rule is written', () => {
    const { root, shell } = mountShell({ storage: makeStorage({ tc_v6_sidebar_width: '340' }) });
    const set = {};
    root.style = { setProperty: (k, v) => { set[k] = v; } };
    shell.setDetail(null);
    assert.deepEqual(set, { '--v6-sidebar-width': '340px' });
  });

  it('the base rule reads that width, and the phone and collapsed rules still override it', () => {
    assert.match(STYLE, /^\.v6-shell-root \{[^}]*grid-template-columns: var\(--v6-sidebar-width, 260px\) 1fr;/m);
    expectOverride(STYLE, mediaBlocks(STYLE, PHONE_QUERY), PHONE_QUERY, '.v6-shell-root', { 'grid-template-columns': '1fr' });
    const wide = '@media (min-width: 761px)';
    assert.equal(ruleIn(mediaBlocks(STYLE, wide), wide, '.v6-shell-root--sidebar-collapsed').decls['grid-template-columns'], '0 1fr');
  });
});

describe('decision cards read as cards with real buttons (#3815)', () => {
  /**
   * A top-level rule's declarations.
   * @param {string} selector
   * @returns {string}
   */
  const rule = (selector) => {
    const m = new RegExp(`^${esc(selector)}\\s*\\{([^}]*)\\}`, 'm').exec(STYLE);
    assert.ok(m, `${selector} must have a base rule`);
    return m[1];
  };

  it('the numbers have room inside the panel, and each card its own border and padding', () => {
    assert.match(rule('.v6-waiting-on-decision-list'), /padding: 0 0 0 26px/);
    assert.match(rule('.v6-waiting-on-decision-item'), /padding: 10px 12px;\s*border: 1px solid/);
  });

  it('the choices sit on a wrapping row with a gap, each a 44px button that shows it can be pressed', () => {
    const row = rule('.v6-waiting-on-decision-choices');
    assert.match(row, /display: flex/);
    assert.match(row, /flex-wrap: wrap/);
    assert.match(row, /gap: 8px/);
    const button = rule('.v6-waiting-on-decision-choice');
    for (const want of [/min-height: 44px/, /max-width: 100%/, /padding: 8px 14px/, /cursor: pointer/, /overflow-wrap: anywhere/]) assert.match(button, want);
    rule('.v6-waiting-on-decision-choice:hover:not(:disabled)');
    assert.match(rule('.v6-waiting-on-decision-choice:focus-visible'), /outline: 2px solid/);
    assert.match(rule('.v6-waiting-on-decision-choice:disabled'), /cursor: progress/);
  });
});

describe('the Global Settings gear stays on screen in a mouse-driven window below 900px (#3923)', () => {
  const MEDIUM_QUERY = '@media (max-width: 900px)';
  const medium = mediaBlocks(STYLE, MEDIUM_QUERY);

  it('the pill row may shrink below its content, so its own flex-wrap can engage, and it sits after the base rule it overrides', () => {
    // Measured at 768px: twelve pills are 778px wide, so a row that cannot
    // shrink keeps that width on its own line and runs the gear off screen.
    expectOverride(STYLE, medium, MEDIUM_QUERY, '.dash-actions', { flex: '0 1 auto', 'min-width': '0', 'flex-wrap': 'wrap' });
  });

  it('the desktop base rule still refuses to shrink, and the phone-portrait block still gives the row the whole line', () => {
    const base = STYLE.slice(baseRuleOffset(STYLE, '.dash-actions'));
    assert.match(base.slice(0, base.indexOf('}')), /flex-shrink: 0;/);
    const phone = ruleIn(mediaBlocks(STYLE, CLASSIC_PHONE_QUERY), CLASSIC_PHONE_QUERY, '.dash-actions');
    assert.equal(phone.decls.flex, '1 1 100%');
    assert.ok(phone.blockStart > medium.find((b) => / \.dash-actions\s*\{/.test(b.body)).start,
      'the ≤600px rule must follow the ≤900px rule to win at equal specificity');
  });
});

describe('the port-lease import banner keeps all three row buttons on a 320px screen (#3924)', () => {
  const blocks = mediaBlocks(STYLE, CLASSIC_PHONE_QUERY);

  it('each row wraps instead of pushing its last button past the edge, in a block that follows the base rules it overrides', () => {
    expectOverride(STYLE, blocks, CLASSIC_PHONE_QUERY, '.import-banner-item', { 'flex-wrap': 'wrap' });
    expectOverride(STYLE, blocks, CLASSIC_PHONE_QUERY, '.import-banner-item .btn', { 'margin-left': '0', order: '2' });
  });

  it('the three buttons start a fresh line together, at the right end: a full-line item sorted before them, and only the first keeps the auto margin', () => {
    // Measured on the first cut: with a short ports line, Import stayed beside the
    // text while Not a project and Ignore wrapped alone to the left.
    const breaker = ruleIn(blocks, CLASSIC_PHONE_QUERY, '.import-banner-item::after').decls;
    assert.equal(breaker.flex, '1 1 100%');
    assert.equal(breaker.order, '1');
    assert.equal(breaker.content, "''");
    assert.equal(ruleIn(blocks, CLASSIC_PHONE_QUERY, '.import-banner-item .btn:first-of-type').decls['margin-left'], 'auto');
  });

  it('a wider screen is unchanged: the base rules still keep the row on one line with non-shrinking buttons', () => {
    const base = STYLE.slice(baseRuleOffset(STYLE, '.import-banner-item .btn'));
    assert.match(base.slice(0, base.indexOf('}')), /margin-left: auto;[\s\S]*flex-shrink: 0;/);
    const row = STYLE.slice(baseRuleOffset(STYLE, '.import-banner-item'));
    assert.doesNotMatch(row.slice(0, row.indexOf('}')), /flex-wrap/);
  });
});

describe('on a phone the page heading and the pane-level status lines share the Settings gutter (#3925)', () => {
  const SELECTORS = ['.v6-shell-header', '.v6-overview', '.v6-plan',
    '#v6ShellDetail > .v6-detail-loading', '#v6ShellDetail > .v6-detail-error', '#v6ShellDetail > .v6-detail-empty'];
  const phoneBlocks = mediaBlocks(STYLE, PHONE_QUERY);

  /**
   * The rules in `css` whose selector list names `selector` exactly.
   * @param {string} css
   * @param {string} selector
   * @returns {Array<{start: number, decls: string}>}
   */
  const exactRules = (css, selector) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => m[1].split(',').map((x) => x.trim()).includes(selector))
    .map((m) => ({ start: m.index, decls: m[2] }));

  it('one phone rule gives each of them the 12px gutter, taken out of the width the pane gives them', () => {
    for (const selector of SELECTORS) {
      const rules = phoneBlocks.flatMap((b) => exactRules(b.body, selector));
      assert.equal(rules.length, 1, `${selector} must have one rule inside ${PHONE_QUERY}`);
      for (const want of [/padding: 0 12px;/, /box-sizing: border-box;/, /min-width: 0;/, /max-width: 100%;/, /overflow-wrap: anywhere;/]) {
        assert.match(rules[0].decls, want, selector);
      }
    }
  });

  it('the phone rule follows the header\'s base rule, so it wins at equal specificity', () => {
    const block = phoneBlocks.find((b) => exactRules(b.body, '.v6-shell-header').length);
    assert.ok(block && block.start > baseRuleOffset(STYLE, '.v6-shell-header'));
  });

  it('no padding rule outside the phone block reaches them, so a wider screen keeps its layout', () => {
    const padded = (css, selector) => exactRules(css, selector).filter((r) => /(?<![\w-])padding[\w-]*:/.test(r.decls)).length;
    const phone = phoneBlocks.map((b) => b.body).join('\n');
    for (const selector of SELECTORS) assert.equal(padded(STYLE, selector), padded(phone, selector), selector);
  });

  it('the chat is left to lay itself out: nothing here names its root', () => {
    for (const b of phoneBlocks) assert.equal(exactRules(b.body, '.v6-conversation').length, 0);
  });
});
