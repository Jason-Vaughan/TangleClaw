'use strict';

/*
 * v6.6.1 Wave 1 (Car V661-W1-D, #3270 / V6-026, #3276 / V6-040).
 *
 * This repo ships zero npm dependencies (no jsdom, no Playwright/Puppeteer —
 * see test/v6-b1-ui-shell.test.js's own header), so there is no real
 * CSS-layout-capable browser in `node:test` to compute flex/grid geometry
 * (`getBoundingClientRect`) against. #3276's acceptance criterion 3 literally
 * asks for "a layout geometry regression test in Stage 2 browser E2E
 * asserting the gap ... is <= 12px" — but this repo's own Stage 2 file
 * (test/v6-browser-shell-and-conversation-e2e.test.js) is a mini-DOM mock
 * (test/_mini-dom.js) that never computes real layout, so that literal ask
 * cannot be implemented here. Flagged in the PR body rather than silently
 * dropped or faked with numbers a mock DOM cannot actually produce.
 *
 * The real geometry was instead verified empirically during development
 * against a real, isolated, disposable TangleClaw instance (Claude in
 * Chrome driving scripts/with-scratch-server.js's pattern): before the fix,
 * the gap between `.v6-chat-composer`'s bottom and the footer measured
 * 61.1875px (29.2px from `.v6-chat-send-status`'s reserved-but-empty line
 * plus `.v6-chat`'s own 10px flex gap, plus 32px from `.v6-shell-root`'s row
 * gap and `.v6-shell-watermark`'s margin-top); after it, 4px. What follows
 * pins the CSS rules that produce that result — the same
 * source-level-regression pattern test/v6-b1-ui-shell.test.js's own
 * "public/style.css grid rows (#3046)" describe block already uses for
 * assertions a mock DOM can't make either.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadApiHelperGlobals = require('./_api-helper-globals');
const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

/**
 * The body of the FIRST `{selector} { ... }` rule found in style.css.
 * @param {string} selector
 * @returns {string|null}
 */
function ruleBodyFor(selector) {
  const re = new RegExp(`${selector.replace(/[.#:]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const match = CSS.match(re);
  return match ? match[1] : null;
}

describe('#3270 (V6-026): .v6-usage-popover never overflows the viewport to the right', () => {
  const body = ruleBodyFor('.v6-usage-popover');

  it('anchors from the right instead of the left, so it never extends past a right-aligned trigger', () => {
    assert.match(body, /right:\s*0;/);
    assert.match(body, /left:\s*auto;/);
    assert.doesNotMatch(body, /left:\s*0;/, 'the old left: 0 anchor must be gone, not merely shadowed');
  });

  it('keeps a viewport-relative width and height clamp, so the popover itself can never exceed the screen', () => {
    assert.match(body, /max-width:\s*calc\(100vw\s*-\s*\d+px\);/);
    assert.match(body, /max-height:\s*min\([^)]*vh[^)]*\);/);
    assert.match(body, /overflow-y:\s*auto;/);
  });

  it('R-Gate (PR #3288): ties min-width to the same viewport budget as max-width, so neither can '
    + 'win below a narrow viewport', () => {
    // A bare `min-width: 320px` wins over `max-width: calc(100vw - 32px)` below a 352px
    // viewport -- CSS gives min-width precedence over max-width whenever they conflict.
    // Below that width this clamp must shrink too, not stay fixed.
    assert.doesNotMatch(body, /min-width:\s*\d+px;/, 'a plain min-width in px would reintroduce the conflict');
    const minWidthMatch = body.match(/min-width:\s*min\(\s*(\d+)px\s*,\s*calc\(100vw\s*-\s*(\d+)px\)\s*\);/);
    assert.ok(minWidthMatch, 'min-width must be min(<Npx>, calc(100vw - <Mpx>)), tied to the same formula');
    const maxWidthMatch = body.match(/max-width:\s*calc\(100vw\s*-\s*(\d+)px\);/);
    assert.equal(minWidthMatch[2], maxWidthMatch[1], 'the two must share the same viewport-margin subtrahend');
  });

  it('#3362: min-width grows to min(560px, calc(100vw - 32px)) and max-height to min(88vh, 880px), so the engine cards fit without scrolling', () => {
    assert.match(body, /min-width:\s*min\(560px,\s*calc\(100vw\s*-\s*32px\)\);/);
    const minWidthMatch = body.match(/min-width:\s*min\(\s*(\d+)px\s*,/);
    assert.ok(Number(minWidthMatch[1]) >= 520, 'min-width\'s own px floor must be at least 520px');
    assert.match(body, /max-height:\s*min\(88vh,\s*880px\);/);
  });

  it('R-Gate R3: computed bounding-box geometry stays inside the viewport at every required width', () => {
    // Parsed from the real rule, not hardcoded, so this tracks style.css rather than a
    // snapshot of it: min-width's fixed literal (320), min-width's calc() subtrahend (32,
    // must equal max-width's own), and max-width's subtrahend (32).
    const minWidthMatch = body.match(/min-width:\s*min\(\s*(\d+)px\s*,\s*calc\(100vw\s*-\s*(\d+)px\)\s*\);/);
    const maxWidthMatch = body.match(/max-width:\s*calc\(100vw\s*-\s*(\d+)px\);/);
    assert.ok(minWidthMatch && maxWidthMatch, 'both min-width and max-width must parse before computing geometry');
    const minFixedPx = Number(minWidthMatch[1]);
    const minSubtrahendPx = Number(minWidthMatch[2]);
    const maxSubtrahendPx = Number(maxWidthMatch[1]);

    /**
     * The actual CSS cascade for a box with both `min-width` and `max-width` (CSS 2.2 10.4):
     * clamp to max-width first, THEN clamp the result up to min-width if that violates it —
     * so when min-width's computed value exceeds max-width's, min-width wins outright and the
     * box renders WIDER than max-width, which is exactly the bug this guards against. This is
     * what distinguishes a real geometry test from a text-pattern match: it fails against the
     * pre-fix CSS (a bare `min-width: 320px`) and passes against the post-fix one.
     * @param {number} vw
     * @returns {number}
     */
    function effectiveWidth(vw) {
      const minWidth = Math.min(minFixedPx, vw - minSubtrahendPx);
      const maxWidth = vw - maxSubtrahendPx;
      return minWidth > maxWidth ? minWidth : maxWidth;
    }

    // #v6EngineUsageSlot sits near the footer's right edge (#3270's own root cause); modeled
    // here, per R-Gate's own spec, as 16px from the viewport's right edge — the worst case the
    // anchor (`right: 0` within that slot) actually has to survive.
    const SLOT_RIGHT_MARGIN_PX = 16;

    for (const vw of [1440, 1280, 1024, 768, 352, 320]) {
      const width = effectiveWidth(vw);
      const right = vw - SLOT_RIGHT_MARGIN_PX;
      const left = right - width;
      assert.ok(left >= 0, `left (${left}) must be >= 0 at viewport ${vw}px`);
      assert.ok(right <= vw, `right (${right}) must be <= viewport (${vw})`);
      assert.ok(width <= vw - maxSubtrahendPx, `width (${width}) must be <= max-width's own bound at viewport ${vw}px`);
    }
  });

  it('R-Gate R3: the pre-fix CSS (a bare min-width, no shared formula) fails this same geometry '
    + 'check -- proving the test is a real regression guard, not a tautology', () => {
    const PRE_FIX_MIN_WIDTH_PX = 320;
    const PRE_FIX_MAX_SUBTRAHEND_PX = 32;
    function preFixEffectiveWidth(vw) {
      const maxWidth = vw - PRE_FIX_MAX_SUBTRAHEND_PX;
      return PRE_FIX_MIN_WIDTH_PX > maxWidth ? PRE_FIX_MIN_WIDTH_PX : maxWidth;
    }
    const vw = 320;
    const width = preFixEffectiveWidth(vw);
    const left = (vw - 16) - width;
    assert.ok(left < 0, `sanity check: the pre-fix formula must overflow left at ${vw}px (got left=${left})`);
  });
});

describe('#3374: --engine-grok accent token', () => {
  it('declares --engine-grok alongside the other engine accent tokens', () => {
    assert.match(CSS, /--engine-grok:\s*#[0-9A-Fa-f]{6};/);
  });
});

describe('#3374: the 4th engine card (Grok Build) fits .v6-usage-popover without scrolling', () => {
  // `ruleBodyFor` finds the first top-level `{selector} { ... }` rule; the
  // grid lives inside a `@media (min-width: 600px) { ... }` block, so this
  // reads the media block's own body directly instead.
  const mediaMatch = CSS.match(/@media \(min-width: 600px\) \{([\s\S]*?)\n\}\n/);

  it('lays the engine cards out in a 2×2 grid at a width wide enough to hold two side by side', () => {
    assert.ok(mediaMatch, '.v6-usage-engine-cards must gain a grid layout inside a min-width media query');
    const gridBody = mediaMatch[1].match(/\.v6-usage-engine-cards\s*\{([^}]*)\}/);
    assert.ok(gridBody, '.v6-usage-engine-cards must have its own rule inside the media query');
    assert.match(gridBody[1], /display:\s*grid;/);
    assert.match(gridBody[1], /grid-template-columns:\s*repeat\(2,\s*1fr\);/);
  });

  it('stacks as a single column below that breakpoint, same as it always has', () => {
    const body = ruleBodyFor('.v6-usage-engine-cards');
    assert.ok(body, '.v6-usage-engine-cards must have its own base rule');
    assert.match(body, /display:\s*flex;/);
    assert.match(body, /flex-direction:\s*column;/);
  });

  it('zeroes a direct grid-child card\'s own margin inside the grid, so the grid gap alone spaces cards apart', () => {
    assert.ok(mediaMatch, '.v6-usage-engine-cards must gain a grid layout inside a min-width media query');
    const overrideBody = mediaMatch[1].match(/\.v6-usage-engine-cards > \.v6-usage-engine-card\s*\{([^}]*)\}/);
    assert.ok(overrideBody, '.v6-usage-engine-cards > .v6-usage-engine-card must have its own scoped override inside the media query');
    assert.match(overrideBody[1], /margin-bottom:\s*0;/);
  });
});

describe('#3276 (V6-040): no unreclaimable dead space below the chat composer', () => {
  it('collapses the send-status line to zero height when there is nothing to show', () => {
    const body = ruleBodyFor('.v6-chat-send-status:empty');
    assert.ok(body, '.v6-chat-send-status:empty must exist, the same reserve-space-only-when-'
      + 'there-is-content pattern .v6-chat-attachments:empty already uses');
    assert.match(body, /display:\s*none;/);
  });

  it('removes chat mode\'s own row gap, so the empty telemetry-header row in chat view costs nothing', () => {
    const body = ruleBodyFor('.v6-shell-root--chat');
    assert.ok(body, '.v6-shell-root--chat must have its own rule, not just compound selectors naming it');
    assert.match(body, /row-gap:\s*0;/);
  });

  it('tightens the footer\'s own margin in chat mode instead of the page-wide default', () => {
    const scoped = ruleBodyFor('.v6-shell-root--chat .v6-shell-watermark');
    assert.ok(scoped, '.v6-shell-root--chat .v6-shell-watermark must have its own scoped rule');
    const marginMatch = scoped.match(/margin-top:\s*(\d+)px;/);
    assert.ok(marginMatch, 'the scoped rule must set an explicit margin-top');
    assert.ok(Number(marginMatch[1]) <= 12, 'with the send-status line and row-gap both at 0, '
      + 'this margin is the only remaining contributor and must alone stay under the 12px bar');

    // The page-wide default (every OTHER view) is untouched: #3046's own
    // pin (test/v6-b1-ui-shell.test.js) already covers grid-row: 3 for the
    // base .v6-shell-watermark rule; this only confirms the base rule still
    // carries its own (larger) margin-top, unaffected by the chat override.
    const base = ruleBodyFor('.v6-shell-watermark');
    assert.match(base, /margin-top:\s*16px;/);
  });
});

describe('Car V671-W1-B: the Grok popover card titles itself "Grok Build" (#3381)', () => {
  const G = loadApiHelperGlobals();

  it('tcV6RenderEngineUsageCardMarkup titles a grok card "Grok Build", not the bare provider key', () => {
    const html = G.tcV6RenderEngineUsageCardMarkup('grok', { status: 'configured', weeklyRemainingPct: 72 }, null, {});
    assert.match(html, /<h4 class="v6-usage-card-title">Grok Build<\/h4>/);
  });
});

describe('#4173: the usage breakdown stays on the screen in a wide window', () => {
  it('is placed from the footer, whose right edge is the window\'s, and not from its meter', () => {
    assert.match(ruleBodyFor('.v6-shell-watermark.has-status'), /position:\s*relative;/);
    // Any position on the slot or the status row's neighbours would make that
    // the breakdown's frame again, wherever the meter happens to end.
    const slotRules = [...CSS.matchAll(/\.v6-usage-slot\s*\{([^}]*)\}/g)].map((m) => m[1]);
    slotRules.forEach((body) => assert.doesNotMatch(body, /position:/));
  });

  it('has a fixed width and is never taller than the measured room, after the base rule and only above a phone\'s width', () => {
    const base = CSS.indexOf('\n.v6-usage-popover {');
    const wide = /@media \(min-width: 761px\) \{\s*\.v6-usage-popover \{\s*width: 880px;\s*max-height: min\(88vh, 880px, var\(--v6-usage-room, 88vh\)\);\s*\}\s*\}/.exec(CSS);
    assert.ok(wide && wide.index > base && base > 0);
  });

  /**
   * A mounted shell on the overview whose footer and page area report fixed edges.
   * @param {{rootTop: number, footerTop: number}} edges - Read at each measurement, so a test can move them.
   * @returns {object} The document, the shell, the resize callbacks and the elements they watch.
   */
  function mountMeasured(edges) {
    const sandbox = { console };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8'), sandbox);
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    root.getBoundingClientRect = () => ({ top: edges.rootTop });
    const find = doc.getElementById.bind(doc);
    doc.getElementById = (id) => {
      const el = find(id);
      if (el && id === 'v6ShellFooter') el.getBoundingClientRect = () => ({ top: edges.footerTop });
      if (el && id === 'v6EngineUsagePopover' && !el.room) {
        el.room = [];
        el.style = { setProperty: (name, value) => { if (name === '--v6-usage-room') el.room.push(value); } };
      }
      return el;
    };
    const watched = [];
    /** Records what is watched, and lets a test report a resize. */
    class FakeResizeObserver {
      constructor(fn) { this.fn = fn; }

      observe(el) { watched.push({ el, fn: this.fn, observer: this }); }

      disconnect() { this.gone = true; }
    }
    const win = { location: { hash: '#/overview' }, addEventListener() {}, removeEventListener() {}, ResizeObserver: FakeResizeObserver };
    const shell = sandbox.tcCreateV6Shell(doc, { root, window: win });
    shell.setUsage({ windows: { windows: {} }, sessions: { sessions: [] } });
    withIdParsingInnerHTML(doc.getElementById('v6EngineUsageSlot'), doc);
    shell.setUsage({ windows: { windows: {} }, sessions: { sessions: [] } });
    return { doc, root, shell, watched };
  }

  it('measures the room from the page area\'s top to the footer, when it opens and when the page area changes size', () => {
    const edges = { rootTop: 37, footerTop: 543 };
    const m = mountMeasured(edges);
    const watching = () => m.watched.filter((w) => w.el === m.root);
    assert.equal(watching().length, 0, 'nothing is watched while the breakdown is closed');
    assert.deepEqual(m.doc.getElementById('v6EngineUsagePopover').room, [], 'a closed breakdown is not measured');

    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    const mine = watching();
    assert.equal(mine.length, 1, 'the page area is watched once');
    const open = m.doc.getElementById('v6EngineUsagePopover');
    assert.equal(open.room.at(-1), '492px');

    edges.rootTop = 127; // a banner appears above the page
    mine[0].fn();
    assert.equal(open.room.at(-1), '402px');

    edges.rootTop = 540; // no room at all: keep the last usable height
    mine[0].fn();
    assert.equal(open.room.at(-1), '402px');

    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    assert.equal(mine[0].observer.gone, true, 'closing it stops watching');
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    assert.equal(watching().length, 2);
    m.shell.setTelemetry({ k: 1 });
    assert.equal(watching().length, 2, 'a redraw keeps the one it has');
    m.shell.destroy();
    assert.equal(watching()[1].observer.gone, true, 'a shell that is gone stops watching');
  });

  it('measures again after a full redraw, which makes a new breakdown', () => {
    const m = mountMeasured({ rootTop: 37, footerTop: 543 });
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    const before = m.doc.getElementById('v6EngineUsagePopover');
    m.shell.setTelemetry({ k: 1 });
    const after = m.doc.getElementById('v6EngineUsagePopover');
    assert.notEqual(after, before);
    assert.equal(after.room.at(-1), '492px');
  });
});
